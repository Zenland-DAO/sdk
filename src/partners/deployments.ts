/**
 * Where the partner program's contracts live (core/docs/partners-spec.md §2, §8; core deploy/partners).
 *
 * Rules this file encodes:
 * - `PartnerCodes` exists once, on Base (Base Sepolia for the testnets), and every chain's deals name it in their
 *   suffix (PS2). Its address is CreateX CREATE2 of its bytecode with no constructor arguments, so it is the same on
 *   Base and Base Sepolia and known before anyone deploys it.
 * - `PartnerPayouts` is one per chain; its address follows its bytecode and its owner (the v2 factory's owner there),
 *   so mainnet's is unknown until the new Zenland DAO exists (Z19). null = not known yet.
 * - Both addresses follow the production build of core `partners` byte for byte (metadata included): any edit to the
 *   contracts (the audit pass, P9) moves them. They are printed by core's `deploy/partners` plan; copy them here then.
 *   Values below: PartnerCodes from core `partners` after the audit fixes (P9b), PartnerPayouts @ d4df19e (unchanged
 *   since), production build. Deployed on the 3 testnets 2026-12-27 (P10, core deploy/deployments/*-partners.json);
 *   mainnet in P11.
 * - The deploy blocks bound log reads (logs.ts): a public RPC refuses eth_getLogs from block 0.
 */

import type { Address } from "viem";

/** The registry a suffix names: the PartnerCodes contract and the chain it lives on (spec §3.1). */
export interface PartnerRegistry {
  address: Address;
  chainId: number;
}

const PARTNER_CODES_ADDRESS: Address = "0x6F1C1e10B3F34EA6a889eE639304001C52750821";

/**
 * NOT LIVE on any mainnet: nothing is deployed at the mainnet address yet, and it may still change.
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

/** PartnerPayouts per chain id. Testnets: owned by test DAO 3 (Sepolia) and its alias (Arbitrum/Base Sepolia). */
export const PARTNER_PAYOUTS: Record<number, Address | null> = {
  1: null,
  42161: null,
  8453: null,
  137: null,
  11155111: "0x9d34f61Db61d513f7246A665b2EE0b75e302c243",
  421614: "0x4a28a6eE1689c09D6CEAE600fF6e2fe5f7Eb00C3",
  84532: "0x4a28a6eE1689c09D6CEAE600fF6e2fe5f7Eb00C3",
};

/** The block each deployed partner contract was created in, per chain id and address (lower case). */
export const PARTNER_DEPLOY_BLOCKS: Record<number, Record<string, bigint>> = {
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
 * NOT LIVE, may still change. The partner's share of the protocol fee in basis points when the program starts. Only a default for
 * estimates: each monthly cycle's input carries the share the DAO voted, and that is what pays.
 */
export const PARTNER_SHARE_BPS = 5000;

/** EntryPoints whose `handleOps` the decoder reads (spec §3.2 step 3b): v0.7 (NYKNYC's Kernel 3.3) and v0.8. */
export const PARTNER_ENTRY_POINTS: readonly Address[] = [
  "0x0000000071727De22E5E9d8BAf0edAc6f37da032",
  "0x4337084D9E255Ff0702461CF8895CE9E3b5Ff108",
];
