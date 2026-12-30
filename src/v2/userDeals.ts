/**
 * "My deals" (zen.land): every escrow, v1 or v2, a wallet takes part in, over the replayed chain state.
 *
 * - A party = buyer, seller or agent of the row as the store keeps it (an agent cleared by timeout is no longer one).
 * - An applicant = a seller whose application to a still-OPEN order isn't withdrawn. Once the buyer picks someone
 *   else, or cancels, the order leaves the applicant's list; the picked seller sees it as its seller.
 * - Newest first (createdAt, then chain and address so the order is stable).
 */

import type { ChainState, EscrowRow } from "../rpc/store";

export type DealRole = "buyer" | "seller" | "agent" | "applicant";

export interface UserDeal {
  escrow: EscrowRow;
  /** Usually one; several when the same wallet is e.g. buyer and agent */
  roles: DealRole[];
}

export function userDeals(states: ChainState[], address: string): UserDeal[] {
  const me = address.toLowerCase();
  const out: UserDeal[] = [];
  for (const state of states) {
    const applied = new Set<string>();
    for (const a of state.applications.values()) {
      if (a.seller === me && a.withdrawnAt === null) applied.add(a.escrow);
    }
    for (const e of state.escrows.values()) {
      const roles: DealRole[] = [];
      if (e.buyer === me) roles.push("buyer");
      if (e.seller === me) roles.push("seller");
      if (e.agent === me) roles.push("agent");
      if (e.state === "OPEN" && applied.has(e.id) && !roles.includes("seller")) roles.push("applicant");
      if (roles.length > 0) out.push({ escrow: e, roles });
    }
  }
  return out.sort(
    (a, b) =>
      Number(b.escrow.createdAt - a.escrow.createdAt) ||
      a.escrow.chainId - b.escrow.chainId ||
      a.escrow.id.localeCompare(b.escrow.id),
  );
}
