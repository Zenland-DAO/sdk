/**
 * A partner's deals and earnings as far as the chain already shows them (core/docs/partners-spec.md §9, §4): the
 * partner page's estimate until the monthly cycle counts them. The monthly script (P5) is what pays; it applies the
 * same rules plus the DAO's drops, the program start the DAO voted and the $20 minimum.
 *
 * 1. `partnerDealFacts(state)`: every v2 deal of a synced chain (src/rpc/store.ts) with its creation transaction and
 *    the protocol fee that reached the treasury (offers: at creation; orders: `FeesPaid` when the seller commits).
 * 2. `findPartnerDeals(client, …)`: fetches the creation transactions of deals made after the code was registered and
 *    keeps those whose paying call carries the code (decode.ts). Results never change once mined: pass a `cache`.
 * 3. `summarizePartner(…)`: per deal its share or the reason it doesn't count, and totals per chain and token.
 *
 * Rules in `summarizePartner` (each tested against a hand-counted fixture), checked in this order:
 * - registered-after-deal: the deal's block time must be strictly after the code's registration time;
 * - own-deal: neither buyer nor seller may be the code's owner or any payout address it ever had;
 * - before-program: created before `programStart` (when given; the DAO's approval, PW1);
 * - token-not-listed: only the chain's whitelisted tokens (USDC, USDT);
 * - no-fee: an order refunded before the seller committed, or a zero fee; fee-not-paid-yet: an order still waiting.
 * Share = floor(fee × shareBps / 10000), per deal, in token units.
 */

import { getAddress, isAddressEqual, type Address, type Client, type Hex } from "viem";
import { getTransaction, getTransactionReceipt } from "viem/actions";
import type { ChainState } from "../rpc/store";
import { v2Token } from "../v2/chains";
import { V2_TESTNET_CHAINS } from "../v2/testnets";
import { ROLE_OFFER, ROLE_ORDER } from "../v2/offer";
import { partnerCodeOfDeal, type PartnerCodeResult, type PartnerVia } from "./decode";
import { PARTNER_SHARE_BPS, type PartnerRegistry } from "./deployments";
import { partnerCycleOfFee, type PartnerCycle } from "./cycles";

/** One v2 deal as the partner rules see it. */
export interface PartnerDealFacts {
  chainId: number;
  escrow: Address;
  /** The creation transaction (the one that emitted `EscrowCreatedV2`). */
  txHash: Hex;
  /** Block time of the creation transaction. */
  createdAt: bigint;
  role: "OFFER" | "ORDER";
  buyer: Address;
  /** The seller now (an open order's assigned seller once `SellerAssigned`; zero while nobody is assigned). */
  seller: Address;
  finalSalt: Hex;
  token: Address;
  amount: bigint;
  /** The protocol fee that reached the treasury; null = not yet (an order waiting for its seller). */
  fee: bigint | null;
  /** Block time the fee reached the treasury; null with `fee` null or 0. */
  feeAt: bigint | null;
  /** The protocol fee an order still holds (0 once paid or refunded, and for offers). */
  heldFee: bigint;
}

const WAITING_STATES = new Set(["PENDING", "OPEN"]);

/** Step 1: the v2 deals of one synced chain, oldest first. */
export function partnerDealFacts(state: ChainState): PartnerDealFacts[] {
  const created = new Map<string, { txHash: string }>();
  const feesPaid = new Map<string, { fee: bigint; at: bigint }>();
  for (const log of state.logs) {
    if (!log.escrowAddress) continue;
    if (log.eventName === "EscrowCreatedV2") created.set(log.escrowAddress, { txHash: log.txHash });
    if (log.eventName === "FeesPaid") {
      const data = JSON.parse(log.eventData) as { protocolFee: string };
      feesPaid.set(log.escrowAddress, { fee: BigInt(data.protocolFee), at: log.timestamp });
    }
  }
  const out: PartnerDealFacts[] = [];
  for (const row of state.escrows.values()) {
    if (row.role !== "OFFER" && row.role !== "ORDER") continue;
    const c = created.get(row.id);
    if (!c || !row.finalSalt) continue;
    let fee: bigint | null;
    let feeAt: bigint | null;
    if (row.role === "OFFER") {
      fee = row.creationFee;
      feeAt = row.creationFee > 0n ? row.createdAt : null;
    } else {
      const paid = feesPaid.get(row.id);
      if (paid) [fee, feeAt] = [paid.fee, paid.fee > 0n ? paid.at : null];
      else [fee, feeAt] = WAITING_STATES.has(row.state) ? [null, null] : [0n, null];
    }
    out.push({
      chainId: row.chainId,
      escrow: getAddress(row.id),
      txHash: c.txHash as Hex,
      createdAt: row.createdAt,
      role: row.role,
      buyer: getAddress(row.buyer),
      seller: getAddress(row.seller),
      finalSalt: row.finalSalt as Hex,
      token: getAddress(row.token),
      amount: row.amount,
      fee,
      feeAt,
      heldFee: row.role === "ORDER" ? row.heldProtocolFee : 0n,
    });
  }
  return out.sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0));
}

export interface PartnerDeal extends PartnerDealFacts {
  via: PartnerVia;
}

/**
 * Step 2 on one chain (`client` is that chain's): the deals among `deals` whose creation transaction carries `code`.
 * Only deals created after `registeredAt` are fetched. `cache` (key `${chainId}:${escrow}` lower case) keeps every
 * decoded result, whichever code it found, so a page can persist it and never fetch a transaction twice.
 */
export async function findPartnerDeals(
  client: Client,
  args: {
    deals: readonly PartnerDealFacts[];
    code: string;
    registeredAt: bigint;
    factory: Address;
    registry: PartnerRegistry;
    cache?: Map<string, PartnerCodeResult>;
    /** Transactions fetched at once (default 4). */
    concurrency?: number;
  },
): Promise<PartnerDeal[]> {
  const cache = args.cache ?? new Map<string, PartnerCodeResult>();
  const key = (d: PartnerDealFacts) => `${d.chainId}:${d.escrow.toLowerCase()}`;
  const todo = args.deals.filter((d) => d.createdAt > args.registeredAt && !cache.has(key(d)));
  const byTx = new Map<string, PartnerDealFacts[]>();
  for (const d of todo) byTx.set(d.txHash.toLowerCase(), [...(byTx.get(d.txHash.toLowerCase()) ?? []), d]);
  const hashes = [...byTx.keys()];
  const worker = async () => {
    for (let h = hashes.shift(); h !== undefined; h = hashes.shift()) {
      const hash = h as Hex;
      const [tx, receipt] = await Promise.all([getTransaction(client, { hash }), getTransactionReceipt(client, { hash })]);
      for (const d of byTx.get(h)!) {
        const role = d.role === "OFFER" ? ROLE_OFFER : ROLE_ORDER;
        cache.set(
          key(d),
          partnerCodeOfDeal({
            tx: { from: tx.from, to: tx.to, input: tx.input },
            logs: receipt.logs,
            deal: { escrow: d.escrow, buyer: d.buyer, role, finalSalt: d.finalSalt },
            factory: args.factory,
            registry: args.registry,
          }),
        );
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, args.concurrency ?? 4) }, worker));
  const found: PartnerDeal[] = [];
  for (const d of args.deals) {
    const r = d.createdAt > args.registeredAt ? cache.get(key(d)) : undefined;
    if (r?.kind === "code" && r.code === args.code) found.push({ ...d, via: r.via });
  }
  return found;
}

export type PartnerDealReason =
  | "registered-after-deal"
  | "own-deal"
  | "before-program"
  | "token-not-listed"
  | "no-fee"
  | "fee-not-paid-yet";

export interface PartnerDealLine extends PartnerDealFacts {
  /** The partner's share of the fee; 0 when the deal doesn't count (yet). */
  share: bigint;
  /** null = counts. */
  reason: PartnerDealReason | null;
  /** The monthly cycle that will count it (after the 30-day hold); null when it doesn't count. */
  cycle: PartnerCycle | null;
}

export interface PartnerTotals {
  chainId: number;
  token: Address;
  /** Deals that count or may still count (orders waiting for their seller). */
  deals: number;
  volume: bigint;
  /** Fees of the deals that count. */
  fees: bigint;
  /** The partner's share of those fees. */
  share: bigint;
  /** The share of orders still waiting for their seller (counts once they commit; nothing if refunded). */
  waitingShare: bigint;
}

/** Whether `token` is one of `chainId`'s whitelisted tokens (mainnet: chains.ts; testnets: testnets.ts). */
export function isPartnerTokenListed(chainId: number, token: Address): boolean {
  if (v2Token(chainId, token)) return true;
  return Object.values(V2_TESTNET_CHAINS).some(
    (c) => c.chainId === chainId && c.tokens.some((t) => isAddressEqual(t.address, token)),
  );
}

/** Step 3: per deal its share or reason, and totals per chain and token (in first-seen order). */
export function summarizePartner(args: {
  /** The deals carrying the code (from `findPartnerDeals`, any chains). */
  deals: readonly PartnerDealFacts[];
  /** `PartnerCodes.registeredAt(code)`. */
  registeredAt: bigint;
  /** The code's owner and every payout address it ever had (`partnerPayoutHistory`). */
  accounts: readonly Address[];
  shareBps?: number;
  /** Unix seconds; deals created before don't count. Omit before the DAO has approved the program. */
  programStart?: bigint;
  isTokenListed?: (chainId: number, token: Address) => boolean;
}): { lines: PartnerDealLine[]; totals: PartnerTotals[] } {
  const bps = BigInt(args.shareBps ?? PARTNER_SHARE_BPS);
  const listed = args.isTokenListed ?? isPartnerTokenListed;
  const own = (a: Address) => args.accounts.some((x) => isAddressEqual(x, a));
  const shareOf = (fee: bigint) => (fee * bps) / 10_000n;

  const lines = args.deals.map((d): PartnerDealLine => {
    let reason: PartnerDealReason | null = null;
    if (d.createdAt <= args.registeredAt) reason = "registered-after-deal";
    else if (own(d.buyer) || own(d.seller)) reason = "own-deal";
    else if (args.programStart !== undefined && d.createdAt < args.programStart) reason = "before-program";
    else if (!listed(d.chainId, d.token)) reason = "token-not-listed";
    else if (d.fee === null) reason = "fee-not-paid-yet";
    else if (d.fee === 0n || d.feeAt === null) reason = "no-fee";
    const counts = reason === null;
    return { ...d, share: counts ? shareOf(d.fee!) : 0n, reason, cycle: counts ? partnerCycleOfFee(d.feeAt!) : null };
  });

  const totals = new Map<string, PartnerTotals>();
  for (const l of lines) {
    if (l.reason !== null && l.reason !== "fee-not-paid-yet") continue;
    const k = `${l.chainId}:${l.token.toLowerCase()}`;
    const t = totals.get(k) ?? { chainId: l.chainId, token: l.token, deals: 0, volume: 0n, fees: 0n, share: 0n, waitingShare: 0n };
    t.deals += 1;
    t.volume += l.amount;
    if (l.reason === null) {
      t.fees += l.fee!;
      t.share += l.share;
    } else t.waitingShare += shareOf(l.heldFee);
    totals.set(k, t);
  }
  return { lines, totals: [...totals.values()] };
}
