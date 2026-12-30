/**
 * Locked terms (v2-plan S3a/S3b): a private offer's terms text saved on-chain encrypted, so its short link
 * `/d/<escrow>#<key>` stays short (105 characters for any seller) and the terms stay private. The key is only in the
 * link's `#` part, which browsers never send to a server.
 *
 * Format (frozen: test/fixtures/locked-terms-vectors.json; a change needs a new prefix, old texts must still open):
 *   text = "zl1." + base64url( iv[12] ‖ AES-256-GCM( deflate-raw(utf8(normalizeTerms(terms))) ) incl. its 16-byte tag )
 *   AAD  = utf8("zenland.terms.1") ‖ chainId (32 bytes, big-endian) ‖ factory (20 bytes) ‖ offerHash (32 bytes)
 *   key  = 32 random bytes, base64url without padding (43 characters)
 * A buyer's private order (v2-plan S3c, core spec D24) uses the same text and key, sent with `createOrder`; only the
 * AAD differs (frozen: test/fixtures/locked-order-terms-vectors.json):
 *   AAD  = utf8("zenland.order.1") ‖ chainId (32 bytes, big-endian) ‖ factory (20 bytes) ‖ escrow (20 bytes)
 *
 * Invariants:
 * - The AAD ties a text to one offer (or one order's escrow) on one chain's factory: a text copied to another offer,
 *   order, chain or factory won't open, whatever the key; an offer's text never opens as an order's or the reverse.
 * - Opening is not trusting: the opened text must still rebuild the offer's signed `termsHash` (`offerTermsMatch`),
 *   or the order's (`orderListingText`), before anyone is shown it as the terms (`offerPrivateText` and
 *   `orderPrivateText` do both).
 * - Never two texts with one key and one iv: `lockTerms` draws a fresh random iv every time.
 * - A locked text fits the factory's cap (MAX_LISTING_TERMS_BYTES); the plain text inside keeps MAX_TERMS_BYTES.
 */

import { deflateSync, inflateSync } from "fflate";
import { getAddress, type Address, type Hex } from "viem";
import { hashOffer, type Offer } from "./offer";
import {
  MAX_LISTING_TERMS_BYTES,
  MAX_TERMS_BYTES,
  normalizeTerms,
  offerListingText,
  offerTermsMatch,
  orderListingText,
  type OrderTermsSource,
} from "./terms";

export const LOCKED_TERMS_PREFIX = "zl1.";
/** Length of a key in a link (32 bytes in base64url, no padding). */
export const TERMS_KEY_CHARS = 43;
const AAD_TAG = "zenland.terms.1";
const ORDER_AAD_TAG = "zenland.order.1";
const IV_BYTES = 12;
const GCM_TAG_BYTES = 16;
const KEY_BYTES = 32;
/** fflate's level 9 is deterministic, so the vectors hold in every browser and in Node. */
const DEFLATE_LEVEL = 9;

/** Which offer, or which order, a locked text belongs to: the AAD. */
export type LockedTermsPlace =
  | {
      chainId: number;
      factory: Address;
      /** The offer's EIP-712 hash (`hashOffer`, = the factory's `hashOffer`, the store's offer row id) */
      offerHash: Hex;
    }
  | {
      chainId: number;
      factory: Address;
      /** A private order's escrow (the address `createOrder` makes: `predictOrderEscrow`, the store's row id) */
      escrow: Address;
    };

function toBase64Url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(s: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]*$/.test(s) || s.length % 4 === 1) return null;
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (s.length % 4)) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function hexBytes(hex: string, size: number): Uint8Array {
  const clean = hex.replace(/^0x/, "").padStart(size * 2, "0");
  if (clean.length !== size * 2 || !/^[0-9a-fA-F]*$/.test(clean)) throw new Error("locked terms: bad field");
  const out = new Uint8Array(size);
  for (let i = 0; i < size; i++) out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function aad(place: LockedTermsPlace): Uint8Array {
  const isOffer = "offerHash" in place;
  const tag = new TextEncoder().encode(isOffer ? AAD_TAG : ORDER_AAD_TAG);
  const id = isOffer ? hexBytes(place.offerHash, 32) : hexBytes(getAddress(place.escrow), 20);
  const out = new Uint8Array(tag.length + 32 + 20 + id.length);
  out.set(tag, 0);
  out.set(hexBytes(BigInt(place.chainId).toString(16), 32), tag.length);
  out.set(hexBytes(getAddress(place.factory), 20), tag.length + 32);
  out.set(id, tag.length + 52);
  return out;
}

/** The 32 key bytes from a link's `#` part, or null when it isn't a key. */
function keyBytes(key: string): Uint8Array | null {
  if (key.length !== TERMS_KEY_CHARS) return null;
  const bytes = fromBase64Url(key);
  // Only the canonical spelling: the last character carries 2 unused bits, which must be 0 (one key = one link).
  return bytes && bytes.length === KEY_BYTES && toBase64Url(bytes) === key ? bytes : null;
}

/** A fresh random key for one offer's locked terms. */
export function newTermsKey(): string {
  return toBase64Url(crypto.getRandomValues(new Uint8Array(KEY_BYTES)));
}

export function isTermsKey(key: string): boolean {
  return keyBytes(key) !== null;
}

export function isLockedTerms(text: string): boolean {
  return text.startsWith(LOCKED_TERMS_PREFIX);
}

function packedTerms(terms: string): Uint8Array {
  const plain = new TextEncoder().encode(normalizeTerms(terms));
  if (plain.length > MAX_TERMS_BYTES) throw new Error(`terms longer than ${MAX_TERMS_BYTES} bytes`);
  return deflateSync(plain, { level: DEFLATE_LEVEL });
}

/** The on-chain length of these terms once locked (the same for every key and iv). */
export function lockedTermsLength(terms: string): number {
  const blob = IV_BYTES + packedTerms(terms).length + GCM_TAG_BYTES;
  return LOCKED_TERMS_PREFIX.length + Math.ceil((blob * 4) / 3);
}

/** Whether these terms, locked, fit the factory's text cap (else only the long link can carry them). */
export function lockedTermsFit(terms: string): boolean {
  return lockedTermsLength(terms) <= MAX_LISTING_TERMS_BYTES;
}

/**
 * `lockTerms` with a chosen iv. Only for the frozen vectors: a real text must never reuse a key's iv.
 * @internal not exported from the package
 */
export async function lockTermsWithIv(args: LockedTermsPlace & { terms: string; key: string; iv: Uint8Array }): Promise<string> {
  const raw = keyBytes(args.key);
  if (!raw) throw new Error("locked terms: bad key");
  if (args.iv.length !== IV_BYTES) throw new Error("locked terms: bad iv");
  const key = await crypto.subtle.importKey("raw", raw as BufferSource, "AES-GCM", false, ["encrypt"]);
  const sealed = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: args.iv as BufferSource, additionalData: aad(args) as BufferSource },
      key,
      packedTerms(args.terms) as BufferSource,
    ),
  );
  const blob = new Uint8Array(IV_BYTES + sealed.length);
  blob.set(args.iv);
  blob.set(sealed, IV_BYTES);
  const text = LOCKED_TERMS_PREFIX + toBase64Url(blob);
  if (text.length > MAX_LISTING_TERMS_BYTES) throw new Error(`locked terms longer than ${MAX_LISTING_TERMS_BYTES} bytes`);
  return text;
}

/**
 * The text to publish with a private offer (`publishOffer(offer, signature, text)`), or to send with a private order
 * (`createOrder(params, text)`). Throws if it won't fit the cap.
 */
export function lockTerms(args: LockedTermsPlace & { terms: string; key: string }): Promise<string> {
  return lockTermsWithIv({ ...args, iv: crypto.getRandomValues(new Uint8Array(IV_BYTES)) });
}

/**
 * The plain text inside a locked text, or null when the key doesn't open it, it belongs to another offer, chain or
 * factory, or it isn't a locked text at all. Does NOT check the text against the offer: use `offerPrivateText`.
 */
export async function unlockTerms(args: LockedTermsPlace & { text: string; key: string }): Promise<string | null> {
  const raw = keyBytes(args.key);
  if (!raw || !isLockedTerms(args.text) || args.text.length > MAX_LISTING_TERMS_BYTES) return null;
  const blob = fromBase64Url(args.text.slice(LOCKED_TERMS_PREFIX.length));
  if (!blob || blob.length < IV_BYTES + GCM_TAG_BYTES) return null;
  try {
    const key = await crypto.subtle.importKey("raw", raw as BufferSource, "AES-GCM", false, ["decrypt"]);
    const packed = new Uint8Array(
      await crypto.subtle.decrypt(
        { name: "AES-GCM", iv: blob.subarray(0, IV_BYTES) as BufferSource, additionalData: aad(args) as BufferSource },
        key,
        blob.subarray(IV_BYTES) as BufferSource,
      ),
    );
    // Room for one byte more than allowed, so an oversized text is seen and refused (no zip bomb either).
    const plain = inflateSync(packed, { out: new Uint8Array(MAX_TERMS_BYTES + 1) });
    if (plain.length > MAX_TERMS_BYTES) return null;
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(plain);
  } catch {
    return null;
  }
}

/**
 * What a private offer's short link shows as its terms:
 * - `ok`: a text that rebuilds the signed `termsHash`: a plain one the chain carried (T7's public short link) or a
 *   locked one the key opened (`locked` says which);
 * - `no-key`: the chain has locked texts for it but the link has no key (or a malformed one): the link was cut;
 * - `wrong-key`: the key opens none of them;
 * - `not-signed`: the key opens a text, but not one the seller signed (never shown as the terms);
 * - `none`: nothing on-chain anyone could check.
 */
export type PrivateTerms =
  | { status: "ok"; terms: string; locked: boolean }
  | { status: "no-key" | "wrong-key" | "not-signed" | "none" };

export async function offerPrivateText(args: {
  chainId: number;
  factory: Address;
  /** escrow implementation for `offer.version` (factory `escrowImplementations(version)`) */
  implementation: Address;
  offer: Offer;
  /** the store's OfferRow.termsTexts (plain texts that already rebuild the hash) */
  termsTexts: readonly string[];
  /** the store's OfferRow.lockedTexts */
  lockedTexts: readonly string[];
  /** the link's `#` part without "#"; "" or null when there is none */
  key: string | null;
}): Promise<PrivateTerms> {
  const plain = offerListingText(args);
  // "" = the signed hash commits to no text (title and numbers only): nothing is locked then.
  if (plain !== null) return { status: "ok", terms: plain, locked: false };
  if (args.lockedTexts.length === 0) return { status: "none" };
  if (!args.key || !isTermsKey(args.key)) return { status: "no-key" };
  const offerHash = hashOffer(args.offer, args);
  let opened = false;
  for (const text of args.lockedTexts) {
    const terms = await unlockTerms({ chainId: args.chainId, factory: args.factory, offerHash, text, key: args.key });
    if (terms === null) continue;
    opened = true;
    if (offerTermsMatch({ ...args, terms }).ok) return { status: "ok", terms, locked: true };
  }
  return { status: opened ? "not-signed" : "wrong-key" };
}

/**
 * What a private order's short link (`/d/<escrow>#<key>`) shows as its terms (v2-plan S3c, core spec D24): the same
 * answers as `offerPrivateText`, from the one text `createOrder` carried (the store's `EscrowRow.orderTerms`).
 * - `ok`: a plain text that rebuilds the order's `termsHash`, or the locked one the key opened and that rebuilds it;
 * - `no-key` / `wrong-key` / `not-signed`: as for offers (`not-signed` = it opens, but isn't what `termsHash` commits to);
 * - `none`: the order carried no text anyone could check (an order from before D24, or a long-link order).
 */
export async function orderPrivateText(args: {
  chainId: number;
  factory: Address;
  /** the store's row of the order (`EscrowRow`: `orderTerms` holds the text createOrder carried) */
  order: OrderTermsSource;
  /** the link's `#` part without "#"; "" or null when there is none */
  key: string | null;
}): Promise<PrivateTerms> {
  const plain = orderListingText(args);
  if (plain !== null) return { status: "ok", terms: plain, locked: false };
  const extra = args.order.orderTerms;
  if (!extra || !isLockedTerms(extra.text)) return { status: "none" };
  if (!args.key || !isTermsKey(args.key)) return { status: "no-key" };
  const escrow = getAddress(args.order.id);
  const terms = await unlockTerms({ chainId: args.chainId, factory: args.factory, escrow, text: extra.text, key: args.key });
  if (terms === null) return { status: "wrong-key" };
  const opened = orderListingText({ ...args, order: { ...args.order, orderTerms: { ...extra, text: terms } } });
  return opened === null ? { status: "not-signed" } : { status: "ok", terms, locked: true };
}
