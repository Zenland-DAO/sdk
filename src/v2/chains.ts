/**
 * Zenland v2 chains and their deployments.
 *
 * Rules this file encodes:
 * - The v2 factory proxy has ONE address on every chain (`V2_FACTORY`): one deploy key creates it at the same nonce
 *   everywhere. It is a NEW proxy on Ethereum too, never the v1 proxy upgraded. The address is the same on a chain that
 *   isn't deployed yet: only `factoryStartBlock` says whether a chain is live.
 * - Ethereum therefore has two factories: v1 (`V1_FACTORY`, old deals, read as before) and the v2 one. The RPC sync
 *   reads both there (src/rpc/deployments.ts); new deals are only ever made on the v2 one.
 * - Escrow v2 has ONE implementation address on every chain (deployed with CreateX). On a chain that isn't live
 *   `escrowV2` is null: take it from the factory (`escrowImplementations(2)`) or from config.
 * - The agent registry lives on Ethereum only; every chain's deals use that one.
 * - Only Ethereum has v1 escrows (version 1, on `V1_FACTORY`). Every v2 factory starts at version 2.
 * - Tokens are USD stablecoins with 6 decimals. The agent coverage rule (mav.ts) counts 1 token unit as 1 USD unit.
 *
 * `null` = not known or not deployed yet. `node scripts/fill-deployments.ts` fills them in from the deployment records
 * in Zenland-DAO/core.
 */

import type { Address } from "viem";

/** The v2 factory proxy, at one address on all 4 chains. */
export const V2_FACTORY: Address | null = "0xF6b204a9C178e1B1f4F8CA474c4942b657AEFc3F"; // from Zenland-DAO/core deploy/deployments/mainnet-v2/ethereum-v2.json

/**
 * Ethereum's v1 factory proxy, owned by the first Zenland DAO. It is never upgraded: it keeps the deals made before
 * v2, and the sync reads it next to the v2 factory. Never a target for new deals.
 */
export const V1_FACTORY: { chainId: 1; address: Address; startBlock: bigint } = {
  chainId: 1,
  address: "0xBA2C6322Fd59E2703A28D82Db572950297600129",
  startBlock: 24525702n, // the v1 proxy's deployment block
};

/**
 * The ERC-6492 helper (`EscrowFactoryV2.SIG_DEPLOYER`): anyone can make any call from it, so it is never a party
 * to a deal. The factory refuses it as seller, agent or buyer; the SDK also hides it as an order applicant and
 * refuses it in the agent picker. Same address on every mainnet chain; the testnets have it at other addresses, because
 * the address follows from the deploy key.
 */
export const V2_SIG_DEPLOYER: Address | null = "0x888866b5877353898EBdbb1b29F2260Fa2D3101f"; // from Zenland-DAO/core deploy/deployments/mainnet-v2/ethereum-v2.json

/**
 * Every ERC-6492 helper the SDK treats as a non-party: mainnet's (`V2_SIG_DEPLOYER`) and the ones of the
 * current and earlier testnet deployments, each made with its own deploy key.
 */
export const SIG_DEPLOYERS: readonly Address[] = [
  ...(V2_SIG_DEPLOYER ? [V2_SIG_DEPLOYER] : []),
  "0x92f4c1708B018529b3095ACf31f042B84fBbd61B", // a retired deploy key's address (nothing deployed there)
  "0x1b08e4Aba959fc9534ad29ab34f565aaa77F5748", // Sepolia, Arbitrum Sepolia, Base Sepolia (an earlier testnet deployment)
  "0xC9381765e6eF44DD79a42380eFA2a9C6A95B3AB5", // Sepolia, Arbitrum Sepolia, Base Sepolia (an earlier testnet deployment)
  "0x1BE19A33002bcB17A356778076C061522a822636", // Sepolia, Arbitrum Sepolia, Base Sepolia (an earlier testnet deployment)
  "0x74323c7A748C6C7622F5F5674fAedbC149D45972", // Sepolia, Arbitrum Sepolia, Base Sepolia (the current testnet deployment, testnets.ts)
];

/** Whether `address` is a known ERC-6492 helper, which can never be a deal's party. */
export function isSigDeployer(address: string): boolean {
  const a = address.toLowerCase();
  return SIG_DEPLOYERS.some((d) => d.toLowerCase() === a);
}

/** Escrow implementation version that is escrow v2 on every chain. */
export const V2_VERSION = 2n;

export type V2ChainName = "ethereum" | "arbitrum" | "base" | "polygon";

export interface V2Token {
  symbol: string;
  address: Address;
  decimals: number;
}

export interface V2Chain {
  name: V2ChainName;
  chainId: number;
  label: string;
  /** The v2 factory proxy (`V2_FACTORY`). Set on every chain; see `factoryStartBlock` for whether it is live. */
  factory: Address | null;
  /** First block to scan for v2 factory events (the proxy's block). null = factory not deployed on this chain yet. */
  factoryStartBlock: bigint | null;
  /** Escrow v2 implementation (same on every chain). null = not deployed on this chain yet. */
  escrowV2: Address | null;
  /** Seconds a named seller has to accept an order: 1 hour on Ethereum, 7 days elsewhere. */
  sellerAcceptTime: bigint;
  /** Tokens whitelisted in this chain's FeeManager. */
  tokens: V2Token[];
  /** Whether v1 escrows exist here (Ethereum only, on `V1_FACTORY`). */
  hasV1: boolean;
  explorer: string;
}

const DAY = 86_400n;

export const V2_CHAINS: Record<V2ChainName, V2Chain> = {
  ethereum: {
    name: "ethereum",
    chainId: 1,
    label: "Ethereum",
    factory: V2_FACTORY,
    factoryStartBlock: 26741941n, // the factory proxy's deployment block, from Zenland-DAO/core deploy/deployments/mainnet-v2/ethereum-v2.json
    escrowV2: "0xC7FaD69aD3902d987144aE32922C5d78708D07a9", // from Zenland-DAO/core deploy/deployments/mainnet-v2/ethereum-v2.json
    sellerAcceptTime: 3600n, // 1 hour, as the DAO voted (proposal ZIP-002)
    tokens: [
      { symbol: "USDC", address: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48", decimals: 6 },
      { symbol: "USDT", address: "0xdAC17F958D2ee523a2206206994597C13D831ec7", decimals: 6 },
    ],
    hasV1: true,
    explorer: "https://etherscan.io",
  },
  arbitrum: {
    name: "arbitrum",
    chainId: 42161,
    label: "Arbitrum",
    factory: V2_FACTORY,
    factoryStartBlock: 537997982n, // the factory proxy's deployment block, from Zenland-DAO/core deploy/deployments/mainnet-v2/arbitrum-v2.json
    escrowV2: "0xC7FaD69aD3902d987144aE32922C5d78708D07a9", // from Zenland-DAO/core deploy/deployments/mainnet-v2/arbitrum-v2.json
    sellerAcceptTime: 7n * DAY,
    tokens: [
      { symbol: "USDC", address: "0xaf88d065e77c8cC2239327C5EDb3A432268e5831", decimals: 6 },
      { symbol: "USD₮0", address: "0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9", decimals: 6 },
    ],
    hasV1: false,
    explorer: "https://arbiscan.io",
  },
  base: {
    name: "base",
    chainId: 8453,
    label: "Base",
    factory: V2_FACTORY,
    factoryStartBlock: 77146162n, // the factory proxy's deployment block, from Zenland-DAO/core deploy/deployments/mainnet-v2/base-v2.json
    escrowV2: "0xC7FaD69aD3902d987144aE32922C5d78708D07a9", // from Zenland-DAO/core deploy/deployments/mainnet-v2/base-v2.json
    sellerAcceptTime: 7n * DAY,
    tokens: [{ symbol: "USDC", address: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", decimals: 6 }],
    hasV1: false,
    explorer: "https://basescan.org",
  },
  polygon: {
    name: "polygon",
    chainId: 137,
    label: "Polygon",
    factory: V2_FACTORY,
    factoryStartBlock: null,
    escrowV2: null,
    sellerAcceptTime: 7n * DAY,
    tokens: [
      { symbol: "USDC", address: "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359", decimals: 6 }, // native USDC only
      { symbol: "USDT0", address: "0xc2132D05D31c914a87C6611C10748AEb04B58e8F", decimals: 6 },
    ],
    hasV1: false,
    explorer: "https://polygonscan.com",
  },
};

/** The agent registry every chain's deals use: on Ethereum. */
export const V2_AGENT_REGISTRY: { chainId: 1; address: Address | null; startBlock: bigint | null } = {
  chainId: 1,
  address: "0xF771dea07993d55AEAcD9bB9889a1F6C680F6b70", // from Zenland-DAO/core deploy/deployments/mainnet-v2/ethereum-v2.json
  startBlock: 26741936n, // the registry's deployment block, from Zenland-DAO/core deploy/deployments/mainnet-v2/ethereum-v2.json
};

/** The v1 registry on Ethereum, still used by v1 escrows (on `V1_FACTORY`) until they close. */
export const V1_AGENT_REGISTRY: Address = "0x3406c744958b182D6EdD2615Ff9E53f0fbC60802";

export function v2ChainById(chainId: number): V2Chain | undefined {
  return Object.values(V2_CHAINS).find((c) => c.chainId === chainId);
}

/** The token entry for an address on a chain, or undefined if it isn't whitelisted there (case-insensitive). */
export function v2Token(chainId: number, token: string): V2Token | undefined {
  return v2ChainById(chainId)?.tokens.find((t) => t.address.toLowerCase() === token.toLowerCase());
}
