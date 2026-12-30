/**
 * The SDK's offer helpers against core's real v2 contracts on a local anvil chain: the factory is the source of truth
 * for every hash, salt, address and rule checked here (src/v2/offer.ts invariants).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  encodeFunctionData,
  keccak256,
  maxUint256,
  parseUnits,
  serializeErc6492Signature,
  size,
  toHex,
  zeroAddress,
  type Address,
  type Hex,
} from "viem";
import { startAnvil, type Anvil } from "../anvil";
import { deployLocalStack, escrowFactoryV2Abi, type LocalStack, type Role } from "./localStack";
import {
  ROLE_OFFER,
  ROLE_ORDER,
  checkOfferAuthorisation,
  firstAuthorisedSignature,
  checkOfferTerms,
  checkOrderTerms,
  finalSalt,
  hashOffer,
  offerTypedData,
  predictOfferEscrow,
  predictOrderEscrow,
  randomSalt,
  verifyOfferSignature,
  MAX_SIGNATURE_BYTES,
  type Offer,
  type OfferContext,
  type OrderParams,
} from "../../src/v2/offer";
import { escrowV2Abi } from "../../src/v2/abis";

let anvil: Anvil;
let s: LocalStack;
let ctx: OfferContext;
let now: bigint;

beforeAll(async () => {
  anvil = await startAnvil();
  s = await deployLocalStack(anvil.url);
  ctx = { chainId: s.chainId, factory: s.factory };
  now = (await s.publicClient.getBlock()).timestamp;
}, 60_000);

afterAll(async () => {
  await anvil?.stop();
});

function makeOffer(over: Partial<Offer> = {}): Offer {
  return {
    seller: s.accounts.seller.address,
    buyer: zeroAddress,
    token: s.usdc,
    amount: parseUnits("250", 6),
    agent: s.accounts.agent.address,
    agentAssignmentFeeBps: 100n,
    agentDisputeFeeBps: 300n,
    buyerProtectionTime: 3n * 86_400n,
    termsHash: keccak256(toHex("terms pdf bytes")),
    title: "Logo and brand kit — 3 concepts, 2 revisions ✓",
    salt: randomSalt(),
    validUntil: now + 86_400n,
    version: 2n,
    openMarket: false,
    ...over,
  };
}

function makeOrder(over: Partial<OrderParams> = {}): OrderParams {
  return {
    salt: randomSalt(),
    seller: zeroAddress,
    token: s.usdc,
    amount: parseUnits("120", 6),
    agent: s.accounts.agent.address,
    agentAssignmentFeeBps: 50n,
    agentDisputeFeeBps: 500n,
    buyerProtectionTime: 86_400n,
    termsHash: keccak256(toHex("order terms")),
    title: "Translate 10 pages EN→DE",
    version: 2n,
    expectedEscrow: zeroAddress,
    openMarket: true,
    ...over,
  };
}

const read = (functionName: string, args: unknown[] = []) =>
  s.publicClient.readContract({ address: s.factory, abi: escrowFactoryV2Abi, functionName, args } as never) as Promise<
    any // eslint-disable-line @typescript-eslint/no-explicit-any
  >;

async function signOffer(offer: Offer, role: Role = "seller"): Promise<Hex> {
  return s.wallet(role).signTypedData({ account: s.accounts[role], ...offerTypedData(offer, ctx) });
}

/** Mints and approves exactly what `quoteOffer` says the buyer pays, then accepts. */
async function acceptAsBuyer(offer: Offer, signature: Hex, buyer: Role = "buyer"): Promise<Address> {
  const quote = await read("quoteOffer", [offer, signature]);
  await s.send("dao", s.usdc, s.abi("MockERC20"), "mint", [s.accounts[buyer].address, quote.total]);
  await s.send(buyer, s.usdc, s.abi("MockERC20"), "approve", [s.factory, quote.total]);
  await s.send(buyer, s.factory, escrowFactoryV2Abi, "acceptOffer", [offer, signature]);
  return quote.escrow;
}

/** Whether `acceptOffer` would revert for this buyer (simulated with a large allowance, so only the rules decide). */
async function acceptReverts(offer: Offer, signature: Hex, buyer: Role = "buyer"): Promise<boolean> {
  await s.send("dao", s.usdc, s.abi("MockERC20"), "mint", [s.accounts[buyer].address, parseUnits("1000000", 6)]);
  await s.send(buyer, s.usdc, s.abi("MockERC20"), "approve", [s.factory, maxUint256]);
  try {
    await s.publicClient.simulateContract({
      address: s.factory,
      abi: escrowFactoryV2Abi,
      functionName: "acceptOffer",
      args: [offer, signature],
      account: s.accounts[buyer],
    });
    return false;
  } catch {
    return true;
  }
}

describe("hashes, salts and addresses = the factory's", () => {
  it("ROLE_OFFER / ROLE_ORDER", async () => {
    expect(await read("ROLE_OFFER")).toBe(ROLE_OFFER);
    expect(await read("ROLE_ORDER")).toBe(ROLE_ORDER);
  });

  it("hashOffer (EIP-712 digest, unicode title) and the domain", async () => {
    const offer = makeOffer({ openMarket: true, buyer: s.accounts.buyer.address, agent: zeroAddress, agentAssignmentFeeBps: 0n, agentDisputeFeeBps: 0n });
    expect(hashOffer(offer, ctx)).toBe(await read("hashOffer", [offer]));
    const [, name, version, chainId, verifyingContract] = await read("eip712Domain");
    expect([name, version, Number(chainId), verifyingContract.toLowerCase()]).toEqual([
      "Zenland",
      "2",
      s.chainId,
      s.factory.toLowerCase(),
    ]);
  });

  it("a different chain id or factory gives a different hash (R7)", () => {
    const offer = makeOffer();
    const h = hashOffer(offer, ctx);
    expect(hashOffer(offer, { ...ctx, chainId: 8453 })).not.toBe(h);
    expect(hashOffer(offer, { ...ctx, factory: s.feeManager })).not.toBe(h);
  });

  it("finalSalt and predicted escrow addresses for both roles", async () => {
    const salt = randomSalt();
    for (const role of [ROLE_OFFER, ROLE_ORDER]) {
      const creator = s.accounts.seller.address;
      expect(finalSalt(role, salt, creator)).toBe(await read("finalSaltFor", [role, salt, creator]));
      const predicted = await read("predictEscrow", [role, salt, creator, 2n]);
      const sdk =
        role === ROLE_OFFER
          ? predictOfferEscrow({ ...makeOffer(), salt, seller: creator }, s.factory, s.escrowV2)
          : predictOrderEscrow({ salt }, creator, s.factory, s.escrowV2);
      expect(sdk).toBe(predicted);
    }
  });

  it("an accepted offer's escrow lands at the predicted address, ACTIVE", async () => {
    const offer = makeOffer();
    const escrow = await acceptAsBuyer(offer, await signOffer(offer));
    expect(escrow).toBe(predictOfferEscrow(offer, s.factory, s.escrowV2));
    expect(await s.publicClient.readContract({ address: escrow, abi: escrowV2Abi, functionName: "state" })).toBe(1);
  });

  it("an order's escrow lands at the predicted address (quoteOrder and createOrder)", async () => {
    const order = makeOrder();
    const buyer = s.accounts.buyer.address;
    const predicted = predictOrderEscrow(order, buyer, s.factory, s.escrowV2);
    const quote = await read("quoteOrder", [order, buyer]);
    expect(quote.escrow).toBe(predicted);
    await s.send("dao", s.usdc, s.abi("MockERC20"), "mint", [buyer, quote.total]);
    await s.send("buyer", s.usdc, s.abi("MockERC20"), "approve", [s.factory, quote.total]);
    await s.send("buyer", s.factory, escrowFactoryV2Abi, "createOrder", [{ ...order, expectedEscrow: predicted }, ""]);
    expect(await s.publicClient.readContract({ address: predicted, abi: escrowV2Abi, functionName: "state" })).toBe(9); // OPEN
  });
});

describe("signatures: EOA, ERC-1271, ERC-6492", () => {
  it("EOA: valid; an edited title, another chain or another signer is refused", async () => {
    const offer = makeOffer();
    const sig = await signOffer(offer);
    expect(await verifyOfferSignature(s.publicClient, offer, sig, ctx)).toBe(true);
    expect(await verifyOfferSignature(s.publicClient, { ...offer, title: "Logo kit, 10 concepts" }, sig, ctx)).toBe(false);
    expect(await verifyOfferSignature(s.publicClient, { ...offer, amount: offer.amount + 1n }, sig, ctx)).toBe(false);
    expect(await verifyOfferSignature(s.publicClient, offer, sig, { ...ctx, chainId: 8453 })).toBe(false);
    expect(await verifyOfferSignature(s.publicClient, offer, await signOffer(offer, "stranger"), ctx)).toBe(false);
    expect(await verifyOfferSignature(s.publicClient, offer, "0x", ctx)).toBe(false);
  });

  it("ERC-1271: a deployed smart wallet seller", async () => {
    const owner = s.accounts.walletOwner;
    const walletSalt = keccak256(toHex("wallet 1271"));
    await s.send("dao", s.walletFactory, s.abi("MockSmartWalletFactory"), "deploy", [owner.address, walletSalt]);
    const wallet = (await s.publicClient.readContract({
      address: s.walletFactory,
      abi: s.abi("MockSmartWalletFactory"),
      functionName: "predict",
      args: [owner.address, walletSalt],
    })) as Address;
    const offer = makeOffer({ seller: wallet });
    // MockSmartWallet accepts its owner's raw signature over the hash (a real Kernel wraps it; the wallet does that).
    const sig = await owner.sign({ hash: hashOffer(offer, ctx) });
    expect(await verifyOfferSignature(s.publicClient, offer, sig, ctx)).toBe(true);
    expect(await verifyOfferSignature(s.publicClient, offer, await s.accounts.stranger.sign({ hash: hashOffer(offer, ctx) }), ctx)).toBe(false);
    expect(await read("quoteOffer", [offer, sig]).then((q) => q.authorised)).toBe(true);
    const escrow = await acceptAsBuyer(offer, sig);
    expect(escrow).toBe(predictOfferEscrow(offer, s.factory, s.escrowV2));
  });

  it("ERC-6492: an undeployed wallet's signature verifies, and acceptOffer deploys the wallet", async () => {
    const owner = s.accounts.walletOwner;
    const walletSalt = keccak256(toHex("wallet 6492"));
    const wallet = (await s.publicClient.readContract({
      address: s.walletFactory,
      abi: s.abi("MockSmartWalletFactory"),
      functionName: "predict",
      args: [owner.address, walletSalt],
    })) as Address;
    expect(await s.publicClient.getCode({ address: wallet })).toBeUndefined();
    const offer = makeOffer({ seller: wallet });
    const inner = await owner.sign({ hash: hashOffer(offer, ctx) });
    const sig = serializeErc6492Signature({
      address: s.walletFactory,
      data: encodeFunctionData({ abi: s.abi("MockSmartWalletFactory"), functionName: "deploy", args: [owner.address, walletSalt] }),
      signature: inner,
    });
    expect(await verifyOfferSignature(s.publicClient, offer, sig, ctx)).toBe(true);
    // The SDK counts it as authorised; the factory's view can't deploy, so its quote says no (spec §3.5).
    expect((await checkOfferAuthorisation(s.publicClient, offer, sig, ctx)).authorised).toBe(true);
    expect((await read("quoteOffer", [offer, sig])).authorised).toBe(false);
    const forged = serializeErc6492Signature({
      address: s.walletFactory,
      data: encodeFunctionData({ abi: s.abi("MockSmartWalletFactory"), functionName: "deploy", args: [owner.address, walletSalt] }),
      signature: await s.accounts.stranger.sign({ hash: hashOffer(offer, ctx) }),
    });
    expect(await verifyOfferSignature(s.publicClient, offer, forged, ctx)).toBe(false);
    await acceptAsBuyer(offer, sig);
    expect(await s.publicClient.getCode({ address: wallet })).toBeDefined();
  });
});

describe("signatures: the factory's D17 rules (7702 key first, length cap, 6492 = ERC-1271 only)", () => {
  it("EIP-7702 seller: the account's key signs, though its delegate's ERC-1271 refuses it", async () => {
    // A real delegation: seller2's EOA points at a MockSmartWallet whose ERC-1271 checks an owner slot that is empty
    // in the EOA's storage, so it answers "no" to everything (as a wrapping or 1271-less delegate does).
    const delegate = await s.deploy("MockSmartWallet", [s.accounts.walletOwner.address]);
    const seller = s.accounts.seller2;
    const wallet = s.wallet("seller2");
    const authorization = await wallet.signAuthorization({ account: seller, contractAddress: delegate, executor: "self" });
    const tx = await wallet.sendTransaction({ account: seller, chain: wallet.chain, to: s.accounts.dao.address, authorizationList: [authorization] });
    await s.publicClient.waitForTransactionReceipt({ hash: tx });
    expect(await s.publicClient.getCode({ address: seller.address })).toBe(`0xef0100${delegate.slice(2).toLowerCase()}`);

    const offer = makeOffer({ seller: seller.address });
    const sig = await signOffer(offer, "seller2");
    // viem's verifyHash already said yes here (its ecrecover fallback) while the factory before D17 said no; now the
    // factory checks the key first too, and the SDK does so itself instead of relying on viem's fallback.
    expect(await verifyOfferSignature(s.publicClient, offer, sig, ctx)).toBe(true);
    expect((await read("quoteOffer", [offer, sig])).authorised).toBe(true);
    expect(await verifyOfferSignature(s.publicClient, offer, await signOffer(offer, "stranger"), ctx)).toBe(false);
    await acceptAsBuyer(offer, sig);
  });

  it("a signature above MAX_SIGNATURE_BYTES is refused by the SDK and the factory, at the cap it is fine", async () => {
    expect(await read("MAX_SIGNATURE_LENGTH")).toBe(BigInt(MAX_SIGNATURE_BYTES));
    const owner = s.accounts.walletOwner;
    const walletSalt = keccak256(toHex("wallet cap"));
    await s.send("dao", s.walletFactory, s.abi("MockSmartWalletFactory"), "deploy", [owner.address, walletSalt]);
    const wallet = (await s.publicClient.readContract({
      address: s.walletFactory,
      abi: s.abi("MockSmartWalletFactory"),
      functionName: "predict",
      args: [owner.address, walletSalt],
    })) as Address;
    const offer = makeOffer({ seller: wallet });
    const inner = await owner.sign({ hash: hashOffer(offer, ctx) });
    // A deployed wallet's signature stuffed into a 6492 envelope: still valid, only longer (the front-run in D17).
    const envelope = (junk: number) =>
      serializeErc6492Signature({ address: s.usdc, data: `0x${"00".repeat(junk)}`, signature: inner });
    const atCap = envelope(MAX_SIGNATURE_BYTES - size(envelope(0)));
    expect(size(atCap)).toBe(MAX_SIGNATURE_BYTES);
    expect(await verifyOfferSignature(s.publicClient, offer, atCap, ctx)).toBe(true);
    expect((await read("quoteOffer", [offer, atCap])).authorised).toBe(true);
    const over = envelope(MAX_SIGNATURE_BYTES);
    expect(await verifyOfferSignature(s.publicClient, offer, over, ctx)).toBe(false);
    expect((await read("quoteOffer", [offer, over])).authorised).toBe(false);
    expect(await acceptReverts(offer, over)).toBe(true);
  });

  it("an EOA signature inside a 6492 envelope is refused by both (6492 = ERC-1271 only)", async () => {
    const offer = makeOffer();
    const sig = serializeErc6492Signature({ address: s.usdc, data: "0x", signature: await signOffer(offer) });
    expect(await verifyOfferSignature(s.publicClient, offer, sig, ctx)).toBe(false);
    expect((await read("quoteOffer", [offer, sig])).authorised).toBe(false);
    expect(await acceptReverts(offer, sig)).toBe(true);
  });

  it("the factory refuses its ERC-6492 helper as agent", async () => {
    const offer = makeOffer({ agent: s.sigDeployer });
    expect(await acceptReverts(offer, await signOffer(offer))).toBe(true);
  });
});

describe("on-chain approval and revocation (spec §3.2, §3.3)", () => {
  it("approveOffer authorises an empty signature; revokeOffer kills even a valid signature", async () => {
    const approved = makeOffer();
    const approvedHash = hashOffer(approved, ctx);
    expect(await checkOfferAuthorisation(s.publicClient, approved, "0x", ctx)).toMatchObject({ status: "NONE", authorised: false });
    await s.send("seller", s.factory, escrowFactoryV2Abi, "approveOffer", [approvedHash]);
    expect(await checkOfferAuthorisation(s.publicClient, approved, "0x", ctx)).toMatchObject({
      offerHash: approvedHash,
      status: "APPROVED",
      authorised: true,
    });
    expect(await acceptReverts(approved, "0x")).toBe(false);

    const revoked = makeOffer();
    const sig = await signOffer(revoked);
    expect((await checkOfferAuthorisation(s.publicClient, revoked, sig, ctx)).authorised).toBe(true);
    await s.send("seller", s.factory, escrowFactoryV2Abi, "revokeOffer", [hashOffer(revoked, ctx)]);
    expect(await checkOfferAuthorisation(s.publicClient, revoked, sig, ctx)).toMatchObject({ status: "REVOKED", authorised: false });
    expect(await acceptReverts(revoked, sig)).toBe(true);
  });
});

describe("firstAuthorisedSignature: Pay picks among a listing's published signatures (audit AU9-N5)", () => {
  it("skips a candidate that no longer verifies and returns the first that does; null when none does", async () => {
    const offer = makeOffer();
    const good = await signOffer(offer);
    const stale = await signOffer(offer, "stranger"); // stands in for a form that verified once and stopped
    expect(await firstAuthorisedSignature(s.publicClient, offer, [stale, good], ctx)).toBe(good);
    expect(await firstAuthorisedSignature(s.publicClient, offer, [good, stale], ctx)).toBe(good);
    expect(await firstAuthorisedSignature(s.publicClient, offer, [stale], ctx)).toBeNull();
    expect(await firstAuthorisedSignature(s.publicClient, offer, [], ctx)).toBeNull();
    await s.send("seller", s.factory, escrowFactoryV2Abi, "revokeOffer", [hashOffer(offer, ctx)]);
    expect(await firstAuthorisedSignature(s.publicClient, offer, [stale, good], ctx)).toBeNull();
  });
});

describe("checkOfferTerms / checkOrderTerms refuse what the factory refuses", () => {
  const agent = () => s.accounts.agent.address;
  const cases: [string, () => Partial<Offer>, string, Role?][] = [
    ["title of 121 bytes", () => ({ title: "é".repeat(60) + "x" }), "TITLE_TOO_LONG"],
    ["assignment fee 10.01 %", () => ({ agentAssignmentFeeBps: 1001n }), "FEE_BPS_TOO_HIGH"],
    ["dispute fee 10.01 %", () => ({ agentDisputeFeeBps: 1001n }), "FEE_BPS_TOO_HIGH"],
    ["fees without an agent", () => ({ agent: zeroAddress, agentDisputeFeeBps: 100n, agentAssignmentFeeBps: 0n }), "FEE_WITHOUT_AGENT"],
    ["protection under a day", () => ({ buyerProtectionTime: 86_399n }), "PROTECTION_TOO_SHORT"],
    ["protection over 365 days", () => ({ buyerProtectionTime: 365n * 86_400n + 1n }), "PROTECTION_TOO_LONG"],
    ["expired", () => ({ validUntil: now - 1n }), "EXPIRED"],
    ["version 1", () => ({ version: 1n }), "NOT_V2"],
    ["agent = seller", () => ({ agent: s.accounts.seller.address }), "AGENT_IS_SELLER"],
    ["agent = the taker", () => ({ agent: s.accounts.buyer.address }), "AGENT_IS_BUYER"],
    ["the seller takes their own offer", () => ({}), "SELLER_IS_BUYER", "seller"],
  ];

  it("a clean offer passes and is accepted", async () => {
    const offer = makeOffer({ agent: agent() });
    expect(checkOfferTerms(offer, { now, taker: s.accounts.buyer.address })).toEqual([]);
    expect(await acceptReverts(offer, await signOffer(offer))).toBe(false);
  });

  for (const [label, change, problem, taker] of cases) {
    it(`${label} → ${problem}, and acceptOffer reverts`, async () => {
      const offer = makeOffer(change());
      const takerRole = taker ?? "buyer";
      expect(checkOfferTerms(offer, { now, taker: s.accounts[takerRole].address })).toContain(problem);
      expect(await acceptReverts(offer, await signOffer(offer), takerRole)).toBe(true);
    });
  }

  it("a 120-byte title is fine, 121 is not (bytes, not characters)", () => {
    expect(checkOfferTerms(makeOffer({ title: "é".repeat(60) }), { now })).toEqual([]);
    expect(checkOfferTerms(makeOffer({ title: "é".repeat(60) + "x" }), { now })).toEqual(["TITLE_TOO_LONG"]);
  });

  it("orders: the same rules, checked against createOrder", async () => {
    const buyer = s.accounts.buyer.address;
    const orderCases: [Partial<OrderParams>, string][] = [
      [{ title: "x".repeat(121) }, "TITLE_TOO_LONG"],
      [{ agentAssignmentFeeBps: 1001n }, "FEE_BPS_TOO_HIGH"],
      [{ agent: zeroAddress }, "FEE_WITHOUT_AGENT"],
      [{ buyerProtectionTime: 3600n }, "PROTECTION_TOO_SHORT"],
      [{ buyerProtectionTime: 365n * 86_400n + 1n }, "PROTECTION_TOO_LONG"],
      [{ version: 1n }, "NOT_V2"],
      [{ seller: buyer }, "SELLER_IS_BUYER"],
      [{ agent: buyer }, "AGENT_IS_BUYER"],
      [{ seller: s.accounts.seller.address, agent: s.accounts.seller.address }, "AGENT_IS_SELLER"],
    ];
    await s.send("dao", s.usdc, s.abi("MockERC20"), "mint", [buyer, parseUnits("1000000", 6)]);
    await s.send("buyer", s.usdc, s.abi("MockERC20"), "approve", [s.factory, maxUint256]);
    const simulate = (order: OrderParams) =>
      s.publicClient
        .simulateContract({ address: s.factory, abi: escrowFactoryV2Abi, functionName: "createOrder", args: [order, ""], account: s.accounts.buyer })
        .then(() => false, () => true);

    const clean = makeOrder();
    expect(checkOrderTerms(clean, buyer)).toEqual([]);
    expect(await simulate(clean)).toBe(false);
    for (const [change, problem] of orderCases) {
      const order = makeOrder(change);
      expect(checkOrderTerms(order, buyer), problem).toContain(problem);
      expect(await simulate(order), problem).toBe(true);
    }
  });
});
