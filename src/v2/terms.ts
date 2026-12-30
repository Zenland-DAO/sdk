/**
 * The v2 terms document and `termsHash`. Mirror of pdf-service's `src/v2/terms-document.ts`.
 *
 *   termsHash = keccak256(utf8(termsDocument(agreement)))
 *
 * Why not the hash of the PDF (as v1): a v2 offer is signed before the buyer has any PDF, and the PDF never travels
 * (the link carries the offer, the signature and the terms text). The buyer's browser rebuilds this document from
 * what the link carries and compares hashes; no server, and no dependence on the Chrome build that printed a PDF.
 * The PDF from pdf-service attaches this exact document (`zenland-terms.v2.json`) and prints it.
 *
 * Invariants (both repos test them against the same vectors, test/fixtures/terms-vectors.json):
 * - The document holds every signed field of the offer/order except `termsHash` itself (and an order's
 *   `expectedEscrow`), plus `schema`, `kind`, chain id, factory, predicted escrow address and the terms text.
 * - Encoding: JSON, keys sorted at every level, no whitespace; addresses EIP-55; integers as decimal strings; `salt`
 *   lowercase hex; `openMarket` a JSON boolean; CRLF/CR in the text become LF.
 * - Any change here changes every hash: bump TERMS_SCHEMA_V2 and change both repos together.
 */

import { getAddress, keccak256, stringToHex, type Address, type Hex } from "viem";
import { predictOfferEscrow, type Offer, type OrderParams } from "./offer";

export const TERMS_SCHEMA_V2 = "zenland.terms.v2";
/** pdf-service refuses longer text; the text rides inside the offer link. */
export const MAX_TERMS_BYTES = 20_000;
/**
 * A market listing's text is emitted on-chain: the factory refuses more than this many UTF-8 bytes
 * (`MAX_TERMS_TEXT_LENGTH`). A listed offer or order must keep its text within it; private links keep MAX_TERMS_BYTES.
 */
export const MAX_LISTING_TERMS_BYTES = 10_000;

export type OfferTermsFields = Omit<Offer, "termsHash">;
/** An order's fields as the buyer signs them by sending `createOrder`, plus the buyer (msg.sender). */
export type OrderTermsFields = Omit<OrderParams, "termsHash" | "expectedEscrow"> & { buyer: Address };

interface AgreementBase {
  chainId: number;
  /** The factory proxy on that chain (V2_FACTORY on the 4 production chains). */
  factory: Address;
  /** Predicted escrow address (predictOfferEscrow / predictOrderEscrow). */
  escrow: Address;
  /** Markdown, as the parties agreed. */
  terms: string;
}

export type TermsAgreement =
  | (AgreementBase & { kind: "offer"; offer: OfferTermsFields })
  | (AgreementBase & { kind: "order"; order: OrderTermsFields });

/**
 * Text as it survives UTF-8. Half an emoji (a lone surrogate, e.g. a text cut in the middle of one) has no UTF-8 form:
 * links, signatures and contract calls all carry U+FFFD in its place, so the hash must be made of that too.
 */
function wellFormed(text: string): string {
  return text.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]|[\uD800-\uDFFF]/g, (m) => (m.length === 2 ? m : "\uFFFD"));
}

export function normalizeTerms(text: string): string {
  return wellFormed(text).replace(/\r\n?/g, "\n");
}

type Json = string | boolean | { [k: string]: Json };

function canonical(v: Json): string {
  if (typeof v !== "object") return JSON.stringify(v);
  const keys = Object.keys(v).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(",")}}`;
}

/** The exact string whose keccak256 is `termsHash`. Throws if the text is longer than MAX_TERMS_BYTES. */
export function termsDocument(a: TermsAgreement): string {
  const terms = normalizeTerms(a.terms);
  if (new TextEncoder().encode(terms).length > MAX_TERMS_BYTES) {
    throw new Error(`terms longer than ${MAX_TERMS_BYTES} bytes`);
  }
  const f = a.kind === "offer" ? a.offer : a.order;
  const fields: Record<string, Json> = {
    buyer: getAddress(f.buyer),
    seller: getAddress(f.seller),
    token: getAddress(f.token),
    amount: f.amount.toString(),
    agent: getAddress(f.agent),
    agentAssignmentFeeBps: f.agentAssignmentFeeBps.toString(),
    agentDisputeFeeBps: f.agentDisputeFeeBps.toString(),
    buyerProtectionTime: f.buyerProtectionTime.toString(),
    title: wellFormed(f.title),
    salt: f.salt.toLowerCase(),
    version: f.version.toString(),
    openMarket: f.openMarket,
  };
  if (a.kind === "offer") fields.validUntil = a.offer.validUntil.toString();

  return canonical({
    schema: TERMS_SCHEMA_V2,
    kind: a.kind,
    chainId: String(a.chainId),
    factory: getAddress(a.factory),
    escrow: getAddress(a.escrow),
    terms,
    [a.kind]: fields,
  });
}

/** keccak256 of the terms document: the value for `Offer.termsHash` / `OrderParams.termsHash`. */
export function termsHash(a: TermsAgreement): Hex {
  return keccak256(stringToHex(termsDocument(a)));
}

/**
 * Does this offer's `termsHash` commit to this text? Rebuilds the document from the offer itself, the chain, the
 * factory and the escrow address it predicts (never from an address the link claims), and compares.
 */
export function offerTermsMatch(args: {
  chainId: number;
  factory: Address;
  /** escrow implementation for `offer.version` (factory `escrowImplementations(version)`) */
  implementation: Address;
  offer: Offer;
  terms: string;
}): { ok: boolean; expected: Hex; escrow: Address } {
  const { termsHash: signed, ...fields } = args.offer;
  const escrow = predictOfferEscrow(args.offer, args.factory, args.implementation);
  const expected = termsHash({
    kind: "offer",
    chainId: args.chainId,
    factory: args.factory,
    escrow,
    terms: args.terms,
    offer: fields,
  });
  return { ok: expected === signed.toLowerCase(), expected, escrow };
}

/**
 * The terms text of a market offer: the first text the chain carried for it (OfferTermsText, kept by the store as
 * `termsTexts`) that rebuilds its `termsHash`, else "" when the hash commits to an empty text, else null: no text
 * anyone can check, so the offer must not be shown as a listing with terms.
 * @param implementation escrow implementation for `offer.version` (factory `escrowImplementations(version)`)
 */
export function offerListingText(args: {
  chainId: number;
  factory: Address;
  implementation: Address;
  offer: Offer;
  termsTexts: readonly string[];
}): string | null {
  for (const terms of [...args.termsTexts, ""]) {
    if (offerTermsMatch({ ...args, terms }).ok) return terms;
  }
  return null;
}

/** The parts of an order's row (store `EscrowRow`) its terms document is rebuilt from. */
export interface OrderTermsSource {
  id: string;
  buyer: string;
  token: string;
  amount: bigint;
  agent: string | null;
  agentDisputeFeeBps: number | null;
  buyerProtectionTime: bigint;
  termsHash: string;
  title: string | null;
  version: number;
  openMarket: boolean;
  orderTerms: { text: string; salt: string; agentAssignmentFeeBps: number; seller: string } | null;
}

/**
 * The terms text of an open-market order: OrderTermsText's text if it rebuilds the order's `termsHash`, "" when the
 * order emitted none and the hash commits to an empty text, else null (no checkable text).
 */
export function orderListingText(args: { chainId: number; factory: Address; order: OrderTermsSource }): string | null {
  const o = args.order;
  const extra = o.orderTerms;
  // Without OrderTermsText the salt and assignment bps aren't on-chain, so not even "" can be checked.
  if (!extra) return null;
  const expected = termsHash({
    kind: "order",
    chainId: args.chainId,
    factory: args.factory,
    escrow: o.id as Address,
    terms: extra.text,
    order: {
      buyer: o.buyer as Address,
      seller: extra.seller as Address,
      token: o.token as Address,
      amount: o.amount,
      agent: (o.agent ?? ZERO) as Address,
      agentAssignmentFeeBps: BigInt(extra.agentAssignmentFeeBps),
      agentDisputeFeeBps: BigInt(o.agentDisputeFeeBps ?? 0),
      buyerProtectionTime: o.buyerProtectionTime,
      title: o.title ?? "",
      salt: extra.salt as Hex,
      version: BigInt(o.version),
      openMarket: o.openMarket,
    },
  });
  return expected === o.termsHash.toLowerCase() ? extra.text : null;
}

const ZERO = "0x0000000000000000000000000000000000000000";
