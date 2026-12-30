/**
 * Market listings carry their terms text on-chain (core spec D21, owner's W25), on anvil with core's real v2
 * contracts and the SDK's real sync:
 * - publishOffer's text arrives as OfferTermsText; anyone may republish a signed offer with any text, so the store
 *   keeps only the first text that rebuilds termsHash (spec §7, audit A-27) and `offerListingText` re-checks it;
 *   the escrow v2 implementation it checks with comes from ImplementationRegistered or, when the sync starts later,
 *   from one `escrowImplementations(2)` read;
 * - every open-market order emits OrderTermsText (empty text too) with the salt and fee bps its terms document needs;
 *   `orderListingText` rebuilds the document from the escrow row and accepts only a matching text;
 * - a private order emits a text only when it has one (spec D24: normally locked); the texts survive a snapshot
 *   round trip.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { maxUint256, parseUnits, zeroAddress, type Address, type Hex } from "viem";
import { startAnvil, type Anvil } from "../anvil";
import { deployLocalStack, escrowFactoryV2Abi, type LocalStack } from "../v2/localStack";
import { hashOffer, offerTypedData, predictOfferEscrow, predictOrderEscrow, randomSalt, type Offer, type OfferContext, type OrderParams } from "../../src/v2/offer";
import {
  MAX_LISTING_TERMS_BYTES,
  offerListingText,
  orderListingText,
  termsHash,
} from "../../src/v2/terms";
import { createZenlandClient, STATE_VERSION } from "../../src";
import { decodeSnapshot } from "../../src/rpc/snapshot";

let anvil: Anvil;
let s: LocalStack;
let ctx: OfferContext;
let now: bigint;
let startBlock: bigint;

const TEXT = "## Deliverables\nLogo in SVG and PNG.\nThree rounds of changes.\n\nПравки — 3 раунда.";

beforeAll(async () => {
  anvil = await startAnvil();
  s = await deployLocalStack(anvil.url);
  ctx = { chainId: s.chainId, factory: s.factory };
  now = (await s.publicClient.getBlock()).timestamp;
  startBlock = await s.publicClient.getBlockNumber();
  await s.send("dao", s.usdc, s.abi("MockERC20"), "mint", [s.accounts.buyer.address, parseUnits("100000", 6)]);
  await s.send("buyer", s.usdc, s.abi("MockERC20"), "approve", [s.factory, maxUint256]);
}, 60_000);

afterAll(async () => {
  await anvil?.stop();
});

/** An open-market offer whose termsHash commits to `text` (D16). */
function makeOffer(text: string, over: Partial<Offer> = {}): Offer {
  const base: Offer = {
    seller: s.accounts.seller.address,
    buyer: zeroAddress,
    token: s.usdc,
    amount: parseUnits("250", 6),
    agent: zeroAddress,
    agentAssignmentFeeBps: 0n,
    agentDisputeFeeBps: 0n,
    buyerProtectionTime: 3n * 86_400n,
    termsHash: "0x",
    title: "Logo and brand kit",
    salt: randomSalt(),
    validUntil: now + 7n * 86_400n,
    version: 2n,
    openMarket: true,
    ...over,
  };
  const { termsHash: _, ...fields } = base;
  const escrow = predictOfferEscrow(base, s.factory, s.escrowV2);
  return { ...base, termsHash: termsHash({ kind: "offer", ...ctx, escrow, terms: text, offer: fields }) };
}

/** An open-market order whose termsHash commits to `text` (D16), with an agent so both fee bps are in play. */
function makeOrder(text: string, over: Partial<OrderParams> = {}): OrderParams {
  const base: OrderParams = {
    salt: randomSalt(),
    seller: zeroAddress,
    token: s.usdc,
    amount: parseUnits("80", 6),
    agent: s.accounts.agent.address,
    agentAssignmentFeeBps: 150n,
    agentDisputeFeeBps: 500n,
    buyerProtectionTime: 5n * 86_400n,
    termsHash: "0x",
    title: "Translate 20 pages",
    version: 2n,
    expectedEscrow: zeroAddress,
    openMarket: true,
    ...over,
  };
  const buyer = s.accounts.buyer.address;
  const escrow = predictOrderEscrow(base, buyer, s.factory, s.escrowV2);
  const { termsHash: _, expectedEscrow: __, ...fields } = base;
  return {
    ...base,
    termsHash: termsHash({ kind: "order", ...ctx, escrow, terms: text, order: { ...fields, buyer } }),
  };
}

const sign = (offer: Offer): Promise<Hex> =>
  s.wallet("seller").signTypedData({ account: s.accounts.seller, ...offerTypedData(offer, ctx) });

/** `from` = first block to scan; default: after the deploy, so the sync reads `escrowImplementations(2)` itself */
function client(from = startBlock) {
  return createZenlandClient({
    rpc: {
      chains: [
        { chainId: s.chainId, rpcUrl: `${anvil.url}?c=${Math.random()}`, deployment: { escrowFactory: s.factory, agentRegistry: null, startBlock: from } },
      ],
      agentRegistry: null,
      confirmations: 0,
      blockLag: 0,
      minSyncIntervalMs: 0,
    },
  });
}

const offerText = (offer: Offer, termsTexts: readonly string[]) =>
  offerListingText({ ...ctx, implementation: s.escrowV2, offer, termsTexts });

describe("offers: OfferTermsText", () => {
  it("a stranger's wrong text first, the seller's right one after: only the right one is kept", async () => {
    const offer = makeOffer(TEXT);
    const sig = await sign(offer);
    await s.send("stranger", s.factory, escrowFactoryV2Abi, "publishOffer", [offer, sig, "Free iPhones, pay outside"]);
    await s.send("seller", s.factory, escrowFactoryV2Abi, "publishOffer", [offer, sig, TEXT]);
    await s.send("stranger", s.factory, escrowFactoryV2Abi, "publishOffer", [offer, sig, TEXT]); // same text: kept once

    const row = await client().v2!.offer(hashOffer(offer, ctx), s.chainId);
    expect(row?.termsTexts).toEqual([TEXT]);
    expect(offerText(offer, row!.termsTexts)).toBe(TEXT);
  });

  it("an offer whose hash commits to an empty text needs no event; a wrong-only offer has no text", async () => {
    const empty = makeOffer("");
    await s.send("seller", s.factory, escrowFactoryV2Abi, "publishOffer", [empty, await sign(empty), ""]);
    const wrong = makeOffer(TEXT);
    await s.send("seller", s.factory, escrowFactoryV2Abi, "publishOffer", [wrong, await sign(wrong), TEXT + " (edited)"]);

    const c = client();
    const emptyRow = await c.v2!.offer(hashOffer(empty, ctx), s.chainId);
    expect(emptyRow?.termsTexts).toEqual([]);
    expect(offerText(empty, emptyRow!.termsTexts)).toBe("");
    const wrongRow = await c.v2!.offer(hashOffer(wrong, ctx), s.chainId);
    expect(wrongRow?.termsTexts).toEqual([]);
    expect(offerText(wrong, wrongRow!.termsTexts)).toBe(null);
  });

  it("wrong texts before or after the seller's publish are never kept and can't crowd out the right one", async () => {
    const offer = makeOffer(TEXT);
    const sig = await sign(offer);
    for (let i = 0; i < 4; i++) {
      await s.send("stranger", s.factory, escrowFactoryV2Abi, "publishOffer", [offer, sig, `junk ${i}`]);
    }
    await s.send("seller", s.factory, escrowFactoryV2Abi, "publishOffer", [offer, sig, TEXT]);
    const big = (i: number) => `${i}`.padEnd(MAX_LISTING_TERMS_BYTES, "x");
    for (let i = 0; i < 2; i++) await s.send("stranger", s.factory, escrowFactoryV2Abi, "publishOffer", [offer, sig, big(i)]);
    const row = await client().v2!.offer(hashOffer(offer, ctx), s.chainId);
    expect(row?.termsTexts).toEqual([TEXT]);
  });

  it("a sync from the factory's deploy block learns the implementation from ImplementationRegistered", async () => {
    const offer = makeOffer(TEXT);
    const sig = await sign(offer);
    await s.send("stranger", s.factory, escrowFactoryV2Abi, "publishOffer", [offer, sig, "wrong"]);
    await s.send("seller", s.factory, escrowFactoryV2Abi, "publishOffer", [offer, sig, TEXT]);
    const c = client(0n);
    const row = await c.v2!.offer(hashOffer(offer, ctx), s.chainId);
    expect(row?.termsTexts).toEqual([TEXT]);
    const snap = decodeSnapshot((await c.rpc!.snapshot(s.chainId))!)!;
    expect(snap.state.escrowV2Implementation).toBe(s.escrowV2.toLowerCase());
  });

  it(`the factory refuses a text over ${MAX_LISTING_TERMS_BYTES} bytes`, async () => {
    const long = "д".repeat(MAX_LISTING_TERMS_BYTES / 2) + "a"; // 10,001 bytes
    const offer = makeOffer(long);
    await expect(
      s.publicClient.simulateContract({
        address: s.factory,
        abi: escrowFactoryV2Abi,
        functionName: "publishOffer",
        args: [offer, await sign(offer), long],
        account: s.accounts.seller,
      }),
    ).rejects.toThrow(/Factory__TermsTextTooLong/);
  });
});

describe("orders: OrderTermsText", () => {
  async function create(order: OrderParams, text: string): Promise<Address> {
    const escrow = predictOrderEscrow(order, s.accounts.buyer.address, s.factory, s.escrowV2);
    await s.send("buyer", s.factory, escrowFactoryV2Abi, "createOrder", [order, text]);
    return escrow;
  }

  it("an open-market order's text rebuilds its termsHash; an empty one too; a wrong one doesn't", async () => {
    const withText = await create(makeOrder(TEXT), TEXT);
    const empty = await create(makeOrder(""), "");
    const wrong = await create(makeOrder(TEXT), "something else");

    const c = client();
    const rows = await Promise.all([withText, empty, wrong].map((e) => c.v2!.escrow(e, s.chainId)));
    expect(rows[0]?.orderTerms?.text).toBe(TEXT);
    expect(rows[0]?.orderTerms?.agentAssignmentFeeBps).toBe(150);
    expect(rows.map((order) => orderListingText({ ...ctx, order: order! }))).toEqual([TEXT, "", null]);

    // still the same text after a seller is assigned (the document keeps the seller as created)
    await s.send("seller", withText, s.abi("EscrowImplementationV2"), "applyToOrder", ["I can do it"]);
    await s.send("buyer", withText, s.abi("EscrowImplementationV2"), "assignSeller", [s.accounts.seller.address]);
    const assigned = await client().v2!.escrow(withText, s.chainId);
    expect(assigned?.seller).toBe(s.accounts.seller.address.toLowerCase());
    expect(orderListingText({ ...ctx, order: assigned! })).toBe(TEXT);
  });

  it("a private order emits no text when it has none, and its own text when it has one (spec D24)", async () => {
    const order = makeOrder("", { openMarket: false });
    const escrow = await create(order, "");
    expect((await client().v2!.escrow(escrow, s.chainId))?.orderTerms).toBe(null);
    const withText = await create(makeOrder("secret", { openMarket: false }), "secret");
    const row = await client().v2!.escrow(withText, s.chainId);
    expect(row?.orderTerms?.text).toBe("secret");
    expect(row?.openMarket).toBe(false);
  });
});

describe("snapshots", () => {
  it(`keep the texts (STATE_VERSION ${STATE_VERSION})`, async () => {
    const offer = makeOffer(TEXT);
    await s.send("seller", s.factory, escrowFactoryV2Abi, "publishOffer", [offer, await sign(offer), TEXT]);
    const order = makeOrder(TEXT);
    const orderEscrow = predictOrderEscrow(order, s.accounts.buyer.address, s.factory, s.escrowV2);
    await s.send("buyer", s.factory, escrowFactoryV2Abi, "createOrder", [order, TEXT]);

    const c = client();
    await c.v2!.escrow(orderEscrow, s.chainId); // syncs
    const snap = await c.rpc!.snapshot(s.chainId);
    const back = decodeSnapshot(snap!)!;
    expect(STATE_VERSION).toBe(9);
    expect(back.state.offers.get(hashOffer(offer, ctx).toLowerCase())?.termsTexts).toEqual([TEXT]);
    expect(back.state.escrows.get(orderEscrow.toLowerCase())?.orderTerms?.text).toBe(TEXT);
  });
});
