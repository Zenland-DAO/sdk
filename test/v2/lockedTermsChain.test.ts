/**
 * Locked terms on-chain (v2-plan S3b), on anvil with core's real v2 contracts and the SDK's real sync:
 * - a private offer published with a locked text: the store keeps it (unchecked: only the seller can publish a
 *   private offer, A-28), at most MAX_LOCKED_TEXTS, and `offerPrivateText` opens it with the link's key and checks it
 *   against the signed termsHash;
 * - missing key, wrong key, a text that opens but isn't the signed one: each says so, never shows terms;
 * - a listed offer never keeps a locked text; a stranger can't publish one for a private offer;
 * - the texts survive a snapshot round trip, and `offersAt` (what `/d/<escrow>` reads) carries them.
 * - a buyer's private order (v2-plan S3c, core spec D24) carries its locked text in `createOrder`: the store keeps it in
 *   the order's row, `orderPrivateText` opens and checks it like an offer's, the market never lists the order.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { maxUint256, parseUnits, zeroAddress, type Address, type Hex } from "viem";
import { startAnvil, type Anvil } from "../anvil";
import { deployLocalStack, escrowFactoryV2Abi, type LocalStack } from "../v2/localStack";
import {
  hashOffer,
  offerTypedData,
  predictOfferEscrow,
  predictOrderEscrow,
  randomSalt,
  type Offer,
  type OfferContext,
  type OrderParams,
} from "../../src/v2/offer";
import { termsHash } from "../../src/v2/terms";
import { lockTerms, newTermsKey, offerPrivateText, orderPrivateText } from "../../src/v2/lockedTerms";
import { createZenlandClient, MAX_LOCKED_TEXTS, type EscrowRow, type OfferRow } from "../../src";
import { decodeSnapshot } from "../../src/rpc/snapshot";

let anvil: Anvil;
let s: LocalStack;
let ctx: OfferContext;
let now: bigint;
let startBlock: bigint;

const TEXT = "## Deliverables\nLogo, colour palette and a one-page brand guide.\nПравки — 2 раунда.";

beforeAll(async () => {
  anvil = await startAnvil();
  s = await deployLocalStack(anvil.url);
  ctx = { chainId: s.chainId, factory: s.factory };
  now = (await s.publicClient.getBlock()).timestamp;
  startBlock = await s.publicClient.getBlockNumber();
}, 60_000);

afterAll(async () => {
  await anvil?.stop();
});

function makeOffer(text: string, over: Partial<Offer> = {}): Offer {
  const base: Offer = {
    seller: s.accounts.seller.address,
    buyer: zeroAddress,
    token: s.usdc,
    amount: parseUnits("1200", 6),
    agent: zeroAddress,
    agentAssignmentFeeBps: 0n,
    agentDisputeFeeBps: 0n,
    buyerProtectionTime: 7n * 86_400n,
    termsHash: "0x",
    title: "Logo and brand kit",
    salt: randomSalt(),
    validUntil: now + 7n * 86_400n,
    version: 2n,
    openMarket: false,
    ...over,
  };
  const { termsHash: _, ...fields } = base;
  const escrow = predictOfferEscrow(base, s.factory, s.escrowV2);
  return { ...base, termsHash: termsHash({ kind: "offer", ...ctx, escrow, terms: text, offer: fields }) };
}

const sign = (offer: Offer): Promise<Hex> =>
  s.wallet("seller").signTypedData({ account: s.accounts.seller, ...offerTypedData(offer, ctx) });

const lock = (offer: Offer, terms: string, key: string) =>
  lockTerms({ ...ctx, offerHash: hashOffer(offer, ctx), terms, key });

function client() {
  return createZenlandClient({
    rpc: {
      chains: [
        { chainId: s.chainId, rpcUrl: `${anvil.url}?c=${Math.random()}`, deployment: { escrowFactory: s.factory, agentRegistry: null, startBlock } },
      ],
      agentRegistry: null,
      confirmations: 0,
      blockLag: 0,
      minSyncIntervalMs: 0,
    },
  });
}

const open = (offer: Offer, row: Pick<OfferRow, "termsTexts" | "lockedTexts">, key: string | null) =>
  offerPrivateText({ ...ctx, implementation: s.escrowV2, offer, termsTexts: row.termsTexts, lockedTexts: row.lockedTexts, key });

describe("a private offer's locked text", () => {
  it("is kept, opens with the link's key, and matches the signed terms", async () => {
    const offer = makeOffer(TEXT);
    const key = newTermsKey();
    const text = await lock(offer, TEXT, key);
    await s.send("seller", s.factory, escrowFactoryV2Abi, "publishOffer", [offer, await sign(offer), text]);

    const c = client();
    const row = (await c.v2!.offer(hashOffer(offer, ctx), s.chainId))!;
    expect(row.termsTexts).toEqual([]);
    expect(row.lockedTexts).toEqual([text]);
    expect(await open(offer, row, key)).toEqual({ status: "ok", terms: TEXT, locked: true });

    // What /d/<escrow> reads
    const escrow = predictOfferEscrow(offer, s.factory, s.escrowV2);
    const at = await c.v2!.offersAt(escrow);
    expect(at).toHaveLength(1);
    expect(at[0].lockedTexts).toEqual([text]);

    // Snapshot round trip (what zen.land's server hands every browser)
    const snap = decodeSnapshot((await c.rpc!.snapshot(s.chainId))!)!;
    expect(snap.state.offers.get(hashOffer(offer, ctx).toLowerCase())?.lockedTexts).toEqual([text]);
  });

  it("missing key, wrong key, and a text that opens but isn't the signed one: each said, no terms", async () => {
    const offer = makeOffer(TEXT);
    const key = newTermsKey();
    // The seller's own client locks a different text with the right key: it opens, but the hash says no.
    const edited = await lock(offer, TEXT + "\nAlso: pay half outside the escrow.", key);
    await s.send("seller", s.factory, escrowFactoryV2Abi, "publishOffer", [offer, await sign(offer), edited]);
    const row = (await client().v2!.offer(hashOffer(offer, ctx), s.chainId))!;
    expect(row.lockedTexts).toEqual([edited]);
    expect(await open(offer, row, key)).toEqual({ status: "not-signed" });
    expect(await open(offer, row, newTermsKey())).toEqual({ status: "wrong-key" });
    expect(await open(offer, row, null)).toEqual({ status: "no-key" });
    expect(await open(offer, row, "not-a-key")).toEqual({ status: "no-key" });
  });

  it(`keeps the seller's first ${MAX_LOCKED_TEXTS} distinct texts; the right one among them still opens`, async () => {
    const offer = makeOffer(TEXT);
    const sig = await sign(offer);
    const key = newTermsKey();
    const right = await lock(offer, TEXT, key);
    const others = await Promise.all([1, 2, 3].map(() => lock(offer, TEXT, newTermsKey())));
    await s.send("seller", s.factory, escrowFactoryV2Abi, "publishOffer", [offer, sig, others[0]]);
    await s.send("seller", s.factory, escrowFactoryV2Abi, "publishOffer", [offer, sig, right]);
    await s.send("seller", s.factory, escrowFactoryV2Abi, "publishOffer", [offer, sig, right]); // same text: once
    await s.send("seller", s.factory, escrowFactoryV2Abi, "publishOffer", [offer, sig, others[1]]);
    await s.send("seller", s.factory, escrowFactoryV2Abi, "publishOffer", [offer, sig, others[2]]); // 4th: dropped
    const row = (await client().v2!.offer(hashOffer(offer, ctx), s.chainId))!;
    expect(row.lockedTexts).toEqual([others[0], right, others[1]]);
    expect(await open(offer, row, key)).toEqual({ status: "ok", terms: TEXT, locked: true });
  });

  it("a plain text that matches (T7's public short link) still works, with or without a key", async () => {
    const offer = makeOffer(TEXT);
    await s.send("seller", s.factory, escrowFactoryV2Abi, "publishOffer", [offer, await sign(offer), TEXT]);
    const row = (await client().v2!.offer(hashOffer(offer, ctx), s.chainId))!;
    expect(row.termsTexts).toEqual([TEXT]);
    expect(row.lockedTexts).toEqual([]);
    expect(await open(offer, row, null)).toEqual({ status: "ok", terms: TEXT, locked: false });
  });

  it("an offer with no checkable text says none", async () => {
    const offer = makeOffer(TEXT);
    await s.send("seller", s.factory, escrowFactoryV2Abi, "publishOffer", [offer, await sign(offer), "not the terms"]);
    const row = (await client().v2!.offer(hashOffer(offer, ctx), s.chainId))!;
    expect(row.lockedTexts).toEqual([]);
    expect(await open(offer, row, newTermsKey())).toEqual({ status: "none" });
  });

  it("a stranger can't publish a private offer, so can't add a locked text", async () => {
    const offer = makeOffer(TEXT);
    const text = await lock(offer, TEXT, newTermsKey());
    await expect(
      s.publicClient.simulateContract({
        address: s.factory,
        abi: escrowFactoryV2Abi,
        functionName: "publishOffer",
        args: [offer, await sign(offer), text],
        account: s.accounts.stranger,
      }),
    ).rejects.toThrow(/Factory__PrivateOfferNotFromSeller/);
  });
});

describe("a listed offer", () => {
  it("never keeps a locked text (anyone may republish a listing with any text)", async () => {
    const offer = makeOffer(TEXT, { openMarket: true });
    const sig = await sign(offer);
    await s.send("stranger", s.factory, escrowFactoryV2Abi, "publishOffer", [offer, sig, await lock(offer, TEXT, newTermsKey())]);
    await s.send("seller", s.factory, escrowFactoryV2Abi, "publishOffer", [offer, sig, TEXT]);
    const row = (await client().v2!.offer(hashOffer(offer, ctx), s.chainId))!;
    expect(row.lockedTexts).toEqual([]);
    expect(row.termsTexts).toEqual([TEXT]);
  });
});

const ORDER_TEXT = "## What I need\nTranslate 20 pages from English to Spanish.\nПеревод — 5 дней.";

/** A private order (sellers with the link apply, or a named seller) whose termsHash commits to `text`. */
function makeOrder(text: string, over: Partial<OrderParams> = {}): { order: OrderParams; escrow: Address } {
  const base: OrderParams = {
    salt: randomSalt(),
    seller: zeroAddress,
    token: s.usdc,
    amount: parseUnits("80", 6),
    agent: zeroAddress,
    agentAssignmentFeeBps: 0n,
    agentDisputeFeeBps: 0n,
    buyerProtectionTime: 5n * 86_400n,
    termsHash: "0x",
    title: "Translate 20 pages",
    version: 2n,
    expectedEscrow: zeroAddress,
    openMarket: false,
    ...over,
  };
  const buyer = s.accounts.buyer.address;
  const escrow = predictOrderEscrow(base, buyer, s.factory, s.escrowV2);
  const { termsHash: _, expectedEscrow: __, ...fields } = base;
  const hash = termsHash({ kind: "order", ...ctx, escrow, terms: text, order: { ...fields, buyer } });
  return { order: { ...base, termsHash: hash, expectedEscrow: escrow }, escrow };
}

const lockOrder = (escrow: Address, terms: string, key: string) => lockTerms({ ...ctx, escrow, terms, key });
const openOrder = (row: EscrowRow, key: string | null) => orderPrivateText({ ...ctx, order: row, key });

describe("a private order's locked text (v2-plan S3c)", () => {
  beforeAll(async () => {
    await s.send("dao", s.usdc, s.abi("MockERC20"), "mint", [s.accounts.buyer.address, parseUnits("10000", 6)]);
    await s.send("buyer", s.usdc, s.abi("MockERC20"), "approve", [s.factory, maxUint256]);
  });

  it("goes in with createOrder, is kept in the order's row, opens with the key and matches termsHash", async () => {
    const { order, escrow } = makeOrder(ORDER_TEXT);
    const key = newTermsKey();
    const text = await lockOrder(escrow, ORDER_TEXT, key);
    await s.send("buyer", s.factory, escrowFactoryV2Abi, "createOrder", [order, text]);

    const c = client();
    const row = (await c.v2!.escrow(escrow, s.chainId))!;
    expect(row.openMarket).toBe(false);
    expect(row.orderTerms?.text).toBe(text);
    expect(await openOrder(row, key)).toEqual({ status: "ok", terms: ORDER_TEXT, locked: true });
    expect(await openOrder(row, null)).toEqual({ status: "no-key" });
    expect(await openOrder(row, newTermsKey())).toEqual({ status: "wrong-key" });

    // never on the market, and the text survives the snapshot every browser gets
    expect((await c.v2!.marketOrders({ chainId: s.chainId })).map((o) => o.id)).not.toContain(escrow.toLowerCase());
    const snap = decodeSnapshot((await c.rpc!.snapshot(s.chainId))!)!;
    expect(snap.state.escrows.get(escrow.toLowerCase())?.orderTerms?.text).toBe(text);
  });

  it("a named seller's private order: the same, and the text still opens after the seller accepts", async () => {
    const { order, escrow } = makeOrder(ORDER_TEXT, { seller: s.accounts.seller.address });
    const key = newTermsKey();
    await s.send("buyer", s.factory, escrowFactoryV2Abi, "createOrder", [order, await lockOrder(escrow, ORDER_TEXT, key)]);
    await s.send("seller", escrow, s.abi("EscrowImplementationV2"), "accept", []);
    const row = (await client().v2!.escrow(escrow, s.chainId))!;
    expect(row.state).toBe("ACTIVE");
    expect(await openOrder(row, key)).toEqual({ status: "ok", terms: ORDER_TEXT, locked: true });
  });

  it("a text that opens but isn't what termsHash commits to is never shown", async () => {
    const { order, escrow } = makeOrder(ORDER_TEXT);
    const key = newTermsKey();
    const edited = await lockOrder(escrow, ORDER_TEXT + "\nAlso: pay half outside the escrow.", key);
    await s.send("buyer", s.factory, escrowFactoryV2Abi, "createOrder", [order, edited]);
    const row = (await client().v2!.escrow(escrow, s.chainId))!;
    expect(await openOrder(row, key)).toEqual({ status: "not-signed" });
  });

  it("another order's text, locked for another escrow, doesn't open here", async () => {
    const a = makeOrder(ORDER_TEXT);
    const b = makeOrder(ORDER_TEXT);
    const key = newTermsKey();
    await s.send("buyer", s.factory, escrowFactoryV2Abi, "createOrder", [b.order, await lockOrder(a.escrow, ORDER_TEXT, key)]);
    const row = (await client().v2!.escrow(b.escrow, s.chainId))!;
    expect(await openOrder(row, key)).toEqual({ status: "wrong-key" });
  });

  it("a private order with no text (the long link, or before D24) says none", async () => {
    const { order, escrow } = makeOrder(ORDER_TEXT);
    await s.send("buyer", s.factory, escrowFactoryV2Abi, "createOrder", [order, ""]);
    const row = (await client().v2!.escrow(escrow, s.chainId))!;
    expect(row.orderTerms).toBe(null);
    expect(await openOrder(row, newTermsKey())).toEqual({ status: "none" });
  });

  it("an empty agreement needs no key", async () => {
    const { order, escrow } = makeOrder("");
    await s.send("buyer", s.factory, escrowFactoryV2Abi, "createOrder", [order, ""]);
    const row = (await client().v2!.escrow(escrow, s.chainId))!;
    // no OrderTermsText for an empty private order: its salt isn't on-chain, so not even "" is checkable
    expect(await openOrder(row, null)).toEqual({ status: "none" });
  });
});
