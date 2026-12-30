/**
 * Where the partner program's contracts live.
 *
 * Rules this file encodes:
 * - `PartnerCodes` exists once, on Base (Base Sepolia for the testnets), and every chain's deals name it in their
 *   suffix. Its address is CreateX CREATE2 of its bytecode with no constructor arguments, so it is the same on
 *   Base and Base Sepolia and known before anyone deploys it.
 * - `PartnerPayouts` is one per chain; its address follows its bytecode and its owner (the v2 factory's owner there).
 *   null = not deployed there (Polygon, until the v2 contracts are).
 * - Live on Ethereum, Arbitrum and Base since 2026-12-30 (Zenland-DAO/core `deploy/deployments/mainnet-v2/<chain>-partners.json`)
 *   and on the three testnets (`testnet-launch-3/`).
 * - The deploy blocks bound log reads (logs.ts): a public RPC refuses eth_getLogs from block 0.
 */

import type { Address } from "viem";

/** The registry a suffix names: the PartnerCodes contract and the chain it lives on. */
export interface PartnerRegistry {
  address: Address;
  chainId: number;
}

const PARTNER_CODES_ADDRESS: Address = "0x6F1C1e10B3F34EA6a889eE639304001C52750821";

/**
 * PartnerCodes on Base (mainnet chains' deals) and on Base Sepolia (testnet deals).
 */
export const PARTNER_CODES: { mainnet: PartnerRegistry; testnet: PartnerRegistry } = {
  mainnet: { address: PARTNER_CODES_ADDRESS, chainId: 8453 },
  testnet: { address: PARTNER_CODES_ADDRESS, chainId: 84532 },
};

const MAINNET_CHAIN_IDS = new Set([1, 42161, 8453, 137]);
const TESTNET_CHAIN_IDS = new Set([11155111, 421614, 84532]);

/** The registry deals on `chainId` carry in their suffix, or undefined for a chain Zenland isn't on. */
export function partnerRegistryFor(chainId: number): PartnerRegistry | undefined {
  if (MAINNET_CHAIN_IDS.has(chainId)) return PARTNER_CODES.mainnet;
  if (TESTNET_CHAIN_IDS.has(chainId)) return PARTNER_CODES.testnet;
  return undefined;
}

/** PartnerPayouts per chain id. Mainnet: owned by the DAO's timelock (Ethereum) and its alias (Arbitrum, Base). Testnets: owned by the test DAO (Sepolia) and its alias address (Arbitrum and Base Sepolia). */
export const PARTNER_PAYOUTS: Record<number, Address | null> = {
  1: "0xEaa32254a13AE01BB7AE133e07458DCCDf7D9d25",
  42161: "0x5c31737C36299F520874f0bcBb3006EB2CDD37DD",
  8453: "0x5c31737C36299F520874f0bcBb3006EB2CDD37DD",
  137: null,
  11155111: "0x9d34f61Db61d513f7246A665b2EE0b75e302c243",
  421614: "0x4a28a6eE1689c09D6CEAE600fF6e2fe5f7Eb00C3",
  84532: "0x4a28a6eE1689c09D6CEAE600fF6e2fe5f7Eb00C3",
};

/** The block each deployed partner contract was created in, per chain id and address (lower case). */
export const PARTNER_DEPLOY_BLOCKS: Record<number, Record<string, bigint>> = {
  1: { "0xeaa32254a13ae01bb7ae133e07458dccdf7d9d25": 26_742_821n },
  42161: { "0x5c31737c36299f520874f0bcbb3006eb2cdd37dd": 538_036_229n },
  8453: {
    "0x6f1c1e10b3f34ea6a889ee639304001c52750821": 77_198_589n,
    "0x5c31737c36299f520874f0bcbb3006eb2cdd37dd": 77_198_612n,
  },
  11155111: { "0x9d34f61db61d513f7246a665b2ee0b75e302c243": 12_422_111n },
  421614: { "0x4a28a6ee1689c09d6ceae600ff6e2fe5f7eb00c3": 341_487_243n },
  84532: {
    "0x6f1c1e10b3f34ea6a889ee639304001c52750821": 77_194_609n,
    "0x4a28a6ee1689c09d6ceae600ff6e2fe5f7eb00c3": 77_194_616n,
  },
};

/** The block `address` was deployed in on `chainId`, or undefined when not known. */
export function partnerDeployBlock(chainId: number, address: Address): bigint | undefined {
  return PARTNER_DEPLOY_BLOCKS[chainId]?.[address.toLowerCase()];
}

/**
 * The partner's share of the protocol fee in basis points. Only a default for estimates: each monthly cycle's input
 * carries the share that cycle pays, and the DAO votes on it.
 */
export const PARTNER_SHARE_BPS = 5000;

/** EntryPoints whose `handleOps` the decoder reads (decode.ts): v0.7 (NYKNYC's Kernel 3.3) and v0.8. */
export const PARTNER_ENTRY_POINTS: readonly Address[] = [
  "0x0000000071727De22E5E9d8BAf0edAc6f37da032",
  "0x4337084D9E255Ff0702461CF8895CE9E3b5Ff108",
];
