/**
 * Reads of PartnerCodes on Base (core/docs/partners-spec.md §2, §9): the landing's live "free / taken" check, a
 * code's owner and payout address, an owner's code, and a code's payout history (every `PayoutSet`, which the
 * own-deal rule needs: spec §4.2).
 */

import { keccak256, toHex, type Address, type Client } from "viem";
import { readContract } from "viem/actions";
import { getPartnerLogs } from "./logs";
import { partnerCodesAbi } from "./abis";
import { isPartnerCodeFormat } from "./suffix";

/** `PartnerCodes.check` (enum Status { Free, Taken, Reserved, Invalid }). */
export type PartnerCodeStatus = "free" | "taken" | "reserved" | "invalid";
const STATUS: readonly PartnerCodeStatus[] = ["free", "taken", "reserved", "invalid"];

export interface PartnerCodeInfo {
  code: string;
  owner: Address;
  /** Where claims go on every chain (spec §1.2). */
  payout: Address;
  /** Block time of the registration on Base: a deal counts only if created strictly later (spec §4.2). */
  registeredAt: bigint;
}

export interface PayoutChange {
  payout: Address;
  blockNumber: bigint;
  logIndex: number;
  txHash: `0x${string}`;
}

/** keccak256 of the code's bytes: the indexed `codeHash` of both events. */
export function partnerCodeHash(code: string): `0x${string}` {
  return keccak256(toHex(code));
}

/**
 * What `register(code)` would say. The format is checked first without the chain (the same rule as the contract),
 * so a visitor typing sees "letters, digits and dashes" at once; otherwise the contract answers.
 */
export async function checkPartnerCode(client: Client, codes: Address, code: string): Promise<PartnerCodeStatus> {
  if (!isPartnerCodeFormat(code)) return "invalid";
  const status = await readContract(client, { address: codes, abi: partnerCodesAbi, functionName: "check", args: [code] });
  const s = STATUS[status];
  if (!s) throw new Error(`PartnerCodes.check returned ${status}`);
  return s;
}

/** The code's record, or null when it isn't registered (or isn't a well-formed code). */
export async function readPartnerCode(client: Client, codes: Address, code: string): Promise<PartnerCodeInfo | null> {
  if (!isPartnerCodeFormat(code)) return null;
  const base = { address: codes, abi: partnerCodesAbi, args: [code] } as const;
  const [owner, payout, registeredAt] = await Promise.all([
    readContract(client, { ...base, functionName: "ownerOf" }),
    readContract(client, { ...base, functionName: "payoutOf" }),
    readContract(client, { ...base, functionName: "registeredAt" }),
  ]);
  if (/^0x0{40}$/i.test(owner)) return null;
  return { code, owner, payout, registeredAt: BigInt(registeredAt) };
}

/** The code `owner` registered, or null (an address has at most one code, for good). */
export async function partnerCodeOf(client: Client, codes: Address, owner: Address): Promise<string | null> {
  const code = await readContract(client, { address: codes, abi: partnerCodesAbi, functionName: "codeOf", args: [owner] });
  return code === "" ? null : code;
}

/**
 * Every payout address the code had, oldest first (the first is its owner, set by `register`). `fromBlock` should be
 * PartnerCodes' deployment block (the default when deployments.ts knows it); read in ranges a public RPC accepts.
 */
export async function partnerPayoutHistory(
  client: Client,
  codes: Address,
  code: string,
  range: { fromBlock?: bigint; toBlock?: bigint } = {},
): Promise<PayoutChange[]> {
  type PayoutSetLog = { args: { payout: Address }; blockNumber: bigint; logIndex: number; transactionHash: `0x${string}` };
  const logs = await getPartnerLogs<PayoutSetLog>(
    client,
    {
      address: codes,
      event: partnerCodesAbi.find((x) => x.type === "event" && x.name === "PayoutSet") as Extract<
        (typeof partnerCodesAbi)[number],
        { type: "event"; name: "PayoutSet" }
      >,
      args: { codeHash: partnerCodeHash(code) },
      strict: true,
    },
    range,
  );
  return logs
    .map((l) => ({ payout: l.args.payout, blockNumber: l.blockNumber, logIndex: l.logIndex, txHash: l.transactionHash }))
    .sort((a, b) => (a.blockNumber === b.blockNumber ? a.logIndex - b.logIndex : a.blockNumber < b.blockNumber ? -1 : 1));
}
