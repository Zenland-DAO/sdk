/**
 * The testnet deployment: Zenland v2 on Sepolia, Arbitrum Sepolia and Base Sepolia, owned by a test DAO. The
 * production site never reads this file.
 *
 * Rules this file encodes (same as chains.ts, with the testnet contracts):
 * - The factory proxy has ONE address on the three testnets (`V2_TESTNET_FACTORY`).
 * - Sepolia plays Ethereum. Unlike Ethereum it has one factory for both versions: a copy of mainnet's v1 proxy that the
 *   test DAO upgraded to v2 by a vote. `escrowV2` is the implementation that vote registered.
 * - The agent registry lives on Sepolia only; every testnet's deals read it there. null until the deploy fills it.
 * - Tokens: Circle's test USDC (faucet.circle.com) on each chain, nothing else.
 *
 * Filled by `node scripts/fill-deployments.ts ../core/deploy/deployments --testnet` from the deployment records in
 * Zenland-DAO/core.
 */

import type { Address } from "viem";
import type { V2Chain } from "./chains";

export const V2_TESTNET_FACTORY: Address = "0x582353Da1C83857618D582aa499aB0c8032C87Fb";

export type V2TestnetChainName = "sepolia" | "arbitrumSepolia" | "baseSepolia";

export interface V2TestnetChain extends Omit<V2Chain, "name" | "factory"> {
  name: V2TestnetChainName;
  /** The testnet factory is deployed on every chain here, so it is never null. */
  factory: Address;
}

const DAY = 86_400n;

export const V2_TESTNET_CHAINS: Record<V2TestnetChainName, V2TestnetChain> = {
  sepolia: {
    name: "sepolia",
    chainId: 11155111,
    label: "Sepolia",
    factory: V2_TESTNET_FACTORY,
    factoryStartBlock: 12361980n, // the v1 copy's proxy block, from Zenland-DAO/core deploy/deployments/testnet-launch-3/sepolia-v1.json
    escrowV2: "0xE9dB49695864b80D2e1Ebbf1D189F5b544bCC16f", // from Zenland-DAO/core deploy/deployments/testnet-launch-3/sepolia-v2.json
    sellerAcceptTime: 3600n, // 1 hour, as on Ethereum
    tokens: [{ symbol: "USDC", address: "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238", decimals: 6 }],
    hasV1: true,
    explorer: "https://sepolia.etherscan.io",
  },
  arbitrumSepolia: {
    name: "arbitrumSepolia",
    chainId: 421614,
    label: "Arbitrum Sepolia",
    factory: V2_TESTNET_FACTORY,
    factoryStartBlock: 338692570n, // the factory proxy's deployment block, from Zenland-DAO/core deploy/deployments/testnet-launch-3/arbitrumSepolia-v2.json
    escrowV2: "0xE9dB49695864b80D2e1Ebbf1D189F5b544bCC16f", // from Zenland-DAO/core deploy/deployments/testnet-launch-3/arbitrumSepolia-v2.json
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
    factoryStartBlock: 73325577n, // the factory proxy's deployment block, from Zenland-DAO/core deploy/deployments/testnet-launch-3/baseSepolia-v2.json
    escrowV2: "0xE9dB49695864b80D2e1Ebbf1D189F5b544bCC16f", // from Zenland-DAO/core deploy/deployments/testnet-launch-3/baseSepolia-v2.json
    sellerAcceptTime: 7n * DAY,
    tokens: [{ symbol: "USDC", address: "0x036CbD53842c5426634e7929541eC2318f3dCF7e", decimals: 6 }],
    hasV1: false,
    explorer: "https://sepolia.basescan.org",
  },
};

/** The agent registry every testnet reads: on Sepolia. null = not deployed yet. */
export const V2_TESTNET_AGENT_REGISTRY: { chainId: 11155111; address: Address | null; startBlock: bigint | null } = {
  chainId: 11155111,
  address: "0x3C99aEC3641ba7640D4629f85e00194f6E042013", // from Zenland-DAO/core deploy/deployments/testnet-launch-3/sepolia-v2.json
  startBlock: 12361995n, // the registry's deployment block, from Zenland-DAO/core deploy/deployments/testnet-launch-3/sepolia-v2.json
};

/** The v1 registry on Sepolia, which v1 agents move from to the v2 one; owned by the test DAO. */
export const V1_TESTNET_AGENT_REGISTRY: Address = "0x590dE0ECf071A4AED6541D29de83cb49Abfe3D4f"; // from Zenland-DAO/core deploy/deployments/testnet-launch-3/sepolia-v1.json

/**
 * The test Zenland DAO on Sepolia, which owns the testnet contracts: its test token, governor and timelock. Votes are
 * quick there: 60 s voting delay, 300 s vote, 60 s timelock.
 */
export const V2_TESTNET_DAO = {
  token: "0xA1E47910fa48073d69AC54C65CAE5968A38fEC22",
  governor: "0x18C82c0a96B381bbFd6d3AE15A6e184B457cB536",
  timelock: "0x80501335B8A58000C7fBd077eFA67ff057E6D0b1",
} as const satisfies Record<string, Address>;
