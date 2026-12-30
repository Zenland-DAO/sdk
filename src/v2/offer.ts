/**
 * Seller offers and buyer orders, off-chain side (core/docs/v2-spec.md §2, §3, §4).
 *
 * Invariants (each has a test in test/v2/offer.test.ts against vectors recorded from core's contracts):
 * - `hashOffer` here == the factory's `hashOffer(offer)`: EIP-712 with domain ("Zenland", "2", chainId, factory).
 *   The chain id and factory are in the digest, so a signature for one chain can't be used on another (R7).
 * - `finalSalt` == the factory's `finalSaltFor(role, salt, creator)` = keccak256(abi.encode(role, salt, creator)).
 * - `predictEscrowAddress` == the factory's `predictEscrow(role, salt, creator, version)` for the same implementation.
 * - `checkOfferTerms` refuses everything `acceptOffer` refuses on terms alone (spec §3.5 checks 1–4, minus the
 *   token whitelist and minimum, which only the chain's FeeManager knows): a link that fails it can never be paid.
 * - The SDK never builds a smart wallet's signature wrapping (Kernel, spec §3.3): the wallet's `signTypedData` returns
 *   the bytes, and `verifyOfferSignature` accepts EOA, ERC-1271 and ERC-6492 (undeployed wallet) signatures.
 * - `verifyOfferSignature` decides as the factory's `_signatureValid` (spec §3.3, D17): nothing above
 *   `MAX_SIGNATURE_BYTES`; outside a 6492 envelope the seller's key first (so an EIP-7702 account's plain signature
 *   counts whatever its delegate does), then ERC-1271.
 * - The ERC-6492 helper (`isSigDeployer`) is never a party: `checkOfferTerms` / `checkOrderTerms` say PARTY_IS_HELPER.
 */

import {
  concat,
  decodeAbiParameters,
  encodeAbiParameters,
  encodeFunctionData,
  isAddressEqual,
  isErc6492Signature,
  recoverAddress,
  getContractAddress,
  hashTypedData,
  hexToBigInt,
  parseAbi,
  slice,
  keccak256,
  size,
  toBytes,
  toHex,
  zeroAddress,
  type Address,
  type Client,
  type Hex,
} from "viem";
import { call, getCode, readContract, verifyHash } from "viem/actions";
import { escrowFactoryV2Abi } from "./abis";
import { isSigDeployer } from "./chains";

/** keccak256("zenland.v2.offer"): escrows created from a seller's offer (creator = seller). */
export const ROLE_OFFER: Hex = keccak256(toHex("zenland.v2.offer"));
/** keccak256("zenland.v2.order"): escrows created by a buyer's order (creator = buyer). */
export const ROLE_ORDER: Hex = keccak256(toHex("zenland.v2.order"));

/** Contract limits (EscrowFactoryV2 constants). */
export const MAX_TITLE_BYTES = 120;
export const MAX_AGENT_FEE_BPS = 1000n;
export const MIN_BUYER_PROTECTION_TIME = 86_400n;
/** `MAX_BUYER_PROTECTION_TIME` (D18): 365 days; in an order the buyer writes it and the seller can't claim before. */
export const MAX_BUYER_PROTECTION_TIME = 365n * 86_400n;
/** `MAX_SIGNATURE_LENGTH`: longer offer signatures are refused (D17). A NYKNYC 6492 signature is 1.6–2.4 KB. */
export const MAX_SIGNATURE_BYTES = 8192;

/** Exactly the Solidity `Offer` struct (spec §3.1). Field order matters: it is the EIP-712 type. */
export interface Offer {
  seller: Address;
  /** zeroAddress = whoever has the link, or anyone on the open market */
  buyer: Address;
  token: Address;
  /** What the seller receives on release, in token units */
  amount: bigint;
  /** zeroAddress = no agent */
  agent: Address;
  agentAssignmentFeeBps: bigint;
  agentDisputeFeeBps: bigint;
  buyerProtectionTime: bigint;
  termsHash: Hex;
  /** ≤ 120 bytes UTF-8, signed (D13) */
  title: string;
  salt: Hex;
  /** Unix seconds; accept reverts after it */
  validUntil: bigint;
  version: bigint;
  openMarket: boolean;
}

/** Exactly the Solidity `OrderParams` struct (spec §4.1). */
export interface OrderParams {
  salt: Hex;
  /** zeroAddress = open order (sellers apply) */
  seller: Address;
  token: Address;
  amount: bigint;
  agent: Address;
  agentAssignmentFeeBps: bigint;
  agentDisputeFeeBps: bigint;
  buyerProtectionTime: bigint;
  termsHash: Hex;
  title: string;
  version: bigint;
  /** zeroAddress = skip the check */
  expectedEscrow: Address;
  openMarket: boolean;
}

/** The EIP-712 `Offer` type, field for field as the spec's type string (typehash 0xca40d6be…c9b3). */
export const OFFER_TYPES = {
  Offer: [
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

/** Where an offer is valid: one chain, one factory. */
export interface OfferContext {
  chainId: number;
  factory: Address;
}

export function offerDomain({ chainId, factory }: OfferContext) {
  return { name: "Zenland", version: "2", chainId, verifyingContract: factory } as const;
}

/** What to pass to a wallet's `signTypedData` (viem/wagmi shape). */
export function offerTypedData(offer: Offer, ctx: OfferContext) {
  return { domain: offerDomain(ctx), types: OFFER_TYPES, primaryType: "Offer" as const, message: offer };
}

/** The EIP-712 digest the seller signs = the factory's `hashOffer(offer)`. */
export function hashOffer(offer: Offer, ctx: OfferContext): Hex {
  return hashTypedData(offerTypedData(offer, ctx));
}

/** A fresh random 32-byte salt (one per offer or order). */
export function randomSalt(): Hex {
  return toHex(crypto.getRandomValues(new Uint8Array(32)));
}

/** The factory's `finalSaltFor(role, userSalt, creator)`. */
export function finalSalt(role: Hex, salt: Hex, creator: Address): Hex {
  return keccak256(
    encodeAbiParameters([{ type: "bytes32" }, { type: "bytes32" }, { type: "address" }], [role, salt, creator]),
  );
}

/** OpenZeppelin `Clones.predictDeterministicAddress(implementation, salt, deployer)` (EIP-1167 init code). */
export function predictCloneAddress(implementation: Address, salt: Hex, deployer: Address): Address {
  const initCode = concat([
    "0x3d602d80600a3d3981f3363d3d373d3d3d363d73",
    implementation,
    "0x5af43d82803e903d91602b57fd5bf3",
  ]);
  return getContractAddress({ opcode: "CREATE2", from: deployer, salt: toBytes(salt), bytecode: initCode });
}

/**
 * The escrow address an offer (creator = seller) or order (creator = buyer) gets, on any chain where `factory` has
 * `implementation` registered for the offer's version. The same inputs give the same address on every chain
 * (spec §2), so always show the chain next to it.
 */
export function predictEscrowAddress(args: {
  factory: Address;
  implementation: Address;
  role: Hex;
  salt: Hex;
  creator: Address;
}): Address {
  return predictCloneAddress(args.implementation, finalSalt(args.role, args.salt, args.creator), args.factory);
}

export function predictOfferEscrow(offer: Offer, factory: Address, implementation: Address): Address {
  return predictEscrowAddress({ factory, implementation, role: ROLE_OFFER, salt: offer.salt, creator: offer.seller });
}

export function predictOrderEscrow(
  order: Pick<OrderParams, "salt">,
  buyer: Address,
  factory: Address,
  implementation: Address,
): Address {
  return predictEscrowAddress({ factory, implementation, role: ROLE_ORDER, salt: order.salt, creator: buyer });
}

export type TermsProblem =
  | "SELLER_IS_ZERO"
  | "AMOUNT_IS_ZERO"
  | "TITLE_TOO_LONG"
  | "FEE_BPS_TOO_HIGH"
  | "FEE_WITHOUT_AGENT"
  | "PROTECTION_TOO_SHORT"
  | "PROTECTION_TOO_LONG"
  | "EXPIRED"
  | "AGENT_IS_SELLER"
  | "AGENT_IS_BUYER"
  | "SELLER_IS_BUYER"
  | "PARTY_IS_HELPER"
  | "NOT_V2";

/** UTF-8 byte length, as Solidity's `bytes(title).length` counts it. */
export function titleBytes(title: string): number {
  return new TextEncoder().encode(title).length;
}

function same(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

/**
 * Off-chain mirror of the factory's term checks for an offer (spec §3.5 checks 1–4). Empty array = acceptable as far
 * as the SDK can tell; the token whitelist and minimum amount still come from the chain (`quoteOffer`).
 *
 * Doesn't check who the offer is for: when `offer.buyer` is set, only that wallet can accept it.
 *
 * @param now unix seconds
 * @param taker the buyer about to accept, if known (checks the parties as `acceptOffer` would)
 */
export function checkOfferTerms(offer: Offer, opts: { now: bigint; taker?: Address }): TermsProblem[] {
  const problems: TermsProblem[] = [];
  if (same(offer.seller, zeroAddress)) problems.push("SELLER_IS_ZERO");
  if (offer.amount <= 0n) problems.push("AMOUNT_IS_ZERO");
  if (offer.version !== 2n) problems.push("NOT_V2");
  if (opts.now > offer.validUntil) problems.push("EXPIRED");
  problems.push(...checkSharedTerms(offer));
  if (!same(offer.agent, zeroAddress) && same(offer.agent, offer.seller)) problems.push("AGENT_IS_SELLER");
  const buyer = opts.taker ?? (same(offer.buyer, zeroAddress) ? undefined : offer.buyer);
  if (buyer) {
    if (same(buyer, offer.seller)) problems.push("SELLER_IS_BUYER");
    if (!same(offer.agent, zeroAddress) && same(offer.agent, buyer)) problems.push("AGENT_IS_BUYER");
  }
  if ([offer.seller, offer.agent, ...(buyer ? [buyer] : [])].some(isSigDeployer)) problems.push("PARTY_IS_HELPER");
  return problems;
}

/** Off-chain mirror of `createOrder`'s term checks (spec §4.1), for the buyer who will send it. */
export function checkOrderTerms(order: OrderParams, buyer: Address): TermsProblem[] {
  const problems: TermsProblem[] = [];
  if (order.amount <= 0n) problems.push("AMOUNT_IS_ZERO");
  if (order.version !== 2n) problems.push("NOT_V2");
  problems.push(...checkSharedTerms(order));
  const sellerSet = !same(order.seller, zeroAddress);
  const agentSet = !same(order.agent, zeroAddress);
  if (sellerSet && same(order.seller, buyer)) problems.push("SELLER_IS_BUYER");
  if (agentSet && same(order.agent, buyer)) problems.push("AGENT_IS_BUYER");
  if (agentSet && sellerSet && same(order.agent, order.seller)) problems.push("AGENT_IS_SELLER");
  if ([order.seller, order.agent, buyer].some(isSigDeployer)) problems.push("PARTY_IS_HELPER");
  return problems;
}

function checkSharedTerms(t: {
  agent: Address;
  agentAssignmentFeeBps: bigint;
  agentDisputeFeeBps: bigint;
  buyerProtectionTime: bigint;
  title: string;
}): TermsProblem[] {
  const problems: TermsProblem[] = [];
  if (titleBytes(t.title) > MAX_TITLE_BYTES) problems.push("TITLE_TOO_LONG");
  if (t.agentAssignmentFeeBps > MAX_AGENT_FEE_BPS || t.agentDisputeFeeBps > MAX_AGENT_FEE_BPS) {
    problems.push("FEE_BPS_TOO_HIGH");
  }
  if (same(t.agent, zeroAddress) && (t.agentAssignmentFeeBps !== 0n || t.agentDisputeFeeBps !== 0n)) {
    problems.push("FEE_WITHOUT_AGENT");
  }
  if (t.buyerProtectionTime < MIN_BUYER_PROTECTION_TIME) problems.push("PROTECTION_TOO_SHORT");
  if (t.buyerProtectionTime > MAX_BUYER_PROTECTION_TIME) problems.push("PROTECTION_TOO_LONG");
  return problems;
}

/** `offerStatus(seller, offerHash)` in the factory (spec §3.2). */
export type OfferStatus = "NONE" | "APPROVED" | "REVOKED";
const OFFER_STATUS: readonly OfferStatus[] = ["NONE", "APPROVED", "REVOKED"];

/** secp256k1 order / 2: OpenZeppelin's ECDSA.tryRecover refuses a larger `s` (the malleable twin). */
const SECP256K1_HALF_N = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n;
const ERC1271_MAGIC = "0x1626ba7e";
const erc1271Abi = parseAbi(["function isValidSignature(bytes32 hash, bytes signature) view returns (bytes4)"]);

/**
 * What OpenZeppelin 5's `ECDSA.tryRecover(hash, bytes)` takes: exactly 65 bytes, `s ≤ n/2`, `v ∈ {27, 28}`. viem's
 * recoverAddress also takes the high-s twin, `v` 0/1 and the 64-byte form; the factory doesn't (audit A-17).
 */
function factoryTakesEcdsa(signature: Hex): boolean {
  if (size(signature) !== 65) return false;
  const v = Number(hexToBigInt(slice(signature, 64, 65)));
  return (v === 27 || v === 28) && hexToBigInt(slice(signature, 32, 64)) <= SECP256K1_HALF_N;
}

/** The whole 32-byte word OpenZeppelin's `isValidERC1271SignatureNow` compares: the magic, then zeros. */
const ERC1271_MAGIC_WORD = `${ERC1271_MAGIC}${"0".repeat(56)}` as Hex;

/**
 * ERC-1271 as OpenZeppelin's `SignatureChecker.isValidERC1271SignatureNow` decides it (audit A-22): the raw answer
 * must be at least 32 bytes and its first word exactly `0x1626ba7e00…00`. A `bytes4` decode would also take
 * `0x1626ba7e` followed by other bytes, which the factory refuses.
 */
async function erc1271Valid(client: Client, seller: Address, hash: Hex, signature: Hex): Promise<boolean> {
  try {
    const { data } = await call(client, {
      to: seller,
      data: encodeFunctionData({ abi: erc1271Abi, functionName: "isValidSignature", args: [hash, signature] }),
    });
    if (!data || size(data) < 32) return false;
    return slice(data, 0, 32).toLowerCase() === ERC1271_MAGIC_WORD;
  } catch {
    return false;
  }
}

async function hasCode(client: Client, address: Address): Promise<boolean> {
  const code = await getCode(client, { address });
  return !!code && code !== "0x";
}

/**
 * Whether the seller's signature is valid for this offer on this chain, decided exactly as the factory's
 * `_requireAuthorised` + `_signatureValid` (spec §3.3, D17):
 * - an ERC-6492 signature, seller without code: the envelope's deploy is simulated in an `eth_call` (nothing is sent),
 *   then ERC-1271 (viem's validator), as `acceptOffer` deploys the wallet first;
 * - an ERC-6492 signature, seller with code: ERC-1271 on the envelope's inner signature alone. The envelope's call is
 *   never run (viem's validator would run it and ask again, which the factory doesn't: audit A-22);
 * - otherwise the seller's own key (EOA or an EIP-7702 account), then the ERC-1271 of a seller that has code.
 * Anything the factory refuses is false here too, so zen.land never shows Pay for a link that can't pay (audit A-17,
 * A-22). `client` must be connected to the offer's chain.
 */
export async function verifyOfferSignature(
  client: Client,
  offer: Offer,
  signature: Hex,
  ctx: OfferContext,
): Promise<boolean> {
  if (size(signature) === 0 || size(signature) > MAX_SIGNATURE_BYTES) return false;
  const hash = hashOffer(offer, ctx);
  if (isErc6492Signature(signature)) {
    try {
      if (await hasCode(client, offer.seller)) {
        const [, , inner] = decodeAbiParameters(
          [{ type: "address" }, { type: "bytes" }, { type: "bytes" }],
          slice(signature, 0, size(signature) - 32),
        );
        return await erc1271Valid(client, offer.seller, hash, inner);
      }
      return await verifyHash(client, { address: offer.seller, hash, signature });
    } catch {
      return false;
    }
  }
  if (factoryTakesEcdsa(signature)) {
    try {
      if (isAddressEqual(await recoverAddress({ hash, signature }), offer.seller)) return true;
    } catch {
      // ecrecover would return 0: ERC-1271 may still accept it
    }
  }
  // Not verifyHash: for a seller without code it falls back to recoverAddress, which takes what the factory refuses.
  try {
    if (!(await hasCode(client, offer.seller))) return false;
  } catch {
    return false;
  }
  return erc1271Valid(client, offer.seller, hash, signature);
}

export interface OfferAuthorisation {
  offerHash: Hex;
  status: OfferStatus;
  signatureValid: boolean;
  /** What `acceptOffer` will decide (spec §3.3): revoked → no; approved on-chain → yes; else the signature. */
  authorised: boolean;
}

/**
 * The factory's `_isAuthorised` (spec §3.3), evaluated off-chain: reads `offerStatus` from the factory, then checks
 * the signature. Unlike the factory's `quoteOffer`, an undeployed wallet's 6492 signature counts as authorised,
 * because `acceptOffer` deploys the wallet first.
 */
export async function checkOfferAuthorisation(
  client: Client,
  offer: Offer,
  signature: Hex,
  ctx: OfferContext,
): Promise<OfferAuthorisation> {
  const offerHash = hashOffer(offer, ctx);
  const raw = await readContract(client, {
    address: ctx.factory,
    abi: escrowFactoryV2Abi,
    functionName: "offerStatus",
    args: [offer.seller, offerHash],
  });
  const status = OFFER_STATUS[Number(raw)] ?? "NONE";
  if (status === "REVOKED") return { offerHash, status, signatureValid: false, authorised: false };
  const signatureValid = await verifyOfferSignature(client, offer, signature, ctx);
  return { offerHash, status, signatureValid, authorised: status === "APPROVED" || signatureValid };
}

/**
 * The first of a listing's published signatures (`OfferRow.signatures`, shortest first) that still authorises the
 * offer, as `acceptOffer` will decide (`checkOfferAuthorisation`); null when none does. Audit AU9-N5: a signature
 * that verified at publish time can stop verifying (an EIP-7702 seller changes delegate, a 1271 wallet changes
 * owner) while a longer one the seller also published still works.
 */
export async function firstAuthorisedSignature(
  client: Client,
  offer: Offer,
  signatures: readonly Hex[],
  ctx: OfferContext,
): Promise<Hex | null> {
  for (const signature of signatures) {
    if ((await checkOfferAuthorisation(client, offer, signature, ctx)).authorised) return signature;
  }
  return null;
}
