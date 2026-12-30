/** Offer links (src/v2/offerLink.ts): exact round trip, nothing else decodes, format 2 still opens, format 3 is short. */
import { describe, expect, it } from "vitest";
import { deflateSync, inflateSync } from "fflate";
import { concat, encodeAbiParameters, getAddress, keccak256, toHex, zeroAddress, type Hex } from "viem";
import { inflateRawSync } from "node:zlib";
import { decodeOfferLink, encodeOfferLink, encodeOfferLinkV2 } from "../../src/v2/offerLink";
import type { Offer } from "../../src/v2/offer";

const offer: Offer = {
  seller: getAddress("0x70997970c51812dc3a010c7d01b50e0d17dc79c8"),
  buyer: zeroAddress,
  token: getAddress("0xaf88d065e77c8cc2239327c5edb3a432268e5831"),
  amount: 250_000_000n,
  agent: getAddress("0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc"),
  agentAssignmentFeeBps: 100n,
  agentDisputeFeeBps: 300n,
  buyerProtectionTime: 259_200n,
  termsHash: keccak256(toHex("pdf")),
  title: "Logo and brand kit — 3 concepts ✓",
  salt: keccak256(toHex("salt")),
  validUntil: 1_800_000_000n,
  version: 2n,
  openMarket: false,
};
const signature: Hex = `0x${"ab".repeat(65)}`;
const terms = "## Deliverables\n\n- 3 logo concepts\n- **2** rounds of changes ✓";

describe("offer links", () => {
  it("round-trips chain, offer, signature and terms text exactly, URL-safe", () => {
    const link = encodeOfferLink({ chainId: 42161, offer, signature, terms });
    expect(link).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(decodeOfferLink(link)).toEqual({ chainId: 42161, offer, signature, terms });
    expect(decodeOfferLink(encodeOfferLink({ chainId: 1, offer, signature, terms: "" })).terms).toBe("");
  });

  it("keeps an invisible byte-order mark at the start of the title or terms", () => {
    const marked = { chainId: 1, offer: { ...offer, title: "\uFEFFLogo" }, signature, terms: "\uFEFF" + terms };
    expect(decodeOfferLink(encodeOfferLink(marked))).toEqual(marked);
  });

  it("keeps an empty signature (on-chain approval path)", () => {
    expect(decodeOfferLink(encodeOfferLink({ chainId: 1, offer, signature: "0x", terms })).signature).toBe("0x");
  });

  it("refuses garbage, truncation, trailing bytes and non-base64url", () => {
    const link = encodeOfferLink({ chainId: 8453, offer, signature, terms });
    expect(() => decodeOfferLink(link.slice(0, -20))).toThrow();
    expect(() => decodeOfferLink(link + "AAAA")).toThrow();
    expect(() => decodeOfferLink("hello world")).toThrow();
    expect(() => decodeOfferLink("")).toThrow();
  });

  it("an edited field decodes to a different offer (which then fails signature checks)", () => {
    const link = encodeOfferLink({ chainId: 8453, offer, signature, terms });
    const edited = encodeOfferLink({ chainId: 8453, offer: { ...offer, amount: 1n }, signature, terms });
    expect(edited).not.toBe(link);
    expect(decodeOfferLink(edited).offer.amount).toBe(1n);
  });

  it("one offer = one link: other compressions or padded numbers of the same offer are refused", () => {
    const link = encodeOfferLink({ chainId: 8453, offer, signature, terms });
    const raw = fromB64(link);
    expect(raw[0]).toBe(3);
    const packed = inflate(raw.subarray(1));
    // Same packed bytes, compressed at another level: decodes to the same offer, so it must be refused.
    for (const level of [0, 1, 6] as const) {
      const other = toB64(concat3(deflateSync(packed, { level })));
      if (other !== link) expect(() => decodeOfferLink(other)).toThrow(/canonical/);
    }
    // chainId 8453 as a padded varint (an extra 0x80 … 0x00 group) is the same number: refused.
    const padded = new Uint8Array(packed.length + 1);
    padded.set([packed[0], packed[1] | 0x80, 0x00]);
    padded.set(packed.subarray(2), 3);
    expect(() => decodeOfferLink(toB64(concat3(deflateSync(padded, { level: 9 }))))).toThrow();
    // Bytes after the packed fields: refused.
    const longer = new Uint8Array(packed.length + 1);
    longer.set(packed);
    expect(() => decodeOfferLink(toB64(concat3(deflateSync(longer, { level: 9 }))))).toThrow(/trailing/);
  });

  it("refuses a zip bomb, an unknown format byte and broken UTF-8 in the text", () => {
    const bomb = toB64(concat3(deflateSync(new Uint8Array(200_000), { level: 9 })));
    expect(bomb.length).toBeLessThan(1_000);
    expect(() => decodeOfferLink(bomb)).toThrow(/too large/);
    const link = fromB64(encodeOfferLink({ chainId: 1, offer, signature, terms }));
    link[0] = 4;
    expect(() => decodeOfferLink(toB64(link))).toThrow(/unknown format/);
    const packed = inflate(fromB64(encodeOfferLink({ chainId: 1, offer, signature, terms: "ab" })).subarray(1));
    packed[packed.length - 1] = 0xff; // the last byte of the terms text
    expect(() => decodeOfferLink(toB64(concat3(deflateSync(packed, { level: 9 }))))).toThrow();
  });

  it("format 2 links made before 2026-12-19 still open, unchanged", () => {
    const old = encodeOfferLinkV2({ chainId: 11155111, offer, signature, terms });
    expect(old.startsWith("AAAA")).toBe(true);
    expect(decodeOfferLink(old)).toEqual({ chainId: 11155111, offer, signature, terms });
    expect(() => decodeOfferLink(old + "AAAA")).toThrow();
  });

  it("vector: this exact payload always gives this exact link (any browser, any release)", () => {
    const link = encodeOfferLink({ chainId: 11155111, offer, signature, terms });
    expect(link).toBe(VECTOR);
    expect(decodeOfferLink(VECTOR)).toEqual({ chainId: 11155111, offer, signature, terms });
    // Plain deflate-raw: any standard inflater (Node's zlib, a browser's DecompressionStream) reads it too.
    expect(inflateRawSync(fromB64(VECTOR).subarray(1))).toEqual(Buffer.from(inflate(fromB64(VECTOR).subarray(1))));
  });

  it("an undeployed NYKNYC seller's link is about 3x shorter than format 2", () => {
    const sig = nyknycLikeSignature();
    const v2 = encodeOfferLinkV2({ chainId: 11155111, offer, signature: sig, terms: "" });
    const v3 = encodeOfferLink({ chainId: 11155111, offer, signature: sig, terms: "" });
    expect(decodeOfferLink(v3).signature).toBe(sig);
    expect(v3.length).toBeLessThan(v2.length * 0.45);
    console.info(`NYKNYC-like seller, no terms: format 2 ${v2.length} chars, format 3 ${v3.length}`);
    // An EOA seller: a few hundred characters.
    expect(encodeOfferLink({ chainId: 1, offer, signature, terms: "" }).length).toBeLessThan(450);
  });
});

const VECTOR = "A1v-dgVrwczKgqMSQnesGHlqGbfy8YrfqTzBgAWs77iQ-rym55DyZPWjbzcvMVLrizBseDqr3Mbl7N1tKxl-aUfEXpr5wFbol9PkPSlrmBpe8n9Su5OxqVhoFrfsv5Dyx64vn9Zs2FTjtM8_453Zquvaq_tVffLT8xUS81IUkopAZHZmicKjhikKxgrJ-XnJqQUlxQqP5kxeEGfsGCxSV_r5i5jw7EDOi-Jztua_z_I77eOzZ9Lyw9UFDUuW32JjYnBcTSlwUFZWcEnNySxLLUpMykkt5uLSBTolB-RGmHuAIlpaRlpaCkX5pXkpxQr5aQrJGYl56alglwIA";

/**
 * The shape of an undeployed Kernel wallet's ERC-6492 signature as NYKNYC makes it (spec §3.3): abi.encode(factory,
 * createAccount calldata, 0x00 ‖ abi.encode(WebAuthn fields)) ‖ magic. Keys, hashes and r/s are random-looking bytes
 * (they don't compress); the padding and clientDataJSON are what a real one carries.
 */
function nyknycLikeSignature(): Hex {
  const rnd = (seed: string) => keccak256(toHex(seed));
  const clientData = `{"type":"webauthn.get","challenge":"${"x".repeat(43)}","origin":"https://new.nyknyc.app","crossOrigin":false}`;
  const webauthn = encodeAbiParameters(
    [{ type: "bytes" }, { type: "string" }, { type: "uint256" }, { type: "uint256" }, { type: "uint256" }, { type: "bool" }],
    [concat([rnd("rpId"), "0x0500000000"]), clientData, 23n, BigInt(rnd("r")), BigInt(rnd("s")), false],
  );
  const inner = encodeAbiParameters([{ type: "bytes" }], [concat([rnd("index").slice(0, 4) as Hex, webauthn])]);
  const init = encodeAbiParameters(
    [{ type: "address" }, { type: "bytes" }, { type: "bytes" }, { type: "bytes[]" }, { type: "uint256" }],
    [
      getAddress(rnd("validator").slice(0, 42)),
      concat([rnd("x"), rnd("y"), rnd("credentialId")]),
      "0x",
      [concat(["0x01", rnd("hook").slice(0, 42) as Hex]), concat(["0x02", rnd("exec").slice(0, 42) as Hex])],
      BigInt(rnd("salt")),
    ],
  );
  const wrapped = encodeAbiParameters(
    [{ type: "address" }, { type: "bytes" }, { type: "bytes" }],
    [getAddress(rnd("factory").slice(0, 42)), concat(["0xea6d13ac", init]), concat(["0x00", inner])],
  );
  return concat([wrapped, "0x6492649264926492649264926492649264926492649264926492649264926492"]);
}

function toB64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}
function fromB64(s: string): Uint8Array {
  return new Uint8Array(Buffer.from(s, "base64url"));
}
function concat3(deflated: Uint8Array): Uint8Array {
  const out = new Uint8Array(deflated.length + 1);
  out[0] = 3;
  out.set(deflated, 1);
  return out;
}
function inflate(data: Uint8Array): Uint8Array {
  return inflateSync(data);
}
