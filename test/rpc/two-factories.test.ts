/**
 * Ethereum under Z19 (v2-plan F4): two factories on one chain. The v1 proxy is never upgraded and keeps the deals
 * made before v2; a fresh v2 proxy (another address, deployed later) makes the new ones. On one anvil chain: core's
 * v1 stack with v1 deals, then the fresh v2 stack with an offer, a listed offer with its text and an order, then a v1
 * deal finishing after the v2 deploy. `createChainSync` with `escrowFactoryV1` must show both sets of deals as a
 * v1-only and a v2-only read do, and:
 * - a version 2 registered on the v1 factory (its old DAO still owns it) never becomes the escrow v2 implementation
 *   that listing texts are checked against;
 * - a snapshot remembers the v1 factory: a sync configured without it (or with another) never adopts it.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { keccak256, maxUint256, parseUnits, toHex, zeroAddress, type Abi, type Address, type Hex } from "viem";
import { startAnvil, type Anvil } from "../anvil";
import { deployV1Stack, type V1Stack } from "../v1/localStackV1";
import { deployLocalStack, escrowFactoryV2Abi, type LocalStack } from "../v2/localStack";
import { escrowV2Abi } from "../../src/v2/abis";
import { hashOffer, offerTypedData, predictOfferEscrow, randomSalt, type Offer, type OfferContext, type OrderParams } from "../../src/v2/offer";
import { termsHash } from "../../src/v2/terms";
import { listMarketOffers } from "../../src/v2/market";
import { createChainSync, type ChainSyncConfig } from "../../src/rpc/sync";
import type { ZenlandDeployment } from "../../src/rpc/deployments";
import type { ChainState } from "../../src/rpc/store";
import { decodeSnapshot } from "../../src/rpc/snapshot";

const DAY = 86_400n;
const usd = (n: string) => parseUnits(n, 6);
const TEXT = "## Deliverables\nLogo in SVG and PNG.";

let anvil: Anvil;
let v1: V1Stack;
let v2: LocalStack;
let ctx: OfferContext;
const v1Deals: Record<string, Address> = {};
const v2Deals: Record<string, Address> = {};
let listedHash: Hex;
/** Reads of the same chain: both factories, v1 only, v2 only */
let both: ChainState;
let v1Only: ChainState;
let v2Only: ChainState;

const bothDeployment = (): ZenlandDeployment => ({
  escrowFactory: v2.factory,
  escrowFactoryV1: v1.factory,
  agentRegistry: v1.registryV1,
  startBlock: 0n,
});

function syncOf(deployment: ZenlandDeployment, over: Partial<ChainSyncConfig> = {}) {
  // A distinct URL per sync: getChainSync isn't used here, but keep every reader independent anyway.
  return createChainSync({ chainId: v1.chainId, rpcUrl: anvil.url, deployment, confirmations: 0, blockLag: 0, minSyncIntervalMs: 0, ...over });
}

/** A v1 `createEscrow` without an agent → its address */
async function createV1(): Promise<Address> {
  const userSalt = randomSalt();
  const quote = (await v1.publicClient.readContract({
    address: v1.factory,
    abi: v1.abi("EscrowFactory"),
    functionName: "quoteCreateEscrowWithAgent",
    args: [userSalt, v1.accounts.buyer.address, zeroAddress, v1.usdc, usd("100"), 1n],
  })) as { predictedEscrow: Address };
  await v1.send("buyer", v1.factory, v1.abi("EscrowFactory"), "createEscrow", [
    {
      userSalt,
      seller: v1.accounts.seller.address,
      agent: zeroAddress,
      token: v1.usdc,
      amount: usd("100"),
      buyerProtectionTime: DAY,
      termsHash: keccak256(toHex(`v1 terms ${userSalt}`)),
      version: 1n,
      expectedEscrow: quote.predictedEscrow,
    },
  ]);
  return quote.predictedEscrow;
}

const v1Call = (role: "buyer" | "seller", escrow: Address, fn: string) => v1.send(role, escrow, escrowV2Abi as Abi, fn, []);

async function makeOffer(text: string | null, openMarket: boolean): Promise<{ offer: Offer; sig: Hex }> {
  const now = (await v2.publicClient.getBlock()).timestamp;
  const base: Offer = {
    seller: v2.accounts.seller.address,
    buyer: zeroAddress,
    token: v2.usdc,
    amount: usd("250"),
    agent: zeroAddress,
    agentAssignmentFeeBps: 0n,
    agentDisputeFeeBps: 0n,
    buyerProtectionTime: 3n * DAY,
    termsHash: keccak256(toHex("private terms")),
    title: "Logo and brand kit",
    salt: randomSalt(),
    validUntil: now + 7n * DAY,
    version: 2n,
    openMarket,
  };
  const offer =
    text === null
      ? base
      : (() => {
          const { termsHash: _, ...fields } = base;
          const escrow = predictOfferEscrow(base, v2.factory, v2.escrowV2);
          return { ...base, termsHash: termsHash({ kind: "offer", ...ctx, escrow, terms: text, offer: fields }) };
        })();
  const sig = await v2.wallet("seller").signTypedData({ account: v2.accounts.seller, ...offerTypedData(offer, ctx) });
  return { offer, sig };
}

beforeAll(async () => {
  anvil = await startAnvil();

  // Before v2: the v1 factory and its deals.
  v1 = await deployV1Stack(anvil.url);
  await v1.send("dao", v1.usdc, v1.abi("MockERC20"), "mint", [v1.accounts.buyer.address, usd("10000")]);
  await v1.send("buyer", v1.usdc, v1.abi("MockERC20"), "approve", [v1.factory, maxUint256]);
  v1Deals.released = await createV1();
  await v1Call("seller", v1Deals.released, "accept");
  await v1Call("buyer", v1Deals.released, "release");
  v1Deals.open = await createV1(); // still PENDING when v2 arrives, accepted and released after
  v1Deals.declined = await createV1();
  await v1Call("seller", v1Deals.declined, "decline");
  // The old DAO still owns the v1 proxy: a "version 2" there must not reach the v2 listing check.
  await v1.send("dao", v1.factory, v1.abi("EscrowFactory"), "registerImplementation", [2n, v1.escrowV1]);

  // Launch: a fresh v2 factory at another address, on the same chain.
  v2 = await deployLocalStack(anvil.url);
  ctx = { chainId: v2.chainId, factory: v2.factory };
  await v2.send("dao", v2.usdc, v2.abi("MockERC20"), "mint", [v2.accounts.buyer.address, usd("10000")]);
  await v2.send("buyer", v2.usdc, v2.abi("MockERC20"), "approve", [v2.factory, maxUint256]);

  const priv = await makeOffer(null, false);
  v2Deals.offer = (
    (await v2.publicClient.readContract({ address: v2.factory, abi: escrowFactoryV2Abi, functionName: "quoteOffer", args: [priv.offer, priv.sig] })) as {
      escrow: Address;
    }
  ).escrow;
  await v2.send("buyer", v2.factory, escrowFactoryV2Abi, "acceptOffer", [priv.offer, priv.sig]);

  const listed = await makeOffer(TEXT, true);
  await v2.send("seller", v2.factory, escrowFactoryV2Abi, "publishOffer", [listed.offer, listed.sig, TEXT]);
  listedHash = hashOffer(listed.offer, ctx);

  const params: OrderParams = {
    salt: randomSalt(),
    seller: zeroAddress,
    token: v2.usdc,
    amount: usd("60"),
    agent: zeroAddress,
    agentAssignmentFeeBps: 0n,
    agentDisputeFeeBps: 0n,
    buyerProtectionTime: DAY,
    termsHash: keccak256(toHex("order terms")),
    title: "Translate a contract",
    version: 2n,
    expectedEscrow: zeroAddress,
    openMarket: false,
  };
  v2Deals.order = (
    (await v2.publicClient.readContract({ address: v2.factory, abi: escrowFactoryV2Abi, functionName: "quoteOrder", args: [params, v2.accounts.buyer.address] })) as {
      escrow: Address;
    }
  ).escrow;
  await v2.send("buyer", v2.factory, escrowFactoryV2Abi, "createOrder", [params, ""]);

  // After v2: an old v1 deal goes on as before.
  await v1Call("seller", v1Deals.open, "accept");
  await v1Call("buyer", v1Deals.open, "release");

  both = structuredClone(await syncOf(bothDeployment()).sync());
  v1Only = await syncOf({ escrowFactory: v1.factory, agentRegistry: v1.registryV1, startBlock: 0n }).sync();
  v2Only = await syncOf({ escrowFactory: v2.factory, agentRegistry: null, startBlock: 0n }).sync();
}, 120_000);

afterAll(async () => {
  await anvil?.stop();
});

describe("Ethereum with a v1 and a fresh v2 factory (Z19)", () => {
  it("shows every v1 deal exactly as a v1-only read does, finished after the v2 deploy too", () => {
    for (const [name, address] of Object.entries(v1Deals)) {
      const row = both.escrows.get(address.toLowerCase());
      expect(row, name).toEqual(v1Only.escrows.get(address.toLowerCase()));
      expect(row?.version, name).toBe(1);
    }
    expect(both.escrows.get(v1Deals.released.toLowerCase())?.state).toBe("RELEASED");
    expect(both.escrows.get(v1Deals.open.toLowerCase())?.state).toBe("RELEASED");
    expect(both.escrows.get(v1Deals.declined.toLowerCase())?.state).toBe("REFUNDED");
  });

  it("shows every v2 deal and offer exactly as a v2-only read does", () => {
    for (const [name, address] of Object.entries(v2Deals)) {
      const row = both.escrows.get(address.toLowerCase());
      expect(row, name).toEqual(v2Only.escrows.get(address.toLowerCase()));
      expect(row?.version, name).toBe(2);
    }
    expect([...both.offers.keys()].sort()).toEqual([...v2Only.offers.keys()].sort());
    expect(both.escrows.size).toBe(v1Only.escrows.size + v2Only.escrows.size);
    expect(both.escrows.size).toBe(Object.keys(v1Deals).length + Object.keys(v2Deals).length);
  });

  it("the escrow v2 implementation comes from the v2 factory only, so the listing keeps its text", () => {
    expect(both.escrowV2Implementation).toBe(v2.escrowV2.toLowerCase());
    expect(v1Only.escrowV2Implementation).toBe(v1.escrowV1.toLowerCase()); // what a v1-only read would (wrongly) take
    const listed = listMarketOffers(both, 0n).find((o) => o.id === listedHash.toLowerCase());
    expect(listed?.termsTexts).toEqual([TEXT]);
  });

  it("a snapshot names the v1 factory; a sync configured otherwise never adopts it", async () => {
    const first = syncOf(bothDeployment());
    const raw = await first.snapshot();
    const snapshot = decodeSnapshot(raw!)!;
    expect(snapshot.escrowFactory).toBe(v2.factory.toLowerCase());
    expect(snapshot.escrowFactoryV1).toBe(v1.factory.toLowerCase());

    // Same storage key (it follows escrowFactory): with the v1 factory it adopts the snapshot, without it rescans.
    const storage = { getItem: () => raw, setItem: () => {} };
    let fetched = 0;
    const counting = { ...storage, getItem: () => (fetched++, raw) };
    const adopted = syncOf(bothDeployment(), { storage: counting, staleWhileRevalidate: true });
    const fromSnapshot = await adopted.sync();
    expect(fetched).toBe(1);
    expect(fromSnapshot.escrows.size).toBe(both.escrows.size);

    const withoutV1 = await syncOf({ ...bothDeployment(), escrowFactoryV1: null }, { storage }).sync();
    expect(withoutV1.escrows.size).toBe(v2Only.escrows.size);
    const otherV1 = await syncOf({ ...bothDeployment(), escrowFactoryV1: v2.feeManager }, { storage }).sync();
    expect(otherV1.escrows.size).toBe(v2Only.escrows.size);
  });

  it("refuses a v1 factory equal to the v2 one", () => {
    expect(() => syncOf({ ...bothDeployment(), escrowFactoryV1: v2.factory.toLowerCase() })).toThrow(/must differ/);
  });
});
