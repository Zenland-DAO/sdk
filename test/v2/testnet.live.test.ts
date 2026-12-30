/**
 * Real transactions on a testnet against the stack core's `deploy/v2/testnet.ts` deployed (v2-plan step 8): the SDK's
 * helpers and `client.v2` against live contracts, EOA wallets only. Skipped unless all three are set:
 *
 *   ZENLAND_TESTNET_STACK=<core>/deploy/deployments/sepolia-v2.json   (addresses, written by testnet.ts)
 *   TESTNET_KEY_FILE=<test key json>                                  (funds the accounts below; owns the stack)
 *   TESTNET_ACCOUNTS_FILE=<accounts json>                             ({ accounts: { seller, buyer, agent, seller2 } })
 *
 * Key files live outside every repo. Each run sends ~30 transactions (new deals, random salts) and leaves one open
 * listing and one open order with an application on the market, for the interface and NYKNYC to read.
 * Money rules checked here on a real chain: the buyer pays exactly amount + fee, the escrow holds exactly the amount,
 * release pays the seller in full, an agent's split pays each side its share minus the agent's dispute fee, a
 * cancelled order refunds amount + held fees.
 */
import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import {
  createPublicClient,
  createWalletClient,
  defineChain,
  erc20Abi,
  http,
  keccak256,
  maxUint256,
  parseAbi,
  parseEther,
  parseUnits,
  toHex,
  zeroAddress,
  type Abi,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";
import { privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { agentRegistryV2Abi, escrowFactoryV2Abi, escrowV2Abi } from "../../src/v2/abis";
import {
  checkOfferAuthorisation,
  checkOfferTerms,
  hashOffer,
  offerTypedData,
  predictOfferEscrow,
  predictOrderEscrow,
  randomSalt,
  type Offer,
  type OrderParams,
} from "../../src/v2/offer";
import { decodeOfferLink, encodeOfferLink } from "../../src/v2/offerLink";
import { offerTermsMatch, termsHash } from "../../src/v2/terms";
import { createZenlandClient, type ZenlandClient } from "../../src/client";

const STACK = process.env.ZENLAND_TESTNET_STACK;
const KEY_FILE = process.env.TESTNET_KEY_FILE;
const ACCOUNTS_FILE = process.env.TESTNET_ACCOUNTS_FILE;
const live = !!(STACK && KEY_FILE && ACCOUNTS_FILE);

const RPC: Record<number, string> = {
  11_155_111: process.env.SEPOLIA_RPC_URL ?? "https://ethereum-sepolia-rpc.publicnode.com",
};
const MAINNETS = new Set([1, 42_161, 8_453, 137]);
const DAY = 86_400n;
const usd = (n: string) => parseUnits(n, 6);
const wad = (n: string) => parseUnits(n, 18);
const MINT_ABI = parseAbi(["function mint(address to, uint256 amount)"]);

interface Stack {
  chainId: number;
  deployer: Address;
  escrowV2: Address;
  testUsdc: Address;
  testDaoToken: Address;
  feeManager: Address;
  factory: Address;
  agentRegistryV2: Address;
  startBlock?: string;
}

type Role = "deployer" | "seller" | "buyer" | "agent" | "seller2";

let stack: Stack;
let pub: PublicClient;
let accounts: Record<Role, PrivateKeyAccount>;
let client: ZenlandClient;
const made: Record<string, Address> = {};
const balances: Record<string, bigint> = {};
let listedHash: Hex;
/** Block of the last receipt. Reads go there: a public RPC balances over nodes, and some lag behind "latest". */
let lastBlock = 0n;

/** Nonces counted here, not read per transaction: a lagging node would hand out a used one. */
const nonces = new Map<Address, number>();
async function nextNonce(who: Address): Promise<number> {
  if (!nonces.has(who)) nonces.set(who, await pub.getTransactionCount({ address: who, blockTag: "pending" }));
  const n = nonces.get(who)!;
  nonces.set(who, n + 1);
  return n;
}

/** Retries a read that a lagging node can't answer yet (unknown block) a few times. */
async function retry<T>(read: () => Promise<T>): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await read();
    } catch (e) {
      if (i >= 15) throw e;
      await new Promise((r) => setTimeout(r, 2_000));
    }
  }
}

async function send(role: Role, address: Address, abi: Abi, functionName: string, args: unknown[] = [], value = 0n): Promise<Hex> {
  const account = accounts[role];
  const chain = defineChain({ id: stack.chainId, name: "testnet", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [RPC[stack.chainId]] } } });
  const wallet = createWalletClient({ account, chain, transport: http(RPC[stack.chainId]) });
  const call = { account, address, abi, functionName, args, value, ...at() } as never;
  const { request } = await retry(() => pub.simulateContract(call));
  const gas = await retry(() => pub.estimateContractGas(call));
  const hash = await wallet.writeContract({ ...(request as object), nonce: await nextNonce(account.address), gas: (gas * 13n) / 10n } as never);
  const receipt = await pub.waitForTransactionReceipt({ hash, timeout: 180_000 });
  if (receipt.status !== "success") throw new Error(`${role} ${functionName} reverted: ${hash}`);
  if (receipt.blockNumber > lastBlock) lastBlock = receipt.blockNumber;
  return hash;
}

async function sendEth(to: Address, value: bigint) {
  const chain = defineChain({ id: stack.chainId, name: "testnet", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [RPC[stack.chainId]] } } });
  const wallet = createWalletClient({ account: accounts.deployer, chain, transport: http(RPC[stack.chainId]) });
  const hash = await wallet.sendTransaction({ to, value, nonce: await nextNonce(accounts.deployer.address) });
  const receipt = await pub.waitForTransactionReceipt({ hash, timeout: 180_000 });
  if (receipt.blockNumber > lastBlock) lastBlock = receipt.blockNumber;
}

const at = () => (lastBlock > 0n ? { blockNumber: lastBlock } : {});
const usdcOf = (who: Address) =>
  retry(() => pub.readContract({ address: stack.testUsdc, abi: erc20Abi, functionName: "balanceOf", args: [who], ...at() }));
const escrowRead = <T>(escrow: Address, functionName: string) =>
  retry(() => pub.readContract({ address: escrow, abi: escrowV2Abi as Abi, functionName, ...at() }) as Promise<T>);

async function signedOffer(over: Partial<Offer>): Promise<{ offer: Offer; sig: Hex }> {
  const offer: Offer = {
    seller: accounts.seller.address,
    buyer: zeroAddress,
    token: stack.testUsdc,
    amount: usd("100"),
    agent: accounts.agent.address,
    agentAssignmentFeeBps: 100n,
    agentDisputeFeeBps: 500n,
    buyerProtectionTime: DAY,
    termsHash: keccak256(toHex("Sepolia test terms")),
    title: "Sepolia test offer",
    salt: randomSalt(),
    validUntil: (await pub.getBlock()).timestamp + 30n * DAY,
    version: 2n,
    openMarket: false,
    ...over,
  };
  const sig = await accounts.seller.signTypedData(offerTypedData(offer, { chainId: stack.chainId, factory: stack.factory }));
  return { offer, sig };
}

/** Buyer pays an offer; returns the escrow and what the buyer was charged. */
async function pay(offer: Offer, sig: Hex): Promise<{ escrow: Address; charged: bigint }> {
  const quote = (await pub.readContract({ address: stack.factory, abi: escrowFactoryV2Abi, functionName: "quoteOffer", args: [offer, sig] })) as {
    escrow: Address;
    protocolFee: bigint;
    assignmentFee: bigint;
    total: bigint;
  };
  expect(quote.escrow).toBe(predictOfferEscrow(offer, stack.factory, stack.escrowV2));
  const before = await usdcOf(accounts.buyer.address);
  await send("buyer", stack.factory, escrowFactoryV2Abi as Abi, "acceptOffer", [offer, sig]);
  const charged = before - (await usdcOf(accounts.buyer.address));
  expect(quote.total).toBe(offer.amount + quote.protocolFee + quote.assignmentFee);
  expect(charged).toBe(quote.total);
  return { escrow: quote.escrow, charged };
}

describe.skipIf(!live)("v2 on a live testnet (step 8)", () => {
  beforeAll(async () => {
    stack = JSON.parse(readFileSync(STACK!, "utf8"));
    if (MAINNETS.has(stack.chainId) || !RPC[stack.chainId]) throw new Error(`chain ${stack.chainId} is not a known testnet`);
    pub = createPublicClient({ transport: http(RPC[stack.chainId]) }) as PublicClient;
    expect(await pub.getChainId()).toBe(stack.chainId);
    const deployerKey = JSON.parse(readFileSync(KEY_FILE!, "utf8")).data[0].private_key as Hex;
    const file = JSON.parse(readFileSync(ACCOUNTS_FILE!, "utf8")).accounts as Record<string, { privateKey: Hex }>;
    accounts = {
      deployer: privateKeyToAccount(deployerKey),
      seller: privateKeyToAccount(file.seller.privateKey),
      buyer: privateKeyToAccount(file.buyer.privateKey),
      agent: privateKeyToAccount(file.agent.privateKey),
      seller2: privateKeyToAccount(file.seller2.privateKey),
    };
    expect(accounts.deployer.address).toBe(stack.deployer);

    // Gas money for each account (Sepolia gas is cheap but its state-creation gas is high: ~5–30 M per deploy).
    for (const role of ["seller", "buyer", "agent", "seller2"] as const) {
      if ((await pub.getBalance({ address: accounts[role].address })) < parseEther("0.001")) await sendEth(accounts[role].address, parseEther("0.002"));
    }

    // Agent: 50 tUSDC + 100 tZEN → MAV $1,000 (20×).
    const agent = accounts.agent.address;
    if (!(await pub.readContract({ address: stack.agentRegistryV2, abi: agentRegistryV2Abi as Abi, functionName: "isEligible", args: [agent] }))) {
      await send("agent", stack.testUsdc, MINT_ABI, "mint", [agent, usd("50")]);
      await send("agent", stack.testDaoToken, MINT_ABI, "mint", [agent, wad("100")]);
      await send("agent", stack.testUsdc, erc20Abi, "approve", [stack.agentRegistryV2, usd("50")]);
      await send("agent", stack.testDaoToken, erc20Abi, "approve", [stack.agentRegistryV2, wad("100")]);
      await send("agent", stack.agentRegistryV2, agentRegistryV2Abi as Abi, "registerAgent", [stack.testUsdc, usd("50"), wad("100"), 100n, 500n, "Sepolia test agent (Zenland v2 step 8)", "@zenland-test"]);
    }

    // Buyer: test USDC and one approval for the factory.
    if ((await usdcOf(accounts.buyer.address)) < usd("2000")) await send("buyer", stack.testUsdc, MINT_ABI, "mint", [accounts.buyer.address, usd("5000")]);
    const allowance = await pub.readContract({ address: stack.testUsdc, abi: erc20Abi, functionName: "allowance", args: [accounts.buyer.address, stack.factory] });
    if (allowance < usd("2000")) await send("buyer", stack.testUsdc, erc20Abi, "approve", [stack.factory, maxUint256]);

    // 1. Private offer through a link → pay → seller delivers → buyer releases.
    {
      const terms = "Logo in 3 versions, colour palette, 2 fonts. Files: SVG and PNG. One round of changes.";
      const draft = await signedOffer({ title: "Logo and brand kit (Sepolia test)" });
      const { termsHash: _, ...fields } = draft.offer;
      const escrowAt = predictOfferEscrow(draft.offer, stack.factory, stack.escrowV2);
      const hash = termsHash({ kind: "offer", chainId: stack.chainId, factory: stack.factory, escrow: escrowAt, terms, offer: fields });
      const { offer, sig } = await signedOffer({ ...fields, termsHash: hash });
      const link = encodeOfferLink({ chainId: stack.chainId, offer, signature: sig, terms });
      const back = decodeOfferLink(link);
      expect(back.offer).toEqual(offer);
      expect(offerTermsMatch({ chainId: stack.chainId, factory: stack.factory, implementation: stack.escrowV2, offer: back.offer, terms: back.terms }).ok).toBe(true);
      expect(checkOfferTerms(back.offer, { now: (await pub.getBlock()).timestamp, taker: accounts.buyer.address })).toEqual([]);
      const auth = await checkOfferAuthorisation(pub, back.offer, back.signature, { chainId: stack.chainId, factory: stack.factory });
      expect(auth).toMatchObject({ authorised: true, signatureValid: true, status: "NONE" });
      const { escrow, charged } = await pay(back.offer, back.signature);
      made.released = escrow;
      balances.releasedCharged = charged;
      expect(await usdcOf(escrow)).toBe(offer.amount);
      const sellerBefore = await usdcOf(accounts.seller.address);
      await send("seller", escrow, escrowV2Abi as Abi, "confirmFulfillment");
      await send("buyer", escrow, escrowV2Abi as Abi, "release");
      balances.releasedSellerGot = (await usdcOf(accounts.seller.address)) - sellerBefore;
    }

    // 2. Offer listed on the market → paid → dispute → agent splits 50/50.
    {
      const { offer, sig } = await signedOffer({ title: "Website copy, 5 pages (Sepolia test)", openMarket: true, amount: usd("200") });
      await send("seller", stack.factory, escrowFactoryV2Abi as Abi, "publishOffer", [offer, sig, ""]);
      const { escrow } = await pay(offer, sig);
      made.split = escrow;
      await send("buyer", escrow, escrowV2Abi as Abi, "openDispute");
      await send("buyer", escrow, escrowV2Abi as Abi, "inviteAgent");
      const before = await Promise.all([accounts.buyer.address, accounts.seller.address, accounts.agent.address].map(usdcOf));
      await send("agent", escrow, escrowV2Abi as Abi, "agentResolve", [5000n, 5000n]);
      const after = await Promise.all([accounts.buyer.address, accounts.seller.address, accounts.agent.address].map(usdcOf));
      balances.splitBuyer = after[0] - before[0];
      balances.splitSeller = after[1] - before[1];
      balances.splitAgent = after[2] - before[2];
    }

    // 3. Open order → a seller applies → buyer assigns → seller delivers → release.
    {
      const order: OrderParams = {
        salt: randomSalt(),
        seller: zeroAddress,
        token: stack.testUsdc,
        amount: usd("150"),
        agent: accounts.agent.address,
        agentAssignmentFeeBps: 100n,
        agentDisputeFeeBps: 500n,
        buyerProtectionTime: DAY,
        termsHash: keccak256(toHex("Sepolia test order")),
        title: "Translate a landing page (Sepolia test)",
        version: 2n,
        expectedEscrow: zeroAddress,
        openMarket: true,
      };
      order.expectedEscrow = predictOrderEscrow(order, accounts.buyer.address, stack.factory, stack.escrowV2);
      await send("buyer", stack.factory, escrowFactoryV2Abi as Abi, "createOrder", [order, ""]);
      made.order = order.expectedEscrow;
      await send("seller2", made.order, escrowV2Abi as Abi, "applyToOrder", ["Native speaker, two days"]);
      await send("buyer", made.order, escrowV2Abi as Abi, "assignSeller", [accounts.seller2.address]);
      await send("seller2", made.order, escrowV2Abi as Abi, "confirmFulfillment");
      const before = await usdcOf(accounts.seller2.address);
      await send("buyer", made.order, escrowV2Abi as Abi, "release");
      balances.orderSellerGot = (await usdcOf(accounts.seller2.address)) - before;
    }

    // 4. Open order cancelled before anyone is assigned: full refund.
    {
      const order: OrderParams = {
        salt: randomSalt(),
        seller: zeroAddress,
        token: stack.testUsdc,
        amount: usd("40"),
        agent: zeroAddress,
        agentAssignmentFeeBps: 0n,
        agentDisputeFeeBps: 0n,
        buyerProtectionTime: DAY,
        termsHash: keccak256(toHex("Sepolia test order, cancelled")),
        title: "Cancelled order (Sepolia test)",
        version: 2n,
        expectedEscrow: zeroAddress,
        openMarket: false,
      };
      const escrow = predictOrderEscrow(order, accounts.buyer.address, stack.factory, stack.escrowV2);
      const before = await usdcOf(accounts.buyer.address);
      await send("buyer", stack.factory, escrowFactoryV2Abi as Abi, "createOrder", [order, ""]);
      await send("buyer", escrow, escrowV2Abi as Abi, "cancelOrder");
      made.cancelled = escrow;
      balances.cancelNet = (await usdcOf(accounts.buyer.address)) - before;
    }

    // 5. Left open for others to read: one listing, one order with an application.
    {
      const { offer, sig } = await signedOffer({ title: "Open listing: icon set, 20 icons (Sepolia test)", openMarket: true, amount: usd("60") });
      await send("seller", stack.factory, escrowFactoryV2Abi as Abi, "publishOffer", [offer, sig, ""]);
      listedHash = hashOffer(offer, { chainId: stack.chainId, factory: stack.factory });
      const order: OrderParams = {
        salt: randomSalt(),
        seller: zeroAddress,
        token: stack.testUsdc,
        amount: usd("80"),
        agent: accounts.agent.address,
        agentAssignmentFeeBps: 100n,
        agentDisputeFeeBps: 500n,
        buyerProtectionTime: DAY,
        termsHash: keccak256(toHex("Sepolia open order")),
        title: "Open order: proofread 10 pages (Sepolia test)",
        version: 2n,
        expectedEscrow: zeroAddress,
        openMarket: true,
      };
      made.openOrder = predictOrderEscrow(order, accounts.buyer.address, stack.factory, stack.escrowV2);
      await send("buyer", stack.factory, escrowFactoryV2Abi as Abi, "createOrder", [order, ""]);
      await send("seller2", made.openOrder, escrowV2Abi as Abi, "applyToOrder", ["Can start today"]);
    }

    client = createZenlandClient({
      rpc: {
        chains: [
          {
            chainId: stack.chainId,
            rpcUrl: RPC[stack.chainId],
            deployment: { escrowFactory: stack.factory, agentRegistry: null, startBlock: BigInt(stack.startBlock ?? 0) },
          },
        ],
        agentRegistry: { chainId: stack.chainId, address: stack.agentRegistryV2 },
        tokenDecimals: () => 6,
        confirmations: 0,
        blockLag: 0,
        minSyncIntervalMs: 0,
      },
    });
  }, 1_800_000);

  it("money: buyer charged amount + 1 % protocol fee + the agent's 1 % assignment fee, seller paid in full on release", () => {
    expect(balances.releasedCharged).toBe(usd("102")); // $100 + $1 + $1
    expect(balances.releasedSellerGot).toBe(usd("100"));
  });

  it("money: the agent's 50/50 split pays each side half minus the 5 % dispute fee, the agent its fee", () => {
    const fee = (usd("200") * 500n) / 10_000n;
    expect(balances.splitAgent).toBe(fee);
    expect(balances.splitBuyer + balances.splitSeller + balances.splitAgent).toBe(usd("200"));
  });

  it("money: an assigned order pays its seller in full; a cancelled order refunds everything", () => {
    expect(balances.orderSellerGot).toBe(usd("150"));
    expect(balances.cancelNet).toBe(0n);
  });

  it("final states on-chain", async () => {
    expect(await escrowRead<number>(made.released, "state")).toBe(3); // RELEASED
    expect(await escrowRead<number>(made.split, "state")).toBe(6); // AGENT_RESOLVED
    expect(await escrowRead<number>(made.order, "state")).toBe(3);
    expect(await escrowRead<number>(made.openOrder, "state")).toBe(9); // OPEN
    for (const e of [made.released, made.split, made.order, made.cancelled]) expect(await usdcOf(e)).toBe(0n);
  });

  it("client.v2 reads the same from events: rows, market, applications, agent, MAV", async () => {
    const want: Record<string, string> = { released: "RELEASED", split: "AGENT_RESOLVED", order: "RELEASED", openOrder: "OPEN" };
    // The sync reads "latest" from a load-balanced RPC: poll until it has caught up with our last receipt.
    for (const [k, state] of Object.entries(want)) {
      await expect.poll(async () => (await client.v2!.escrow(made[k], stack.chainId))?.state, { timeout: 120_000, interval: 5_000 }).toBe(state);
    }
    expect((await client.v2!.escrow(made.released, stack.chainId))!.amount).toBe(usd("100"));
    await expect.poll(async () => (await client.v2!.marketOffers({ chainId: stack.chainId })).map((o) => o.id), { timeout: 60_000, interval: 5_000 }).toContain(listedHash);
    expect((await client.v2!.marketOrders({ chainId: stack.chainId })).map((e) => e.id)).toContain(made.openOrder.toLowerCase());
    expect((await client.v2!.applications(made.openOrder, stack.chainId)).map((a) => a.note)).toContain("Can start today");
    expect(await client.v2!.agent(accounts.agent.address)).toMatchObject({ eligible: true, mavWad: wad("1000") });
    const cover = await client.v2!.agentCoverage({ agent: accounts.agent.address, deal: { chainId: stack.chainId, amount: usd("100"), decimals: 6 } });
    expect(cover.covers).toBe(true);
  }, 300_000);
});
