/**
 * Zenland SDK Client
 *
 * The main entry point: reads the chain directly (`rpc`), or a self-hosted Zenland indexer (`baseUrl`).
 */

import { createEscrowsDomain, type EscrowsDomain } from "./domains/escrows";
import { createAgentsDomain, type AgentsDomain } from "./domains/agents";
import { createProtocolStatsDomain, type ProtocolStatsDomain } from "./domains/protocol-stats";
import { createTransactionLogsDomain, type TransactionLogsDomain } from "./domains/transaction-logs";
import { ZENLAND_DEPLOYMENTS, type ZenlandDeployment } from "./rpc/deployments";
import type { ZenlandRpcStorage } from "./rpc/snapshot";
import type { ChainState } from "./rpc/store";
import { getChainSync } from "./rpc/sync";
import {
  createRpcAgentsDomain,
  createRpcEscrowsDomain,
  createRpcProtocolStatsDomain,
  createRpcTransactionLogsDomain,
} from "./rpc/domains";
import { createRpcV2Domain, type ZenlandV2Domain, type ZenlandV2RegistryConfig } from "./rpc/v2Domain";
import { V2_AGENT_REGISTRY } from "./v2/chains";

/** The former hosted indexer. Retired: it answers 410, so a client without `rpc` or `baseUrl` can't read anything. */
const DEFAULT_BASE_URL = "https://api.zen.land";

export interface ZenlandRpcChainConfig {
  chainId: number;
  /** JSON-RPC endpoint for this chain */
  rpcUrl: string;
  /** Override contract addresses / start block (required for unknown chains) */
  deployment?: Partial<ZenlandDeployment>;
}

export interface ZenlandRpcConfig {
  /** Chains to read from. Order matters for lookups by address (first match wins). */
  chains: ZenlandRpcChainConfig[];
  /** Minimum time between two syncs per chain in ms (default 2000) */
  minSyncIntervalMs?: number;
  /** Blocks to stay behind the chain head (default 1) */
  blockLag?: number;
  /** Blocks after which events are final and get cached (default 64) */
  confirmations?: number;
  /**
   * Persist synced data so later sessions only fetch new blocks, e.g.
   * `window.localStorage`. Only confirmed blocks are stored.
   */
  storage?: ZenlandRpcStorage;
  /**
   * Endpoint serving snapshots from `client.rpc.snapshot()`, fetched with
   * `?chainId=` when `storage` is empty. Saves first-time visitors the full
   * history scan.
   */
  snapshotUrl?: string;
  /**
   * Answer the first reads with data restored from `storage` / `snapshotUrl`
   * immediately and sync in the background (default false). `subscribe`
   * fires when the background sync brings changes.
   */
  staleWhileRevalidate?: boolean;
  /**
   * AgentRegistryV2 read by `client.v2` for the agents and the MAV rule (an agent's stake must cover its deals; MAV =
   * the maximum value of deals it can cover). Default: the Ethereum registry from `V2_AGENT_REGISTRY` through the chain
   * 1 entry's rpcUrl. Without a chain 1 entry (or with null) there is no registry to read, which looks like "no
   * registered agents": add chain 1, or pass the registry with its own rpcUrl, before relying on agents.
   */
  agentRegistry?: ZenlandV2RegistryConfig | null;
  /** Token decimals for the MAV rule on chains outside the v2 config (default: `V2_CHAINS` tokens) */
  tokenDecimals?: (chainId: number, token: string) => number | undefined;
}

export interface ZenlandRpcControls {
  /** Sync a chain, then return its confirmed state as an encoded snapshot (null if unknown) */
  snapshot(chainId: number): Promise<string | null>;
  /**
   * Sync a chain, then return its replayed state (null if unknown): what `partnerDealFacts` reads for the partner
   * page. Read only; never change it.
   */
  state(chainId: number): Promise<ChainState | null>;
}

export interface ZenlandClientConfig {
  /** Base URL of a self-hosted Zenland indexer. The hosted one (api.zen.land, the default) is retired: use `rpc`. */
  baseUrl?: string;
  /**
   * Read data directly from the chain via RPC instead of the indexer.
   * When set, `baseUrl` is ignored.
   */
  rpc?: ZenlandRpcConfig;
}

export interface ZenlandClient {
  /** The base URL being used by this client (empty when reading from RPC) */
  readonly baseUrl: string;

  /** Escrow-related operations */
  readonly escrows: EscrowsDomain;

  /** Agent-related operations */
  readonly agents: AgentsDomain;

  /** Protocol statistics */
  readonly protocolStats: ProtocolStatsDomain;

  /** Transaction logs */
  readonly transactionLogs: TransactionLogsDomain;

  /**
   * Listen for data changes (RPC mode: a sync found new events). The
   * GraphQL client never calls the listener. Returns an unsubscribe function.
   */
  subscribe(listener: () => void): () => void;

  /** RPC mode only: snapshot export for serving `snapshotUrl` */
  readonly rpc?: ZenlandRpcControls;

  /** RPC mode only: v2 offers, orders, market, agents from the Ethereum registry, the MAV rule */
  readonly v2?: ZenlandV2Domain;
}

/**
 * Create a new Zenland SDK client.
 *
 * @example
 * ```typescript
 * // Read directly from the chain
 * const client = createZenlandClient({
 *   rpc: { chains: [{ chainId: 1, rpcUrl: 'https://...' }] },
 * });
 *
 * // Fetch escrows
 * const { items, totalCount } = await client.escrows.list({ limit: 10 });
 *
 * // Fetch a specific escrow
 * const escrow = await client.escrows.getById('0x...');
 *
 * // Fetch agents
 * const agents = await client.agents.list({ onlyActive: true });
 *
 * // Fetch protocol stats
 * const stats = await client.protocolStats.get();
 * ```
 */
export function createZenlandClient(config?: ZenlandClientConfig): ZenlandClient {
  if (config?.rpc) {
    return createRpcClient(config.rpc);
  }

  const baseUrl = normalizeBaseUrl(config?.baseUrl ?? DEFAULT_BASE_URL);

  return {
    baseUrl,
    escrows: createEscrowsDomain(baseUrl),
    agents: createAgentsDomain(baseUrl),
    protocolStats: createProtocolStatsDomain(baseUrl),
    transactionLogs: createTransactionLogsDomain(baseUrl),
    subscribe: () => () => {},
  };
}

/**
 * Create a client that reads directly from the chain via RPC
 */
function createRpcClient(rpc: ZenlandRpcConfig): ZenlandClient {
  const registry = resolveRegistry(rpc);
  const syncers = rpc.chains.map((chain) => {
    // The registry's chain also replays AgentRegistryV2 events (client.v2.agentHistory).
    const registryV2 = registry?.chainId === chain.chainId ? registry.address.toLowerCase() : null;
    const deployment = { ...ZENLAND_DEPLOYMENTS[chain.chainId], agentRegistryV2: registryV2, ...chain.deployment };
    if (!deployment.escrowFactory || deployment.agentRegistry === undefined || deployment.startBlock === undefined) {
      throw new Error(`Zenland: no deployment known for chain ${chain.chainId}; pass \`deployment\`.`);
    }
    return getChainSync({
      chainId: chain.chainId,
      rpcUrl: chain.rpcUrl,
      deployment: deployment as ZenlandDeployment,
      minSyncIntervalMs: rpc.minSyncIntervalMs,
      blockLag: rpc.blockLag,
      confirmations: rpc.confirmations,
      storage: rpc.storage,
      snapshotUrl: rpc.snapshotUrl,
      staleWhileRevalidate: rpc.staleWhileRevalidate,
    });
  });

  return {
    baseUrl: "",
    v2: createRpcV2Domain(syncers, {
      registry,
      tokenDecimals: rpc.tokenDecimals,
      cacheMs: rpc.minSyncIntervalMs ?? 2_000,
    }),
    escrows: createRpcEscrowsDomain(syncers),
    agents: createRpcAgentsDomain(syncers),
    protocolStats: createRpcProtocolStatsDomain(syncers),
    transactionLogs: createRpcTransactionLogsDomain(syncers),
    subscribe(listener) {
      const unsubscribes = syncers.map((s) => s.subscribe(listener));
      return () => unsubscribes.forEach((unsubscribe) => unsubscribe());
    },
    rpc: {
      async snapshot(chainId) {
        const syncer = syncers.find((s) => s.chainId === chainId);
        return syncer ? syncer.snapshot() : null;
      },
      async state(chainId) {
        const syncer = syncers.find((s) => s.chainId === chainId);
        return syncer ? syncer.sync() : null;
      },
    },
  };
}

/** The registry `client.v2` reads, with an rpcUrl; null = none deployed/configured. */
function resolveRegistry(rpc: ZenlandRpcConfig): ZenlandV2RegistryConfig | null {
  if (rpc.agentRegistry === undefined) {
    // The default registry needs an Ethereum endpoint; a client for other chains only works without agents.
    const rpcUrl = rpc.chains.find((c) => c.chainId === V2_AGENT_REGISTRY.chainId)?.rpcUrl;
    if (!V2_AGENT_REGISTRY.address || !rpcUrl) return null;
    return { chainId: V2_AGENT_REGISTRY.chainId, address: V2_AGENT_REGISTRY.address, rpcUrl };
  }
  const configured = rpc.agentRegistry;
  if (!configured) return null;
  const rpcUrl = configured.rpcUrl ?? rpc.chains.find((c) => c.chainId === configured.chainId)?.rpcUrl;
  if (!rpcUrl) {
    throw new Error(
      `Zenland: the agent registry is on chain ${configured.chainId}; add that chain or pass agentRegistry.rpcUrl.`,
    );
  }
  return { ...configured, rpcUrl };
}

/**
 * Normalize base URL by removing trailing slash
 */
function normalizeBaseUrl(url: string): string {
  return url.endsWith("/") ? url.slice(0, -1) : url;
}

/**
 * A client for the retired hosted indexer, kept so old imports still resolve. Its reads fail with HTTP 410.
 * @deprecated use `createZenlandClient({ rpc: … })`
 */
export const zenland = createZenlandClient();
