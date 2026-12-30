/**
 * Private offers travel inside a link (Z2): chain id + the whole offer + the seller's signature + the terms text. No
 * Zenland server stores them.
 *
 * Invariant: a link carries nothing the buyer has to trust. Every offer field is covered by the seller's signature
 * (or by the seller's on-chain approval), so a link edited in transit no longer verifies (`checkOfferAuthorisation`);
 * the chain id is also inside the signed digest. The terms text is covered through `offer.termsHash` (spec D16):
 * check it with `offerTermsMatch` (terms.ts). A decoded link must pass both checks before it is shown as valid.
 *
 * Invariant: one offer has one link. Decoding re-encodes the result and refuses anything that isn't byte-for-byte
 * what `encodeOfferLink` makes (no trailing bytes, no padded numbers, no other compression of the same bytes).
 *
 * Formats (the first byte after base64url tells them apart):
 * - 3 (made today, Z20 b): `0x03 ‖ deflate-raw(packed)`, where packed is the fields one after another: numbers as
 *   minimal LEB128 varints, addresses 20 bytes, hashes 32 bytes, strings and the signature as varint length + bytes.
 *   A NYKNYC seller's 6492 signature is mostly ABI zero padding, so this is ~3× shorter than format 2.
 *   Compression is fflate's (pinned), the same bytes in every browser and in Node, which keeps one offer = one link.
 * - 2 (links made before 2026-12-19, still opened): `abi.encode(2, chainId, Offer, signature, terms)`; it starts with
 *   a 0x00 byte (the uint256 2).
 */

import { deflateSync, inflateSync } from "fflate";
import { decodeAbiParameters, encodeAbiParameters, getAddress, type Hex } from "viem";
import type { Offer } from "./offer";

/** Format 2's ABI packing (still decoded). 2 = terms text added. */
const LINK_FORMAT_ABI = 2n;
/** Bump if the packing changes; old links then fail to decode instead of decoding wrong. */
const LINK_FORMAT = 3;
/** Most bytes a format-3 link may inflate to (terms ≤ 20,000 + signature + offer, with room); guards against zip bombs. */
const MAX_PACKED_BYTES = 64 * 1024;
/** Longest link accepted, in characters (format 2 of the largest offer is ~40k). */
const MAX_LINK_CHARS = 100_000;
/** fflate's level 9 is deterministic: the same packed bytes always give the same link. */
const DEFLATE_LEVEL = 9;
const UINT256_MAX = (1n << 256n) - 1n;

const OFFER_TUPLE = {
  type: "tuple",
  components: [
    { name: "seller", type: "address" },
    { name: "buyer", type: "address" },
    { name: "token", type: "address" },
    { name: "amount", type: "uint256" },
    { name: "agent", type: "address" },
    { name: "agentAssignmentFeeBps", type: "uint256" },
    { name: "agentDisputeFeeBps", type: "uint256" },
    { name: "buyerProtectionTime", type: "uint256" },
    { name: "termsHash", type: "bytes32" },
    { name: "title", type: "string" },
    { name: "salt", type: "bytes32" },
    { name: "validUntil", type: "uint256" },
    { name: "version", type: "uint256" },
    { name: "openMarket", type: "bool" },
  ],
} as const;

const LINK_PARAMS = [
  { type: "uint256" },
  { type: "uint256" },
  OFFER_TUPLE,
  { type: "bytes" },
  { type: "string" },
] as const;

export interface OfferLinkPayload {
  chainId: number;
  offer: Offer;
  /** "0x" when the seller approved the offer on-chain instead of signing (spec §3.2) */
  signature: Hex;
  /** The agreement's markdown text; `offer.termsHash` commits to it (terms.ts). "" = title and numbers only. */
  terms: string;
}

function toBase64Url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(s: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]*$/.test(s)) throw new Error("offer link: not base64url");
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (s.length % 4)) % 4);
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function bytesToHex(bytes: Uint8Array): Hex {
  return `0x${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

function hexToBytes(hex: Hex): Uint8Array {
  const out = new Uint8Array((hex.length - 2) / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(2 + i * 2, 4 + i * 2), 16);
  return out;
}

/** Writes the packed form of format 3 (see the file's comment). */
class Packer {
  private parts: number[] = [];
  uint(v: bigint): void {
    if (v < 0n || v > UINT256_MAX) throw new Error("offer link: number out of range");
    do {
      const low = Number(v & 0x7fn);
      v >>= 7n;
      this.parts.push(v ? low | 0x80 : low);
    } while (v);
  }
  fixed(hex: Hex, size: number): void {
    const bytes = hexToBytes(hex);
    if (bytes.length !== size) throw new Error("offer link: wrong field size");
    for (const b of bytes) this.parts.push(b);
  }
  bytes(data: Uint8Array): void {
    this.uint(BigInt(data.length));
    for (const b of data) this.parts.push(b);
  }
  done(): Uint8Array {
    return Uint8Array.from(this.parts);
  }
}

/** Reads format 3's packed form; throws on anything short. Minimality is left to the re-encode check. */
class Unpacker {
  private at = 0;
  private readonly data: Uint8Array;
  constructor(data: Uint8Array) {
    this.data = data;
  }
  uint(): bigint {
    let v = 0n;
    for (let shift = 0n; ; shift += 7n) {
      if (shift > 256n) throw new Error("offer link: number too long");
      const b = this.take(1)[0];
      v |= BigInt(b & 0x7f) << shift;
      if (!(b & 0x80)) break;
    }
    if (v > UINT256_MAX) throw new Error("offer link: number out of range");
    return v;
  }
  fixed(size: number): Hex {
    return bytesToHex(this.take(size));
  }
  bytes(): Uint8Array {
    const n = this.uint();
    if (n > BigInt(this.data.length)) throw new Error("offer link: truncated");
    return this.take(Number(n));
  }
  end(): void {
    if (this.at !== this.data.length) throw new Error("offer link: trailing bytes");
  }
  private take(n: number): Uint8Array {
    if (this.at + n > this.data.length) throw new Error("offer link: truncated");
    const out = this.data.subarray(this.at, this.at + n);
    this.at += n;
    return out;
  }
}

const utf8 = new TextEncoder();
const strictUtf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function pack({ chainId, offer, signature, terms }: OfferLinkPayload): Uint8Array {
  const p = new Packer();
  p.uint(BigInt(chainId));
  p.fixed(offer.seller, 20);
  p.fixed(offer.buyer, 20);
  p.fixed(offer.token, 20);
  p.uint(offer.amount);
  p.fixed(offer.agent, 20);
  p.uint(offer.agentAssignmentFeeBps);
  p.uint(offer.agentDisputeFeeBps);
  p.uint(offer.buyerProtectionTime);
  p.fixed(offer.termsHash, 32);
  p.bytes(utf8.encode(offer.title));
  p.fixed(offer.salt, 32);
  p.uint(offer.validUntil);
  p.uint(offer.version);
  p.uint(offer.openMarket ? 1n : 0n);
  p.bytes(hexToBytes(signature));
  p.bytes(utf8.encode(terms));
  return p.done();
}

function unpack(data: Uint8Array): OfferLinkPayload {
  const u = new Unpacker(data);
  const chainId = u.uint();
  if (chainId === 0n || chainId > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("offer link: bad chain id");
  const seller = getAddress(u.fixed(20));
  const buyer = getAddress(u.fixed(20));
  const token = getAddress(u.fixed(20));
  const amount = u.uint();
  const agent = getAddress(u.fixed(20));
  const agentAssignmentFeeBps = u.uint();
  const agentDisputeFeeBps = u.uint();
  const buyerProtectionTime = u.uint();
  const termsHash = u.fixed(32);
  const title = strictUtf8.decode(u.bytes());
  const salt = u.fixed(32);
  const validUntil = u.uint();
  const version = u.uint();
  const flag = u.uint();
  if (flag > 1n) throw new Error("offer link: bad flag");
  const signature = bytesToHex(u.bytes());
  const terms = strictUtf8.decode(u.bytes());
  u.end();
  const offer: Offer = {
    seller,
    buyer,
    token,
    amount,
    agent,
    agentAssignmentFeeBps,
    agentDisputeFeeBps,
    buyerProtectionTime,
    termsHash,
    title,
    salt,
    validUntil,
    version,
    openMarket: flag === 1n,
  };
  return { chainId: Number(chainId), offer, signature, terms };
}

/** The URL-safe string to put in a link (e.g. `https://zen.land/o#<this>`). Always format 3. */
export function encodeOfferLink(payload: OfferLinkPayload): string {
  const packed = deflateSync(pack(payload), { level: DEFLATE_LEVEL });
  const out = new Uint8Array(packed.length + 1);
  out[0] = LINK_FORMAT;
  out.set(packed, 1);
  return toBase64Url(out);
}

/** Decodes a link made by `encodeOfferLink` (format 3) or an older format-2 link. Throws on anything else. Verify the result before trusting it. */
export function decodeOfferLink(link: string): OfferLinkPayload {
  if (link.length > MAX_LINK_CHARS) throw new Error("offer link: too long");
  const bytes = fromBase64Url(link);
  if (bytes.length === 0) throw new Error("offer link: empty");
  if (bytes[0] === 0) return decodeAbiLink(bytesToHex(bytes));
  if (bytes[0] !== LINK_FORMAT) throw new Error(`offer link: unknown format ${bytes[0]}`);
  let packed: Uint8Array;
  try {
    packed = inflateSync(bytes.subarray(1), { out: new Uint8Array(MAX_PACKED_BYTES + 1) });
  } catch {
    throw new Error("offer link: not compressed data");
  }
  if (packed.length > MAX_PACKED_BYTES) throw new Error("offer link: too large");
  const payload = unpack(packed);
  // One offer = one link: only exactly what encodeOfferLink makes (minimal numbers, this compression, no extra bytes).
  if (encodeOfferLink(payload) !== link) throw new Error("offer link: not canonical");
  return payload;
}

function decodeAbiLink(bytes: Hex): OfferLinkPayload {
  const [format, chainId, raw, signature, terms] = decodeAbiParameters(LINK_PARAMS, bytes);
  // Only the canonical packing is accepted (no trailing or padded bytes), so one offer has one format-2 link.
  if (encodeAbiParameters(LINK_PARAMS, [format, chainId, raw, signature, terms]) !== bytes) {
    throw new Error("offer link: not canonical");
  }
  if (format !== LINK_FORMAT_ABI) throw new Error(`offer link: unknown format ${format}`);
  if (chainId === 0n || chainId > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("offer link: bad chain id");
  const offer: Offer = {
    ...raw,
    seller: getAddress(raw.seller),
    buyer: getAddress(raw.buyer),
    token: getAddress(raw.token),
    agent: getAddress(raw.agent),
  };
  return { chainId: Number(chainId), offer, signature, terms };
}

/** Format 2 as links were made before 2026-12-19; kept only so tests can check old links still open. */
export function encodeOfferLinkV2({ chainId, offer, signature, terms }: OfferLinkPayload): string {
  const encoded = encodeAbiParameters(LINK_PARAMS, [LINK_FORMAT_ABI, BigInt(chainId), offer, signature, terms]);
  return toBase64Url(hexToBytes(encoded));
}
