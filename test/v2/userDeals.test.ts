/** "My deals" (src/v2/userDeals.ts): which escrows a wallet sees, with which roles, on every chain. */
import { describe, expect, it } from "vitest";
import { createChainState, type ChainState, type EscrowRow } from "../../src/rpc/store";
import { userDeals } from "../../src/v2/userDeals";

const ZERO = "0x0000000000000000000000000000000000000000";
const ME = "0x00000000000000000000000000000000000000aa";
const OTHER = "0x00000000000000000000000000000000000000bb";
const THIRD = "0x00000000000000000000000000000000000000cc";

function row(id: string, chainId: number, over: Partial<EscrowRow>): EscrowRow {
  return {
    id,
    chainId,
    buyer: OTHER,
    seller: THIRD,
    agent: null,
    token: "0x0000000000000000000000000000000000000001",
    amount: 100n,
    creationFee: 0n,
    buyerProtectionTime: 86_400n,
    termsHash: "0x",
    version: 2,
    state: "ACTIVE",
    createdAt: 1n,
    fundedAt: 1n,
    sellerAcceptDeadline: 0n,
    sellerAcceptedAt: null,
    sellerDeclinedAt: null,
    cancelledExpiredAt: null,
    fulfilledAt: null,
    resolvedAt: null,
    agentInvitedAt: null,
    splitProposer: null,
    proposedBuyerBps: null,
    proposedSellerBps: null,
    buyerApprovedSplit: null,
    sellerApprovedSplit: null,
    buyerReceived: null,
    sellerReceived: null,
    agentFeeReceived: null,
    role: "OFFER",
    title: null,
    openMarket: false,
    finalSalt: null,
    agentAssignmentFee: null,
    agentDisputeFeeBps: null,
    heldProtocolFee: 0n,
    heldAssignmentFee: 0n,
    offerHash: null,
    ...over,
  } as EscrowRow;
}

function chain(chainId: number, rows: EscrowRow[], applications: { escrow: string; seller: string; withdrawn?: boolean }[] = []): ChainState {
  const s = createChainState(chainId);
  for (const r of rows) s.escrows.set(r.id, r);
  for (const a of applications) {
    s.applications.set(`${a.escrow}-${a.seller}`, {
      id: `${a.escrow}-${a.seller}`,
      escrow: a.escrow,
      seller: a.seller,
      note: "",
      appliedAt: 1n,
      withdrawnAt: a.withdrawn ? 2n : null,
    });
  }
  return s;
}

describe("userDeals", () => {
  it("finds the wallet as buyer, seller or agent on every chain, v1 and v2", () => {
    const states = [
      chain(1, [row("0x01", 1, { buyer: ME, version: 1, role: "V1" }), row("0x02", 1, {})]),
      chain(8453, [row("0x03", 8453, { seller: ME, createdAt: 5n }), row("0x04", 8453, { agent: ME, createdAt: 3n })]),
    ];
    const got = userDeals(states, ME.toUpperCase().replace("0X", "0x"));
    expect(got.map((d) => [d.escrow.id, d.roles])).toEqual([
      ["0x03", ["seller"]],
      ["0x04", ["agent"]],
      ["0x01", ["buyer"]],
    ]);
  });

  it("the same address on two chains is two deals", () => {
    const states = [chain(1, [row("0x05", 1, { buyer: ME })]), chain(137, [row("0x05", 137, { buyer: ME })])];
    expect(userDeals(states, ME).map((d) => d.escrow.chainId)).toEqual([1, 137]);
  });

  it("an applicant sees an order only while it is OPEN and the application stands", () => {
    const order = (id: string, over: Partial<EscrowRow> = {}) =>
      row(id, 42161, { role: "ORDER", state: "OPEN", seller: ZERO, ...over });
    const states = [
      chain(
        42161,
        [
          order("0x10"), // applied
          order("0x11"), // applied, then withdrew
          order("0x12", { state: "ACTIVE", seller: THIRD }), // buyer picked someone else
          order("0x13", { state: "REFUNDED" }), // buyer cancelled
          order("0x14", { state: "ACTIVE", seller: ME }), // buyer picked me
          order("0x15"), // never applied
        ],
        [
          { escrow: "0x10", seller: ME },
          { escrow: "0x11", seller: ME, withdrawn: true },
          { escrow: "0x12", seller: ME },
          { escrow: "0x13", seller: ME },
          { escrow: "0x14", seller: ME },
          { escrow: "0x15", seller: OTHER },
        ],
      ),
    ];
    const got = Object.fromEntries(userDeals(states, ME).map((d) => [d.escrow.id, d.roles]));
    expect(got).toEqual({ "0x10": ["applicant"], "0x14": ["seller"] });
  });

  it("one wallet in two roles gets both; an agent cleared by timeout is no longer listed as agent", () => {
    const states = [
      chain(1, [row("0x20", 1, { buyer: ME, agent: ME }), row("0x21", 1, { agent: null, state: "DISPUTED" })]),
    ];
    expect(userDeals(states, ME).map((d) => [d.escrow.id, d.roles])).toEqual([["0x20", ["buyer", "agent"]]]);
  });
});
