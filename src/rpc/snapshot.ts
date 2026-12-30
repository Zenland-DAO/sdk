/**
 * Serializable snapshots of a synced `ChainState`.
 *
 * A snapshot only contains confirmed blocks, so it can be persisted (browser
 * storage) or shared (server route) without carrying reorged-out events.
 */

import { STATE_VERSION, type ChainState } from "./store";

export interface ChainSnapshot {
  version: number;
  chainId: number;
  /** Deployment the state was built from (lowercase factory + start block) */
  escrowFactory: string;
  /** Lowercase v1 factory whose deals the state also holds (Ethereum under Z19); absent = none */
  escrowFactoryV1?: string;
  startBlock: bigint;
  /** Lowercase AgentRegistryV2 whose events the state holds (null = none) */
  agentRegistryV2: string | null;
  /** Last block included in the state */
  block: bigint;
  knownEscrows: string[];
  state: ChainState;
}

/**
 * Key/value storage used to persist snapshots. `window.localStorage` fits
 * as-is; async stores (IndexedDB wrappers, files, Redis) work too.
 */
export interface ZenlandRpcStorage {
  getItem(key: string): string | null | Promise<string | null>;
  setItem(key: string, value: string): void | Promise<void>;
}

/** Tag for bigint values in JSON (JSON has no bigint type) */
const BIGINT_TAG = "$n";

export function encodeSnapshot(snapshot: ChainSnapshot): string {
  const { state } = snapshot;
  return JSON.stringify(
    {
      ...snapshot,
      state: {
        ...state,
        escrows: [...state.escrows.values()],
        agents: [...state.agents.values()],
        agentCases: [...state.agentCases.values()],
        offers: [...state.offers.values()],
        applications: [...state.applications.values()],
      },
    },
    // Read the raw value from `this`: apps often patch BigInt.prototype.toJSON
    // (WalletConnect needs it), which turns bigints into plain strings before
    // the replacer sees them, and decodeSnapshot would then reject the result.
    function (this: Record<string, unknown>, key, value) {
      const raw = this[key];
      return typeof raw === "bigint" ? { [BIGINT_TAG]: raw.toString() } : value;
    },
  );
}

/** Parse a snapshot; returns null when malformed or from another state version */
export function decodeSnapshot(raw: string): ChainSnapshot | null {
  try {
    const parsed = JSON.parse(raw, (_key, value) =>
      value !== null && typeof value === "object" && typeof value[BIGINT_TAG] === "string"
        ? BigInt(value[BIGINT_TAG])
        : value,
    );
    if (parsed?.version !== STATE_VERSION) return null;

    const byId = <T extends { id: string }>(rows: T[]) => new Map(rows.map((row) => [row.id, row]));
    const { state } = parsed;
    return {
      ...parsed,
      state: {
        ...state,
        escrows: byId(state.escrows),
        agents: byId(state.agents),
        agentCases: byId(state.agentCases),
        offers: byId(state.offers),
        applications: byId(state.applications),
      },
    };
  } catch {
    return null;
  }
}
