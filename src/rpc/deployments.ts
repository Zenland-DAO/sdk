/**
 * Known Zenland protocol deployments per chain.
 *
 * Ethereum (Z19): before launch only the v1 factory (`V1_FACTORY`). Once `V2_CHAINS.ethereum` has the fresh v2
 * factory and its first block, the entry follows the v2 factory and also replays the v1 factory (`escrowFactoryV1`),
 * scanning from the v1 proxy's block, so old deals stay readable next to new ones.
 */

import { V1_AGENT_REGISTRY, V1_FACTORY, V2_CHAINS, type V2Chain } from "../v2/chains";

export interface ZenlandDeployment {
  /** The factory new deals are made on (v2), or the only factory (v1 Ethereum before launch, the testnet v1 copy) */
  escrowFactory: string;
  /**
   * A v1 factory whose deals this chain also replays (Ethereum since Z19: the old proxy keeps v1's deals, the fresh
   * one makes v2's). Only its v1 events are read. Must be deployed after `startBlock`. null/absent = none.
   */
  escrowFactoryV1?: string | null;
  /**
   * Registry whose events this chain's sync replays (v1 AgentRegistry on Ethereum and Sepolia). null on the v2-only
   * chains: escrow v2 calls no registry, and agents are read from Ethereum (Z11, src/v2/registry.ts).
   */
  agentRegistry: string | null;
  /**
   * AgentRegistryV2 whose events go into `agentHistory` (Ethereum, Z11). Normally left out: the client sets it on the
   * registry's chain from its `agentRegistry` config. Must be deployed after `startBlock`.
   */
  agentRegistryV2?: string | null;
  /** First block to scan for events (the earliest factory's deployment block) */
  startBlock: bigint;
}

/**
 * The table for a set of v2 chains (`V2_CHAINS`; the fill-in test passes a filled-in copy). Ethereum follows the v1
 * factory alone until its v2 factory has an address and a first block, then both; the other chains join once theirs do.
 */
export function buildDeployments(chains: Record<string, V2Chain>): Record<number, ZenlandDeployment> {
  const v1Only: ZenlandDeployment = {
    escrowFactory: V1_FACTORY.address.toLowerCase(),
    agentRegistry: V1_AGENT_REGISTRY.toLowerCase(),
    startBlock: V1_FACTORY.startBlock,
  };
  const ethereum = Object.values(chains).find((c) => c.chainId === V1_FACTORY.chainId);
  const table: Record<number, ZenlandDeployment> = {
    // Ethereum mainnet
    1:
      ethereum?.factory && ethereum.factoryStartBlock !== null
        ? { ...v1Only, escrowFactory: ethereum.factory.toLowerCase(), escrowFactoryV1: v1Only.escrowFactory }
        : v1Only,
    // Sepolia (the step-8 test stack; new.zen.land passes its own deployments)
    11155111: {
      escrowFactory: "0x9f5b706288ce48ae26a161664cd6b15b9c9ebc5e",
      agentRegistry: "0x50cdb07a74a1898308eb2331940dd6b9263cce56",
      startBlock: 10231793n,
    },
  };
  // Arbitrum, Base, Polygon: added once their factory exists (V2_CHAINS[...].factoryStartBlock set at launch).
  for (const chain of Object.values(chains)) {
    if (table[chain.chainId] || !chain.factory || chain.factoryStartBlock === null) continue;
    table[chain.chainId] = {
      escrowFactory: chain.factory.toLowerCase(),
      agentRegistry: null,
      startBlock: chain.factoryStartBlock,
    };
  }
  return table;
}

export const ZENLAND_DEPLOYMENTS: Record<number, ZenlandDeployment> = buildDeployments(V2_CHAINS);
