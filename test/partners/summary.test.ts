/**
 * The partner page's summary (src/partners/summary.ts) against a hand-counted fixture: every rule and its reason,
 * shares floored per deal, totals per chain and token, the cycle each fee counts in.
 */
import { describe, expect, it } from "vitest";
import type { Address, Hex } from "viem";
import { createChainState, type EscrowRow, type TransactionLogRow } from "../../src/rpc/store";
import { partnerDealFacts, summarizePartner, type PartnerDealFacts } from "../../src/partners/summary";

const t = (iso: string) => BigInt(Date.parse(iso) / 1000);
const usd = (n: number) => BigInt(Math.round(n * 1_000_000));
const BASE = 8453;
const ETH = 1;
const BASE_USDC: Address = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const ETH_USDT: Address = "0xdAC17F958D2ee523a2206206994597C13D831ec7";
const JUNK_TOKEN: Address = "0x000000000000000000000000000000000000dEaD";
const addr = (n: number) => `0x${n.toString(16).padStart(40, "0")}` as Address;
const OWNER = addr(0xa0);
const PAYOUT_1 = addr(0xa1);
const PAYOUT_2 = addr(0xa2);
const BUYER = addr(0xb0);
const SELLER = addr(0xc0);

const REGISTERED = t("2027-03-01T00:00:00Z");
const PROGRAM_START = t("2027-03-05T00:00:00Z");

let n = 0;
function deal(over: Partial<PartnerDealFacts>): PartnerDealFacts {
  n += 1;
  const createdAt = over.createdAt ?? t("2027-03-10T12:00:00Z");
  return {
    chainId: BASE,
    escrow: addr(0xe000 + n),
    txHash: `0x${n.toString(16).padStart(64, "0")}` as Hex,
    createdAt,
    role: "OFFER",
    buyer: BUYER,
    seller: SELLER,
    finalSalt: `0x${"00".repeat(32)}` as Hex,
    token: BASE_USDC,
    amount: usd(100),
    fee: usd(1),
    feeAt: createdAt,
    heldFee: 0n,
    ...over,
  };
}

describe("summarizePartner (hand-counted)", () => {
  const deals = [
    /* 1 */ deal({ amount: usd(1000), fee: usd(10), createdAt: t("2027-03-10T00:00:00Z"), feeAt: t("2027-03-10T00:00:00Z") }),
    /* 2 */ deal({ amount: usd(20), fee: 500_001n, createdAt: t("2027-03-11T00:00:00Z"), feeAt: t("2027-03-11T00:00:00Z") }),
    /* 3 */ deal({ amount: usd(10_000), fee: usd(50), createdAt: t("2027-03-20T00:00:00Z"), feeAt: t("2027-03-20T00:00:00Z") }),
    /* 4 */ deal({ createdAt: REGISTERED }), // same second as the registration
    /* 5 */ deal({ buyer: PAYOUT_1 }), // an old payout address buys
    /* 6 */ deal({ seller: OWNER }), // the owner sells
    /* 7 */ deal({ createdAt: t("2027-03-03T00:00:00Z") }), // after registration, before the program
    /* 8 */ deal({ token: JUNK_TOKEN }),
    /* 9 */ deal({ role: "ORDER", amount: usd(200), fee: null, feeAt: null, heldFee: usd(2) }), // waiting for its seller
    /* 10 */ deal({ role: "ORDER", amount: usd(150), fee: 0n, feeAt: null }), // refunded
    /* 11 */ deal({ role: "ORDER", amount: usd(300), fee: usd(3), createdAt: t("2027-03-25T00:00:00Z"), feeAt: t("2027-04-20T00:00:00Z") }),
    /* 12 */ deal({ chainId: ETH, token: ETH_USDT, amount: usd(500), fee: usd(5) }),
  ];
  const { lines, totals } = summarizePartner({
    deals,
    registeredAt: REGISTERED,
    accounts: [OWNER, PAYOUT_1, PAYOUT_2],
    programStart: PROGRAM_START,
  });

  it("gives each deal its share or its reason", () => {
    expect(lines.map((l) => [l.reason, l.share])).toEqual([
      [null, usd(5)],
      [null, 250_000n], // floor(500_001 / 2)
      [null, usd(25)], // the $50 maximum fee → the $25 maximum share
      ["registered-after-deal", 0n],
      ["own-deal", 0n],
      ["own-deal", 0n],
      ["before-program", 0n],
      ["token-not-listed", 0n],
      ["fee-not-paid-yet", 0n],
      ["no-fee", 0n],
      [null, usd(1.5)],
      [null, usd(2.5)],
    ]);
  });

  it("says which monthly cycle counts each fee (30-day hold)", () => {
    expect(lines.map((l) => l.cycle?.name ?? null)).toEqual([
      "2027-05", // fee 03-10 + 30 d = 04-09 → cut-off 05-01
      "2027-05",
      "2027-05", // 03-20 + 30 d = 04-19
      null, null, null, null, null, null, null,
      "2027-06", // the order's seller committed 04-20: its fee time, not its creation, decides
      "2027-05",
    ]);
  });

  it("totals per chain and token: deals that count or may still count, their volume, fees and share", () => {
    expect(totals).toEqual([
      {
        chainId: BASE,
        token: BASE_USDC,
        deals: 5, // 1, 2, 3, 9 (waiting), 11
        volume: usd(1000 + 20 + 10_000 + 200 + 300),
        fees: usd(10) + 500_001n + usd(50) + usd(3),
        share: usd(5) + 250_000n + usd(25) + usd(1.5),
        waitingShare: usd(1), // half of order 9's held $2
      },
      { chainId: ETH, token: ETH_USDT, deals: 1, volume: usd(500), fees: usd(5), share: usd(2.5), waitingShare: 0n },
    ]);
  });

  it("without a program start (before the DAO's approval) deal 7 counts; another share rate applies per deal", () => {
    const r = summarizePartner({ deals: [deals[6]!, deals[1]!], registeredAt: REGISTERED, accounts: [OWNER], shareBps: 3000 });
    expect(r.lines.map((l) => [l.reason, l.share])).toEqual([
      [null, usd(0.3)],
      [null, 150_000n], // floor(500_001 × 0.3)
    ]);
  });
});

describe("partnerDealFacts (from a synced chain)", () => {
  const row = (id: string, over: Partial<EscrowRow>): EscrowRow =>
    ({
      id,
      chainId: BASE,
      buyer: BUYER.toLowerCase(),
      seller: SELLER.toLowerCase(),
      token: BASE_USDC.toLowerCase(),
      amount: usd(100),
      creationFee: usd(1),
      state: "ACTIVE",
      createdAt: 100n,
      role: "OFFER",
      finalSalt: `0x${"11".repeat(32)}`,
      heldProtocolFee: 0n,
      ...over,
    }) as EscrowRow;
  const log = (escrow: string, eventName: string, txHash: string, timestamp: bigint, data: object = {}): TransactionLogRow => ({
    id: `${txHash}-0`,
    txHash,
    blockNumber: 1n,
    logIndex: 0,
    timestamp,
    eventName,
    contractAddress: escrow,
    contractType: "FACTORY",
    escrowAddress: escrow,
    agentAddress: null,
    userAddress: null,
    eventData: JSON.stringify(data),
  });
  const E = (i: number) => addr(0xf000 + i).toLowerCase();
  const tx = (i: number) => `0x${i.toString(16).padStart(64, "0")}`;

  it("offers: fee at creation; orders: FeesPaid, waiting while pending or open, nothing once refunded; v1 skipped", () => {
    const s = createChainState(BASE);
    s.escrows.set(E(1), row(E(1), { createdAt: 300n }));
    s.escrows.set(E(2), row(E(2), { role: "ORDER", createdAt: 200n, creationFee: usd(2), state: "ACTIVE" }));
    s.escrows.set(E(3), row(E(3), { role: "ORDER", createdAt: 250n, state: "PENDING", heldProtocolFee: usd(2) }));
    s.escrows.set(E(4), row(E(4), { role: "ORDER", createdAt: 260n, state: "OPEN", heldProtocolFee: usd(2) }));
    s.escrows.set(E(5), row(E(5), { role: "ORDER", createdAt: 270n, state: "REFUNDED" }));
    s.escrows.set(E(6), row(E(6), { role: "V1", finalSalt: null }));
    s.escrows.set(E(7), row(E(7), { creationFee: 0n }));
    for (const i of [1, 2, 3, 4, 5, 6, 7]) s.logs.push(log(E(i), i === 6 ? "EscrowCreated" : "EscrowCreatedV2", tx(i), 1n));
    s.logs.push(log(E(2), "FeesPaid", tx(20), 900n, { protocolFee: usd(2).toString(), assignmentFee: "0" }));

    const facts = partnerDealFacts(s);
    expect(facts.map((f) => [f.escrow.toLowerCase(), f.txHash, f.role, f.fee, f.feeAt, f.heldFee])).toEqual([
      [E(7), tx(7), "OFFER", 0n, null, 0n],
      [E(2), tx(2), "ORDER", usd(2), 900n, 0n],
      [E(3), tx(3), "ORDER", null, null, usd(2)],
      [E(4), tx(4), "ORDER", null, null, usd(2)],
      [E(5), tx(5), "ORDER", 0n, null, 0n],
      [E(1), tx(1), "OFFER", usd(1), 300n, 0n],
    ]);
  });
});
