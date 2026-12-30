/**
 * What the open market lists and which published signature it keeps (src/v2/market.ts, src/rpc/store.ts;
 * core/docs/v2-spec.md §3.6, D17). Pure state replay, no chain.
 */
import { describe, expect, it } from "vitest";
import { padHex, zeroAddress, type Address, type Hex } from "viem";
import { applyEvent, createChainState, MAX_OFFER_SIGNATURES, type ChainEvent, type ChainState, type OfferData } from "../../src/rpc/store";
import { checkOfferTerms, checkOrderTerms, finalSalt, MAX_SIGNATURE_BYTES, predictOfferEscrow, ROLE_OFFER, type Offer } from "../../src/v2/offer";
import { listMarketOffers, orderApplicants, publishedOffersAt } from "../../src/v2/market";
import { SIG_DEPLOYERS } from "../../src/v2/chains";

const FACTORY = "0x00000000000000000000000000000000000000fa";
const SELLER = "0x00000000000000000000000000000000000000a1";
const BUYER = "0x00000000000000000000000000000000000000b1";
const AGENT = "0x00000000000000000000000000000000000000d1";
const TOKEN = "0x00000000000000000000000000000000000000c1";
const HELPER = SIG_DEPLOYERS[0];
const NOW = 1_800_000_000n;

let logIndex = 0;
function ev(eventName: string, args: Record<string, unknown>, contractType = "FACTORY", address = FACTORY): ChainEvent {
  return {
    contractType,
    eventName,
    args,
    address,
    txHash: padHex(`0x${(++logIndex).toString(16)}`, { size: 32 }),
    blockNumber: BigInt(logIndex),
    logIndex,
    timestamp: NOW,
  } as ChainEvent;
}

function offer(over: Partial<OfferData> = {}): OfferData {
  return {
    seller: SELLER,
    buyer: zeroAddress,
    token: TOKEN,
    amount: 1_000_000_000n,
    agent: zeroAddress,
    agentAssignmentFeeBps: 0n,
    agentDisputeFeeBps: 0n,
    buyerProtectionTime: 3n * 86_400n,
    termsHash: padHex("0x01", { size: 32 }),
    title: "Logo and brand kit",
    salt: padHex("0x5a17", { size: 32 }),
    validUntil: NOW + 7n * 86_400n,
    version: 2n,
    openMarket: true,
    ...over,
  };
}

const hash = (n: number) => padHex(`0x${n.toString(16)}`, { size: 32 });
const bytes = (n: number, fill = "ab") => `0x${fill.repeat(n)}` as Hex;

function publish(state: ChainState, offerHash: Hex, o: OfferData, signature: Hex) {
  applyEvent(state, ev("OfferPublished", { offerHash, seller: o.seller, token: o.token, offer: o, signature }), new Map());
}

function accept(state: ChainState, offerHash: Hex, o: OfferData, escrow: string) {
  applyEvent(state, ev("OfferAccepted", { offerHash, escrow, buyer: BUYER }), new Map());
  applyEvent(
    state,
    ev("EscrowCreatedV2", {
      escrow,
      buyer: BUYER,
      seller: o.seller,
      terms: {
        role: ROLE_OFFER,
        finalSalt: finalSalt(ROLE_OFFER, o.salt as Hex, o.seller as Address),
        version: o.version,
        initialState: 1, // ACTIVE
        agent: o.agent,
        token: o.token,
        amount: o.amount,
        protocolFee: 10_000_000n,
        agentAssignmentFee: 0n,
        agentDisputeFeeBps: o.agentDisputeFeeBps,
        buyerProtectionTime: o.buyerProtectionTime,
        termsHash: o.termsHash,
        sellerAcceptDeadline: 0n,
        openMarket: o.openMarket,
        title: o.title,
      },
    }),
    new Map(),
  );
}

describe("published signatures (§3.6, D17, audit AU9-N5)", () => {
  const sigs = (state: ChainState) => state.offers.get(hash(1))!.signatures;

  it("keeps the shortest first, so a stranger's longer copy published first doesn't make every Pay dearer", () => {
    const state = createChainState(8453);
    publish(state, hash(1), offer(), bytes(2_000)); // stranger's front-run: the seller's signature in a padded envelope
    publish(state, hash(1), offer(), bytes(65, "cd")); // the seller's own publish, a block later
    expect(sigs(state)).toEqual([bytes(65, "cd"), bytes(2_000)]);
    const [listed] = listMarketOffers(state, NOW);
    expect(listed.signature).toBe(bytes(65, "cd"));
    expect(listed.signatures).toEqual([bytes(65, "cd"), bytes(2_000)]);
  });

  it("keeps up to 3 distinct ones: a shorter one pushes out the longest, a longer one is dropped", () => {
    const state = createChainState(8453);
    publish(state, hash(1), offer(), bytes(3_000));
    publish(state, hash(1), offer(), bytes(2_000));
    publish(state, hash(1), offer(), bytes(2_000)); // same again: no second copy
    publish(state, hash(1), offer(), bytes(1_000));
    expect(sigs(state)).toEqual([bytes(1_000), bytes(2_000), bytes(3_000)]);
    publish(state, hash(1), offer(), bytes(4_000));
    expect(sigs(state)).toEqual([bytes(1_000), bytes(2_000), bytes(3_000)]);
    publish(state, hash(1), offer(), bytes(65));
    expect(sigs(state)).toEqual([bytes(65), bytes(1_000), bytes(2_000)]);
    expect(MAX_OFFER_SIGNATURES).toBe(3);
  });

  it("AU9-N5: a stranger's 64-byte form doesn't push out the seller's 65-byte signature", () => {
    // An EIP-7702 seller whose delegate takes the compact form through ERC-1271: if the seller later changes
    // delegate, only the 65-byte signature still pays, so it must still be there.
    const state = createChainState(8453);
    publish(state, hash(1), offer(), bytes(65, "cd"));
    publish(state, hash(1), offer(), bytes(64, "ef"));
    expect(sigs(state)).toEqual([bytes(64, "ef"), bytes(65, "cd")]);
  });

  it("stores hex lower-case, so the same signature in another case isn't a second candidate", () => {
    const state = createChainState(8453);
    publish(state, hash(1), offer(), bytes(65, "cd"));
    publish(state, hash(1), offer(), bytes(65, "CD"));
    expect(sigs(state)).toEqual([bytes(65, "cd")]);
  });

  it("never stores a signature above the cap (factories before D17 emitted any length)", () => {
    const state = createChainState(8453);
    publish(state, hash(1), offer(), bytes(MAX_SIGNATURE_BYTES + 1));
    expect(sigs(state)).toEqual([]);
    expect(listMarketOffers(state, NOW)).toHaveLength(0);
    publish(state, hash(1), offer(), bytes(MAX_SIGNATURE_BYTES));
    expect(sigs(state)).toEqual([bytes(MAX_SIGNATURE_BYTES)]);
    expect(listMarketOffers(state, NOW)).toHaveLength(1);
  });

  it("an approved offer's empty signature comes first (Pay needs none)", () => {
    const state = createChainState(8453);
    publish(state, hash(1), offer(), bytes(65));
    publish(state, hash(1), offer(), "0x");
    expect(sigs(state)).toEqual(["0x", bytes(65)]);
    expect(listMarketOffers(state, NOW)[0].signature).toBe("0x");
  });
});

describe("listings nobody can take are not listed (§3.6, D17)", () => {
  it("another offer with the same seller and salt was paid: same escrow (D4), so this one is taken too", () => {
    const state = createChainState(8453);
    const cheap = offer({ amount: 1_000_000_000n });
    const dear = offer({ amount: 2_000_000_000n });
    publish(state, hash(1), cheap, "0x01");
    publish(state, hash(2), dear, "0x02");
    expect(listMarketOffers(state, NOW)).toHaveLength(2);
    accept(state, hash(2), dear, "0x00000000000000000000000000000000000000e1");
    expect(listMarketOffers(state, NOW)).toEqual([]);
  });

  it("D22: a private offer saved on-chain is never listed, not even to its own buyer", () => {
    const state = createChainState(1);
    const priv = offer({ openMarket: false, buyer: BUYER });
    publish(state, hash(1), priv, bytes(65));
    expect(listMarketOffers(state, NOW)).toEqual([]);
    expect(listMarketOffers(state, NOW, BUYER)).toEqual([]);
    publish(state, hash(2), offer({ openMarket: false }), bytes(65, "cd"));
    expect(listMarketOffers(state, NOW)).toEqual([]);
    publish(state, hash(3), offer({ salt: padHex("0x99", { size: 32 }) }), bytes(65, "ef"));
    expect(listMarketOffers(state, NOW).map((r) => r.id)).toEqual([hash(3)]);
  });

  it("a listing reserved for one buyer shows only to that buyer", () => {
    const state = createChainState(8453);
    publish(state, hash(1), offer({ buyer: BUYER }), "0x01");
    expect(listMarketOffers(state, NOW)).toHaveLength(0);
    expect(listMarketOffers(state, NOW, AGENT)).toHaveLength(0);
    expect(listMarketOffers(state, NOW, BUYER.toUpperCase().replace("0X", "0x"))).toHaveLength(1);
  });

  it("the seller as agent, or the ERC-6492 helper as agent or seller", () => {
    const state = createChainState(8453);
    publish(state, hash(1), offer({ agent: SELLER, agentDisputeFeeBps: 500n }), "0x01");
    publish(state, hash(2), offer({ agent: HELPER, agentDisputeFeeBps: 500n }), "0x01");
    publish(state, hash(3), offer({ seller: HELPER }), "0x01");
    publish(state, hash(4), offer({ agent: AGENT, agentDisputeFeeBps: 500n }), "0x01");
    expect(listMarketOffers(state, NOW).map((r) => r.id)).toEqual([hash(4)]);
  });

  it("the helper is never shown as an applicant to an open order", () => {
    const state = createChainState(8453);
    const escrow = "0x00000000000000000000000000000000000000e2";
    for (const seller of [SELLER, HELPER]) {
      applyEvent(state, ev("SellerApplied", { seller, note: "" }, "ESCROW", escrow), new Map());
    }
    expect(orderApplicants(state, escrow).map((a) => a.seller)).toEqual([SELLER]);
  });
});

describe("the helper is never a party in the SDK's term checks (D17)", () => {
  const base: Offer = { ...(offer() as unknown as Offer), seller: SELLER as Address };

  it("offers: as seller, agent or taker", () => {
    expect(checkOfferTerms({ ...base, seller: HELPER }, { now: NOW })).toContain("PARTY_IS_HELPER");
    expect(checkOfferTerms({ ...base, agent: HELPER, agentDisputeFeeBps: 100n }, { now: NOW })).toContain("PARTY_IS_HELPER");
    expect(checkOfferTerms(base, { now: NOW, taker: HELPER })).toContain("PARTY_IS_HELPER");
    expect(checkOfferTerms(base, { now: NOW, taker: BUYER as Address })).toEqual([]);
  });

  it("orders: as seller or agent", () => {
    const order = {
      salt: hash(9),
      seller: zeroAddress,
      token: TOKEN as Address,
      amount: 1_000_000n,
      agent: HELPER,
      agentAssignmentFeeBps: 0n,
      agentDisputeFeeBps: 100n,
      buyerProtectionTime: 86_400n,
      termsHash: hash(1),
      title: "Order",
      version: 2n,
      expectedEscrow: zeroAddress,
      openMarket: true,
    };
    expect(checkOrderTerms(order, BUYER as Address)).toContain("PARTY_IS_HELPER");
    expect(checkOrderTerms({ ...order, agent: AGENT as Address }, BUYER as Address)).toEqual([]);
  });
});

describe("publishedOffersAt (short links /d/<escrow>, Z20 b)", () => {
  const IMPL = "0x00000000000000000000000000000000000000e2";
  const escrowOf = (o: OfferData) => predictOfferEscrow(o as unknown as Offer, FACTORY, IMPL);

  it("finds a published offer by the escrow it would create, listed or private, oldest first", () => {
    const state = createChainState(1);
    state.escrowV2Implementation = IMPL;
    const listed = offer();
    const priv = offer({ openMarket: false, salt: padHex("0x77", { size: 32 }) });
    publish(state, hash(1), listed, bytes(65));
    publish(state, hash(2), priv, bytes(65, "cd"));
    expect(publishedOffersAt(state, FACTORY, escrowOf(listed)).map((r) => r.id)).toEqual([hash(1)]);
    const found = publishedOffersAt(state, FACTORY, escrowOf(priv).toUpperCase().replace("0X", "0x"));
    expect(found.map((r) => r.id)).toEqual([hash(2)]);
    expect(found[0].signature).toBe(bytes(65, "cd"));
    // Same seller and salt, other terms = same escrow (D4): both come back, the earlier one first.
    publish(state, hash(3), { ...listed, amount: 5n }, bytes(65, "ef"));
    expect(publishedOffersAt(state, FACTORY, escrowOf(listed)).map((r) => r.id)).toEqual([hash(1), hash(3)]);
  });

  it("finds nothing for another address, another factory, or before the implementation is known", () => {
    const state = createChainState(1);
    const o = offer();
    publish(state, hash(1), o, bytes(65));
    expect(publishedOffersAt(state, FACTORY, escrowOf(o))).toEqual([]);
    state.escrowV2Implementation = IMPL;
    expect(publishedOffersAt(state, FACTORY, SELLER)).toEqual([]);
    expect(publishedOffersAt(state, "0x00000000000000000000000000000000000000fb", escrowOf(o))).toEqual([]);
  });
});
