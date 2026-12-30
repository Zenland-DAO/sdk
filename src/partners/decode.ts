/**
 * Which partner code, if any, a deal's creation transaction carries (core/docs/partners-spec.md §3.2). The monthly
 * script (P5) and zen.land's partner page both use this; money follows its answer, so every rule is tested
 * (test/partners/decode.test.ts, decode4337.test.ts). The monthly script pays from a copy in core
 * (`deploy/partners/decode.ts`, `suffix.ts`) that runs the same cases: change both together.
 *
 * 1. Candidates: every offset where a paying selector starts and the bytes after it decode as that function's
 *    arguments (acceptOffer, acceptOfferWithPermit, createOrder, createOrderWithPermit). A matching call nested inside
 *    another matching call's arguments (e.g. hidden in an offer signature) is ignored.
 * 2. Match the deal by CREATE2 salt: offer `finalSalt(ROLE_OFFER, offer.salt, offer.seller)`, order
 *    `finalSalt(ROLE_ORDER, p.salt, buyer)`, and the deal's role must be that kind. Never "the n-th call".
 * 3. Tie it to the buyer: (a) an EOA: `tx.to` is the factory, the call is the whole input, `tx.from` is the buyer;
 *    (b) an EntryPoint v0.7/v0.8 `handleOps`: the call is inside an op whose sender is the buyer and whose
 *    UserOperationEvent (same EntryPoint, sender and nonce) says success; (c) `tx.to` is the buyer's own wallet.
 *    Anything else is "not readable".
 *    In (c) the input is composed by whoever sends the transaction (a relayer, or anyone who copied a signed Safe call
 *    from the mempool), so only the bytes the wallet runs are scanned: the input is decoded as one of the wallet entry
 *    points in WALLET_ABI, following its offsets exactly as the wallet does, and its call-data argument is scanned like
 *    an op's callData in (b). A wallet entry point not in that list gives "not readable". Then every scanned byte is
 *    the buyer's own signed bytes, in all three cases, and nothing a sender adds around them is read.
 * 4. Read the suffix right after the call's canonical encoding (suffix.ts). A call whose bytes aren't the canonical
 *    encoding of its own arguments has no code: a sender who encodes otherwise only loses their own code.
 */

import {
  decodeAbiParameters,
  decodeFunctionData,
  encodeFunctionData,
  hexToBytes,
  bytesToHex,
  isAddressEqual,
  parseAbi,
  parseEventLogs,
  toFunctionSelector,
  type Address,
  type Hex,
} from "viem";
import { entryPoint07Abi } from "viem/account-abstraction";
import { escrowFactoryV2Abi } from "../v2/abis";
import { ROLE_OFFER, ROLE_ORDER, finalSalt } from "../v2/offer";
import { PARTNER_ENTRY_POINTS, type PartnerRegistry } from "./deployments";
import { partnerCodeAt } from "./suffix";

/** What the decoder needs to know about a deal (all from its `EscrowCreatedV2`). */
export interface PartnerDealRef {
  escrow: Address;
  /** The creator: the buyer who paid (`EscrowCreatedV2.buyer`). */
  buyer: Address;
  /** `terms.role`: ROLE_OFFER or ROLE_ORDER. */
  role: Hex;
  /** `terms.finalSalt`. */
  finalSalt: Hex;
}

export interface PartnerTx {
  from: Address;
  to: Address | null;
  input: Hex;
}

export interface PartnerLog {
  address: Address;
  topics: readonly Hex[];
  data: Hex;
}

/** How the matched call reached the factory: an EOA, a user operation, or the buyer's own wallet called directly. */
export type PartnerVia = "eoa" | "userop" | "wallet";

export type PartnerCodeResult =
  /** The deal's paying call carries our suffix with this code. */
  | { kind: "code"; code: string; via: PartnerVia }
  /** The paying call was found and tied to the buyer; it carries no code of ours. */
  | { kind: "none"; via: PartnerVia }
  /**
   * The paying call couldn't be tied to the buyer (spec §3.2 step 3): a relayer or router, a failed op, or two
   * different answers for one deal. `registryBytes` = whether our registry's bytes appear in the transaction at
   * all, so the monthly report can list only the deals that may have carried one of our codes.
   */
  | { kind: "not-readable"; reason: "no-matching-call" | "not-from-buyer" | "ambiguous"; registryBytes: boolean };

const PAYING = ["acceptOffer", "acceptOfferWithPermit", "createOrder", "createOrderWithPermit"] as const;
type PayingName = (typeof PAYING)[number];

/** The four paying selectors, from the factory ABI (the tests check them against the frozen selectors.json). */
export const PARTNER_PAYING_SELECTORS = Object.fromEntries(
  PAYING.map((name) => {
    const item = escrowFactoryV2Abi.find((x) => x.type === "function" && x.name === name);
    if (!item || item.type !== "function") throw new Error(`${name} missing from the factory ABI`);
    return [name, toFunctionSelector(item)];
  }),
) as Readonly<Record<PayingName, Hex>>;

const SELECTORS = PAYING.map((name) => ({ name, bytes: hexToBytes(PARTNER_PAYING_SELECTORS[name]) }));

interface Candidate {
  /** Byte range of the call's canonical encoding in the scanned bytes. */
  start: number;
  end: number;
  /** Our code after its canonical encoding, or null. */
  code: string | null;
}

function startsWith(data: Uint8Array, at: number, prefix: Uint8Array): boolean {
  if (at + prefix.length > data.length) return false;
  for (let j = 0; j < prefix.length; j++) if (data[at + j] !== prefix[j]) return false;
  return true;
}

/**
 * Steps 1, 2 and 4 on one byte range (a whole input, an op's callData, a wallet's call data): the calls that create
 * the deal, with their codes. `atZeroOnly` = case (a). A matching call that lies inside another matching call's
 * arguments is dropped: the outer one is the call that ran, and the inner bytes belong to its arguments (a seller's
 * offer signature can hold any bytes, so a copy of the call hidden there must neither add a code nor make the answer
 * ambiguous).
 */
function candidates(data: Uint8Array, deal: PartnerDealRef, registry: PartnerRegistry, atZeroOnly: boolean): Candidate[] {
  const found = matchingCalls(data, deal, registry, atZeroOnly);
  return found.filter((c) => !found.some((o) => o !== c && o.start <= c.start && c.end <= o.end && o.end - o.start > c.end - c.start));
}

/**
 * Wallet entry points whose `bytes` argument is exactly what the wallet runs (spec §3.2 step 3c): Safe
 * `execTransaction` (its `data`, a call or a MultiSend batch), `execute(target, value, data)` (SimpleAccount, Kernel
 * v2, Coinbase Smart Wallet and many others) and `execute(target, data)`. Not `execute(bytes32, bytes)`: ERC-7821
 * accounts share that selector with ERC-7579 and let anyone relay an `abi.encode(calls, opData)` whose layout the
 * signature doesn't cover, so a relayer could place a fake call around the signed one inside the scanned bytes.
 */
const WALLET_ABI = parseAbi([
  "function execTransaction(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, bytes signatures)",
  "function execute(address target, uint256 value, bytes data)",
  "function execute(address target, bytes data)",
]);

/** The bytes a direct wallet call runs (its first `bytes` argument, decoded through the input's own offsets), or null. */
function walletCallData(input: Hex): Uint8Array | null {
  for (const item of WALLET_ABI) {
    if (input.slice(0, 10).toLowerCase() !== toFunctionSelector(item)) continue;
    try {
      const args = decodeAbiParameters(item.inputs, `0x${input.slice(10)}`) as readonly unknown[];
      return hexToBytes(args[item.inputs.findIndex((x) => x.type === "bytes")] as Hex);
    } catch {
      return null;
    }
  }
  return null;
}

function matchingCalls(data: Uint8Array, deal: PartnerDealRef, registry: PartnerRegistry, atZeroOnly: boolean): Candidate[] {
  const found: Candidate[] = [];
  const last = atZeroOnly ? 0 : data.length - 4;
  for (let i = 0; i <= last; i++) {
    const sel = SELECTORS.find((s) => startsWith(data, i, s.bytes));
    if (!sel) continue;
    let decoded;
    try {
      decoded = decodeFunctionData({ abi: escrowFactoryV2Abi, data: bytesToHex(data.subarray(i)) });
    } catch {
      continue;
    }
    if (decoded.functionName !== sel.name) continue;
    if (!matchesDeal(sel.name, decoded.args as readonly unknown[], deal)) continue;
    const canonical = hexToBytes(
      encodeFunctionData({ abi: escrowFactoryV2Abi, functionName: sel.name, args: decoded.args } as never),
    );
    const code = startsWith(data, i, canonical) ? partnerCodeAt(data, i + canonical.length, registry) : null;
    found.push({ start: i, end: i + canonical.length, code });
  }
  return found;
}

function matchesDeal(name: PayingName, args: readonly unknown[], deal: PartnerDealRef): boolean {
  const role = deal.role.toLowerCase();
  if (name === "acceptOffer" || name === "acceptOfferWithPermit") {
    const o = args[0] as { salt: Hex; seller: Address };
    return role === ROLE_OFFER.toLowerCase() && finalSalt(ROLE_OFFER, o.salt, o.seller).toLowerCase() === deal.finalSalt.toLowerCase();
  }
  const p = args[0] as { salt: Hex };
  return role === ROLE_ORDER.toLowerCase() && finalSalt(ROLE_ORDER, p.salt, deal.buyer).toLowerCase() === deal.finalSalt.toLowerCase();
}

/** Ops of a `handleOps` call whose sender is `buyer` and whose UserOperationEvent in `logs` says success. */
function succeededOpsOf(tx: PartnerTx, logs: readonly PartnerLog[], buyer: Address): Hex[] | null {
  let decoded;
  try {
    decoded = decodeFunctionData({ abi: entryPoint07Abi, data: tx.input });
  } catch {
    return null;
  }
  if (decoded.functionName !== "handleOps") return null;
  const entryPoint = tx.to!;
  const events = parseEventLogs({
    abi: entryPoint07Abi,
    eventName: "UserOperationEvent",
    logs: logs.filter((l) => isAddressEqual(l.address, entryPoint)) as never,
  });
  const ok = (sender: Address, nonce: bigint) =>
    events.some((e) => e.args.success && isAddressEqual(e.args.sender, sender) && e.args.nonce === nonce);
  return decoded.args[0].filter((op) => isAddressEqual(op.sender, buyer) && ok(op.sender, op.nonce)).map((op) => op.callData);
}

/**
 * The partner code of `deal`, created by transaction `tx` with receipt logs `logs`, on the chain whose v2 factory is
 * `factory`. `registry` is the PartnerCodes the deal's chain uses (`partnerRegistryFor`).
 */
export function partnerCodeOfDeal(args: {
  tx: PartnerTx;
  logs: readonly PartnerLog[];
  deal: PartnerDealRef;
  factory: Address;
  registry: PartnerRegistry;
}): PartnerCodeResult {
  const { tx, logs, deal, factory, registry } = args;
  const input = hexToBytes(tx.input);
  const registryBytes = hasRegistryBytes(input, registry);
  const tied: { via: PartnerVia; code: string | null }[] = [];
  let matchedAnywhere = false;

  if (tx.to !== null && isAddressEqual(tx.to, factory)) {
    const c = candidates(input, deal, registry, true);
    if (c.length > 0 && isAddressEqual(tx.from, deal.buyer)) tied.push(...c.map((x) => ({ via: "eoa" as const, code: x.code })));
    matchedAnywhere ||= c.length > 0;
  } else if (tx.to !== null && PARTNER_ENTRY_POINTS.some((e) => isAddressEqual(e, tx.to!))) {
    for (const callData of succeededOpsOf(tx, logs, deal.buyer) ?? []) {
      const c = candidates(hexToBytes(callData), deal, registry, false);
      tied.push(...c.map((x) => ({ via: "userop" as const, code: x.code })));
    }
  } else if (tx.to !== null && isAddressEqual(tx.to, deal.buyer)) {
    const ran = walletCallData(tx.input);
    const c = ran ? candidates(ran, deal, registry, false) : [];
    tied.push(...c.map((x) => ({ via: "wallet" as const, code: x.code })));
  }

  if (tied.length === 0) {
    matchedAnywhere ||= candidates(input, deal, registry, false).length > 0;
    return { kind: "not-readable", reason: matchedAnywhere ? "not-from-buyer" : "no-matching-call", registryBytes };
  }
  const first = tied[0]!;
  if (tied.some((t) => t.code !== first.code)) return { kind: "not-readable", reason: "ambiguous", registryBytes };
  return first.code === null ? { kind: "none", via: first.via } : { kind: "code", code: first.code, via: first.via };
}

/** Whether the registry's own bytes (address ‖ chain id ‖ its length) appear anywhere in `data`. */
function hasRegistryBytes(data: Uint8Array, registry: PartnerRegistry): boolean {
  let chainIdHex = registry.chainId.toString(16);
  if (chainIdHex.length % 2) chainIdHex = `0${chainIdHex}`;
  const needle = hexToBytes(
    `0x${registry.address.slice(2).toLowerCase()}${chainIdHex}${(chainIdHex.length / 2).toString(16).padStart(2, "0")}`,
  );
  for (let i = 0; i + needle.length <= data.length; i++) if (startsWith(data, i, needle)) return true;
  return false;
}

/** The deals a receipt's `EscrowCreatedV2` logs (from `factory`) describe, in log order. */
export function partnerDealsOfLogs(logs: readonly PartnerLog[], factory: Address): PartnerDealRef[] {
  return parseEventLogs({
    abi: escrowFactoryV2Abi,
    eventName: "EscrowCreatedV2",
    logs: logs.filter((l) => isAddressEqual(l.address, factory)) as never,
  }).map((e) => ({ escrow: e.args.escrow, buyer: e.args.buyer, role: e.args.terms.role, finalSalt: e.args.terms.finalSalt }));
}
