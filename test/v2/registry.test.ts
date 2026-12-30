/** readRegistryAgent against core's AgentRegistryV2 on anvil, feeding the MAV rule. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseUnits } from "viem";
import { startAnvil, type Anvil } from "../anvil";
import { agentRegistryV2Abi, deployLocalStack, type LocalStack } from "./localStack";
import { readRegistryAgent } from "../../src/v2/registry";
import { agentCoverage } from "../../src/v2/mav";

let anvil: Anvil;
let s: LocalStack;

beforeAll(async () => {
  anvil = await startAnvil();
  s = await deployLocalStack(anvil.url);
  const agent = s.accounts.agent.address;
  await s.send("dao", s.usdc, s.abi("MockERC20"), "mint", [agent, parseUnits("50", 6)]);
  await s.send("dao", s.daoToken, s.abi("MockDAOToken"), "mint", [agent, parseUnits("100", 18)]);
  await s.send("agent", s.usdc, s.abi("MockERC20"), "approve", [s.registry, parseUnits("50", 6)]);
  await s.send("agent", s.daoToken, s.abi("MockDAOToken"), "approve", [s.registry, parseUnits("100", 18)]);
  await s.send("agent", s.registry, agentRegistryV2Abi, "registerAgent", [
    s.usdc,
    parseUnits("50", 6),
    parseUnits("100", 18),
    150n,
    400n,
    "Design disputes, EN/DE",
    "@agent",
  ]);
}, 60_000);

afterAll(async () => {
  await anvil?.stop();
});

describe("readRegistryAgent", () => {
  it("reads profile, stakes, eligibility and MAV ($50 × 20 = $1000)", async () => {
    const a = await readRegistryAgent(s.publicClient, s.registry, s.accounts.agent.address);
    expect(a).toMatchObject({
      isActive: true,
      isAvailable: true,
      frozen: false,
      eligible: true,
      stablecoinStake: parseUnits("50", 6),
      stablecoinDecimals: 6,
      assignmentFeeBps: 150n,
      disputeFeeBps: 400n,
      unstakeAvailableAt: 0n,
      description: "Design disputes, EN/DE",
      contact: "@agent",
      mavWad: parseUnits("1000", 18),
    });
    const ok = agentCoverage({ agent: a, deal: { chainId: 8453, amount: parseUnits("1000", 6), decimals: 6 }, openDeals: [] });
    expect(ok.covers).toBe(true);
  });

  it("an address that never registered is null (→ NOT_REGISTERED)", async () => {
    const a = await readRegistryAgent(s.publicClient, s.registry, s.accounts.stranger.address);
    expect(a).toBeNull();
    expect(agentCoverage({ agent: a, deal: { chainId: 1, amount: 1n, decimals: 6 }, openDeals: [] }).problem).toBe("NOT_REGISTERED");
  });

  it("an agent waiting to unstake is registered but not eligible (→ NOT_ELIGIBLE)", async () => {
    await s.send("agent", s.registry, agentRegistryV2Abi, "requestUnstake");
    const a = await readRegistryAgent(s.publicClient, s.registry, s.accounts.agent.address);
    expect(a).toMatchObject({ isActive: true, isAvailable: false, eligible: false });
    expect(a!.unstakeAvailableAt).toBeGreaterThan(0n);
    expect(agentCoverage({ agent: a, deal: { chainId: 1, amount: 1n, decimals: 6 }, openDeals: [] }).problem).toBe("NOT_ELIGIBLE");
  });
});
