/**
 * v1 history, then the upgrade, then v2 on the same factory (step 3 part 3; D23 since F1u): every v1 flow and
 * registry event runs against core's v1 contracts on anvil, the factory proxy takes the fresh-only code as the testnet
 * v1 copies do (`upgradeToAndCall(v2Impl, 0x)` + `registerImplementation(2, escrowV2)`), v1 escrows are finished
 * afterwards through the old registry, the v1 path is refused, and v2 offers/orders run on the same address. `createChainSync` then reads the chain like zen.land does and every
 * row is compared with the contracts' own getters and balances.
 *
 * Public RPCs refuse full-history eth_getLogs, so this stands in for "replay recorded mainnet v1 logs".
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getAddress, keccak256, maxUint256, parseUnits, toHex, zeroAddress, type Abi, type Address, type Hex } from "viem";
import { startAnvil, type Anvil } from "../anvil";
import { deployV1Stack, upgradeToV2, type V1Stack, type V2Upgrade } from "../v1/localStackV1";
import { escrowFactoryV2Abi, type Role } from "../v2/localStack";
import { escrowV2Abi } from "../../src/v2/abis";
import { hashOffer, offerTypedData, randomSalt, type Offer, type OrderParams } from "../../src/v2/offer";
import { agentDeals, listMarketOffers, listMarketOrders } from "../../src/v2/market";
import { createChainSync, type ChainSync } from "../../src/rpc/sync";
import { ESCROW_STATE_NAMES, type ChainState } from "../../src/rpc/store";

const DAY = 86_400n;
const TERMINAL = ["RELEASED", "AGENT_RESOLVED", "REFUNDED", "SPLIT"];
const usd = (n: string) => parseUnits(n, 6);
const zen = (n: string) => parseUnits(n, 18);

let anvil: Anvil;
let s: V1Stack;
let up: V2Upgrade;
const v1: Record<string, Address> = {};
const v2: Record<string, Address> = {};
let listedOffer: Hex;
let createAfterUpgrade: Promise<Hex>;
let incremental: ChainSync;
/** Synced before the upgrade (v1 only) */
let beforeUpgrade: ChainState;

const deployment = () => ({ escrowFactory: s.factory, agentRegistry: s.registryV1, startBlock: 0n });
const escrowCall = (role: Role, escrow: Address, fn: string, args: unknown[] = []) =>
  s.send(role, escrow, escrowV2Abi as Abi, fn, args); // escrow v2's ABI is a superset of v1's calls used here
const registryCall = (role: Role, fn: string, args: unknown[] = []) =>
  s.send(role, s.registryV1, s.abi("AgentRegistry"), fn, args);

async function now(): Promise<bigint> {
  return (await s.publicClient.getBlock()).timestamp;
}

async function warp(seconds: bigint) {
  await s.testClient.increaseTime({ seconds: Number(seconds) });
  await s.testClient.mine({ blocks: 1 });
}

/** A v1 `createEscrow` (before the upgrade only: D23 removed the v1 path) → its address */
async function createV1(agent: Address = s.accounts.agent.address, amount = usd("100")): Promise<Address> {
  const userSalt = randomSalt();
  const quote = (await s.publicClient.readContract({
    address: s.factory,
    abi: s.abi("EscrowFactory"),
    functionName: "quoteCreateEscrowWithAgent",
    args: [userSalt, s.accounts.buyer.address, agent, s.usdc, amount, 1n],
  })) as { predictedEscrow: Address };
  await s.send("buyer", s.factory, s.abi("EscrowFactory"), "createEscrow", [
    {
      userSalt,
      seller: s.accounts.seller.address,
      agent,
      token: s.usdc,
      amount,
      buyerProtectionTime: DAY,
      termsHash: keccak256(toHex(`v1 terms ${userSalt}`)),
      version: 1n,
      expectedEscrow: quote.predictedEscrow,
    },
  ]);
  return quote.predictedEscrow;
}

async function registerAgent(role: Role, stablecoin: bigint, daoTokens: bigint, description: string) {
  const who = s.accounts[role].address;
  await s.send("dao", s.usdc, s.abi("MockERC20"), "mint", [who, usd("10000")]);
  await s.send("dao", s.daoToken, s.abi("MockDAOToken"), "mint", [who, zen("10000")]);
  await s.send(role, s.usdc, s.abi("MockERC20"), "approve", [s.registryV1, maxUint256]);
  await s.send(role, s.daoToken, s.abi("MockDAOToken"), "approve", [s.registryV1, maxUint256]);
  await registryCall(role, "registerAgent", [s.usdc, stablecoin, daoTokens, 200n, 300n, description, "tg:@" + role]);
}

beforeAll(async () => {
  anvil = await startAnvil();
  s = await deployV1Stack(anvil.url);
  await s.send("dao", s.usdc, s.abi("MockERC20"), "mint", [s.accounts.buyer.address, usd("100000")]);
  await s.send("buyer", s.usdc, s.abi("MockERC20"), "approve", [s.factory, maxUint256]);
  incremental = createChainSync({ chainId: s.chainId, rpcUrl: anvil.url, deployment: deployment(), confirmations: 3, blockLag: 0, minSyncIntervalMs: 0 });

  // Registry: every v1 event kind.
  await registerAgent("agent", usd("1000"), zen("1000"), "Agent one");
  await registryCall("agent", "updateAgentDisputeFee", [400n]);
  await registryCall("agent", "updateAgentAssignmentFee", [150n]);
  await registryCall("agent", "updateAgentProfile", ["Agent one, 500+ trades", "tg:@agent_one"]);
  await registryCall("agent", "increaseStablecoinStake", [usd("500")]);
  await registryCall("agent", "increaseDaoTokenStake", [zen("100")]);
  await registerAgent("agent2", usd("10"), zen("200"), "Agent two");
  await registryCall("dao", "slashStablecoin", [s.accounts.agent2.address, usd("2"), s.accounts.stranger.address]);
  await registryCall("dao", "slashDaoToken", [s.accounts.agent2.address, zen("50"), s.accounts.stranger.address]);
  await registryCall("agent2", "setAvailability", [false]);
  await registryCall("agent2", "executeUnstake");

  // v1 escrows.
  v1.released = await createV1();
  await escrowCall("seller", v1.released, "accept");
  await escrowCall("seller", v1.released, "confirmFulfillment");
  await escrowCall("buyer", v1.released, "release");
  v1.noAgent = await createV1(zeroAddress);
  await escrowCall("seller", v1.noAgent, "accept");
  await escrowCall("buyer", v1.noAgent, "release");
  v1.declined = await createV1();
  await escrowCall("seller", v1.declined, "decline");
  v1.expired = await createV1();
  v1.resolved = await createV1(s.accounts.agent.address, usd("400"));
  await escrowCall("seller", v1.resolved, "accept");
  await escrowCall("buyer", v1.resolved, "openDispute");
  await escrowCall("buyer", v1.resolved, "inviteAgent");
  await escrowCall("agent", v1.resolved, "agentResolve", [6000n, 4000n]);
  v1.split = await createV1();
  await escrowCall("seller", v1.split, "accept");
  await escrowCall("buyer", v1.split, "proposeSplit", [5000n, 5000n]);
  await escrowCall("seller", v1.split, "proposeSplit", [3000n, 7000n]); // replaces the first: SplitProposalCancelled
  await escrowCall("buyer", v1.split, "approveSplit", [3000n, 7000n]);
  v1.sellerRefund = await createV1();
  await escrowCall("seller", v1.sellerRefund, "accept");
  await escrowCall("seller", v1.sellerRefund, "sellerRefund");
  v1.carried = await createV1(s.accounts.agent.address, usd("250")); // in AGENT_INVITED across the upgrade
  await escrowCall("seller", v1.carried, "accept");
  await escrowCall("buyer", v1.carried, "openDispute");
  await escrowCall("seller", v1.carried, "inviteAgent");
  v1.timedOut = await createV1();
  await escrowCall("seller", v1.timedOut, "accept");
  await escrowCall("buyer", v1.timedOut, "openDispute");
  await escrowCall("buyer", v1.timedOut, "inviteAgent");
  v1.active = await createV1();
  await escrowCall("seller", v1.active, "accept");

  await s.testClient.mine({ blocks: 4 });
  beforeUpgrade = structuredClone(await incremental.sync());

  // The upgrade (D23), then v1 escrows finish through the old registry.
  up = await upgradeToV2(s);
  await escrowCall("agent", v1.carried, "agentResolve", [2500n, 7500n]);
  await warp(8n * DAY);
  await escrowCall("buyer", v1.expired, "cancelExpired");
  await escrowCall("seller", v1.timedOut, "claimAgentTimeout");
  await escrowCall("seller", v1.timedOut, "sellerRefund");
  // D23: the fresh-only factory has no v1 path (checked below), even with a well-formed v1 call.
  createAfterUpgrade = s.send("buyer", s.factory, s.abi("EscrowFactory"), "createEscrow", [
    {
      userSalt: randomSalt(),
      seller: s.accounts.seller.address,
      agent: s.accounts.agent.address,
      token: s.usdc,
      amount: usd("100"),
      buyerProtectionTime: DAY,
      termsHash: keccak256(toHex("v1 terms after the upgrade")),
      version: 1n,
      expectedEscrow: zeroAddress,
    },
  ]);
  await createAfterUpgrade.catch(() => undefined);
  await registerAgent("agent2", usd("20"), zen("150"), "Agent two, back"); // re-register after unstake

  // v2 on the same factory.
  const ctx = { chainId: s.chainId, factory: s.factory };
  const offer: Offer = {
    seller: s.accounts.seller.address,
    buyer: zeroAddress,
    token: s.usdc,
    amount: usd("80"),
    agent: s.accounts.agent.address,
    agentAssignmentFeeBps: 100n,
    agentDisputeFeeBps: 500n,
    buyerProtectionTime: DAY,
    termsHash: keccak256(toHex("v2 terms")),
    title: "Landing page",
    salt: randomSalt(),
    validUntil: (await now()) + 30n * DAY,
    version: 2n,
    openMarket: true,
  };
  const sign = async (o: Offer) =>
    s.wallet("seller").signTypedData({ account: s.accounts.seller, ...offerTypedData(o, ctx) });
  const taken = { ...offer, title: "Taken offer" };
  const takenSig = await sign(taken);
  await s.send("seller", s.factory, escrowFactoryV2Abi, "publishOffer", [taken, takenSig, ""]);
  const quote = (await s.publicClient.readContract({
    address: s.factory,
    abi: escrowFactoryV2Abi,
    functionName: "quoteOffer",
    args: [taken, takenSig],
  })) as { escrow: Address };
  await s.send("buyer", s.factory, escrowFactoryV2Abi, "acceptOffer", [taken, takenSig]);
  v2.offer = quote.escrow;
  await escrowCall("buyer", v2.offer, "release");
  const listed = { ...offer, salt: randomSalt() };
  await s.send("seller", s.factory, escrowFactoryV2Abi, "publishOffer", [listed, await sign(listed), ""]);
  listedOffer = hashOffer(listed, ctx);

  const params: OrderParams = {
    salt: randomSalt(),
    seller: zeroAddress,
    token: s.usdc,
    amount: usd("60"),
    agent: s.accounts.agent.address,
    agentAssignmentFeeBps: 200n,
    agentDisputeFeeBps: 500n,
    buyerProtectionTime: DAY,
    termsHash: keccak256(toHex("order terms")),
    title: "Open order",
    version: 2n,
    expectedEscrow: zeroAddress,
    openMarket: true,
  };
  const orderQuote = (await s.publicClient.readContract({
    address: s.factory,
    abi: escrowFactoryV2Abi,
    functionName: "quoteOrder",
    args: [params, s.accounts.buyer.address],
  })) as { escrow: Address };
  await s.send("buyer", s.factory, escrowFactoryV2Abi, "createOrder", [params, ""]);
  v2.order = orderQuote.escrow;
  await escrowCall("seller2", v2.order, "applyToOrder", ["Can start today"]);

  await s.testClient.mine({ blocks: 4 });
}, 180_000);

afterAll(async () => {
  await anvil?.stop();
});

async function fullSync(): Promise<ChainState> {
  return createChainSync({ chainId: s.chainId, rpcUrl: anvil.url, deployment: deployment(), confirmations: 0, blockLag: 0 }).sync();
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const read = (address: Address, abi: Abi, functionName: string, args: unknown[] = []): Promise<any> =>
  s.publicClient.readContract({ address, abi, functionName, args } as never);
const balance = (who: Address): Promise<bigint> => read(s.usdc, s.abi("MockERC20"), "balanceOf", [who]);

describe("v1 replay, upgrade to the fresh-only factory, v2 on the same factory", () => {
  it("every v1 row = the v1 escrow's getters (state, parties, agent, immutables read by multicall)", async () => {
    const state = await fullSync();
    const abi = s.abi("EscrowImplementation");
    for (const [flow, address] of Object.entries(v1)) {
      const row = state.escrows.get(address.toLowerCase())!;
      expect(row, flow).toBeDefined();
      expect(row.version, flow).toBe(1);
      expect(row.role, flow).toBe("V1");
      expect(row.state, flow).toBe(ESCROW_STATE_NAMES[Number(await read(address, abi, "state"))]);
      expect(row.buyer, flow).toBe(String(await read(address, abi, "buyer")).toLowerCase());
      expect(row.seller, flow).toBe(String(await read(address, abi, "seller")).toLowerCase());
      expect(row.amount, flow).toBe(await read(address, abi, "amount"));
      expect(row.buyerProtectionTime, flow).toBe(await read(address, abi, "buyerProtectionTime"));
      expect(row.termsHash, flow).toBe(String(await read(address, abi, "termsHash")).toLowerCase());
      expect(row.sellerAcceptDeadline, flow).toBe(await read(address, abi, "sellerAcceptDeadline"));
      const agent = String(await read(address, abi, "agent")).toLowerCase();
      expect(row.agent, flow).toBe(agent === zeroAddress ? null : agent);
    }
    expect(Object.fromEntries(Object.entries(v1).map(([k, a]) => [k, state.escrows.get(a.toLowerCase())!.state]))).toEqual({
      released: "RELEASED",
      noAgent: "RELEASED",
      declined: "REFUNDED",
      expired: "REFUNDED",
      resolved: "AGENT_RESOLVED",
      split: "SPLIT",
      sellerRefund: "REFUNDED",
      carried: "AGENT_RESOLVED",
      timedOut: "REFUNDED",
      active: "ACTIVE",
    });
  });

  it("the upgraded factory refuses the v1 path (D23): no v1 escrow after the upgrade", async () => {
    await expect(createAfterUpgrade).rejects.toThrow();
    for (const fn of ["defaultVersion", "agentRegistry"]) {
      await expect(read(s.factory, s.abi("EscrowFactory"), fn), fn).rejects.toThrow();
    }
  });

  it("v2 rows sit next to the v1 rows on the same factory", async () => {
    const state = await fullSync();
    expect(state.escrows.size).toBe(Object.keys(v1).length + Object.keys(v2).length);
    expect(state.escrows.get(v2.offer.toLowerCase())).toMatchObject({ version: 2, role: "OFFER", state: "RELEASED", title: "Taken offer" });
    expect(state.escrows.get(v2.order.toLowerCase())).toMatchObject({ version: 2, role: "ORDER", state: "OPEN" });
    expect(await read(s.factory, escrowFactoryV2Abi as Abi, "escrowImplementations", [2n])).toBe(getAddress(up.escrowV2));
    expect(listMarketOffers(state, await now()).map((o) => o.id)).toEqual([listedOffer]);
    expect(listMarketOrders(state).map((e) => e.id)).toEqual([v2.order.toLowerCase()]);
  });

  it("money: TVL + held fees = escrow balances; fees collected = treasury; agent earnings = what the agent received", async () => {
    const state = await fullSync();
    let tvl = 0n;
    let held = 0n;
    let balances = 0n;
    for (const row of state.escrows.values()) {
      if (!TERMINAL.includes(row.state)) tvl += row.amount;
      held += row.heldProtocolFee + row.heldAssignmentFee;
      balances += await balance(row.id as Address);
    }
    expect(state.stats.currentTVL).toBe(tvl);
    expect(tvl + held).toBe(balances);
    expect(state.stats.totalFeesCollected).toBe(await balance(s.accounts.treasury.address));
    expect(state.stats.activeEscrowCount).toBe(2); // v1 active, v2 open order
    // agent: minted 10 000, staked 1 500, everything else came from assignment and dispute fees
    const agent = state.agents.get(s.accounts.agent.address.toLowerCase())!;
    expect(agent.totalEarnings).toBe((await balance(s.accounts.agent.address)) - usd("10000") + usd("1500"));
  });

  it("every agent row = the v1 registry's getAgentInfo", async () => {
    const state = await fullSync();
    for (const role of ["agent", "agent2"] as const) {
      const who = s.accounts[role].address;
      const info = await read(s.registryV1, s.abi("AgentRegistry"), "getAgentInfo", [who]);
      expect(state.agents.get(who.toLowerCase()), role).toMatchObject({
        isActive: info.isActive,
        isAvailable: info.isAvailable,
        stablecoinStake: info.stablecoinStake,
        daoTokenStake: info.daoTokenStake,
        disputeFeeBps: Number(info.disputeFeeBps),
        assignmentFeeBps: Number(info.assignmentFeeBps),
        description: info.description,
        contact: info.contact,
        totalResolved: Number(info.totalResolved),
        activeCases: Number(info.activeCases),
        lastEngagementTimestamp: info.lastEngagementTimestamp,
      });
    }
    const timedOut = state.agentCases.get(`${s.accounts.agent.address.toLowerCase()}-${v1.timedOut.toLowerCase()}`);
    expect(timedOut?.timedOut).toBe(true); // the escrow row's agent is cleared; the case keeps who timed out
    const agent2 = state.agents.get(s.accounts.agent2.address.toLowerCase())!;
    expect(agent2.totalSlashed).toBe(usd("2") + zen("50")); // the indexer sums both tokens' units, as it always has
    expect(state.stats.totalAgentsRegistered).toBe(2);
    expect(state.stats.activeAgentsCount).toBe(2);
  });

  it("before the upgrade the state was v1 only, and an incremental sync across it ends equal to a full scan", async () => {
    expect([...beforeUpgrade.escrows.values()].every((e) => e.version === 1)).toBe(true);
    expect(beforeUpgrade.escrows.get(v1.carried.toLowerCase())!.state).toBe("AGENT_INVITED");
    expect(beforeUpgrade.agents.get(s.accounts.agent2.address.toLowerCase())!.isActive).toBe(false);
    expect(await incremental.sync()).toEqual(await fullSync());
  });

  it("agentDeals: v1 deals with unknown token decimals are left out (they don't count), open v2 ones throw", async () => {
    const agent = s.accounts.agent.address;
    expect(agentDeals([beforeUpgrade], agent, () => undefined)).toEqual([]); // e.g. Sepolia's v1 tokens
    const after = await fullSync();
    expect(() => agentDeals([after], agent, () => undefined)).toThrow(/unknown token/); // the open v2 order
    expect(agentDeals([after], agent, () => 6).filter((d) => d.version === 1).length).toBeGreaterThan(0);
  });
});
