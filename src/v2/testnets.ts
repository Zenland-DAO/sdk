/**
 * The testnet launch (v2-plan T2–T5, decision Z16): Zenland v2 on Sepolia, Arbitrum Sepolia and Base Sepolia, owned by
 * test Zenland DAO 3 (T1c/T2c, Z18), for new.zen.land. zen.land (production) never reads this file.
 *
 * Rules this file encodes (same as chains.ts, with the testnet launch's contracts, core/deploy/v2/config.ts TESTNET):
 * - The factory proxy has ONE address on the three testnets (`V2_TESTNET_FACTORY`): the testnet deploy key's nonce 33.
 * - Sepolia plays Ethereum: a copy of mainnet's v1 stack (same bytes, same settings) that the test DAO upgrades to v2
 *   by a vote (step T3). `escrowV2` is the implementation the vote registers; until the vote the factory runs v1 only
 *   (zen.land reads `escrowImplementations(2)` live before offering a chain).
 * - The agent registry lives on Sepolia only; every testnet's deals read it there. null until the deploy fills it.
 * - Tokens: Circle's test USDC (faucet.circle.com) on each chain, nothing else.
 *
 * Filled by `node scripts/fill-deployments.ts ../core/deploy/deployments --testnet` from core's records.
 */

import type { Address } from "viem";
import type { V2Chain } from "./chains";

export const V2_TESTNET_FACTORY: Address = "0x582353Da1C83857618D582aa499aB0c8032C87Fb";

export type V2TestnetChainName = "sepolia" | "arbitrumSepolia" | "baseSepolia";

export interface V2TestnetChain extends Omit<V2Chain, "name" | "factory"> {
  name: V2TestnetChainName;
  /** The testnet launch's factory is deployed: always known here. */
  factory: Address;
}

const DAY = 86_400n;

export const V2_TESTNET_CHAINS: Record<V2TestnetChainName, V2TestnetChain> = {
  sepolia: {
    name: "sepolia",
    chainId: 11155111,
    label: "Sepolia",
    factory: V2_TESTNET_FACTORY,
    factoryStartBlock: 12361980n, // the v1 copy's proxy block (core deploy/deployments/testnet-launch-3/sepolia-v1.json)
    escrowV2: "0xE9dB49695864b80D2e1Ebbf1D189F5b544bCC16f", // core deploy/deployments/testnet-launch-3/sepolia-v2.json
    sellerAcceptTime: 3600n, // as Ethereum (ZIP-002)
    tokens: [{ symbol: "USDC", address: "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238", decimals: 6 }],
    hasV1: true,
    explorer: "https://sepolia.etherscan.io",
  },
  arbitrumSepolia: {
    name: "arbitrumSepolia",
    chainId: 421614,
    label: "Arbitrum Sepolia",
    factory: V2_TESTNET_FACTORY,
    factoryStartBlock: 338692570n, // the proxy's block, core deploy/deployments/testnet-launch-3/arbitrumSepolia-v2.json
    escrowV2: "0xE9dB49695864b80D2e1Ebbf1D189F5b544bCC16f", // core deploy/deployments/testnet-launch-3/arbitrumSepolia-v2.json
    sellerAcceptTime: 7n * DAY,
    tokens: [{ symbol: "USDC", address: "0x75faf114eafb1BDbe2F0316DF893fd58CE46AA4d", decimals: 6 }],
    hasV1: false,
    explorer: "https://sepolia.arbiscan.io",
  },
  baseSepolia: {
    name: "baseSepolia",
    chainId: 84532,
    label: "Base Sepolia",
    factory: V2_TESTNET_FACTORY,
    factoryStartBlock: 73325577n, // the proxy's block, core deploy/deployments/testnet-launch-3/baseSepolia-v2.json
    escrowV2: "0xE9dB49695864b80D2e1Ebbf1D189F5b544bCC16f", // core deploy/deployments/testnet-launch-3/baseSepolia-v2.json
    sellerAcceptTime: 7n * DAY,
    tokens: [{ symbol: "USDC", address: "0x036CbD53842c5426634e7929541eC2318f3dCF7e", decimals: 6 }],
    hasV1: false,
    explorer: "https://sepolia.basescan.org",
  },
};

/** The agent registry every testnet reads: on Sepolia. null = not deployed yet. */
export const V2_TESTNET_AGENT_REGISTRY: { chainId: 11155111; address: Address | null; startBlock: bigint | null } = {
  chainId: 11155111,
  address: "0x3C99aEC3641ba7640D4629f85e00194f6E042013", // core deploy/deployments/testnet-launch-3/sepolia-v2.json
  startBlock: 12361995n, // the registry's block, core deploy/deployments/testnet-launch-3/sepolia-v2.json
};

/** The v1 registry of the Sepolia copy (for the agent-move page), owned by the test DAO. */
export const V1_TESTNET_AGENT_REGISTRY: Address = "0x590dE0ECf071A4AED6541D29de83cb49Abfe3D4f"; // core deploy/deployments/testnet-launch-3/sepolia-v1.json

/**
 * Test Zenland DAO 3 on Sepolia (step T1c, Z18: mainnet's settings with a 60 s voting delay, 300 s vote and 60 s
 * timelock; its voting share sits with a test key, Z17): test ZEN, governor, timelock. Test DAOs 1 and 2 and their stacks
 * (factories 0xE2cC…Aa00, 0xAeA4…820E) are no longer read.
 */
export const V2_TESTNET_DAO = {
  token: "0xA1E47910fa48073d69AC54C65CAE5968A38fEC22",
  governor: "0x18C82c0a96B381bbFd6d3AE15A6e184B457cB536",
  timelock: "0x80501335B8A58000C7fBd077eFA67ff057E6D0b1",
} as const satisfies Record<string, Address>;
