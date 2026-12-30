/**
 * Strangers and seller offers (audit AU8, A-16 and A-17), on anvil with core's real v2 contracts.
 * - approve/revoke are keyed by the sender on-chain (spec §3.2), so a stranger's call must change nothing in the
 *   SDK's offer rows either: no delisting, no "revoked" in the seller's My deals, no taking the row's seller.
 * - verifyOfferSignature decides as the factory: a rewritten signature the factory refuses is refused here too.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  encodeFunctionData,
  keccak256,
  maxUint256,
  parseSignature,
  parseUnits,
  serializeCompactSignature,
  serializeSignature,
  signatureToCompactSignature,
  toHex,
  zeroAddress,
  type Address,
  type Hex,
} from "viem";
import { startAnvil, type Anvil } from "../anvil";
import { deployLocalStack, escrowFactoryV2Abi, type LocalStack, type Role } from "../v2/localStack";
import {
  hashOffer,
  offerTypedData,
  predictOfferEscrow,
  randomSalt,
  verifyOfferSignature,
  type Offer,
  type OfferContext,
} from "../../src/v2/offer";
import { createZenlandClient, offerStatusOf } from "../../src";

let anvil: Anvil;
let s: LocalStack;
let ctx: OfferContext;
let now: bigint;
let startBlock: bigint;

/** secp256k1 group order: s' = N - s is the "other" valid-looking signature for the same key and hash. */
const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;

beforeAll(async () => {
  anvil = await startAnvil();
  s = await deployLocalStack(anvil.url);
  ctx = { chainId: s.chainId, factory: s.factory };
  now = (await s.publicClient.getBlock()).timestamp;
  startBlock = await s.publicClient.getBlockNumber();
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
    agent: zeroAddress,
    agentAssignmentFeeBps: 0n,
    agentDisputeFeeBps: 0n,
    buyerProtectionTime: 3n * 86_400n,
    termsHash: keccak256(toHex("terms")),
    title: "Logo and brand kit",
    salt: randomSalt(),
    validUntil: now + 7n * 86_400n,
    version: 2n,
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

async function acceptReverts(offer: Offer, signature: Hex): Promise<boolean> {
  await s.send("dao", s.usdc, s.abi("MockERC20"), "mint", [s.accounts.buyer.address, parseUnits("1000000", 6)]);
  await s.send("buyer", s.usdc, s.abi("MockERC20"), "approve", [s.factory, maxUint256]);
  try {
    await s.publicClient.simulateContract({
      address: s.factory,
      abi: escrowFactoryV2Abi,
      functionName: "acceptOffer",
      args: [offer, signature],
      account: s.accounts.buyer,
    });
    return false;
  } catch {
    return true;
  }
}

function v2Client() {
  return createZenlandClient({
    rpc: {
      chains: [
        { chainId: s.chainId, rpcUrl: anvil.url, deployment: { escrowFactory: s.factory, agentRegistry: null, startBlock } },
      ],
      agentRegistry: null,
      confirmations: 0,
      blockLag: 0,
      minSyncIntervalMs: 0,
    },
  });
}

describe("approve/revoke count only from the offer's own seller", () => {
  // The factory keys offerStatus by msg.sender (spec §3.2): a stranger's revokeOffer(hash) changes nothing for the
  // seller's offer on-chain, but emits OfferRevoked(stranger, hash). store.ts applies it to the row of `hash` whoever
  // sent it, so the open market drops the listing and the seller's My deals says "revoked".
  it("a stranger's revoke doesn't delist a published offer", async () => {
    const offer = makeOffer();
    const sig = await signOffer(offer);
    await s.send("stranger", s.factory, escrowFactoryV2Abi, "publishOffer", [offer, sig, ""]);
    const offerHash = hashOffer(offer, ctx);
    await s.send("stranger", s.factory, escrowFactoryV2Abi, "revokeOffer", [offerHash]);

    // On-chain the offer is untouched: still authorised and payable.
    expect(Number(await read("offerStatus", [offer.seller, offerHash]))).toBe(0);
    expect((await read("quoteOffer", [offer, sig])).authorised).toBe(true);
    expect(await acceptReverts(offer, sig)).toBe(false);

    const c = v2Client();
    const listed = await c.v2!.marketOffers({ chainId: s.chainId, now });
    expect(listed.map((o) => o.id)).toContain(offerHash.toLowerCase());
    const row = await c.v2!.offer(offerHash, s.chainId);
    expect(row?.revokedAt).toBe(null);
  });

  it("a stranger's revoke sent before the seller publishes doesn't take the row's seller", async () => {
    const offer = makeOffer();
    const sig = await signOffer(offer);
    const offerHash = hashOffer(offer, ctx);
    await s.send("stranger", s.factory, escrowFactoryV2Abi, "revokeOffer", [offerHash]);
    await s.send("seller", s.factory, escrowFactoryV2Abi, "publishOffer", [offer, sig, ""]);

    const row = await v2Client().v2!.offer(offerHash, s.chainId);
    expect(row?.seller).toBe(offer.seller.toLowerCase());
    expect(row?.revokedAt).toBe(null);
  });

  it("a stranger's approveOffer doesn't mark the seller's offer approved", async () => {
    const offer = makeOffer({ openMarket: false });
    const offerHash = hashOffer(offer, ctx);
    await s.send("stranger", s.factory, escrowFactoryV2Abi, "approveOffer", [offerHash]);
    expect(Number(await read("offerStatus", [offer.seller, offerHash]))).toBe(0);
    const row = await v2Client().v2!.offer(offerHash, s.chainId);
    expect(row?.approvedAt ?? null).toBe(null);
  });

  it("the seller's own revoke still delists", async () => {
    const offer = makeOffer();
    const sig = await signOffer(offer);
    await s.send("seller", s.factory, escrowFactoryV2Abi, "publishOffer", [offer, sig, ""]);
    const offerHash = hashOffer(offer, ctx);
    await s.send("seller", s.factory, escrowFactoryV2Abi, "revokeOffer", [offerHash]);
    const c = v2Client();
    expect((await c.v2!.marketOffers({ chainId: s.chainId, now })).map((o) => o.id)).not.toContain(offerHash.toLowerCase());
    expect((await c.v2!.offer(offerHash, s.chainId))?.revokedAt).not.toBe(null);
  });
});

describe("verifyOfferSignature decides as the factory", () => {
  // A link carries the signature as bytes; anyone who forwards it can rewrite them. The factory (OpenZeppelin 5
  // ECDSA.tryRecover) takes only 65-byte, low-s signatures; viem's recoverAddress / verifyHash also take the
  // high-s twin and the 64-byte EIP-2098 form. Zen.land then shows Pay for a link that can never be paid.
  it("the high-s twin of a valid EOA signature is refused by the SDK as by the factory", async () => {
    const offer = makeOffer({ openMarket: false });
    const sig = await signOffer(offer);
    const p = parseSignature(sig);
    const twin = serializeSignature({
      r: p.r,
      s: toHex(N - BigInt(p.s), { size: 32 }),
      yParity: p.yParity === 0 ? 1 : 0,
    });
    expect(twin).not.toBe(sig);
    expect((await read("quoteOffer", [offer, twin])).authorised).toBe(false);
    expect(await acceptReverts(offer, twin)).toBe(true);
    expect(await verifyOfferSignature(s.publicClient, offer, twin, ctx)).toBe(false);
  });

  it("the 64-byte EIP-2098 form of a valid EOA signature is refused by the SDK as by the factory", async () => {
    const offer = makeOffer({ openMarket: false });
    const sig = await signOffer(offer);
    const compact = serializeCompactSignature(signatureToCompactSignature(parseSignature(sig)));
    expect((compact.length - 2) / 2).toBe(64);
    expect((await read("quoteOffer", [offer, compact])).authorised).toBe(false);
    expect(await acceptReverts(offer, compact)).toBe(true);
    expect(await verifyOfferSignature(s.publicClient, offer, compact, ctx)).toBe(false);
  });

  it("v as 0/1 instead of 27/28 is refused by the SDK as by the factory", async () => {
    const offer = makeOffer({ openMarket: false });
    const sig = await signOffer(offer);
    const v = parseInt(sig.slice(-2), 16);
    const raw = `${sig.slice(0, -2)}${(v - 27).toString(16).padStart(2, "0")}` as Hex;
    expect((await read("quoteOffer", [offer, raw])).authorised).toBe(false);
    expect(await verifyOfferSignature(s.publicClient, offer, raw, ctx)).toBe(false);
  });

  it("the signature as the wallet made it verifies in both", async () => {
    const offer = makeOffer({ openMarket: false });
    const sig = await signOffer(offer);
    expect((await read("quoteOffer", [offer, sig])).authorised).toBe(true);
    expect(await verifyOfferSignature(s.publicClient, offer, sig, ctx)).toBe(true);
  });
});

describe("offerStatusOf: a private offer the seller revoked before anyone published or paid it", () => {
  it("is found by the seller's address, while the row's seller stays unknown", async () => {
    const offer = makeOffer({ openMarket: false });
    const offerHash = hashOffer(offer, ctx);
    await s.send("stranger", s.factory, escrowFactoryV2Abi, "approveOffer", [offerHash]);
    await s.send("seller", s.factory, escrowFactoryV2Abi, "revokeOffer", [offerHash]);
    const row = await v2Client().v2!.offer(offerHash, s.chainId);
    expect(row?.seller).toBe(zeroAddress);
    expect(row?.revokedAt).toBe(null);
    expect(offerStatusOf(row!, offer.seller).revokedAt).not.toBe(null);
    expect(offerStatusOf(row!, offer.seller).approvedAt).toBe(null);
    expect(offerStatusOf(row!, s.accounts.stranger.address).approvedAt).not.toBe(null);
  });
});
