/**
 * The RPC sync engine replays real v2 contract logs: every v2 flow is run against core's contracts on a local anvil
 * chain, then `createChainSync` reads the chain like zen.land does and the rows are compared with the contracts'
 * own state and token balances (src/rpc/store.ts invariants).
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { keccak256, maxUint256, parseUnits, toHex, zeroAddress, type Address, type Hex } from "viem";
import { startAnvil, type Anvil } from "../anvil";
import { deployLocalStack, escrowFactoryV2Abi, type LocalStack, type Role } from "../v2/localStack";
import { escrowV2Abi } from "../../src/v2/abis";
import { hashOffer, offerTypedData, randomSalt, type Offer, type OrderParams } from "../../src/v2/offer";
import { listMarketOffers, listMarketOrders, orderApplicants, agentDeals } from "../../src/v2/market";
import { agentCoverage } from "../../src/v2/mav";
import { createChainSync, type ChainSync } from "../../src/rpc/sync";
import { ESCROW_STATE_NAMES, STATE_VERSION, type ChainState } from "../../src/rpc/store";
import { decodeSnapshot, encodeSnapshot } from "../../src/rpc/snapshot";

const DAY = 86_400n;
const TERMINAL = ["RELEASED", "AGENT_RESOLVED", "REFUNDED", "SPLIT"];

let anvil: Anvil;
let s: LocalStack;
/** Escrows by flow name */
const escrows: Record<string, Address> = {};
const offers: Record<string, Hex> = {};
/** Synced once in the middle of the flows and again at the end, with a confirmation depth (tail + reorg path) */
let incremental: ChainSync;
let midState: ChainState;

async function now(): Promise<bigint> {
  return (await s.publicClient.getBlock()).timestamp;
}

async function warp(seconds: bigint) {
  await s.testClient.increaseTime({ seconds: Number(seconds) });
  await s.testClient.mine({ blocks: 1 });
}

const escrowCall = (role: Role, escrow: Address, fn: string, args: unknown[] = []) =>
  s.send(role, escrow, escrowV2Abi as never, fn, args);

async function newOffer(over: Partial<Offer> = {}): Promise<{ offer: Offer; sig: Hex; hash: Hex }> {
  const offer: Offer = {
    seller: s.accounts.seller.address,
    buyer: zeroAddress,
    token: s.usdc,
    amount: parseUnits("100", 6),
    agent: s.accounts.agent.address,
    agentAssignmentFeeBps: 100n,
    agentDisputeFeeBps: 500n,
    buyerProtectionTime: DAY,
    termsHash: keccak256(toHex("terms")),
    title: "Website copy, 5 pages",
    salt: randomSalt(),
    validUntil: (await now()) + 30n * DAY,
    version: 2n,
    openMarket: false,
    ...over,
  };
  const ctx = { chainId: s.chainId, factory: s.factory };
  const sig = await s.wallet("seller").signTypedData({ account: s.accounts.seller, ...offerTypedData(offer, ctx) });
  return { offer, sig, hash: hashOffer(offer, ctx) };
}

async function accept(offer: Offer, sig: Hex, buyer: Role = "buyer"): Promise<Address> {
  const quote = (await s.publicClient.readContract({
    address: s.factory,
    abi: escrowFactoryV2Abi,
    functionName: "quoteOffer",
    args: [offer, sig],
  })) as { escrow: Address };
  await s.send(buyer, s.factory, escrowFactoryV2Abi, "acceptOffer", [offer, sig]);
  return quote.escrow;
}

async function order(over: Partial<OrderParams> = {}): Promise<Address> {
  const params: OrderParams = {
    salt: randomSalt(),
    seller: zeroAddress,
    token: s.usdc,
    amount: parseUnits("60", 6),
    agent: s.accounts.agent.address,
    agentAssignmentFeeBps: 200n,
    agentDisputeFeeBps: 500n,
    buyerProtectionTime: DAY,
    termsHash: keccak256(toHex("order terms")),
    title: "Translate a contract",
    version: 2n,
    expectedEscrow: zeroAddress,
    openMarket: false,
    ...over,
  };
  const quote = (await s.publicClient.readContract({
    address: s.factory,
    abi: escrowFactoryV2Abi,
    functionName: "quoteOrder",
    args: [params, s.accounts.buyer.address],
  })) as { escrow: Address };
  await s.send("buyer", s.factory, escrowFactoryV2Abi, "createOrder", [params, ""]);
  return quote.escrow;
}

beforeAll(async () => {
  anvil = await startAnvil();
  s = await deployLocalStack(anvil.url);
  for (const role of ["buyer", "stranger"] as const) {
    await s.send("dao", s.usdc, s.abi("MockERC20"), "mint", [s.accounts[role].address, parseUnits("100000", 6)]);
    await s.send(role, s.usdc, s.abi("MockERC20"), "approve", [s.factory, maxUint256]);
  }
  const deployment = { escrowFactory: s.factory, agentRegistry: null, startBlock: 0n };
  incremental = createChainSync({ chainId: s.chainId, rpcUrl: anvil.url, deployment, confirmations: 3, blockLag: 0, minSyncIntervalMs: 0 });

  // 1. private offer → release
  {
    const { offer, sig } = await newOffer();
    escrows.released = await accept(offer, sig);
    await escrowCall("seller", escrows.released, "confirmFulfillment");
    await escrowCall("buyer", escrows.released, "release");
  }
  // 2–5. open-market offers: listed, revoked, accepted then agent-resolved, expired
  {
    const listed = await newOffer({ openMarket: true, title: "Logo, 3 concepts" });
    await s.send("stranger", s.factory, escrowFactoryV2Abi, "publishOffer", [listed.offer, listed.sig, ""]); // anyone may publish
    await s.send("seller", s.factory, escrowFactoryV2Abi, "publishOffer", [listed.offer, listed.sig, ""]); // twice: deduped
    offers.listed = listed.hash;

    const revoked = await newOffer({ openMarket: true });
    await s.send("seller", s.factory, escrowFactoryV2Abi, "publishOffer", [revoked.offer, revoked.sig, ""]);
    await s.send("seller", s.factory, escrowFactoryV2Abi, "revokeOffer", [revoked.hash]);
    offers.revoked = revoked.hash;

    const taken = await newOffer({ openMarket: true, amount: parseUnits("300", 6) });
    await s.send("seller", s.factory, escrowFactoryV2Abi, "publishOffer", [taken.offer, taken.sig, ""]);
    escrows.resolved = await accept(taken.offer, taken.sig);
    offers.taken = taken.hash;
    await escrowCall("buyer", escrows.resolved, "openDispute");
    await escrowCall("seller", escrows.resolved, "inviteAgent");
    await escrowCall("agent", escrows.resolved, "agentResolve", [7000n, 3000n]);

    const expiring = await newOffer({ openMarket: true, validUntil: (await now()) + 100n });
    await s.send("seller", s.factory, escrowFactoryV2Abi, "publishOffer", [expiring.offer, expiring.sig, ""]);
    offers.expiring = expiring.hash;
  }
  // 6. named order → accept (fees paid out) → fulfil → seller claims after protection
  escrows.claimed = await order({ seller: s.accounts.seller.address });
  await escrowCall("seller", escrows.claimed, "accept");
  await escrowCall("seller", escrows.claimed, "confirmFulfillment");
  // 7. open order with applications (assigned after the mid sync)
  escrows.split = await order({ openMarket: true, title: "Open order: video edit" });
  await escrowCall("seller", escrows.split, "applyToOrder", ["I can do it in 2 days"]);
  await escrowCall("seller2", escrows.split, "applyToOrder", ["Portfolio: example.org"]);
  await escrowCall("seller", escrows.split, "withdrawApplication");
  // 8. open order cancelled; 9. named order declined; 10. named order still pending (expires later)
  escrows.cancelled = await order({ openMarket: true });
  await escrowCall("buyer", escrows.cancelled, "cancelOrder");
  escrows.declined = await order({ seller: s.accounts.seller.address });
  await escrowCall("seller", escrows.declined, "decline");
  escrows.expired = await order({ seller: s.accounts.seller.address });
  // 11. an offer disputed, agent invited and silent
  {
    const { offer, sig } = await newOffer();
    escrows.timedOut = await accept(offer, sig);
    await escrowCall("buyer", escrows.timedOut, "openDispute");
    await escrowCall("buyer", escrows.timedOut, "inviteAgent");
  }

  midState = structuredClone(await incremental.sync());

  await warp(8n * DAY); // past protection time, the 7-day seller accept time and the 7-day agent deadline
  await escrowCall("seller", escrows.claimed, "sellerClaim");
  await escrowCall("buyer", escrows.split, "assignSeller", [s.accounts.seller2.address]);
  await escrowCall("buyer", escrows.split, "proposeSplit", [4000n, 6000n]);
  await escrowCall("seller2", escrows.split, "approveSplit", [4000n, 6000n]);
  await escrowCall("buyer", escrows.expired, "cancelExpired");
  await escrowCall("seller", escrows.timedOut, "claimAgentTimeout");
  await escrowCall("seller", escrows.timedOut, "sellerRefund");
  // 12. an open order that stays open, with one applicant
  escrows.open = await order({ openMarket: true, title: "Still open" });
  await escrowCall("seller", escrows.open, "applyToOrder", ["Hi"]);
  // 13. an active offer (counts towards the agent's open deals)
  {
    const { offer, sig } = await newOffer({ amount: parseUnits("250", 6) });
    escrows.active = await accept(offer, sig);
  }
  await s.testClient.mine({ blocks: 4 }); // let the incremental sync confirm everything
}, 120_000);

afterAll(async () => {
  await anvil?.stop();
});

async function fullSync(): Promise<ChainState> {
  const sync = createChainSync({
    chainId: s.chainId,
    rpcUrl: anvil.url,
    deployment: { escrowFactory: s.factory, agentRegistry: null, startBlock: 0n },
    confirmations: 0,
    blockLag: 0,
  });
  return sync.sync();
}

const readEscrow = (escrow: Address, functionName: string) =>
  s.publicClient.readContract({ address: escrow, abi: escrowV2Abi, functionName } as never) as Promise<any>; // eslint-disable-line @typescript-eslint/no-explicit-any

/**
 * An RPC in front of anvil that refuses an eth_getLogs with more than `max` addresses as publicnode does (HTTP 403,
 * "A maximum of 10 addresses is allowed. No limit on a dedicated node", seen 2026-12-19 on Sepolia once the testnet
 * had 11 escrows). Counts the refusals so the test knows the split path ran.
 */
async function addressLimitedRpc(max: number): Promise<{ url: string; refused: () => number; close: () => Promise<void> }> {
  let refused = 0;
  const server: Server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", async () => {
      const msg = JSON.parse(body);
      const address = msg.method === "eth_getLogs" ? msg.params?.[0]?.address : undefined;
      if (Array.isArray(address) && address.length > max) {
        refused++;
        res.writeHead(403, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: `A maximum of ${max} addresses is allowed. No limit on a dedicated node` } }));
        return;
      }
      const upstream = await fetch(anvil.url, { method: "POST", headers: { "content-type": "application/json" }, body });
      res.writeHead(upstream.status, { "content-type": "application/json" });
      res.end(await upstream.text());
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}`, refused: () => refused, close: () => new Promise((r) => server.close(() => r())) };
}

describe("v2 replay = the contracts", () => {
  it("every escrow's state, seller and held fees match the escrow's own getters", async () => {
    const state = await fullSync();
    expect(state.escrows.size).toBe(Object.keys(escrows).length);
    for (const [flow, address] of Object.entries(escrows)) {
      const row = state.escrows.get(address.toLowerCase())!;
      expect(row, flow).toBeDefined();
      expect(row.state, flow).toBe(ESCROW_STATE_NAMES[Number(await readEscrow(address, "state"))]);
      expect(row.seller, flow).toBe(String(await readEscrow(address, "seller")).toLowerCase());
      const agent = String(await readEscrow(address, "agent")).toLowerCase();
      expect(row.agent, flow).toBe(agent === zeroAddress ? null : agent); // cleared when the agent timed out
      expect(row.heldProtocolFee, flow).toBe(await readEscrow(address, "heldProtocolFee"));
      expect(row.heldAssignmentFee, flow).toBe(await readEscrow(address, "heldAssignmentFee"));
      expect(row.version, flow).toBe(2);
    }
    expect(Object.fromEntries(Object.entries(escrows).map(([k, a]) => [k, state.escrows.get(a.toLowerCase())!.state]))).toEqual({
      released: "RELEASED",
      resolved: "AGENT_RESOLVED",
      claimed: "RELEASED",
      split: "SPLIT",
      cancelled: "REFUNDED",
      declined: "REFUNDED",
      expired: "REFUNDED",
      timedOut: "REFUNDED",
      open: "OPEN",
      active: "ACTIVE",
    });
  });

  it("money: TVL + held fees = what the escrows hold; fees collected = the treasury's balance", async () => {
    const state = await fullSync();
    let held = 0n;
    let balances = 0n;
    let tvl = 0n;
    for (const row of state.escrows.values()) {
      if (!TERMINAL.includes(row.state)) tvl += row.amount;
      held += row.heldProtocolFee + row.heldAssignmentFee;
      balances += (await s.publicClient.readContract({
        address: s.usdc,
        abi: s.abi("MockERC20"),
        functionName: "balanceOf",
        args: [row.id],
      })) as bigint;
    }
    expect(state.stats.currentTVL).toBe(tvl);
    expect(state.stats.currentTVL + held).toBe(balances);
    const treasury = (await s.publicClient.readContract({
      address: s.usdc,
      abi: s.abi("MockERC20"),
      functionName: "balanceOf",
      args: [s.accounts.treasury.address],
    })) as bigint;
    expect(state.stats.totalFeesCollected).toBe(treasury);
    expect(state.stats.activeEscrowCount).toBe(2); // open + active
  });

  it("terms from EscrowCreatedV2: role, title, fees, accepted offer hash", async () => {
    const state = await fullSync();
    const resolved = state.escrows.get(escrows.resolved.toLowerCase())!;
    expect(resolved).toMatchObject({ role: "OFFER", openMarket: true, agentDisputeFeeBps: 500, offerHash: offers.taken });
    expect(resolved.agentAssignmentFee).toBe(parseUnits("3", 6)); // 1 % of 300
    // Agent's 5 % fee first (15), then 70/30 of the remaining 285, as the escrow paid it.
    expect(resolved.agentFeeReceived).toBe(parseUnits("15", 6));
    expect(resolved.buyerReceived).toBe(parseUnits("199.5", 6));
    expect(resolved.sellerReceived).toBe(parseUnits("85.5", 6));
    const split = state.escrows.get(escrows.split.toLowerCase())!;
    expect(split).toMatchObject({ role: "ORDER", title: "Open order: video edit", seller: s.accounts.seller2.address.toLowerCase() });
    expect(state.offers.get(offers.taken)).toMatchObject({ escrow: escrows.resolved.toLowerCase(), buyer: s.accounts.buyer.address.toLowerCase() });
    // A private offer accepted without publishing still gets a row, with its seller filled in from EscrowCreatedV2.
    const released = state.escrows.get(escrows.released.toLowerCase())!;
    expect(state.offers.get(released.offerHash!)).toMatchObject({ seller: s.accounts.seller.address.toLowerCase(), offer: null });
  });

  it("market: only the live offer and the open order are listed", async () => {
    const state = await fullSync();
    const listed = listMarketOffers(state, await now());
    expect(listed.map((o) => o.id)).toEqual([offers.listed]);
    expect(listed[0].offer.title).toBe("Logo, 3 concepts");
    expect(state.offers.get(offers.revoked)!.revokedAt).not.toBeNull();
    expect(listMarketOrders(state).map((e) => e.id)).toEqual([escrows.open.toLowerCase()]);
    expect(orderApplicants(state, escrows.open).map((a) => [a.seller, a.note])).toEqual([[s.accounts.seller.address.toLowerCase(), "Hi"]]);
  });

  it("mid-way: the open order listed with one applicant (the other withdrew), the expiring offer still listed", () => {
    expect(listMarketOrders(midState).map((e) => e.id)).toContain(escrows.split.toLowerCase());
    expect(orderApplicants(midState, escrows.split).map((a) => a.seller)).toEqual([s.accounts.seller2.address.toLowerCase()]);
    expect(midState.escrows.get(escrows.split.toLowerCase())!.heldAssignmentFee).toBe(parseUnits("1.2", 6));
  });

  it("an incremental sync with confirmations ends equal to a full scan", async () => {
    const state = await incremental.sync();
    expect(state).toEqual(await fullSync());
  });

  it("an RPC that takes only 3 addresses per eth_getLogs: the sync splits the list, first scan and later ones equal a full scan", async () => {
    const rpc = await addressLimitedRpc(3);
    try {
      const sync = createChainSync({
        chainId: s.chainId,
        rpcUrl: rpc.url,
        deployment: { escrowFactory: s.factory, agentRegistry: null, startBlock: 0n },
        confirmations: 0,
        blockLag: 0,
        minSyncIntervalMs: 0,
      });
      expect(await sync.sync()).toEqual(await fullSync()); // first scan: every escrow is new
      expect(rpc.refused()).toBeGreaterThan(0);
      const before = rpc.refused();
      await s.testClient.mine({ blocks: 1 });
      expect(await sync.sync()).toEqual(await fullSync()); // later scan: factory + the 10 known escrows
      expect(rpc.refused()).toBe(before); // the cap is remembered: no second refusal
    } finally {
      await rpc.close();
    }
  });

  it("snapshots round-trip the v2 tables", async () => {
    const state = await fullSync();
    const snap = { version: STATE_VERSION, chainId: s.chainId, escrowFactory: s.factory.toLowerCase(), startBlock: 0n, agentRegistryV2: null, block: 1n, knownEscrows: [], state };
    expect(decodeSnapshot(encodeSnapshot(snap))).toEqual(snap);
    expect(decodeSnapshot(encodeSnapshot({ ...snap, version: 1 }))).toBeNull(); // v1-era snapshots are rebuilt
    expect(decodeSnapshot(encodeSnapshot({ ...snap, version: 2 }))).toBeNull(); // so are pre-history ones
  });

  it("the agent's open deals feed the MAV rule", async () => {
    const state = await fullSync();
    const deals = agentDeals([state], s.accounts.agent.address, () => 6);
    const open = deals.filter((d) => !TERMINAL.includes(d.state)).map((d) => d.escrow).sort();
    expect(open).toEqual([escrows.open, escrows.active].map((a) => a.toLowerCase()).sort());
    // Only the active offer (250) is committed; the open order lists among open deals but has no seller bound (A-11).
    const cover = agentCoverage({
      agent: { eligible: true, mavWad: parseUnits("400", 18) },
      deal: { chainId: s.chainId, amount: parseUnits("200", 6), decimals: 6 },
      openDeals: deals,
    });
    expect(cover).toMatchObject({ committedWad: parseUnits("250", 18), covers: false, coveredWad: parseUnits("150", 18) });
    expect(() => agentDeals([state], s.accounts.agent.address, () => undefined)).toThrow();
  });
});
