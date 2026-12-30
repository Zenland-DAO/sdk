/**
 * Locked terms (src/v2/lockedTerms.ts, v2-plan S3b): the frozen format, what refuses to open, and the size rules.
 * The vectors were cross-checked once with an independent AES-GCM + zlib implementation (Python `cryptography`).
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { deflateSync } from "fflate";
import type { Hex } from "viem";
import {
  isTermsKey,
  lockedTermsFit,
  lockedTermsLength,
  lockTerms,
  lockTermsWithIv,
  newTermsKey,
  TERMS_KEY_CHARS,
  unlockTerms,
} from "../../src/v2/lockedTerms";
import { MAX_LISTING_TERMS_BYTES, MAX_TERMS_BYTES } from "../../src/v2/terms";

interface Vector {
  name: string;
  chainId: number;
  factory: Hex;
  offerHash: Hex;
  key: string;
  iv: string;
  terms: string;
  text: string;
}
const { vectors } = JSON.parse(readFileSync(new URL("../fixtures/locked-terms-vectors.json", import.meta.url), "utf8")) as {
  vectors: Vector[];
};
const ivOf = (hex: string) => Uint8Array.from(hex.match(/../g)!.map((b) => parseInt(b, 16)));
const place = (v: Vector) => ({ chainId: v.chainId, factory: v.factory, offerHash: v.offerHash });
const normalized = (t: string) => t.replace(/\r\n?/g, "\n");

describe("frozen vectors", () => {
  for (const v of vectors) {
    it(`${v.name}: same text, opens to the normalized terms`, async () => {
      expect(await lockTermsWithIv({ ...place(v), terms: v.terms, key: v.key, iv: ivOf(v.iv) })).toBe(v.text);
      expect(await unlockTerms({ ...place(v), text: v.text, key: v.key })).toBe(normalized(v.terms));
      expect(lockedTermsLength(v.terms)).toBe(v.text.length);
    });
  }
});

it("terms that start with an invisible byte-order mark open unchanged", async () => {
  const v = vectors[0];
  const terms = "\uFEFFSome terms";
  const text = await lockTermsWithIv({ ...place(v), terms, key: v.key, iv: ivOf(v.iv) });
  expect(await unlockTerms({ ...place(v), text, key: v.key })).toBe(terms);
});

describe("refusals", () => {
  const v = vectors[0];
  const other = (h: Hex) => (h.slice(0, -1) + (h.endsWith("0") ? "1" : "0")) as Hex;

  it("another key, offer, chain or factory opens nothing", async () => {
    expect(await unlockTerms({ ...place(v), text: v.text, key: newTermsKey() })).toBe(null);
    expect(await unlockTerms({ ...place(v), offerHash: other(v.offerHash), text: v.text, key: v.key })).toBe(null);
    expect(await unlockTerms({ ...place(v), chainId: 8453, text: v.text, key: v.key })).toBe(null);
    expect(await unlockTerms({ ...place(v), factory: other(v.factory), text: v.text, key: v.key })).toBe(null);
  });

  it("an edited text, a cut text, a plain text or a malformed key opens nothing", async () => {
    const i = v.text.length - 5;
    const flipped = v.text.slice(0, i) + (v.text[i] === "A" ? "B" : "A") + v.text.slice(i + 1);
    expect(await unlockTerms({ ...place(v), text: flipped, key: v.key })).toBe(null);
    expect(await unlockTerms({ ...place(v), text: v.text.slice(0, 30), key: v.key })).toBe(null);
    expect(await unlockTerms({ ...place(v), text: v.terms, key: v.key })).toBe(null);
    expect(await unlockTerms({ ...place(v), text: v.text, key: v.key.slice(0, -1) })).toBe(null);
    expect(await unlockTerms({ ...place(v), text: v.text, key: v.key + "A" })).toBe(null);
  });

  it("a key spelled with non-zero spare bits is not a key (one key = one link)", () => {
    expect(isTermsKey(v.key)).toBe(true);
    // The 43rd character carries 4 bits of the last byte and 2 spare bits: "h8" ends 0x1f; "h9" sets a spare bit.
    expect(isTermsKey(v.key.slice(0, -1) + "9")).toBe(false);
    expect(isTermsKey("")).toBe(false);
  });

  it("a text that opens to more than MAX_TERMS_BYTES is refused (no zip bomb)", async () => {
    // Built by hand: lockTerms refuses such terms, but a seller's own client could publish them.
    const huge = deflateSync(new Uint8Array(MAX_TERMS_BYTES + 1).fill(0x61), { level: 9 });
    const key = newTermsKey();
    const raw = Uint8Array.from(atob(key.replace(/-/g, "+").replace(/_/g, "/") + "="), (c) => c.charCodeAt(0));
    const iv = new Uint8Array(12);
    const aadTag = new TextEncoder().encode("zenland.terms.1");
    const aad = new Uint8Array(aadTag.length + 84);
    aad.set(aadTag);
    aad[aadTag.length + 31] = v.chainId;
    aad.set(ivOf(v.factory.slice(2)), aadTag.length + 32);
    aad.set(ivOf(v.offerHash.slice(2)), aadTag.length + 52);
    const k = await crypto.subtle.importKey("raw", raw as BufferSource, "AES-GCM", false, ["encrypt"]);
    const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: aad }, k, huge as BufferSource));
    const blob = new Uint8Array(12 + sealed.length);
    blob.set(sealed, 12);
    const text = "zl1." + btoa(String.fromCharCode(...blob)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    expect(await unlockTerms({ ...place(v), text, key })).toBe(null);
    // The same construction with an allowed size opens: the refusal above is the size, not the hand-made bytes.
    const ok = deflateSync(new Uint8Array(100).fill(0x61), { level: 9 });
    const sealedOk = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: aad }, k, ok as BufferSource));
    const blobOk = new Uint8Array(12 + sealedOk.length);
    blobOk.set(sealedOk, 12);
    const textOk = "zl1." + btoa(String.fromCharCode(...blobOk)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    expect(await unlockTerms({ ...place(v), text: textOk, key })).toBe("a".repeat(100));
  });
});

describe("keys and sizes", () => {
  it("new keys are 43 characters, valid and different", () => {
    const a = newTermsKey();
    const b = newTermsKey();
    expect(a).toHaveLength(TERMS_KEY_CHARS);
    expect(isTermsKey(a)).toBe(true);
    expect(a).not.toBe(b);
  });

  it("lockTerms draws a new iv every time: two texts of the same terms differ, both open", async () => {
    const v = vectors[0];
    const one = await lockTerms({ ...place(v), terms: v.terms, key: v.key });
    const two = await lockTerms({ ...place(v), terms: v.terms, key: v.key });
    expect(one).not.toBe(two);
    expect(one.length).toBe(v.text.length);
    expect(await unlockTerms({ ...place(v), text: two, key: v.key })).toBe(v.terms);
  });

  it("terms that won't fit the factory's cap once locked are refused before any wallet opens", async () => {
    const v = vectors[0];
    // Random letters barely compress: base64 of 12,000 random bytes = 16,000 characters → ~12,000 deflated → ~16,000 locked.
    const noise = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(12000))));
    expect(lockedTermsFit(noise)).toBe(false);
    expect(lockedTermsLength(noise)).toBeGreaterThan(MAX_LISTING_TERMS_BYTES);
    await expect(lockTerms({ ...place(v), terms: noise, key: v.key })).rejects.toThrow(/longer than 10000/);
    // Prose compresses: 12,000 bytes of repeated sentences fit easily.
    const prose = "The seller delivers the logo in SVG and PNG within ten days. ".repeat(200);
    expect(lockedTermsFit(prose)).toBe(true);
    expect(() => lockedTermsLength("a".repeat(MAX_TERMS_BYTES + 1))).toThrow(/longer than 20000/);
  });
});

interface OrderVector {
  name: string;
  chainId: number;
  factory: Hex;
  escrow: Hex;
  key: string;
  iv: string;
  terms: string;
  text: string;
}
const orderVectors = (
  JSON.parse(readFileSync(new URL("../fixtures/locked-order-terms-vectors.json", import.meta.url), "utf8")) as { vectors: OrderVector[] }
).vectors;
const orderPlace = (v: OrderVector) => ({ chainId: v.chainId, factory: v.factory, escrow: v.escrow });

describe("a private order's locked terms (v2-plan S3c, core spec D24)", () => {
  for (const v of orderVectors) {
    it(`${v.name}: frozen text, opens to the normalized terms`, async () => {
      expect(await lockTermsWithIv({ ...orderPlace(v), terms: v.terms, key: v.key, iv: ivOf(v.iv) })).toBe(v.text);
      expect(await unlockTerms({ ...orderPlace(v), text: v.text, key: v.key })).toBe(normalized(v.terms));
    });
  }

  it("an offer's text never opens as an order's, nor the reverse (different AAD tag)", async () => {
    const offer = vectors[0];
    const order = orderVectors[2]; // same chain, factory, key, iv and terms; escrow = the offer hash's last 20 bytes
    expect(order.text).not.toBe(offer.text);
    expect(await unlockTerms({ ...orderPlace(order), text: offer.text, key: offer.key })).toBe(null);
    expect(await unlockTerms({ ...place(offer), text: order.text, key: order.key })).toBe(null);
  });

  it("another escrow, chain or factory opens nothing", async () => {
    const v = orderVectors[0];
    const other = (h: Hex) => (h.slice(0, -1) + (h.endsWith("0") ? "1" : "0")) as Hex;
    expect(await unlockTerms({ ...orderPlace(v), escrow: other(v.escrow), text: v.text, key: v.key })).toBe(null);
    expect(await unlockTerms({ ...orderPlace(v), chainId: 8453, text: v.text, key: v.key })).toBe(null);
    expect(await unlockTerms({ ...orderPlace(v), factory: other(v.factory), text: v.text, key: v.key })).toBe(null);
    expect(await unlockTerms({ ...orderPlace(v), text: v.text, key: newTermsKey() })).toBe(null);
  });
});
