/** The MAV rule (src/v2/mav.ts; MAV = the maximum value of deals an agent's stake can cover): the stake covers this deal + the agent's other committed v2 deals on all chains. */
import { describe, expect, it } from "vitest";
import { agentCoverage, isCommitted, isOpen, toWad, type AgentOpenDeal } from "../../src/v2/mav";

const usd = (n: number) => BigInt(n) * 10n ** 6n; // 6-decimal stablecoin units
const wad = (n: number) => BigInt(n) * 10n ** 18n;
const agent = (mavUsd: number, eligible = true) => ({ eligible, mavWad: wad(mavUsd) });
const deal = (chainId: number, escrow: string, amount: number, state = "ACTIVE", version = 2): AgentOpenDeal => ({
  chainId,
  escrow,
  amount: usd(amount),
  decimals: 6,
  state,
  version,
});

describe("agentCoverage", () => {
  it("covers a deal up to exactly the MAV", () => {
    const r = agentCoverage({ agent: agent(1000), deal: { chainId: 1, amount: usd(1000), decimals: 6 }, openDeals: [] });
    expect(r).toMatchObject({ covers: true, problem: null, dealWad: wad(1000), availableWad: wad(1000), coveredWad: wad(1000) });
  });

  it("one unit over the MAV is not covered", () => {
    const r = agentCoverage({ agent: agent(1000), deal: { chainId: 1, amount: usd(1000) + 1n, decimals: 6 }, openDeals: [] });
    expect(r.covers).toBe(false);
    expect(r.problem).toBe("INSUFFICIENT_MAV");
    expect(r.coveredWad).toBe(wad(1000));
  });

  it("committed deals on every chain use up the MAV", () => {
    const openDeals = [
      deal(1, "0xa", 300),
      deal(42161, "0xb", 200, "DISPUTED"),
      deal(8453, "0xc", 100, "FULFILLED"),
      deal(137, "0xd", 50, "AGENT_INVITED"),
    ];
    const r = agentCoverage({ agent: agent(1000), deal: { chainId: 8453, amount: usd(400), decimals: 6 }, openDeals });
    expect(r.committedWad).toBe(wad(650));
    expect(r.availableWad).toBe(wad(350));
    expect(r).toMatchObject({ covers: false, problem: "INSUFFICIENT_MAV", coveredWad: wad(350) });
    expect(agentCoverage({ agent: agent(1000), deal: { chainId: 8453, amount: usd(350), decimals: 6 }, openDeals }).covers).toBe(true);
  });

  // An OPEN or PENDING order names the agent without its consent and can be cancelled for a full refund; with no seller
  // bound it puts nothing at the agent's risk. Counting it would let anyone take an agent out of the picker for free.
  it("OPEN and PENDING orders don't use up the MAV, even for the agent's whole MAV", () => {
    const whole = (state: string, n: number) => deal(137, `0x${n}`, 1000, state);
    const r = agentCoverage({
      agent: agent(1000),
      deal: { chainId: 1, amount: usd(1000), decimals: 6 },
      openDeals: [whole("OPEN", 1), whole("PENDING", 2)],
    });
    expect(r).toMatchObject({ covers: true, problem: null, committedWad: 0n });
    // Once the seller is bound, the same order counts.
    const bound = agentCoverage({ agent: agent(1000), deal: { chainId: 1, amount: usd(1), decimals: 6 }, openDeals: [whole("ACTIVE", 3)] });
    expect(bound.problem).toBe("INSUFFICIENT_MAV");
  });

  it("isOpen lists OPEN and PENDING orders, isCommitted doesn't", () => {
    for (const st of ["OPEN", "PENDING"]) expect([isOpen(st), isCommitted(st)]).toEqual([true, false]);
    for (const st of ["ACTIVE", "FULFILLED", "DISPUTED", "AGENT_INVITED"]) expect([isOpen(st), isCommitted(st)]).toEqual([true, true]);
    for (const st of ["RELEASED", "REFUNDED", "SPLIT", "AGENT_RESOLVED"]) expect([isOpen(st), isCommitted(st)]).toEqual([false, false]);
  });

  it("closed deals and v1 deals don't count", () => {
    const openDeals = ["RELEASED", "AGENT_RESOLVED", "REFUNDED", "SPLIT"].map((st, i) => deal(1, `0x${i}`, 900, st));
    openDeals.push(deal(1, "0xv1", 900, "ACTIVE", 1));
    const r = agentCoverage({ agent: agent(1000), deal: { chainId: 1, amount: usd(1000), decimals: 6 }, openDeals });
    expect(r).toMatchObject({ covers: true, committedWad: 0n });
  });

  it("the deal itself is not counted twice (same chain + escrow, any case)", () => {
    const openDeals = [deal(42161, "0xAbC", 800, "AGENT_INVITED")];
    const self = agentCoverage({ agent: agent(1000), deal: { chainId: 42161, escrow: "0xabc", amount: usd(800), decimals: 6 }, openDeals });
    expect(self).toMatchObject({ covers: true, committedWad: 0n });
    // Same address on another chain is another deal (one address can exist on several chains).
    const other = agentCoverage({ agent: agent(1000), deal: { chainId: 8453, escrow: "0xabc", amount: usd(800), decimals: 6 }, openDeals });
    expect(other).toMatchObject({ covers: false, committedWad: wad(800) });
  });

  it("over-committed agents have 0 available, never negative", () => {
    const r = agentCoverage({ agent: agent(100), deal: { chainId: 1, amount: usd(1), decimals: 6 }, openDeals: [deal(1, "0x1", 500)] });
    expect(r).toMatchObject({ availableWad: 0n, coveredWad: 0n, covers: false });
  });

  it("unregistered and ineligible agents never cover, whatever the stake", () => {
    expect(agentCoverage({ agent: null, deal: { chainId: 1, amount: 1n, decimals: 6 }, openDeals: [] }).problem).toBe("NOT_REGISTERED");
    expect(agentCoverage({ agent: agent(10 ** 9, false), deal: { chainId: 1, amount: 1n, decimals: 6 }, openDeals: [] }).problem).toBe(
      "NOT_ELIGIBLE",
    );
  });

  it("normalises decimals to WAD; refuses decimals above 18", () => {
    expect(toWad(1n, 6)).toBe(10n ** 12n);
    expect(toWad(5n, 18)).toBe(5n);
    expect(() => toWad(1n, 19)).toThrow();
    const r = agentCoverage({
      agent: agent(100),
      deal: { chainId: 1, amount: 60n * 10n ** 18n, decimals: 18 },
      openDeals: [deal(1, "0x1", 40)],
    });
    expect(r).toMatchObject({ covers: true, availableWad: wad(60) });
  });
});
