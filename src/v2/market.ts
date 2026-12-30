/**
 * Read-side v2 rules over the replayed chain state (src/rpc/store.ts), spec §7 "What the SDK must do".
 *
 * - Market offers: published (OfferPublished) with `openMarket`, not taken, not revoked, not expired, and takeable by
 *   anyone. The contract never unlists (§3.6); this is the only place that decides what counts as listed.
 *   - A published private offer (`openMarket` false, D22) is never listed: the seller saved it on-chain only for a
 *     short link (/d/<escrow>, `publishedOffersAt`). It is still public data, which the create page says.
 *   - Taken = any OFFER escrow at this offer's finalSalt(seller, salt): another offer with the same seller and salt
 *     makes the same escrow (D4), so after one is paid the others can never be (a "bait" listing otherwise stays).
 *   - Not listed: a fixed `buyer` (only that buyer could pay; shown to them alone via `viewer`), the seller as agent,
 *     and the ERC-6492 helper as seller or agent (acceptOffer refuses all of these, D17).
 * - Market orders: v2 orders with `openMarket` still OPEN (no seller assigned, not cancelled).
 * - Which agents may appear on the market (W6: registered and covering, mav.ts) and the hide list (Z5) are applied
 *   by the caller on top of these lists.
 */

import type { ApplicationRow, ChainState, EscrowRow, OfferData, OfferRow } from "../rpc/store";
import { isSigDeployer, v2Token } from "./chains";
import { finalSalt, predictOfferEscrow, ROLE_OFFER, type Offer } from "./offer";
import { isOpen, type AgentOpenDeal } from "./mav";

/** `signature` = the shortest candidate (`signatures[0]`); Pay should use `firstAuthorisedSignature(signatures)`. */
export type ListedOffer = OfferRow & { offer: OfferData; signature: string };

const ZERO = "0x0000000000000000000000000000000000000000";

/**
 * Open-market offers a buyer can take now (`now` in unix seconds). Oldest first.
 * @param viewer the signed-in address, if any: it also sees listings reserved for it (`buyer` = viewer)
 */
export function listMarketOffers(state: ChainState, now: bigint, viewer?: string): ListedOffer[] {
  const taken = new Set<string>();
  for (const e of state.escrows.values()) if (e.role === "OFFER" && e.finalSalt) taken.add(e.finalSalt);
  const me = viewer?.toLowerCase();

  const out: ListedOffer[] = [];
  for (const row of state.offers.values()) {
    const o = row.offer;
    if (!o || row.signatures.length === 0 || row.publishedAt === null) continue;
    if (!o.openMarket) continue; // D22: saved for a short link, not for the market
    if (row.acceptedAt !== null || row.revokedAt !== null) continue;
    if (now > o.validUntil) continue;
    if (taken.has(finalSalt(ROLE_OFFER, o.salt as `0x${string}`, o.seller as `0x${string}`).toLowerCase())) continue;
    const buyer = o.buyer.toLowerCase();
    if (buyer !== ZERO && buyer !== me) continue;
    const agent = o.agent.toLowerCase();
    if (agent !== ZERO && (agent === o.seller.toLowerCase() || isSigDeployer(agent))) continue;
    if (isSigDeployer(o.seller)) continue;
    out.push({ ...row, offer: o, signature: row.signatures[0] });
  }
  return out;
}

/**
 * Published offers (OfferPublished, listed or not) whose escrow would be `escrow`: what a short link
 * `/d/<escrow>` opens before anyone has paid (Z20 b). Oldest first. Usually one; more only when a seller signed two
 * offers with the same salt (D4: same escrow, so at most one can ever be paid). Nothing is filtered for being
 * revoked, expired or taken: the Pay page checks those live and says why. [] when the v2 implementation isn't known.
 * @param factory this chain's factory (the sync's `factory`)
 */
export function publishedOffersAt(state: ChainState, factory: string, escrow: string): ListedOffer[] {
  const implementation = state.escrowV2Implementation;
  if (!implementation) return [];
  const want = escrow.toLowerCase();
  const out: ListedOffer[] = [];
  for (const row of state.offers.values()) {
    const o = row.offer;
    if (!o || row.signatures.length === 0 || row.publishedAt === null) continue;
    const at = predictOfferEscrow(o as unknown as Offer, factory as `0x${string}`, implementation as `0x${string}`);
    if (at.toLowerCase() === want) out.push({ ...row, offer: o, signature: row.signatures[0] });
  }
  return out.sort((a, b) => (a.publishedAt! < b.publishedAt! ? -1 : a.publishedAt! > b.publishedAt! ? 1 : 0));
}

/** Open-market buyer orders still waiting for a seller. Oldest first. */
export function listMarketOrders(state: ChainState): EscrowRow[] {
  return [...state.escrows.values()].filter((e) => e.role === "ORDER" && e.openMarket && e.state === "OPEN");
}

/**
 * Sellers currently applying to an open order (withdrawn applications excluded). The ERC-6492 helper can apply
 * (escrow-side, D17), but anyone could act as it, so it is never offered to the buyer.
 */
export function orderApplicants(state: ChainState, escrow: string): ApplicationRow[] {
  const id = escrow.toLowerCase();
  return [...state.applications.values()].filter(
    (a) => a.escrow === id && a.withdrawnAt === null && !isSigDeployer(a.seller),
  );
}

/**
 * Every escrow naming `agent` on the given chains, in the shape the MAV rule takes (mav.ts filters states and
 * versions). Token decimals come from the v2 chain config; pass `decimalsOf` for other chains (e.g. Sepolia).
 * A deal the rule counts (open v2) with unknown decimals throws; one it doesn't count (v1, closed) is left out.
 */
export function agentDeals(
  states: ChainState[],
  agent: string,
  decimalsOf: (chainId: number, token: string) => number | undefined = (c, t) => v2Token(c, t)?.decimals,
): AgentOpenDeal[] {
  const id = agent.toLowerCase();
  const out: AgentOpenDeal[] = [];
  for (const state of states) {
    for (const e of state.escrows.values()) {
      if (e.agent !== id) continue;
      const decimals = decimalsOf(state.chainId, e.token);
      if (decimals === undefined) {
        // Unknown decimals must not silently under-count an agent's exposure.
        if (e.version >= 2 && isOpen(e.state)) {
          throw new Error(`agentDeals: unknown token ${e.token} on chain ${state.chainId}`);
        }
        continue;
      }
      out.push({ chainId: state.chainId, escrow: e.id, amount: e.amount, decimals, version: e.version, state: e.state });
    }
  }
  return out;
}
