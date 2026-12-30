/**
 * Terms document and termsHash (src/v2/terms.ts). The vectors file is a copy of pdf-service's
 * test/vectors.json: both repos must turn the same agreement into the same bytes, or a buyer's browser would reject
 * every offer whose PDF came from pdf-service.
 */
import { describe, expect, it } from "vitest";
import { getAddress, keccak256, stringToHex, zeroAddress, type Address, type Hex } from "viem";
import vectors from "../fixtures/terms-vectors.json";
import { predictOfferEscrow, type Offer } from "../../src/v2/offer";
import { decodeOfferLink, encodeOfferLink } from "../../src/v2/offerLink";
import { offerTermsMatch, termsDocument, termsHash, type TermsAgreement } from "../../src/v2/terms";

type Req = (typeof vectors)[number]["request"];

/**
 * The factory the shared vectors are hashed with: pdf-service's SAMPLE_FACTORY, made up, never a real one, so the
 * vectors don't depend on V2_FACTORY. Any address works for these tests.
 */
const V2_FACTORY = getAddress(vectors[0].factory);

function fromRequest(r: Req): TermsAgreement {
  const raw = (r.kind === "offer" ? (r as { offer: Record<string, string | boolean> }).offer
    : (r as { order: Record<string, string | boolean> }).order);
  const f = {
    seller: raw.seller as Address,
    buyer: raw.buyer as Address,
    token: raw.token as Address,
    amount: BigInt(raw.amount as string),
    agent: raw.agent as Address,
    agentAssignmentFeeBps: BigInt(raw.agentAssignmentFeeBps as string),
    agentDisputeFeeBps: BigInt(raw.agentDisputeFeeBps as string),
    buyerProtectionTime: BigInt(raw.buyerProtectionTime as string),
    title: raw.title as string,
    salt: raw.salt as Hex,
    version: BigInt(raw.version as string),
    openMarket: raw.openMarket as boolean,
  };
  const base = { chainId: r.chainId, factory: V2_FACTORY, escrow: r.escrowAddress as Address, terms: r.terms };
  return r.kind === "offer"
    ? { ...base, kind: "offer", offer: { ...f, validUntil: BigInt(raw.validUntil as string) } }
    : { ...base, kind: "order", order: f };
}

const IMPLEMENTATION = getAddress("0x8433e3030000000000000000000000000000beb0");

describe("terms document (same bytes as pdf-service)", () => {
  it("reproduces every pdf-service vector byte for byte", () => {
    expect(vectors.length).toBeGreaterThanOrEqual(4);
    for (const v of vectors) {
      expect(v.factory, v.name).toBe(V2_FACTORY);
      const a = fromRequest(v.request);
      expect(termsDocument(a), v.name).toBe(v.document);
      expect(termsHash(a), v.name).toBe(v.termsHash);
      expect(keccak256(stringToHex(v.document))).toBe(v.termsHash);
    }
  });

  it("treats CRLF like LF and refuses text over 20,000 bytes", () => {
    const a = fromRequest(vectors[0].request);
    expect(termsHash({ ...a, terms: a.terms.replace(/\n/g, "\r\n") })).toBe(termsHash(a));
    expect(() => termsDocument({ ...a, terms: "x".repeat(20_001) })).toThrow(/20000/);
  });
});

it("a title or text cut in the middle of an emoji still matches after the link", () => {
  const half = "\uD83D"; // the first half of an emoji
  const implementation = "0x1111111111111111111111111111111111111111" as Address;
  const source = fromRequest(vectors.find((v) => v.request.kind === "offer")!.request);
  if (source.kind !== "offer") throw new Error("not an offer");
  for (const [title, terms] of [["Logo " + half, "Three logos 🎨 " + half], [half + " Logo 🎨", half + "\r\nThree logos"], ["Logo 🎨", "Three 🎨 logos"]]) {
    const unsigned: Offer = { ...source.offer, title, termsHash: `0x${"00".repeat(32)}` };
    const escrow = predictOfferEscrow(unsigned, V2_FACTORY, implementation);
    const offer: Offer = { ...unsigned, termsHash: termsHash({ ...source, escrow, terms, offer: { ...source.offer, title } }) };
    const link = decodeOfferLink(encodeOfferLink({ chainId: source.chainId, offer, signature: "0x", terms }));
    expect(offerTermsMatch({ chainId: source.chainId, factory: V2_FACTORY, implementation, offer: link.offer, terms: link.terms }).ok).toBe(true);
  }
});

describe("offerTermsMatch: does the signed termsHash cover the link's text?", () => {
  const a = fromRequest(vectors[0].request);
  if (a.kind !== "offer") throw new Error("vector 0 must be an offer");
  const escrow = predictOfferEscrow({ ...a.offer, termsHash: "0x" }, V2_FACTORY, IMPLEMENTATION);
  const hash = termsHash({ ...a, escrow });
  const offer: Offer = { ...a.offer, termsHash: hash };
  const args = { chainId: a.chainId, factory: V2_FACTORY, implementation: IMPLEMENTATION, offer, terms: a.terms };

  it("accepts the text the seller hashed, and predicts the escrow itself", () => {
    expect(offerTermsMatch(args)).toEqual({ ok: true, expected: hash, escrow });
  });

  it("refuses edited text, another chain, another implementation, another seller", () => {
    expect(offerTermsMatch({ ...args, terms: a.terms.replace("10 days", "100 days") }).ok).toBe(false);
    expect(offerTermsMatch({ ...args, chainId: 1 }).ok).toBe(false);
    expect(offerTermsMatch({ ...args, implementation: getAddress("0x" + "12".repeat(20)) }).ok).toBe(false);
    expect(offerTermsMatch({ ...args, offer: { ...offer, seller: getAddress("0x" + "34".repeat(20)) } }).ok).toBe(false);
    expect(offerTermsMatch({ ...args, offer: { ...offer, buyer: zeroAddress, amount: offer.amount + 1n } }).ok).toBe(false);
  });

  it("works end to end through a link", () => {
    const link = encodeOfferLink({ chainId: a.chainId, offer, signature: "0x", terms: a.terms });
    const got = decodeOfferLink(link);
    expect(offerTermsMatch({ chainId: got.chainId, factory: V2_FACTORY, implementation: IMPLEMENTATION, offer: got.offer, terms: got.terms }).ok).toBe(true);
    const tampered = encodeOfferLink({ ...got, terms: got.terms + " Also a free website." });
    const t = decodeOfferLink(tampered);
    expect(offerTermsMatch({ chainId: t.chainId, factory: V2_FACTORY, implementation: IMPLEMENTATION, offer: t.offer, terms: t.terms }).ok).toBe(false);
  });
});
