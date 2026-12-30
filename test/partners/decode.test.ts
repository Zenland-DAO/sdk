/**
 * The decoder's rules (src/partners/decode.ts) on hand-built transactions: every way a deal's paying call can
 * reach the factory, and every way a code must not be read. Real NYKNYC transactions: decode4337.test.ts.
 */
import { describe, expect, it } from "vitest";
import { Attribution } from "ox/erc8021";
import {
  concat,
  decodeFunctionData,
  encodeAbiParameters,
  encodeEventTopics,
  encodeFunctionData,
  keccak256,
  numberToHex,
  pad,
  parseAbi,
  size,
  toFunctionSelector,
  toHex,
  zeroAddress,
  type Address,
  type Hex,
} from "viem";
import { entryPoint07Abi } from "viem/account-abstraction";
import { escrowFactoryV2Abi } from "../../src/v2/abis";
import { ROLE_OFFER, ROLE_ORDER, finalSalt, type Offer, type OrderParams } from "../../src/v2/offer";
import { PARTNER_CODES, PARTNER_ENTRY_POINTS } from "../../src/partners/deployments";
import { partnerSuffix } from "../../src/partners/suffix";
import { PARTNER_PAYING_SELECTORS, partnerCodeOfDeal, type PartnerDealRef, type PartnerLog } from "../../src/partners/decode";

const registry = PARTNER_CODES.mainnet;
const FACTORY: Address = "0xf6b2000000000000000000000000000000fc3f00";
const BUYER: Address = "0x00000000000000000000000000000000000000b1";
const SELLER: Address = "0x00000000000000000000000000000000000000c1";
const RELAYER: Address = "0x00000000000000000000000000000000000000d1";
const USDC: Address = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const [EP07, EP08] = PARTNER_ENTRY_POINTS as [Address, Address];

const offer = (salt: string, over: Partial<Offer> = {}): Offer => ({
  seller: SELLER,
  buyer: zeroAddress,
  token: USDC,
  amount: 100_000_000n,
  agent: zeroAddress,
  agentAssignmentFeeBps: 0n,
  agentDisputeFeeBps: 0n,
  buyerProtectionTime: 86_400n,
  termsHash: keccak256(toHex("terms")),
  title: "Logo",
  salt: keccak256(toHex(salt)),
  validUntil: 2_000_000_000n,
  version: 2n,
  openMarket: false,
  ...over,
});
const order = (salt: string): OrderParams => ({
  salt: keccak256(toHex(salt)),
  seller: SELLER,
  token: USDC,
  amount: 50_000_000n,
  agent: zeroAddress,
  agentAssignmentFeeBps: 0n,
  agentDisputeFeeBps: 0n,
  buyerProtectionTime: 86_400n,
  termsHash: keccak256(toHex("terms")),
  title: "Translation",
  version: 2n,
  expectedEscrow: zeroAddress,
  openMarket: false,
});
const offerDeal = (o: Offer, buyer: Address = BUYER): PartnerDealRef => ({
  escrow: "0x00000000000000000000000000000000000e5c01",
  buyer,
  role: ROLE_OFFER,
  finalSalt: finalSalt(ROLE_OFFER, o.salt, o.seller),
});
const orderDeal = (p: OrderParams, buyer: Address = BUYER): PartnerDealRef => ({
  escrow: "0x00000000000000000000000000000000000e5c02",
  buyer,
  role: ROLE_ORDER,
  finalSalt: finalSalt(ROLE_ORDER, p.salt, buyer),
});
const SIG: Hex = `0x${"ab".repeat(65)}`;
const PERMIT = { deadline: 2_000_000_000n, v: 27, r: pad("0x01"), s: pad("0x02") } as const;
const acceptOffer = (o: Offer, sig: Hex = SIG) => encodeFunctionData({ abi: escrowFactoryV2Abi, functionName: "acceptOffer", args: [o, sig] });
const createOrder = (p: OrderParams, text = "") => encodeFunctionData({ abi: escrowFactoryV2Abi, functionName: "createOrder", args: [p, text] });
const withCode = (data: Hex, code: string, reg = registry) => concat([data, partnerSuffix(code, reg)]);
const decode = (tx: { from: Address; to: Address | null; input: Hex }, deal: PartnerDealRef, logs: PartnerLog[] = []) =>
  partnerCodeOfDeal({ tx, logs, deal, factory: FACTORY, registry });

describe("selectors", () => {
  it("are the frozen v2 factory's (docs/v2-spec/selectors.json in Zenland-DAO/core)", () => {
    expect(PARTNER_PAYING_SELECTORS).toEqual({
      acceptOffer: "0x679f160c",
      acceptOfferWithPermit: "0x481b9531",
      createOrder: "0xf93098a1",
      createOrderWithPermit: "0xc9c68bd3",
    });
  });
});

describe("(a) an EOA pays the factory", () => {
  const o = offer("eoa");
  const p = order("eoa");

  it("all four paying calls carry their code", () => {
    const calls: [Hex, PartnerDealRef][] = [
      [acceptOffer(o), offerDeal(o)],
      [encodeFunctionData({ abi: escrowFactoryV2Abi, functionName: "acceptOfferWithPermit", args: [o, SIG, PERMIT] }), offerDeal(o)],
      [createOrder(p, "terms text"), orderDeal(p)],
      [encodeFunctionData({ abi: escrowFactoryV2Abi, functionName: "createOrderWithPermit", args: [p, "", PERMIT] }), orderDeal(p)],
    ];
    for (const [data, deal] of calls) {
      expect(decode({ from: BUYER, to: FACTORY, input: withCode(data, "alice") }, deal)).toEqual({ kind: "code", code: "alice", via: "eoa" });
      expect(decode({ from: BUYER, to: FACTORY, input: data }, deal)).toEqual({ kind: "none", via: "eoa" });
    }
  });

  it("someone else sending the buyer's call (a relayer) → not readable", () => {
    expect(decode({ from: RELAYER, to: FACTORY, input: withCode(acceptOffer(o), "alice") }, offerDeal(o))).toEqual({
      kind: "not-readable",
      reason: "not-from-buyer",
      registryBytes: true,
    });
  });

  it("a call for another deal (other salt, other seller, other role) → no match", () => {
    const tx = { from: BUYER, to: FACTORY, input: withCode(acceptOffer(o), "alice") };
    expect(decode(tx, offerDeal(offer("other")))).toMatchObject({ kind: "not-readable", reason: "no-matching-call" });
    expect(decode(tx, offerDeal({ ...o, seller: RELAYER }))).toMatchObject({ kind: "not-readable", reason: "no-matching-call" });
    expect(decode(tx, { ...offerDeal(o), role: ROLE_ORDER })).toMatchObject({ kind: "not-readable", reason: "no-matching-call" });
    // An order's salt names its buyer: the same call from another buyer is another deal.
    expect(decode({ from: RELAYER, to: FACTORY, input: createOrder(p) }, orderDeal(p, RELAYER))).toEqual({ kind: "none", via: "eoa" });
    expect(decode({ from: RELAYER, to: FACTORY, input: createOrder(p) }, orderDeal(p))).toMatchObject({ kind: "not-readable" });
  });

  it("bytes inside the arguments that end like our suffix are never a code", () => {
    // A signature (any bytes, e.g. a seller's 6492 wrapper) padded so the calldata ends exactly with a fake suffix.
    const fake = partnerSuffix("evil", registry);
    const fakeLen = (fake.length - 2) / 2;
    const sig = concat([`0x${"00".repeat(96 - fakeLen)}`, fake]); // 96 bytes: no padding after it
    const input = acceptOffer(o, sig);
    expect(Attribution.fromData(input)).toMatchObject({ codes: ["evil"] }); // a naive "read the end" decoder is fooled
    expect(decode({ from: BUYER, to: FACTORY, input }, offerDeal(o))).toEqual({ kind: "none", via: "eoa" });
    // The buyer's real code after it is still read.
    expect(decode({ from: BUYER, to: FACTORY, input: withCode(input, "alice") }, offerDeal(o))).toEqual({ kind: "code", code: "alice", via: "eoa" });
  });

  it("a wallet's own suffix after ours doesn't hide ours", () => {
    const builder = Attribution.toDataSuffix({ codes: ["baseapp"] }) as Hex;
    expect(decode({ from: BUYER, to: FACTORY, input: concat([withCode(acceptOffer(o), "alice"), builder]) }, offerDeal(o))).toEqual({
      kind: "code",
      code: "alice",
      via: "eoa",
    });
  });

  it("a non-canonical encoding loses its code", () => {
    // Move the signature's data one word further (offset + 32, a zero word inserted): decodes the same, other bytes.
    const canonical = acceptOffer(o);
    const head = canonical.slice(0, 2 + 2 * (4 + 32)); // selector + offer offset
    const sigOffset = BigInt(`0x${canonical.slice(2 + 2 * (4 + 32), 2 + 2 * (4 + 64))}`);
    const rest = canonical.slice(2 + 2 * (4 + 64));
    const offerBytes = rest.slice(0, Number(sigOffset - 64n) * 2);
    const sigBytes = rest.slice(Number(sigOffset - 64n) * 2);
    const moved = `${head}${numberToHex(sigOffset + 32n, { size: 32 }).slice(2)}${offerBytes}${"00".repeat(32)}${sigBytes}` as Hex;
    expect(moved).not.toBe(canonical);
    expect(decode({ from: BUYER, to: FACTORY, input: withCode(moved, "alice") }, offerDeal(o))).toEqual({ kind: "none", via: "eoa" });
  });

  it("our registry on the other network is not ours", () => {
    expect(decode({ from: BUYER, to: FACTORY, input: withCode(acceptOffer(o), "alice", PARTNER_CODES.testnet) }, offerDeal(o))).toEqual({
      kind: "none",
      via: "eoa",
    });
  });
});

// ─────────── (b) user operations ───────────

const kernelExecuteAbi = parseAbi(["function execute(bytes32 execMode, bytes executionCalldata)"]);
const kernelSingle = (to: Address, data: Hex) =>
  encodeFunctionData({ abi: kernelExecuteAbi, args: [pad("0x00"), concat([to, pad("0x00"), data])] });
const kernelBatch = (calls: { to: Address; data: Hex }[]) =>
  encodeFunctionData({
    abi: kernelExecuteAbi,
    args: [
      `0x01${"00".repeat(31)}`,
      encodeAbiParameters(
        [{ type: "tuple[]", components: [{ name: "target", type: "address" }, { name: "value", type: "uint256" }, { name: "callData", type: "bytes" }] }],
        [calls.map((c) => ({ target: c.to, value: 0n, callData: c.data }))],
      ),
    ],
  });
const op = (sender: Address, nonce: bigint, callData: Hex) => ({
  sender,
  nonce,
  initCode: "0x" as Hex,
  callData,
  accountGasLimits: pad("0x01"),
  preVerificationGas: 1n,
  gasFees: pad("0x01"),
  paymasterAndData: "0x" as Hex,
  signature: "0x" as Hex,
});
const handleOps = (ops: ReturnType<typeof op>[]) =>
  encodeFunctionData({ abi: entryPoint07Abi, functionName: "handleOps", args: [ops, RELAYER] });
const opEvent = (entryPoint: Address, sender: Address, nonce: bigint, success: boolean): PartnerLog => {
  const event = entryPoint07Abi.find((x) => x.type === "event" && x.name === "UserOperationEvent")!;
  return {
    address: entryPoint,
    topics: encodeEventTopics({ abi: [event], eventName: "UserOperationEvent", args: { userOpHash: pad("0x99"), sender, paymaster: zeroAddress } }) as Hex[],
    data: encodeAbiParameters([{ type: "uint256" }, { type: "bool" }, { type: "uint256" }, { type: "uint256" }], [nonce, success, 1n, 1n]),
  };
};

describe("(b) a smart wallet pays through an EntryPoint", () => {
  const o = offer("op");
  const p = order("op");
  const WALLET: Address = "0x00000000000000000000000000000000000000ae";
  const OTHER_WALLET: Address = "0x00000000000000000000000000000000000000af";

  it("v0.7 and v0.8, single and batch calls", () => {
    for (const ep of [EP07, EP08]) {
      const single = handleOps([op(WALLET, 0n, kernelSingle(FACTORY, withCode(acceptOffer(o), "alice")))]);
      expect(decode({ from: RELAYER, to: ep, input: single }, offerDeal(o, WALLET), [opEvent(ep, WALLET, 0n, true)])).toEqual({
        kind: "code",
        code: "alice",
        via: "userop",
      });
      const batch = handleOps([op(WALLET, 1n, kernelBatch([{ to: USDC, data: "0x095ea7b3" }, { to: FACTORY, data: withCode(createOrder(p), "bob-tg") }]))]);
      expect(decode({ from: RELAYER, to: ep, input: batch }, orderDeal(p, WALLET), [opEvent(ep, WALLET, 1n, true)])).toEqual({
        kind: "code",
        code: "bob-tg",
        via: "userop",
      });
    }
  });

  it("an op that failed, or whose event comes from another contract or has another nonce, doesn't count", () => {
    const input = handleOps([op(WALLET, 3n, kernelSingle(FACTORY, withCode(acceptOffer(o), "alice")))]);
    const tx = { from: RELAYER, to: EP07, input };
    const deal = offerDeal(o, WALLET);
    expect(decode(tx, deal, [opEvent(EP07, WALLET, 3n, false)])).toMatchObject({ kind: "not-readable", reason: "not-from-buyer" });
    expect(decode(tx, deal, [opEvent(EP08, WALLET, 3n, true)])).toMatchObject({ kind: "not-readable" });
    expect(decode(tx, deal, [opEvent(EP07, WALLET, 4n, true)])).toMatchObject({ kind: "not-readable" });
    expect(decode(tx, deal, [])).toMatchObject({ kind: "not-readable" });
  });

  it("the call must be in the buyer's own op, not another sender's in the same bundle", () => {
    const input = handleOps([op(OTHER_WALLET, 0n, kernelSingle(FACTORY, withCode(acceptOffer(o), "alice"))), op(WALLET, 0n, kernelSingle(USDC, "0x"))]);
    const logs = [opEvent(EP07, OTHER_WALLET, 0n, true), opEvent(EP07, WALLET, 0n, true)];
    expect(decode({ from: RELAYER, to: EP07, input }, offerDeal(o, WALLET), logs)).toMatchObject({ kind: "not-readable", reason: "not-from-buyer" });
  });

  it("two answers for one deal → ambiguous", () => {
    const input = handleOps([
      op(WALLET, 0n, kernelSingle(FACTORY, withCode(acceptOffer(o), "alice"))),
      op(WALLET, 1n, kernelSingle(FACTORY, withCode(acceptOffer(o), "bob-tg"))),
    ]);
    const logs = [opEvent(EP07, WALLET, 0n, true), opEvent(EP07, WALLET, 1n, true)];
    expect(decode({ from: RELAYER, to: EP07, input }, offerDeal(o, WALLET), logs)).toMatchObject({ kind: "not-readable", reason: "ambiguous" });
  });

  it("a copy of the call hidden in the seller's signature neither adds a code nor hides the buyer's", () => {
    // The seller signs offer o, then hands out a "signature" holding the whole paying call with their own code.
    const hidden = withCode(acceptOffer(o), "seller-code");
    const sig = concat([`0x${"ab".repeat(65)}`, hidden]);
    const logs = [opEvent(EP07, WALLET, 0n, true)];
    const send = (data: Hex) => decode({ from: RELAYER, to: EP07, input: handleOps([op(WALLET, 0n, kernelSingle(FACTORY, data))]) }, offerDeal(o, WALLET), logs);
    expect(send(withCode(acceptOffer(o, sig), "alice"))).toEqual({ kind: "code", code: "alice", via: "userop" });
    expect(send(acceptOffer(o, sig))).toEqual({ kind: "none", via: "userop" });
  });

  it("a code on the outer execute, not on the factory call, is not read", () => {
    const input = handleOps([op(WALLET, 0n, concat([kernelSingle(FACTORY, acceptOffer(o)), partnerSuffix("alice", registry)]))]);
    expect(decode({ from: RELAYER, to: EP07, input }, offerDeal(o, WALLET), [opEvent(EP07, WALLET, 0n, true)])).toEqual({ kind: "none", via: "userop" });
  });
});

describe("(c) the buyer's own wallet called directly: only the bytes it runs are read", () => {
  const safeAbi = parseAbi([
    "function execTransaction(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, bytes signatures)",
  ]);
  const SAFE: Address = "0x00000000000000000000000000000000000005af";
  const p = order("safe");
  const SAFE_SIGS: Hex = `0x${"11".repeat(65)}`;
  const exec = (data: Hex) => encodeFunctionData({ abi: safeAbi, args: [FACTORY, 0n, data, 0, 0n, 0n, 0n, zeroAddress, zeroAddress, SAFE_SIGS] });
  const word = (v: bigint) => numberToHex(v, { size: 32 });

  it("reads the code inside the wallet's call", () => {
    expect(decode({ from: RELAYER, to: SAFE, input: exec(withCode(createOrder(p), "carol")) }, orderDeal(p, SAFE))).toEqual({
      kind: "code",
      code: "carol",
      via: "wallet",
    });
  });

  it("a wallet that isn't the buyer (a router, a relayer contract) → not readable", () => {
    const ROUTER: Address = "0x00000000000000000000000000000000000000ee";
    expect(decode({ from: SAFE, to: ROUTER, input: exec(withCode(createOrder(p), "carol")) }, orderDeal(p, SAFE))).toEqual({
      kind: "not-readable",
      reason: "not-from-buyer",
      registryBytes: true,
    });
    expect(decode({ from: SAFE, to: ROUTER, input: exec(createOrder(order("x"))) }, orderDeal(p, SAFE))).toEqual({
      kind: "not-readable",
      reason: "no-matching-call",
      registryBytes: false,
    });
  });

  it("a sender who wraps the signed call in a longer fake call gets nothing: only the bytes the wallet runs are read", () => {
    // The wallet's `data` offset points inside a fake acceptOffer whose "signature" holds the signed call; the
    // sender's suffix follows the fake. The wallet runs exactly the signed bytes (alice's), the fake never runs.
    const o = offer("relayed");
    const signed = withCode(acceptOffer(o), "alice");
    const inner = concat([encodeAbiParameters([{ type: "uint256" }], [BigInt(size(signed))]), signed]);
    const fake = acceptOffer(o, concat([SIG, inner]));
    const blob = concat([fake, partnerSuffix("mallory", registry)]);
    const padded = concat([blob, `0x${"00".repeat((32 - (size(blob) % 32)) % 32)}`]);
    const at = fake.slice(2).indexOf(inner.slice(2)) / 2;
    const input = concat([
      toFunctionSelector(safeAbi[0]),
      pad(FACTORY), word(0n), word(BigInt(320 + at)), word(0n), word(0n), word(0n), word(0n), pad(zeroAddress), pad(zeroAddress),
      word(BigInt(320 + size(padded))),
      padded,
      word(65n), SAFE_SIGS, `0x${"00".repeat(31)}`,
    ]);
    expect(decodeFunctionData({ abi: safeAbi, data: input }).args[2]).toBe(signed);
    expect(decode({ from: RELAYER, to: SAFE, input }, offerDeal(o, SAFE))).toEqual({ kind: "code", code: "alice", via: "wallet" });
    expect(decode({ from: RELAYER, to: SAFE, input: exec(signed) }, offerDeal(o, SAFE))).toEqual({ kind: "code", code: "alice", via: "wallet" });
  });

  it("a sender who puts the wallet's data last and appends their code after it gets nothing", () => {
    // Signatures first, then `data`, then the sender's suffix right after data's bytes (where padding would be).
    const o = offer("appended");
    const relayed = (signed: Hex) =>
      concat([
        toFunctionSelector(safeAbi[0]),
        pad(FACTORY), word(0n), word(448n), word(0n), word(0n), word(0n), word(0n), pad(zeroAddress), pad(zeroAddress), word(320n),
        word(65n), SAFE_SIGS, `0x${"00".repeat(31)}`,
        word(BigInt(size(signed))), signed, partnerSuffix("mallory", registry),
      ]);
    expect(decodeFunctionData({ abi: safeAbi, data: relayed(acceptOffer(o)) }).args[2]).toBe(acceptOffer(o));
    expect(decode({ from: RELAYER, to: SAFE, input: relayed(acceptOffer(o)) }, offerDeal(o, SAFE))).toEqual({ kind: "none", via: "wallet" });
    // Nor after a signed call that ends in someone else's ERC-8021 suffix, or in ours for another chain.
    const foreign = concat([acceptOffer(o), Attribution.toDataSuffix({ codes: ["somebuilder"] })]);
    expect(decode({ from: RELAYER, to: SAFE, input: relayed(foreign) }, offerDeal(o, SAFE))).toEqual({ kind: "none", via: "wallet" });
    const otherChain = withCode(acceptOffer(o), "alice", PARTNER_CODES.testnet);
    expect(decode({ from: RELAYER, to: SAFE, input: relayed(otherChain) }, offerDeal(o, SAFE))).toEqual({ kind: "none", via: "wallet" });
    // A code on the outer call of a canonical input is not read either.
    expect(decode({ from: RELAYER, to: SAFE, input: concat([exec(acceptOffer(o)), partnerSuffix("mallory", registry)]) }, offerDeal(o, SAFE))).toEqual({
      kind: "none",
      via: "wallet",
    });
  });

  it("a copy of the call hidden in the seller's signature neither adds a code nor hides the buyer's", () => {
    const o = offer("hidden-direct");
    const sig = concat([SIG, withCode(acceptOffer(o), "seller-code")]);
    expect(decode({ from: RELAYER, to: SAFE, input: exec(withCode(acceptOffer(o, sig), "alice")) }, offerDeal(o, SAFE))).toEqual({ kind: "code", code: "alice", via: "wallet" });
    expect(decode({ from: RELAYER, to: SAFE, input: exec(acceptOffer(o, sig)) }, offerDeal(o, SAFE))).toEqual({ kind: "none", via: "wallet" });
  });

  it("the other wallet entry points are read; an unknown one, or ERC-7579/7821 execute(bytes32,bytes), is not readable", () => {
    const call = withCode(createOrder(p), "carol");
    const wallets = parseAbi([
      "function execute(address target, uint256 value, bytes data)",
      "function execute(bytes32 mode, bytes executionCalldata)",
      "function execute(address target, bytes data)",
      "function multicall(bytes[] calls)",
    ]);
    const erc7579Single = concat([FACTORY, word(0n), call]); // target ‖ value ‖ callData
    for (const input of [
      encodeFunctionData({ abi: [wallets[0]], args: [FACTORY, 0n, call] }),
      encodeFunctionData({ abi: [wallets[2]], args: [FACTORY, call] }),
    ]) {
      expect(decode({ from: RELAYER, to: SAFE, input }, orderDeal(p, SAFE))).toEqual({ kind: "code", code: "carol", via: "wallet" });
    }
    for (const input of [encodeFunctionData({ abi: [wallets[3]], args: [[call]] }), encodeFunctionData({ abi: [wallets[1]], args: [`0x${"00".repeat(32)}`, erc7579Single] })]) {
      expect(decode({ from: RELAYER, to: SAFE, input }, orderDeal(p, SAFE))).toEqual({ kind: "not-readable", reason: "not-from-buyer", registryBytes: true });
    }
    expect(decode({ from: RELAYER, to: SAFE, input: encodeFunctionData({ abi: [wallets[3]], args: [[call]] }) }, orderDeal(p, SAFE))).toEqual({
      kind: "not-readable",
      reason: "not-from-buyer",
      registryBytes: true,
    });
  });

  it("a contract creation (to = null) → not readable", () => {
    expect(decode({ from: BUYER, to: null, input: withCode(createOrder(p), "carol") }, orderDeal(p))).toMatchObject({ kind: "not-readable" });
  });
});
