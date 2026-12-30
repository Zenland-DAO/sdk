/**
 * `client.v2` on two local chains, as zen.land will use it on Ethereum + an L2: the registry lives on chain A only
 * (Z11), deals happen on both, and the MAV rule counts the agent's open deals on both. The same deployer order gives
 * the factory the same address on both chains, as in production (spec §10), so the same seller + salt gives the same
 * escrow address on both: lookups must take the chain into account.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { keccak256, maxUint256, parseUnits, toHex, zeroAddress, type Address, type Hex } from "viem";
import { startAnvil, type Anvil } from "../anvil";
import { agentRegistryV2Abi, deployLocalStack, escrowFactoryV2Abi, installMulticall3, type LocalStack } from "./localStack";
import { escrowV2Abi } from "../../src/v2/abis";
import { hashOffer, offerTypedData, predictOfferEscrow, randomSalt, type Offer, type OrderParams } from "../../src/v2/offer";
import { createZenlandClient, type ZenlandClient } from "../../src/client";

const A = 31_337;
const B = 31_338;
const DAY = 86_400n;
const usd = (n: string) => parseUnits(n, 6);
const wad = (n: string) => parseUnits(n, 18);

let anvilA: Anvil;
let anvilB: Anvil;
let a: LocalStack;
let b: LocalStack;
let client: ZenlandClient;
/** Same address on A ($300) and B ($150): same seller, same salt */
let twin: Address;
let listedHash: Hex;
let listedEscrow: Address;
let orderB: Address;

async function signedOffer(s: LocalStack, over: Partial<Offer>): Promise<{ offer: Offer; sig: Hex }> {
  const offer: Offer = {
    seller: s.accounts.seller.address,
    buyer: zeroAddress,
    token: s.usdc,
    amount: usd("100"),
    agent: s.accounts.agent.address,
    agentAssignmentFeeBps: 100n,
    agentDisputeFeeBps: 500n,
    buyerProtectionTime: DAY,
    termsHash: keccak256(toHex("terms")),
    title: "Brand kit",
    salt: randomSalt(),
    validUntil: (await s.publicClient.getBlock()).timestamp + 30n * DAY,
    version: 2n,
    openMarket: false,
    ...over,
  };
  const sig = await s.wallet("seller").signTypedData({
    account: s.accounts.seller,
    ...offerTypedData(offer, { chainId: s.chainId, factory: s.factory }),
  });
  return { offer, sig };
}

async function acceptOffer(s: LocalStack, offer: Offer, sig: Hex): Promise<Address> {
  const quote = (await s.publicClient.readContract({
    address: s.factory,
    abi: escrowFactoryV2Abi,
    functionName: "quoteOffer",
    args: [offer, sig],
  })) as { escrow: Address };
  await s.send("buyer", s.factory, escrowFactoryV2Abi, "acceptOffer", [offer, sig]);
  return quote.escrow;
}

async function fundBuyer(s: LocalStack) {
  await s.send("dao", s.usdc, s.abi("MockERC20"), "mint", [s.accounts.buyer.address, usd("100000")]);
  await s.send("buyer", s.usdc, s.abi("MockERC20"), "approve", [s.factory, maxUint256]);
}

async function registerAgent(role: "agent" | "agent2", stake: bigint) {
  const who = a.accounts[role].address;
  await a.send("dao", a.usdc, a.abi("MockERC20"), "mint", [who, stake]);
  await a.send("dao", a.daoToken, a.abi("MockDAOToken"), "mint", [who, wad("100")]);
  await a.send(role, a.usdc, a.abi("MockERC20"), "approve", [a.registry, stake]);
  await a.send(role, a.daoToken, a.abi("MockDAOToken"), "approve", [a.registry, wad("100")]);
  await a.send(role, a.registry, agentRegistryV2Abi, "registerAgent", [a.usdc, stake, wad("100"), 150n, 400n, `${role} profile`, `@${role}`]);
}

function rpcClient(over: object = {}): ZenlandClient {
  const chain = (s: LocalStack, url: string) => ({
    chainId: s.chainId,
    rpcUrl: url,
    deployment: { escrowFactory: s.factory, agentRegistry: null, startBlock: 0n },
  });
  return createZenlandClient({
    rpc: {
      chains: [chain(a, anvilA.url), chain(b, anvilB.url)],
      agentRegistry: { chainId: A, address: a.registry },
      tokenDecimals: () => 6,
      confirmations: 0,
      blockLag: 0,
      minSyncIntervalMs: 0,
      ...over,
    },
  });
}

beforeAll(async () => {
  [anvilA, anvilB] = await Promise.all([startAnvil(A), startAnvil(B)]);
  [a, b] = await Promise.all([deployLocalStack(anvilA.url, A), deployLocalStack(anvilB.url, B)]);
  for (const s of [a, b]) {
    await installMulticall3(s); // one account per chain: one transaction at a time
    await fundBuyer(s);
  }

  await registerAgent("agent", usd("50")); // MAV $1000
  await registerAgent("agent2", usd("50"));
  await a.send("agent2", a.registry, agentRegistryV2Abi, "requestUnstake"); // registered, not eligible

  const salt = randomSalt();
  const onA = await signedOffer(a, { salt, amount: usd("300") });
  const onB = await signedOffer(b, { salt, amount: usd("150") });
  twin = await acceptOffer(a, onA.offer, onA.sig);
  expect(await acceptOffer(b, onB.offer, onB.sig)).toBe(twin);

  const listed = await signedOffer(a, { openMarket: true, title: "Listed on A" });
  await a.send("seller", a.factory, escrowFactoryV2Abi, "publishOffer", [listed.offer, listed.sig, ""]);
  listedHash = hashOffer(listed.offer, { chainId: A, factory: a.factory });
  listedEscrow = predictOfferEscrow(listed.offer, a.factory, a.escrowV2);

  const order: OrderParams = {
    salt: randomSalt(),
    seller: zeroAddress,
    token: b.usdc,
    amount: usd("200"),
    agent: b.accounts.agent.address,
    agentAssignmentFeeBps: 200n,
    agentDisputeFeeBps: 500n,
    buyerProtectionTime: DAY,
    termsHash: keccak256(toHex("order")),
    title: "Open order on B",
    version: 2n,
    expectedEscrow: zeroAddress,
    openMarket: true,
  };
  const quote = (await b.publicClient.readContract({
    address: b.factory,
    abi: escrowFactoryV2Abi,
    functionName: "quoteOrder",
    args: [order, b.accounts.buyer.address],
  })) as { escrow: Address };
  await b.send("buyer", b.factory, escrowFactoryV2Abi, "createOrder", [order, ""]);
  orderB = quote.escrow;
  await b.send("seller2", orderB, escrowV2Abi as never, "applyToOrder", ["Two days"]);

  client = rpcClient();
}, 120_000);

afterAll(async () => {
  await Promise.all([anvilA?.stop(), anvilB?.stop()]);
});

describe("client.v2", () => {
  it("the factory sits at one address on both chains, like production", () => {
    expect(a.factory).toBe(b.factory);
  });

  it("agents come from the registry on chain A: profile, eligibility, MAV", async () => {
    const agents = await client.v2!.agents();
    const byAddress = Object.fromEntries(agents.map((x) => [x.address.toLowerCase(), x]));
    expect(Object.keys(byAddress).sort()).toEqual([a.accounts.agent.address, a.accounts.agent2.address].map((x) => x.toLowerCase()).sort());
    expect(byAddress[a.accounts.agent.address.toLowerCase()]).toMatchObject({ eligible: true, mavWad: wad("1000"), description: "agent profile", assignmentFeeBps: 150n });
    expect(byAddress[a.accounts.agent2.address.toLowerCase()]).toMatchObject({ eligible: false, isAvailable: false });
    expect(await client.v2!.agent(a.accounts.stranger.address)).toBeNull();
    expect(await client.v2!.agent(a.accounts.agent.address)).toMatchObject({ eligible: true, mavWad: wad("1000") });
  });

  it("market lists cover every chain and can be narrowed to one", async () => {
    const offers = await client.v2!.marketOffers();
    expect(offers.map((o) => [o.chainId, o.id, o.offer.title])).toEqual([[A, listedHash, "Listed on A"]]);
    expect(await client.v2!.marketOffers({ chainId: B })).toEqual([]);
    expect((await client.v2!.marketOrders()).map((e) => [e.chainId, e.id])).toEqual([[B, orderB.toLowerCase()]]);
    expect((await client.v2!.applications(orderB, B)).map((x) => [x.seller, x.note])).toEqual([[b.accounts.seller2.address.toLowerCase(), "Two days"]]);
    expect(await client.v2!.applications(orderB, A)).toEqual([]);
    expect(await client.v2!.offer(listedHash)).toMatchObject({ chainId: A, publishedAt: expect.any(BigInt) });
  });

  it("offersAt finds a published offer by the escrow it would create (short links, Z20 b)", async () => {
    expect((await client.v2!.offersAt(listedEscrow)).map((o) => [o.chainId, o.id])).toEqual([[A, listedHash]]);
    expect(await client.v2!.offersAt(listedEscrow, B)).toEqual([]);
    expect(await client.v2!.offersAt(twin)).toEqual([]); // paid privately, never published
  });

  it("the same escrow address on two chains: chainId picks the right one", async () => {
    expect((await client.v2!.escrow(twin, B))!.amount).toBe(usd("150"));
    expect((await client.v2!.escrow(twin, A))!.amount).toBe(usd("300"));
    expect((await client.v2!.escrow(twin))!.chainId).toBe(A); // first configured chain
    expect(await client.v2!.escrow(zeroAddress)).toBeNull();
  });

  it("MAV rule: the agent's committed deals on both chains count against its $1000", async () => {
    const deals = await client.v2!.agentDeals(a.accounts.agent.address);
    expect(deals.map((d) => [d.chainId, d.amount]).sort()).toEqual([[A, usd("300")], [B, usd("150")], [B, usd("200")]].sort());

    // The two accepted offers (300 on A, 150 on B) count; the open order on B (200, no seller yet) doesn't (A-11).
    const big = await client.v2!.agentCoverage({ agent: a.accounts.agent.address, deal: { chainId: B, amount: usd("600"), decimals: 6 } });
    expect(big).toMatchObject({ covers: false, problem: "INSUFFICIENT_MAV", committedWad: wad("450"), coveredWad: wad("550") });
    const fits = await client.v2!.agentCoverage({ agent: a.accounts.agent.address, deal: { chainId: B, amount: usd("550"), decimals: 6 } });
    expect(fits).toMatchObject({ covers: true, problem: null });
    // Checking a deal that already exists doesn't count it twice; the twin on the other chain still counts.
    const self = await client.v2!.agentCoverage({ agent: a.accounts.agent.address, deal: { chainId: A, escrow: twin, amount: usd("300"), decimals: 6 } });
    expect(self.committedWad).toBe(wad("150"));
  });

  it("not eligible / not registered", async () => {
    const deal = { chainId: B, amount: usd("1"), decimals: 6 };
    expect((await client.v2!.agentCoverage({ agent: a.accounts.agent2.address, deal })).problem).toBe("NOT_ELIGIBLE");
    expect((await client.v2!.agentCoverage({ agent: a.accounts.stranger.address, deal })).problem).toBe("NOT_REGISTERED");
  });

  it("returns copies: changing a result doesn't change the synced state", async () => {
    const row = (await client.v2!.escrow(twin, A))!;
    row.amount = 0n;
    const [offer] = await client.v2!.marketOffers();
    offer.offer.title = "edited";
    expect((await client.v2!.escrow(twin, A))!.amount).toBe(usd("300"));
    expect((await client.v2!.marketOffers())[0].offer.title).toBe("Listed on A");
  });

  it("no registry configured (before launch) = no registered agents; a registry on an unconfigured chain is an error", async () => {
    const none = rpcClient({ agentRegistry: null });
    expect(await none.v2!.agents()).toEqual([]);
    expect((await none.v2!.agentCoverage({ agent: a.accounts.agent.address, deal: { chainId: A, amount: 1n, decimals: 6 } })).problem).toBe("NOT_REGISTERED");
    expect(() => rpcClient({ agentRegistry: { chainId: 1, address: a.registry } })).toThrow(/chain 1/);
    expect(createZenlandClient().v2).toBeUndefined(); // GraphQL mode has no v2
  });
});
