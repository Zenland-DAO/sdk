/**
 * The partner reads end to end on a local anvil chain with core's real contracts (PartnerCodes, PartnerPayouts, the
 * v2 factory): codes registered and checked, deals paid with codes from an EOA and from a smart wallet, the chain
 * synced by the SDK's RPC mode, the partner's deals found and summed, a payout tree set, funded and claimed.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { StandardMerkleTree } from "@openzeppelin/merkle-tree";
import {
  encodeFunctionData,
  keccak256,
  maxUint256,
  parseEventLogs,
  parseUnits,
  toHex,
  zeroAddress,
  type Abi,
  type Address,
  type Hex,
} from "viem";
import { startAnvil, type Anvil } from "../anvil";
import { deployLocalStack, escrowFactoryV2Abi, type LocalStack, type Role } from "../v2/localStack";
import partnerFixture from "../fixtures/partner-contracts.json";
import { escrowV2Abi } from "../../src/v2/abis";
import { offerTypedData, randomSalt, type Offer, type OrderParams } from "../../src/v2/offer";
import { createChainSync } from "../../src/rpc/sync";
import {
  checkPartnerCode,
  findPartnerDeals,
  fetchPayoutTree,
  partnerClaims,
  partnerCodeOf,
  partnerDealFacts,
  partnerPayoutHistory,
  partnerPayoutsAbi,
  partnerSuffix,
  PAYOUT_LEAF_TYPES,
  readPartnerCode,
  readPayoutBalance,
  readPayoutsRoot,
  summarizePartner,
  type PartnerCodeResult,
  type PartnerRegistry,
} from "../../src/partners";

let anvil: Anvil;
let s: LocalStack;
let codes: Address;
let payouts: Address;
let registry: PartnerRegistry;
let startBlock: bigint;
const usd = (n: string) => parseUnits(n, 6);
const ERC20 = () => s.abi("MockERC20");

async function deployPartner(name: "PartnerCodes" | "PartnerPayouts", args: unknown[] = []): Promise<Address> {
  const c = partnerFixture.contracts[name];
  const w = s.wallet("dao");
  const hash = await w.deployContract({ abi: c.abi as Abi, bytecode: c.bytecode as Hex, args, account: w.account!, chain: w.chain });
  return (await s.publicClient.waitForTransactionReceipt({ hash })).contractAddress!;
}

const codesAbi = () => partnerFixture.contracts.PartnerCodes.abi as Abi;

async function pay(role: Role, functionName: string, args: unknown[], code: string | null): Promise<Hex> {
  const w = s.wallet(role);
  const hash = await w.writeContract({
    address: s.factory,
    abi: escrowFactoryV2Abi,
    functionName,
    args,
    account: w.account!,
    chain: w.chain,
    ...(code ? { dataSuffix: partnerSuffix(code, registry) } : {}),
  } as never);
  const r = await s.publicClient.waitForTransactionReceipt({ hash });
  if (r.status !== "success") throw new Error(`${functionName} reverted`);
  return hash;
}

function offer(over: Partial<Offer> = {}): Offer {
  return {
    seller: s.accounts.seller.address,
    buyer: zeroAddress,
    token: s.usdc,
    amount: usd("1000"),
    agent: zeroAddress,
    agentAssignmentFeeBps: 0n,
    agentDisputeFeeBps: 0n,
    buyerProtectionTime: 86_400n,
    termsHash: keccak256(toHex("terms")),
    title: "Logo",
    salt: randomSalt(),
    validUntil: 4_000_000_000n,
    version: 2n,
    openMarket: false,
    ...over,
  };
}
function order(over: Partial<OrderParams> = {}): OrderParams {
  return {
    salt: randomSalt(),
    seller: s.accounts.seller.address,
    token: s.usdc,
    amount: usd("300"),
    agent: zeroAddress,
    agentAssignmentFeeBps: 0n,
    agentDisputeFeeBps: 0n,
    buyerProtectionTime: 86_400n,
    termsHash: keccak256(toHex("order terms")),
    title: "Translation",
    version: 2n,
    expectedEscrow: zeroAddress,
    openMarket: false,
    ...over,
  };
}
const signOffer = (o: Offer) =>
  s.wallet("seller").signTypedData({ account: s.accounts.seller, ...offerTypedData(o, { chainId: s.chainId, factory: s.factory }) });

async function fund(role: Role) {
  await s.send("dao", s.usdc, ERC20(), "mint", [s.accounts[role].address, usd("100000")]);
  await s.send(role, s.usdc, ERC20(), "approve", [s.factory, maxUint256]);
}

let wallet: Address;
const escrows: Record<string, Address> = {};

beforeAll(async () => {
  anvil = await startAnvil();
  s = await deployLocalStack(anvil.url);
  startBlock = await s.publicClient.getBlockNumber();
  codes = await deployPartner("PartnerCodes");
  payouts = await deployPartner("PartnerPayouts", [s.accounts.dao.address]);
  registry = { address: codes, chainId: s.chainId };

  // Partner "alice" (stranger) moves her payout to seller2 later; "bob-tg" is agent2's.
  await s.send("stranger", codes, codesAbi(), "register", ["alice"]);
  await s.send("agent2", codes, codesAbi(), "register", ["bob-tg"]);
  await s.send("stranger", codes, codesAbi(), "setPayout", ["alice", s.accounts.seller2.address]);
  await s.testClient.increaseTime({ seconds: 10 });

  for (const r of ["buyer", "seller2"] as const) await fund(r);
  const created = async (hash: Hex) => {
    const receipt = await s.publicClient.getTransactionReceipt({ hash });
    return parseEventLogs({ abi: escrowFactoryV2Abi, eventName: "EscrowCreatedV2", logs: receipt.logs })[0]!.args.escrow;
  };

  // a) EOA accepts an offer through alice's link.
  const o1 = offer();
  escrows.offerAlice = await created(await pay("buyer", "acceptOffer", [o1, await signOffer(o1)], "alice"));
  // b) EOA order through alice's link; the seller commits (FeesPaid).
  escrows.orderAlice = await created(await pay("buyer", "createOrder", [order(), ""], "alice"));
  await s.send("seller", escrows.orderAlice, escrowV2Abi as Abi, "accept");
  // c) through bob-tg's link; and one order still waiting for its seller through alice's.
  escrows.orderBob = await created(await pay("buyer", "createOrder", [order(), ""], "bob-tg"));
  escrows.waitingAlice = await created(await pay("buyer", "createOrder", [order({ amount: usd("200") }), ""], "alice"));
  // d) no link.
  const o2 = offer({ amount: usd("50") });
  escrows.noCode = await created(await pay("buyer", "acceptOffer", [o2, await signOffer(o2)], null));
  // e) alice's own payout address buys through her link: never counts.
  const o3 = offer({ amount: usd("80") });
  escrows.own = await created(await pay("seller2", "acceptOffer", [o3, await signOffer(o3)], "alice"));
  // f) a smart wallet (owned by walletOwner) pays an order with alice's code, called directly by its owner.
  const salt = keccak256(toHex("partner wallet"));
  await s.send("walletOwner", s.walletFactory, s.abi("MockSmartWalletFactory"), "deploy", [s.accounts.walletOwner.address, salt]);
  wallet = (await s.publicClient.readContract({
    address: s.walletFactory,
    abi: s.abi("MockSmartWalletFactory"),
    functionName: "predict",
    args: [s.accounts.walletOwner.address, salt],
  })) as Address;
  await s.send("dao", s.usdc, ERC20(), "mint", [wallet, usd("1000")]);
  const walletAbi = s.abi("MockSmartWallet");
  await s.send("walletOwner", wallet, walletAbi, "execute", [
    s.usdc,
    encodeFunctionData({ abi: ERC20(), functionName: "approve", args: [s.factory, maxUint256] }),
  ]);
  const call = `${encodeFunctionData({ abi: escrowFactoryV2Abi, functionName: "createOrder", args: [order({ amount: usd("400") }), ""] })}${partnerSuffix("alice", registry).slice(2)}` as Hex;
  escrows.wallet = await created(await s.send("walletOwner", wallet, walletAbi, "execute", [s.factory, call]));
}, 90_000);

afterAll(async () => {
  await anvil?.stop();
});

describe("PartnerCodes reads", () => {
  it("check: free, taken, reserved, invalid (format first, without the chain)", async () => {
    expect(await checkPartnerCode(s.publicClient, codes, "carol")).toBe("free");
    expect(await checkPartnerCode(s.publicClient, codes, "alice")).toBe("taken");
    expect(await checkPartnerCode(s.publicClient, codes, "admin")).toBe("reserved");
    expect(await checkPartnerCode(s.publicClient, codes, "my-zenland")).toBe("reserved");
    expect(await checkPartnerCode(s.publicClient, codes, "Alice")).toBe("invalid");
    expect(await checkPartnerCode(s.publicClient, codes, "a--b")).toBe("invalid");
  });

  it("a code's record, an owner's code, the payout history", async () => {
    const info = await readPartnerCode(s.publicClient, codes, "alice");
    expect(info).toMatchObject({ code: "alice", owner: s.accounts.stranger.address, payout: s.accounts.seller2.address });
    expect(info!.registeredAt).toBeGreaterThan(0n);
    expect(await readPartnerCode(s.publicClient, codes, "carol")).toBeNull();
    expect(await partnerCodeOf(s.publicClient, codes, s.accounts.stranger.address)).toBe("alice");
    expect(await partnerCodeOf(s.publicClient, codes, s.accounts.dao.address)).toBeNull();
    const history = await partnerPayoutHistory(s.publicClient, codes, "alice", { fromBlock: startBlock });
    expect(history.map((h) => h.payout)).toEqual([s.accounts.stranger.address, s.accounts.seller2.address]);
    expect((await partnerPayoutHistory(s.publicClient, codes, "bob-tg")).map((h) => h.payout)).toEqual([s.accounts.agent2.address]);
  });
});

describe("a partner's deals from a synced chain", () => {
  it("finds alice's deals (EOA and wallet), sums them, and leaves the others out", async () => {
    const state = await createChainSync({
      chainId: s.chainId,
      rpcUrl: anvil.url,
      deployment: { escrowFactory: s.factory, agentRegistry: null, startBlock },
      confirmations: 0,
      blockLag: 0,
      minSyncIntervalMs: 0,
    }).sync();
    const facts = partnerDealFacts(state);
    expect(facts).toHaveLength(7);

    const info = (await readPartnerCode(s.publicClient, codes, "alice"))!;
    const cache = new Map<string, PartnerCodeResult>();
    const found = await findPartnerDeals(s.publicClient, { deals: facts, code: "alice", registeredAt: info.registeredAt, factory: s.factory, registry, cache });
    const byEscrow = Object.fromEntries(Object.entries(escrows).map(([k, v]) => [v.toLowerCase(), k]));
    expect(found.map((d) => [byEscrow[d.escrow.toLowerCase()], d.via])).toEqual([
      ["offerAlice", "eoa"],
      ["orderAlice", "eoa"],
      ["waitingAlice", "eoa"],
      ["own", "eoa"],
      ["wallet", "wallet"],
    ]);
    // Every decoded deal is cached, whatever its code: bob-tg's page needs no new fetch.
    expect(cache.size).toBe(7);
    expect(cache.get(`${s.chainId}:${escrows.noCode!.toLowerCase()}`)).toEqual({ kind: "none", via: "eoa" });
    const bob = await findPartnerDeals(createDeadClient(), { deals: facts, code: "bob-tg", registeredAt: 0n, factory: s.factory, registry, cache });
    expect(bob.map((d) => byEscrow[d.escrow.toLowerCase()])).toEqual(["orderBob"]);

    const history = await partnerPayoutHistory(s.publicClient, codes, "alice", { fromBlock: startBlock });
    const { lines, totals } = summarizePartner({
      deals: found,
      registeredAt: info.registeredAt,
      accounts: [info.owner, ...history.map((h) => h.payout)],
      isTokenListed: (_chain, token) => token.toLowerCase() === s.usdc.toLowerCase(),
    });
    expect(lines.map((l) => [byEscrow[l.escrow.toLowerCase()], l.reason, l.share])).toEqual([
      ["offerAlice", null, usd("5")], // 1 % of $1,000 = $10 fee, half of it
      ["orderAlice", null, usd("1.5")], // $300 order, $3 fee once the seller committed
      ["waitingAlice", "fee-not-paid-yet", 0n],
      ["own", "own-deal", 0n],
      ["wallet", "fee-not-paid-yet", 0n], // $400 order, its seller hasn't committed
    ]);
    expect(totals).toEqual([
      {
        chainId: s.chainId,
        token: expect.stringMatching(new RegExp(s.usdc, "i")),
        deals: 4,
        volume: usd("1000") + usd("300") + usd("200") + usd("400"),
        fees: usd("10") + usd("3"),
        share: usd("6.5"),
        waitingShare: usd("1") + usd("2"),
      },
    ]);
  });
});

/** A client whose every request fails: proves a cached lookup fetches nothing. */
function createDeadClient() {
  return { request: () => Promise.reject(new Error("no network")) } as never;
}

describe("PartnerPayouts reads and a claim", () => {
  it("root and tree URL from RootSet, owed before funding, claimable after, claimed after the claim", async () => {
    const seller2 = s.accounts.seller2.address;
    const tree = StandardMerkleTree.of(
      [
        [String(s.chainId), payouts.toLowerCase(), seller2.toLowerCase(), s.usdc.toLowerCase(), String(usd("26.5"))],
        [String(s.chainId), payouts.toLowerCase(), s.accounts.agent2.address.toLowerCase(), s.usdc.toLowerCase(), String(usd("20"))],
      ],
      [...PAYOUT_LEAF_TYPES],
    );
    expect(await readPayoutsRoot(s.publicClient, payouts)).toMatchObject({ cycle: 0n, treeUri: null });
    expect(await fetchPayoutTree(s.publicClient, payouts, s.chainId)).toBeNull();

    const uri = "https://raw.githubusercontent.com/Zenland-DAO/core/0000000/deploy/partners/cycles/2027-05/tree-local.json";
    await s.send("dao", payouts, partnerPayoutsAbi as Abi, "setRoot", [202705n, tree.root, uri]);
    expect(await readPayoutsRoot(s.publicClient, payouts, { fromBlock: startBlock })).toEqual({ cycle: 202705n, root: tree.root, treeUri: uri });

    const fetched: string[] = [];
    const loaded = (await fetchPayoutTree(s.publicClient, payouts, s.chainId, {
      fetchJson: async (url) => (fetched.push(url), tree.dump()),
    }))!;
    expect(fetched).toEqual([uri]);

    const before = await readPayoutBalance(s.publicClient, { payouts, chainId: s.chainId, account: seller2, token: s.usdc, tree: loaded });
    expect(before).toMatchObject({ cumulative: usd("26.5"), claimed: 0n, owed: usd("26.5"), claimable: 0n, proof: null });

    await s.send("dao", s.usdc, ERC20(), "mint", [payouts, usd("46.5")]);
    const ready = await readPayoutBalance(s.publicClient, { payouts, chainId: s.chainId, account: seller2, token: s.usdc, tree: loaded });
    expect(ready).toMatchObject({ owed: usd("26.5"), claimable: usd("26.5") });

    // Anyone may send the claim; the money goes to the account.
    const balance0 = (await s.publicClient.readContract({ address: s.usdc, abi: ERC20(), functionName: "balanceOf", args: [seller2] })) as bigint;
    await s.send("stranger", payouts, partnerPayoutsAbi as Abi, "claim", [seller2, s.usdc, ready.cumulative, ready.proof]);
    const balance1 = (await s.publicClient.readContract({ address: s.usdc, abi: ERC20(), functionName: "balanceOf", args: [seller2] })) as bigint;
    expect(balance1 - balance0).toBe(usd("26.5"));

    const after = await readPayoutBalance(s.publicClient, { payouts, chainId: s.chainId, account: seller2, token: s.usdc, tree: loaded });
    expect(after).toMatchObject({ cumulative: usd("26.5"), claimed: usd("26.5"), owed: 0n, claimable: 0n, proof: null });
    const claims = await partnerClaims(s.publicClient, payouts, seller2, { fromBlock: startBlock });
    expect(claims).toMatchObject([{ account: seller2, amount: usd("26.5"), cumulativeAmount: usd("26.5"), cycle: 202705n }]);
    expect(await partnerClaims(s.publicClient, payouts, s.accounts.agent2.address)).toEqual([]);
  });

  it("a tree file that isn't the chain's root is refused", async () => {
    const other = StandardMerkleTree.of(
      [[String(s.chainId), payouts.toLowerCase(), s.accounts.buyer.address.toLowerCase(), s.usdc.toLowerCase(), "1"]],
      [...PAYOUT_LEAF_TYPES],
    );
    await expect(fetchPayoutTree(s.publicClient, payouts, s.chainId, { fetchJson: async () => other.dump() })).rejects.toThrow(/root/);
  });
});
