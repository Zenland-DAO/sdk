/**
 * RPC sync engine.
 *
 * Fetches protocol events with `eth_getLogs` and replays them into an
 * in-memory `ChainState`. The first sync scans from the deployment block;
 * later syncs only fetch new blocks. Syncs are de-duplicated and throttled so
 * many hooks rendering at once trigger a single round of RPC calls.
 *
 * Events are split at `head - confirmations`: older events go into the
 * confirmed state, which is final and can be persisted or shared as a
 * snapshot; the unconfirmed tail is re-fetched every sync and applied to a
 * copy, so a reorg never sticks in the confirmed state. The initial full scan
 * is slow (one eth_getLogs over the whole history), so the confirmed state can
 * be restored from `storage` or seeded from `snapshotUrl` instead.
 */

import {
  createPublicClient,
  decodeEventLog,
  http,
  toHex,
  type Abi,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";
import { agentRegistryEventsAbi, escrowFactoryEventsAbi, escrowInstanceAbi } from "./abis";
import { agentRegistryV2Abi, escrowFactoryV2Abi, escrowV2Abi } from "../v2/abis";
import type { ZenlandDeployment } from "./deployments";
import { decodeSnapshot, encodeSnapshot, type ChainSnapshot, type ZenlandRpcStorage } from "./snapshot";
import {
  applyEvent,
  createChainState,
  type ChainEvent,
  type ChainState,
  type ContractType,
  type EscrowImmutables,
  STATE_VERSION,
} from "./store";

/** Multicall3 is deployed at the same address on all supported chains */
const MULTICALL3_ADDRESS = "0xcA11bde05977b3631167028862bE2a173976CA11";

/** Factory events that create an escrow (v1, v2) */
const CREATION_EVENTS = new Set(["EscrowCreated", "EscrowCreatedV2"]);

/**
 * Factory logs are decoded with the v2 factory's ABI plus the v1 factory events it no longer declares. Since D23
 * (fresh-only factory) the v2 ABI has no `EscrowCreated` / `DefaultVersionSet`, but a proxy that ran v1 code first
 * (the testnet v1 copies) still has those logs, and their escrows must stay readable. Same signatures, so no clash.
 */
const v2EventNames = new Set<string>(escrowFactoryV2Abi.filter((x) => x.type === "event").map((x) => x.name));
const factoryLogsAbi = [
  ...escrowFactoryV2Abi,
  ...escrowFactoryEventsAbi.filter((x) => x.type === "event" && !v2EventNames.has(x.name)),
] as Abi;

/**
 * A v1 factory read next to the v2 one (`deployment.escrowFactoryV1`, Ethereum under Z19) contributes its v1 deals
 * only: decoded with the v1 events, and never its ImplementationRegistered, so a version registered there can't
 * become the escrow v2 implementation that listing texts are checked against (store `escrowV2Implementation`).
 */
const V1_FACTORY_IGNORED_EVENTS = new Set(["ImplementationRegistered"]);

/** Max escrow addresses per eth_getLogs request, until the provider says it takes fewer (`addressCap`) */
const ADDRESS_CHUNK_SIZE = 250;

/** Below this block range, a failing eth_getLogs is not split further */
const MIN_SPLIT_RANGE = 1_000n;

const SNAPSHOT_TIMEOUT_MS = 10_000;

/** An AbortSignal that fires after `ms` (AbortSignal.timeout is missing in Safari before 16). */
function timeoutSignal(ms: number): AbortSignal {
  if (typeof AbortSignal.timeout === "function") return AbortSignal.timeout(ms);
  const controller = new AbortController();
  setTimeout(() => controller.abort(), ms);
  return controller.signal;
}

/**
 * Provider errors that mean "too many requests, slow down" (publicnode: HTTP 429, "Rate limit exceeded"). Checked
 * before RANGE_ERROR_PATTERN, which also matches "limit" and "exceed": halving the range on a rate limit doubles the
 * requests, which brought more 429s until a cold Base Sepolia sync failed (partners P10, 2026-12-28). Such a request
 * waits and is sent again with the same range instead.
 */
const RATE_LIMIT_PATTERN = /rate.?limit|too many requests/i;

/** Waits before re-sending a rate-limited eth_getLogs (≈ 31 s in all, then the error stands) */
const RATE_LIMIT_DELAYS_MS = [1_000, 2_000, 4_000, 8_000, 16_000];

/**
 * eth_getLogs requests in flight at once, per chain. The first scan of a chain splits one big range into many, and
 * without a cap every part was sent at the same moment.
 */
const MAX_LOG_REQUESTS = 6;

type ErrorLike = { status?: number; details?: string; message?: string; cause?: unknown };

/** HTTP 429 or a rate-limit text anywhere in the error or its causes (viem wraps the provider's answer) */
function isRateLimited(err: unknown): boolean {
  let e = err as ErrorLike | undefined;
  for (let depth = 0; e && depth < 5; depth++, e = e.cause as ErrorLike | undefined) {
    if (e.status === 429 || RATE_LIMIT_PATTERN.test(`${e.details ?? ""} ${e.message ?? ""}`)) return true;
  }
  return false;
}

/** Provider errors that mean "query too large, try a smaller range" */
const RANGE_ERROR_PATTERN =
  /range|limit|too many|exceed|more than|too large|response size|max results|timeout/i;

/**
 * Provider errors that mean "too many addresses in one eth_getLogs" (publicnode: "A maximum of 10 addresses is
 * allowed"). Matched against the provider's own error text only: viem's message also quotes the request body, which
 * always contains "address".
 */
const ADDRESS_ERROR_PATTERN = /address/i;

/** The provider's own number in an address-cap error ("A maximum of 10 addresses"), if it gives one */
const ADDRESS_CAP_NUMBER = /(\d+) addresses/i;

interface RpcLog {
  address: Hex;
  topics: [Hex, ...Hex[]] | [];
  data: Hex;
  blockNumber: Hex;
  /** Returned by most providers; fetched separately when missing */
  blockTimestamp?: Hex;
  transactionHash: Hex;
  logIndex: Hex;
  removed?: boolean;
}

export interface ChainSyncConfig {
  chainId: number;
  rpcUrl: string;
  deployment: ZenlandDeployment;
  /** Minimum time between two syncs (default 2s) */
  minSyncIntervalMs?: number;
  /**
   * Blocks to stay behind the head (default 1). Load-balanced RPCs may report
   * a head block that the node serving eth_getLogs has not seen yet.
   */
  blockLag?: number;
  /** Blocks after which events are treated as final (default 64, ~2 epochs) */
  confirmations?: number;
  /** Tests only: waits before re-sending a rate-limited eth_getLogs (default 1, 2, 4, 8, 16 s) */
  rateLimitDelaysMs?: number[];
  /** Persists the confirmed state between sessions */
  storage?: ZenlandRpcStorage;
  /**
   * URL serving an encoded snapshot (`?chainId=` is appended), used when
   * `storage` has none. See `ZenlandClient.rpc.snapshot`.
   */
  snapshotUrl?: string;
  /**
   * Give up on `snapshotUrl` after this long (default 10 s) and scan from the deployment block instead. Without a
   * limit a stalled download (a phone on a bad connection) kept every read waiting for good: the restore runs once
   * per page, so even a retry waited on the same request (v2-plan S1).
   */
  snapshotTimeoutMs?: number;
  /**
   * When the state was restored from storage / a snapshot, answer the first
   * reads with it right away and sync in the background (default false).
   * Use `subscribe` to learn when fresh data arrives.
   */
  staleWhileRevalidate?: boolean;
}

export interface ChainSync {
  readonly chainId: number;
  /** The factory this sync follows (lowercase) */
  readonly factory: string;
  /** Bring the state up to the latest block and return it */
  sync(): Promise<ChainState>;
  /** Current state (may be stale or empty if never synced) */
  readonly state: ChainState;
  /** Whether a state is available (synced, or restored from a snapshot) */
  readonly isSynced: boolean;
  /** Sync, then return the confirmed state as an encoded snapshot */
  snapshot(): Promise<string | null>;
  /** Called whenever a sync changes the state */
  subscribe(listener: () => void): () => void;
}

function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

export function createChainSync(config: ChainSyncConfig): ChainSync {
  const { chainId, deployment } = config;
  const minSyncIntervalMs = config.minSyncIntervalMs ?? 2_000;
  const blockLag = BigInt(config.blockLag ?? 1);
  const confirmations = BigInt(config.confirmations ?? 64);
  const factoryAddress = deployment.escrowFactory.toLowerCase();
  const factoryV1Address = deployment.escrowFactoryV1?.toLowerCase() ?? null;
  if (factoryV1Address === factoryAddress) throw new Error("Zenland: escrowFactoryV1 must differ from escrowFactory");
  const registryAddress = deployment.agentRegistry?.toLowerCase() ?? null;
  const registryV2Address = deployment.agentRegistryV2?.toLowerCase() ?? null;
  const storageKey = `zenland:rpc:${chainId}:${factoryAddress}`;

  const client: PublicClient = createPublicClient({ transport: http(config.rpcUrl) });

  /** Final state up to `confirmedBlock`; only ever moves forward */
  let confirmed = createChainState(chainId);
  let confirmedBlock: bigint | null = null;
  /** Escrows created at or before `confirmedBlock` */
  let knownEscrows: string[] = [];
  /** `confirmed` plus the unconfirmed tail, up to `lastBlock` */
  let tip = confirmed;
  let lastBlock: bigint | null = null;
  /** Whether a sync against the RPC completed in this session */
  let live = false;
  let lastSyncAt = 0;
  let inflight: Promise<ChainState> | null = null;
  let restoring: Promise<void> | null = null;
  /** Event ids applied on top of `confirmed` in `tip` */
  let tailIds = "";
  /** Immutables of escrows still in the unconfirmed tail */
  const pendingImmutables = new Map<string, EscrowImmutables>();
  const listeners = new Set<() => void>();
  /**
   * Addresses per eth_getLogs this provider accepts. Lowered by the first refusal and kept: publicnode takes about
   * 3 s to refuse and viem retries a 403 three times, so asking again on every sync cost ~13 s each time.
   */
  let addressCap = ADDRESS_CHUNK_SIZE;

  /**
   * eth_getLogs that halves the address list when the provider refuses that many addresses, else halves the block
   * range when the provider rejects it.
   */
  async function getLogs(
    address: string | string[],
    fromBlock: bigint,
    toBlock: bigint,
  ): Promise<RpcLog[]> {
    try {
      const logs = await requestLogs(address, fromBlock, toBlock);
      return logs.filter((log) => !log.removed);
    } catch (err) {
      const details = err instanceof Error ? ((err as { details?: string }).details ?? "") : "";
      if (Array.isArray(address) && address.length > 1 && ADDRESS_ERROR_PATTERN.test(details)) {
        const stated = Number(ADDRESS_CAP_NUMBER.exec(details)?.[1] ?? 0);
        const cap = stated > 0 && stated < address.length ? stated : Math.ceil(address.length / 2);
        addressCap = Math.min(addressCap, cap);
        const parts = await Promise.all(chunk(address, cap).map((c) => getLogs(c, fromBlock, toBlock)));
        return parts.flat();
      }
      // Still rate-limited after every wait: a smaller range would only mean more requests.
      if (isRateLimited(err)) throw err;
      const message = err instanceof Error ? `${err.message} ${details}` : "";
      if (toBlock - fromBlock < MIN_SPLIT_RANGE || !RANGE_ERROR_PATTERN.test(message)) throw err;
      const mid = (fromBlock + toBlock) / 2n;
      const [left, right] = await Promise.all([
        getLogs(address, fromBlock, mid),
        getLogs(address, mid + 1n, toBlock),
      ]);
      return [...left, ...right];
    }
  }

  const rateLimitDelays = config.rateLimitDelaysMs ?? RATE_LIMIT_DELAYS_MS;
  let logRequests = 0;
  const waitingForSlot: (() => void)[] = [];

  /** One eth_getLogs, at most MAX_LOG_REQUESTS at once; a rate-limited one waits and is sent again, same range. */
  async function requestLogs(address: string | string[], fromBlock: bigint, toBlock: bigint): Promise<RpcLog[]> {
    for (let attempt = 0; ; attempt++) {
      while (logRequests >= MAX_LOG_REQUESTS) await new Promise<void>((resolve) => waitingForSlot.push(resolve));
      logRequests++;
      try {
        return (await client.request({
          method: "eth_getLogs",
          params: [{ address: address as Address | Address[], fromBlock: toHex(fromBlock), toBlock: toHex(toBlock) }],
        })) as unknown as RpcLog[];
      } catch (err) {
        if (attempt >= rateLimitDelays.length || !isRateLimited(err)) throw err;
      } finally {
        logRequests--;
        waitingForSlot.shift()?.();
      }
      const delay = rateLimitDelays[attempt];
      await new Promise((resolve) => setTimeout(resolve, delay + Math.random() * delay * 0.25));
    }
  }

  function decode(logs: RpcLog[], abi: Abi, contractType: ContractType): ChainEvent[] {
    const events: ChainEvent[] = [];
    for (const log of logs) {
      try {
        const decoded = decodeEventLog({ abi, data: log.data, topics: log.topics });
        events.push({
          contractType,
          eventName: String(decoded.eventName),
          args: decoded.args as unknown as Record<string, unknown>,
          address: log.address.toLowerCase(),
          txHash: log.transactionHash.toLowerCase(),
          blockNumber: BigInt(log.blockNumber),
          logIndex: Number(log.logIndex),
          timestamp: log.blockTimestamp ? BigInt(log.blockTimestamp) : -1n,
        });
      } catch {
        // Unknown event signature (not part of the ABI) - ignore
      }
    }
    return events;
  }

  /** Fill timestamps for providers that don't return `blockTimestamp` */
  async function fillMissingTimestamps(events: ChainEvent[]): Promise<void> {
    const missing = [...new Set(events.filter((e) => e.timestamp < 0n).map((e) => e.blockNumber))];
    if (missing.length === 0) return;
    const blocks = await Promise.all(missing.map((blockNumber) => client.getBlock({ blockNumber })));
    const byNumber = new Map(blocks.map((b) => [b.number, b.timestamp]));
    for (const event of events) {
      if (event.timestamp < 0n) event.timestamp = byNumber.get(event.blockNumber) ?? 0n;
    }
  }

  /** Read escrow params that are not included in EscrowCreated */
  /**
   * Listing texts are checked against the escrow v2 implementation (store "FACTORY:OfferTermsText"). The store learns
   * it from ImplementationRegistered; when the start block is after that event, read it once here. A v2 factory never
   * re-registers a version, so the value is final.
   */
  async function readEscrowV2Implementation(factoryEvents: ChainEvent[]): Promise<string | null> {
    if (confirmed.escrowV2Implementation !== null) return null;
    const registered = factoryEvents.some((e) => e.eventName === "ImplementationRegistered" && BigInt(e.args.version as bigint) === 2n); // v2 factory only (v1's dropped above)
    if (registered || !factoryEvents.some((e) => e.eventName === "OfferTermsText")) return null;
    const implementation = await client.readContract({
      address: factoryAddress as Address,
      abi: escrowFactoryV2Abi,
      functionName: "escrowImplementations",
      args: [2n],
    });
    return implementation === "0x0000000000000000000000000000000000000000" ? null : implementation.toLowerCase();
  }

  async function readImmutables(escrows: string[]): Promise<Map<string, EscrowImmutables>> {
    const result = new Map<string, EscrowImmutables>();
    if (escrows.length === 0) return result;

    const functionNames = ["buyerProtectionTime", "termsHash", "sellerAcceptDeadline"] as const;
    const values = await client.multicall({
      multicallAddress: MULTICALL3_ADDRESS,
      allowFailure: false,
      batchSize: 32_768,
      contracts: escrows.flatMap((address) =>
        functionNames.map((functionName) => ({
          address: address as Address,
          abi: escrowInstanceAbi,
          functionName,
        })),
      ),
    });

    escrows.forEach((address, i) => {
      result.set(address, {
        buyerProtectionTime: values[i * 3] as bigint,
        termsHash: values[i * 3 + 1] as string,
        sellerAcceptDeadline: values[i * 3 + 2] as bigint,
      });
    });
    return result;
  }

  function matchesDeployment(snapshot: ChainSnapshot): boolean {
    return (
      snapshot.chainId === chainId &&
      snapshot.escrowFactory === factoryAddress &&
      snapshot.startBlock === deployment.startBlock &&
      // A snapshot without the v1 factory's deals would hide them for good (and one with them shows a factory not asked for).
      (snapshot.escrowFactoryV1 ?? null) === factoryV1Address &&
      // A snapshot without this registry's events would hide its history for good.
      (snapshot.agentRegistryV2 ?? null) === registryV2Address
    );
  }

  /** Adopt a snapshot if it is ahead of the current confirmed state */
  function hydrate(raw: string | null): boolean {
    const snapshot = raw ? decodeSnapshot(raw) : null;
    if (!snapshot || !matchesDeployment(snapshot)) return false;
    if (confirmedBlock !== null && snapshot.block <= confirmedBlock) return false;
    confirmed = tip = snapshot.state;
    confirmedBlock = lastBlock = snapshot.block;
    knownEscrows = snapshot.knownEscrows;
    return true;
  }

  /** Restore from storage, else from the snapshot URL. Never throws. */
  async function restore(): Promise<void> {
    try {
      if (config.storage && hydrate(await config.storage.getItem(storageKey))) return;
    } catch {
      // Storage unavailable (private mode, blocked) - continue without it
    }
    if (!config.snapshotUrl) return;
    try {
      const separator = config.snapshotUrl.includes("?") ? "&" : "?";
      // One signal for the headers and the body: a download that stalls halfway gives up too.
      const signal = timeoutSignal(config.snapshotTimeoutMs ?? SNAPSHOT_TIMEOUT_MS);
      const res = await fetch(`${config.snapshotUrl}${separator}chainId=${chainId}`, { signal });
      if (res.ok) hydrate(await res.text());
    } catch {
      // Snapshot server unreachable or too slow - fall back to a full scan
    }
  }

  function toSnapshot(): ChainSnapshot | null {
    if (confirmedBlock === null) return null;
    return {
      version: STATE_VERSION,
      chainId,
      escrowFactory: factoryAddress,
      ...(factoryV1Address ? { escrowFactoryV1: factoryV1Address } : {}),
      startBlock: deployment.startBlock,
      agentRegistryV2: registryV2Address,
      block: confirmedBlock,
      knownEscrows,
      state: confirmed,
    };
  }

  async function persist(): Promise<void> {
    const snapshot = toSnapshot();
    if (!config.storage || !snapshot) return;
    try {
      await config.storage.setItem(storageKey, encodeSnapshot(snapshot));
    } catch {
      // Quota exceeded or storage blocked - the next session rescans
    }
  }

  async function runSync(): Promise<ChainState> {
    const latest = (await client.getBlockNumber({ cacheTime: 0 })) - blockLag;
    const fromBlock = confirmedBlock === null ? deployment.startBlock : confirmedBlock + 1n;
    if (fromBlock > latest) return tip;

    // One eth_getLogs (per chunk) for the factories + registries + known escrows.
    const registries = [registryAddress, registryV2Address].filter((a): a is string => a !== null);
    const factories = factoryV1Address ? [factoryAddress, factoryV1Address] : [factoryAddress];
    const addresses = [...factories, ...registries, ...knownEscrows];
    const logs = (
      await Promise.all(chunk(addresses, addressCap).map((c) => getLogs(c, fromBlock, latest)))
    ).flat();

    // Escrow and registry v2 ABIs are supersets of v1's events (same signatures); the factory's is not (D23): factoryLogsAbi.
    const factoryEvents = [
      ...decode(
        logs.filter((log) => log.address.toLowerCase() === factoryAddress),
        factoryLogsAbi,
        "FACTORY",
      ),
      ...decode(
        logs.filter((log) => log.address.toLowerCase() === factoryV1Address),
        escrowFactoryEventsAbi as Abi,
        "FACTORY",
      ).filter((e) => !V1_FACTORY_IGNORED_EVENTS.has(e.eventName)),
    ];
    const created = factoryEvents.filter((e) => CREATION_EVENTS.has(e.eventName));
    const createdEscrows = created.map((e) => String(e.args.escrow).toLowerCase());
    // v2 escrows carry every immutable term in EscrowCreatedV2; only v1 escrows need the multicall.
    const createdV1 = created.filter((e) => e.eventName === "EscrowCreated").map((e) => String(e.args.escrow).toLowerCase());

    // Escrows created in this range only have logs from this range onwards,
    // so one extra [fromBlock, latest] scan covers them.
    const [newEscrowLogChunks, fetchedImmutables] = await Promise.all([
      Promise.all(chunk(createdEscrows, addressCap).map((c) => getLogs(c, fromBlock, latest))),
      readImmutables(createdV1.filter((address) => !pendingImmutables.has(address))),
    ]);
    const immutables = new Map([...pendingImmutables, ...fetchedImmutables]);

    const events = [
      ...factoryEvents,
      ...decode(
        logs.filter((log) => log.address.toLowerCase() === registryAddress),
        agentRegistryEventsAbi as Abi,
        "AGENT_REGISTRY",
      ),
      ...decode(
        logs.filter((log) => log.address.toLowerCase() === registryV2Address),
        agentRegistryV2Abi as Abi,
        "AGENT_REGISTRY_V2",
      ),
      ...decode(
        [
          ...logs.filter((log) => {
            const address = log.address.toLowerCase();
            return !factories.includes(address) && !registries.includes(address);
          }),
          ...newEscrowLogChunks.flat(),
        ],
        escrowV2Abi as Abi,
        "ESCROW",
      ),
    ];
    await fillMissingTimestamps(events);
    const escrowV2Implementation = await readEscrowV2Implementation(factoryEvents);

    // Everything fetched successfully - now mutate state.
    if (escrowV2Implementation) confirmed.escrowV2Implementation = escrowV2Implementation;
    events.sort((a, b) =>
      a.blockNumber === b.blockNumber ? a.logIndex - b.logIndex : a.blockNumber < b.blockNumber ? -1 : 1,
    );

    const confirmUpTo = latest - confirmations;
    const finalEvents = events.filter((e) => e.blockNumber <= confirmUpTo);
    const tailEvents = events.filter((e) => e.blockNumber > confirmUpTo);
    // The fetched range starts right after `confirmed`, so it covers the
    // previous tail: unchanged ids mean the tip is the same (no new events, no reorg).
    const eventIds = (list: ChainEvent[]) => list.map((e) => `${e.txHash}-${e.logIndex}`).join(",");
    const changed = eventIds(events) !== tailIds;
    tailIds = eventIds(tailEvents);

    for (const event of finalEvents) applyEvent(confirmed, event, immutables);
    if (confirmUpTo >= fromBlock) {
      const finalCreated = new Set(
        finalEvents.filter((e) => CREATION_EVENTS.has(e.eventName)).map((e) => String(e.args.escrow).toLowerCase()),
      );
      knownEscrows = [...knownEscrows, ...createdEscrows.filter((address) => finalCreated.has(address))];
      confirmedBlock = confirmUpTo;
    }

    pendingImmutables.clear();
    if (tailEvents.length > 0) {
      tip = structuredClone(confirmed);
      for (const event of tailEvents) applyEvent(tip, event, immutables);
      for (const address of createdEscrows) {
        const values = immutables.get(address);
        if (values && !knownEscrows.includes(address)) pendingImmutables.set(address, values);
      }
    } else {
      tip = confirmed;
    }
    lastBlock = latest;

    if (confirmUpTo >= fromBlock) void persist();
    if (changed) {
      for (const listener of listeners) listener();
    }
    return tip;
  }

  function startSync(): Promise<ChainState> {
    if (inflight) return inflight;
    inflight = runSync()
      .then((result) => {
        live = true;
        lastSyncAt = Date.now();
        return result;
      })
      .finally(() => {
        inflight = null;
      });
    return inflight;
  }

  async function sync(): Promise<ChainState> {
    restoring ??= restore();
    await restoring;

    if (lastBlock !== null && !live && config.staleWhileRevalidate) {
      startSync().catch(() => {
        // Keep serving the restored state; the next read retries
      });
      return tip;
    }
    if (live && Date.now() - lastSyncAt < minSyncIntervalMs) return tip;
    return startSync();
  }

  return {
    chainId,
    factory: factoryAddress,
    sync,
    get state() {
      return tip;
    },
    get isSynced() {
      return lastBlock !== null;
    },
    async snapshot() {
      await sync();
      const snapshot = toSnapshot();
      return snapshot ? encodeSnapshot(snapshot) : null;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

/** Shared syncers so multiple clients with the same config share one cache */
const syncCache = new Map<string, ChainSync>();

export function getChainSync(config: ChainSyncConfig): ChainSync {
  const { escrowFactory, escrowFactoryV1, agentRegistryV2 } = config.deployment;
  const key = `${config.chainId}:${config.rpcUrl}:${escrowFactory.toLowerCase()}:${escrowFactoryV1?.toLowerCase() ?? ""}:${agentRegistryV2?.toLowerCase() ?? ""}`;
  let syncer = syncCache.get(key);
  if (!syncer) {
    syncer = createChainSync(config);
    syncCache.set(key, syncer);
  }
  return syncer;
}
