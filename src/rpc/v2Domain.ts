/**
 * `client.v2` (RPC mode only): the v2 reads an interface like zen.land needs, over every configured chain.
 *
 * - Rows come back as the store keeps them (bigints, lowercase addresses), copied so callers can't change the
 *   synced state. The GraphQL-shaped domains (`client.escrows` …) keep serialising v1-style; this one doesn't.
 * - Agents come from AgentRegistryV2 on Ethereum, read live through view calls (`getAgentList` + one
 *   multicall), cached for `minSyncIntervalMs`. No registry configured = no registered agents.
 * - `agentHistory` is the agent's AgentRegistryV2 events (registered, slashed, frozen, leaving, withdrawn) from the
 *   registry chain's sync, so it arrives with the snapshot like deals do; [] when no registry is configured.
 * - `agentCoverage` is the MAV rule (src/v2/mav.ts; MAV = the maximum value of deals an agent's stake can cover) with
 *   the agent's open deals from ALL configured chains, so configure every chain Zenland is on or the rule under-counts.
 */

import { createPublicClient, http, type Address, type PublicClient } from "viem";
import type { AgentHistoryRow, ApplicationRow, ChainState, EscrowRow, OfferRow } from "./store";
import type { ChainSync } from "./sync";
import { loadStates } from "./domains";
import { listMarketOffers, listMarketOrders, orderApplicants, agentDeals, publishedOffersAt, type ListedOffer } from "../v2/market";
import { agentCoverage, type AgentCoverage, type AgentOpenDeal, type DealAmount } from "../v2/mav";
import { userDeals, type UserDeal } from "../v2/userDeals";
import { readRegistryAgent, readRegistryAgents, type RegistryAgent } from "../v2/registry";
import { v2Token } from "../v2/chains";

export interface ZenlandV2RegistryConfig {
  /** Chain the registry lives on (1 = Ethereum in production) */
  chainId: number;
  address: Address;
  /** Defaults to the rpcUrl of the configured chain with this chainId */
  rpcUrl?: string;
}

export interface ZenlandV2Domain {
  /**
   * An escrow (v1 or v2) by address; first configured chain that has it, or only `chainId`. Pass `chainId` when you
   * know it: the same creator and salt give the same escrow address on every chain.
   */
  escrow(address: string, chainId?: number): Promise<EscrowRow | null>;
  /** A seller offer the chain has seen (published, approved, revoked or accepted) */
  offer(offerHash: string, chainId?: number): Promise<OfferRow | null>;
  /**
   * Published offers (listed or not) that would create this escrow, oldest first, on the first configured chain that
   * has any (or only `chainId`): what a short link `/d/<escrow>` opens before it is paid. Not filtered for
   * revoked, expired or taken; check those before Pay. [] when none.
   */
  offersAt(escrow: string, chainId?: number): Promise<(ListedOffer & { chainId: number })[]>;
  /**
   * Open-market offers a buyer can take now, all chains (or one). `now` in unix seconds, default the clock.
   * `viewer` (the signed-in address) also sees listings reserved for it.
   */
  marketOffers(options?: { chainId?: number; now?: bigint; viewer?: string }): Promise<ListedOffer[]>;
  /** Open-market buyer orders still waiting for a seller */
  marketOrders(options?: { chainId?: number }): Promise<EscrowRow[]>;
  /** Sellers currently applying to an order (withdrawn applications left out) */
  applications(escrow: string, chainId?: number): Promise<ApplicationRow[]>;
  /** Registered agents on the Ethereum AgentRegistryV2 (incl. those waiting to withdraw: `eligible` false) */
  agents(): Promise<RegistryAgent[]>;
  /** One agent's registry record; null = not registered (or no registry configured) */
  agent(address: string): Promise<RegistryAgent | null>;
  /** Every v1 and v2 escrow this wallet is buyer, seller, agent or a current applicant of, all chains, newest first */
  userDeals(address: string): Promise<UserDeal[]>;
  /** Every escrow naming this agent on every configured chain */
  agentDeals(address: string): Promise<AgentOpenDeal[]>;
  /** The agent's AgentRegistryV2 events, newest first (registry chain only) */
  agentHistory(address: string): Promise<AgentHistoryRow[]>;
  /** Whether the agent's stake covers this deal (the MAV rule), with the agent's open deals on every configured chain */
  agentCoverage(args: { agent: string; deal: DealAmount }): Promise<AgentCoverage>;
}

export interface ZenlandV2DomainConfig {
  registry: ZenlandV2RegistryConfig | null;
  /** Decimals of a token on a chain; default: the v2 chain config */
  tokenDecimals?: (chainId: number, token: string) => number | undefined;
  /** How long the registry's agent list is cached (ms) */
  cacheMs: number;
}

const clone = <T>(value: T): T => structuredClone(value);

export function createRpcV2Domain(syncers: ChainSync[], config: ZenlandV2DomainConfig): ZenlandV2Domain {
  const decimalsOf = config.tokenDecimals ?? ((chainId: number, token: string) => v2Token(chainId, token)?.decimals);
  const registry = config.registry;
  const registryClient: PublicClient | null = registry
    ? createPublicClient({ transport: http(registry.rpcUrl) })
    : null;
  let agentsCache: { at: number; value: Promise<RegistryAgent[]> } | null = null;

  async function states(chainId?: number): Promise<ChainState[]> {
    const selected = chainId === undefined ? syncers : syncers.filter((s) => s.chainId === chainId);
    return loadStates(selected);
  }

  async function findIn<T>(chainId: number | undefined, pick: (state: ChainState) => T | undefined): Promise<T | null> {
    for (const state of await states(chainId)) {
      const found = pick(state);
      if (found) return clone(found);
    }
    return null;
  }

  async function agents(): Promise<RegistryAgent[]> {
    if (!registry || !registryClient) return [];
    if (!agentsCache || Date.now() - agentsCache.at >= config.cacheMs) {
      const value = readRegistryAgents(registryClient, registry.address);
      agentsCache = { at: Date.now(), value };
      value.catch(() => {
        if (agentsCache?.value === value) agentsCache = null; // don't cache a failure
      });
    }
    return (await agentsCache.value).map(clone);
  }

  async function agent(address: string): Promise<RegistryAgent | null> {
    if (!registry || !registryClient) return null;
    return readRegistryAgent(registryClient, registry.address, address as Address);
  }

  async function deals(address: string): Promise<AgentOpenDeal[]> {
    return agentDeals(await states(), address, decimalsOf);
  }

  return {
    escrow: (address, chainId) => findIn(chainId, (s) => s.escrows.get(address.toLowerCase())),
    offer: (offerHash, chainId) => findIn(chainId, (s) => s.offers.get(offerHash.toLowerCase())),
    async offersAt(escrow, chainId) {
      const selected = chainId === undefined ? syncers : syncers.filter((s) => s.chainId === chainId);
      const all = await loadStates(selected);
      for (let i = 0; i < selected.length; i++) {
        const found = publishedOffersAt(all[i], selected[i].factory, escrow);
        if (found.length) return found.map((o) => clone({ ...o, chainId: selected[i].chainId }));
      }
      return [];
    },
    async marketOffers(options) {
      const now = options?.now ?? BigInt(Math.floor(Date.now() / 1000));
      return (await states(options?.chainId)).flatMap((s) => listMarketOffers(s, now, options?.viewer)).map(clone);
    },
    async marketOrders(options) {
      return (await states(options?.chainId)).flatMap((s) => listMarketOrders(s)).map(clone);
    },
    async applications(escrow, chainId) {
      return (await states(chainId)).flatMap((s) => orderApplicants(s, escrow)).map(clone);
    },
    agents,
    agent,
    agentDeals: deals,
    async userDeals(address) {
      return userDeals(await states(), address).map(clone);
    },
    async agentHistory(address) {
      if (!registry) return [];
      const who = address.toLowerCase();
      const rows = (await states(registry.chainId)).flatMap((s) => s.agentHistory.filter((r) => r.agent === who));
      return rows.reverse().map(clone);
    },
    async agentCoverage({ agent: address, deal }) {
      const [record, openDeals] = await Promise.all([agent(address), deals(address)]);
      return agentCoverage({ agent: record, deal, openDeals });
    },
  };
}
