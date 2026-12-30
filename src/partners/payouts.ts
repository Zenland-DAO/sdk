/**
 * Reads of a chain's PartnerPayouts (core/docs/partners-spec.md §6, §9): the latest root and the URL of its tree
 * (from `RootSet`, so zen.land needs no backend), what an account has claimed, and the numbers the partner page
 * shows per token: owed = latest cumulative − claimed; claimable = owed when the contract holds enough (a claim
 * takes everything owed or reverts, spec §6.1 rule 2).
 */

import { erc20Abi, type Address, type Client, type Hex } from "viem";
import { readContract } from "viem/actions";
import { getPartnerLogs } from "./logs";
import { partnerPayoutsAbi } from "./abis";
import { loadPayoutTree, payoutLeafOf, type PayoutTree, type PayoutTreeDump } from "./tree";

type PayoutsEvent<N extends string> = Extract<(typeof partnerPayoutsAbi)[number], { type: "event"; name: N }>;
const event = <N extends string>(name: N) =>
  partnerPayoutsAbi.find((x) => x.type === "event" && x.name === name) as PayoutsEvent<N>;

export interface PayoutsRoot {
  /** e.g. 202704; 0 before the first root. */
  cycle: bigint;
  root: Hex;
  /** The tree file's URL from the `RootSet` of `cycle`, or null before the first root. */
  treeUri: string | null;
}

/** The current root and where its tree is published. `fromBlock` defaults to the contract's deployment block. */
export async function readPayoutsRoot(client: Client, payouts: Address, range: { fromBlock?: bigint } = {}): Promise<PayoutsRoot> {
  const [cycle, root] = await Promise.all([
    readContract(client, { address: payouts, abi: partnerPayoutsAbi, functionName: "currentCycle" }),
    readContract(client, { address: payouts, abi: partnerPayoutsAbi, functionName: "root" }),
  ]);
  if (cycle === 0n) return { cycle, root, treeUri: null };
  type RootSetLog = { args: { root: Hex; treeUri: string } };
  const logs = await getPartnerLogs<RootSetLog>(
    client,
    { address: payouts, event: event("RootSet"), args: { cycle }, strict: true },
    { fromBlock: range.fromBlock },
  );
  const last = logs.at(-1);
  // A cycle number is set once (each root must be newer), so its RootSet carries this very root.
  return { cycle, root, treeUri: last && last.args.root.toLowerCase() === root.toLowerCase() ? last.args.treeUri : null };
}

/**
 * The latest tree, fetched from the URL in `RootSet` and checked against the chain (tree.ts). null before the first
 * root. `fetchJson` defaults to `fetch`; give another for tests or a cache.
 */
export async function fetchPayoutTree(
  client: Client,
  payouts: Address,
  chainId: number,
  opts: { fromBlock?: bigint; fetchJson?: (url: string) => Promise<unknown> } = {},
): Promise<PayoutTree | null> {
  const r = await readPayoutsRoot(client, payouts, opts);
  if (r.cycle === 0n) return null;
  if (r.treeUri === null) throw new Error(`PartnerPayouts ${payouts}: no RootSet found for cycle ${r.cycle}`);
  const fetchJson =
    opts.fetchJson ??
    (async (url: string) => {
      const res = await fetch(url);
      if (!res.ok) throw new Error(`payout tree ${url}: HTTP ${res.status}`);
      return res.json();
    });
  return loadPayoutTree((await fetchJson(r.treeUri)) as PayoutTreeDump, { chainId, payouts, root: r.root });
}

export interface PayoutBalance {
  chainId: number;
  account: Address;
  token: Address;
  /** In the latest tree (0 when the account isn't in it). */
  cumulative: bigint;
  claimed: bigint;
  /** cumulative − claimed. */
  owed: bigint;
  /** owed when the contract's token balance covers it, else 0 (the funding hasn't landed yet). */
  claimable: bigint;
  /** What `claim` needs, when something is claimable. */
  proof: Hex[] | null;
}

/** The partner page's payout numbers for one account and token on one chain. `tree` from `fetchPayoutTree`. */
export async function readPayoutBalance(
  client: Client,
  args: { payouts: Address; chainId: number; account: Address; token: Address; tree: PayoutTree | null },
): Promise<PayoutBalance> {
  const { payouts, chainId, account, token, tree } = args;
  const [claimed, balance] = await Promise.all([
    readContract(client, { address: payouts, abi: partnerPayoutsAbi, functionName: "claimed", args: [account, token] }),
    readContract(client, { address: token, abi: erc20Abi, functionName: "balanceOf", args: [payouts] }),
  ]);
  return payoutBalance({ chainId, account, token, claimed, balance, leaf: tree ? payoutLeafOf(tree, account, token) : undefined });
}

/** The pure part of `readPayoutBalance`. */
export function payoutBalance(args: {
  chainId: number;
  account: Address;
  token: Address;
  claimed: bigint;
  balance: bigint;
  leaf: { cumulative: bigint; proof: Hex[] } | undefined;
}): PayoutBalance {
  const cumulative = args.leaf?.cumulative ?? 0n;
  const owed = cumulative > args.claimed ? cumulative - args.claimed : 0n;
  const claimable = owed > 0n && args.balance >= owed ? owed : 0n;
  return {
    chainId: args.chainId,
    account: args.account,
    token: args.token,
    cumulative,
    claimed: args.claimed,
    owed,
    claimable,
    proof: claimable > 0n ? args.leaf!.proof : null,
  };
}

export interface PartnerClaim {
  account: Address;
  token: Address;
  amount: bigint;
  cumulativeAmount: bigint;
  cycle: bigint;
  blockNumber: bigint;
  txHash: Hex;
}

/** Every claim paid to `account` (anyone may send it; the money always goes to the account). */
export async function partnerClaims(
  client: Client,
  payouts: Address,
  account: Address,
  range: { fromBlock?: bigint; toBlock?: bigint } = {},
): Promise<PartnerClaim[]> {
  type ClaimedLog = {
    args: { account: Address; token: Address; amount: bigint; cumulativeAmount: bigint; cycle: bigint };
    blockNumber: bigint;
    transactionHash: Hex;
  };
  const logs = await getPartnerLogs<ClaimedLog>(client, { address: payouts, event: event("Claimed"), args: { account }, strict: true }, range);
  return logs.map((l) => ({
    account: l.args.account,
    token: l.args.token,
    amount: l.args.amount,
    cumulativeAmount: l.args.cumulativeAmount,
    cycle: l.args.cycle,
    blockNumber: l.blockNumber,
    txHash: l.transactionHash,
  }));
}
