/**
 * `client.v2.agentHistory`: AgentRegistryV2's trust events replayed by the registry chain's sync, on anvil with core's
 * real registry. Also: they never touch the v1 agents table, and snapshots say which registry they cover.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseUnits, type Address } from "viem";
import { startAnvil, type Anvil } from "../anvil";
import { agentRegistryV2Abi, deployLocalStack, type LocalStack } from "./localStack";
import { createZenlandClient, type ZenlandRpcStorage } from "../../src";

const DAY = 86_400n;
let anvil: Anvil;
let s: LocalStack;
let startBlock: bigint;
let agent: Address;
const usd = (n: string) => parseUnits(n, 6);
const zen = (n: string) => parseUnits(n, 18);

function client(over: { rpcUrl?: string; registry?: Address; storage?: ZenlandRpcStorage; staleWhileRevalidate?: boolean } = {}) {
  return createZenlandClient({
    rpc: {
      chains: [
        {
          chainId: s.chainId,
          rpcUrl: over.rpcUrl ?? anvil.url,
          deployment: { escrowFactory: s.factory, agentRegistry: null, startBlock },
        },
      ],
      agentRegistry: { chainId: s.chainId, address: over.registry ?? s.registry, rpcUrl: anvil.url },
      confirmations: 0,
      blockLag: 0,
      minSyncIntervalMs: 0,
      storage: over.storage,
      staleWhileRevalidate: over.staleWhileRevalidate,
    },
  });
}

beforeAll(async () => {
  anvil = await startAnvil();
  s = await deployLocalStack(anvil.url);
  startBlock = await s.publicClient.getBlockNumber();
  agent = s.accounts.agent.address;
  const reg = (role: "agent" | "dao", fn: string, args: unknown[] = []) => s.send(role, s.registry, agentRegistryV2Abi, fn, args);

  await s.send("dao", s.usdc, s.abi("MockERC20"), "mint", [agent, usd("500")]);
  await s.send("dao", s.daoToken, s.abi("MockDAOToken"), "mint", [agent, zen("100")]);
  await s.send("agent", s.usdc, s.abi("MockERC20"), "approve", [s.registry, usd("500")]);
  await s.send("agent", s.daoToken, s.abi("MockDAOToken"), "approve", [s.registry, zen("100")]);
  await reg("agent", "registerAgent", [s.usdc, usd("500"), zen("100"), 100n, 300n, "History agent", "@h"]);
  await reg("agent", "requestUnstake");
  await reg("agent", "cancelUnstake");
  await reg("dao", "slash", [agent, usd("50"), zen("10"), s.accounts.stranger.address, "ruled for a friend"]);
  await reg("dao", "setFrozen", [agent, true, "vote running"]);
  await reg("dao", "setFrozen", [agent, false, "vote failed"]);
  await reg("agent", "requestUnstake");
  await s.testClient.increaseTime({ seconds: Number(31n * DAY) });
  await s.testClient.mine({ blocks: 1 });
  await reg("agent", "withdraw");
}, 60_000);

afterAll(async () => {
  await anvil?.stop();
});

describe("agentHistory", () => {
  it("lists the agent's registry events newest first, with amounts, recipient and reasons", async () => {
    const rows = await client().v2!.agentHistory(agent);
    expect(rows.map((r) => r.kind)).toEqual([
      "WITHDRAWN",
      "UNSTAKE_REQUESTED",
      "UNFROZEN",
      "FROZEN",
      "SLASHED",
      "UNSTAKE_CANCELLED",
      "UNSTAKE_REQUESTED",
      "REGISTERED",
    ]);
    const [withdrawn, requested, unfrozen, frozen, slashed, , , registered] = rows;
    expect(registered).toMatchObject({ agent: agent.toLowerCase(), stablecoinAmount: usd("500"), daoTokenAmount: zen("100") });
    expect(slashed).toMatchObject({
      stablecoinAmount: usd("50"),
      daoTokenAmount: zen("10"),
      recipient: s.accounts.stranger.address.toLowerCase(),
      reason: "ruled for a friend",
    });
    expect(frozen.reason).toBe("vote running");
    expect(unfrozen.reason).toBe("vote failed");
    expect(requested.availableAt).toBe(requested.timestamp + 30n * DAY);
    // Withdraw pays exactly what is left after the slash.
    expect(withdrawn).toMatchObject({ stablecoinAmount: usd("450"), daoTokenAmount: zen("90") });
    for (const r of rows) expect(r.txHash).toMatch(/^0x[0-9a-f]{64}$/);
    expect(await client().v2!.agentHistory(s.accounts.stranger.address)).toEqual([]);
  });

  it("never writes to the v1 agents table (that is the v1 registry's)", async () => {
    const c = client();
    await c.v2!.agentHistory(agent);
    const v1 = await c.agents.list();
    expect(v1.items).toHaveLength(0);
  });

  it("is empty without a registry", async () => {
    const c = createZenlandClient({
      rpc: {
        chains: [{ chainId: s.chainId, rpcUrl: anvil.url, deployment: { escrowFactory: s.factory, agentRegistry: null, startBlock } }],
        agentRegistry: null,
        confirmations: 0,
        blockLag: 0,
      },
    });
    expect(await c.v2!.agentHistory(agent)).toEqual([]);
  });

  it("a snapshot is only reused for the registry it was built with", async () => {
    const saved = await client().rpc!.snapshot(s.chainId);
    expect(saved).toBeTruthy();
    const store = (): ZenlandRpcStorage => ({ getItem: () => saved, setItem: () => {} });
    const deadRpc = "http://127.0.0.1:9";

    // Same registry: the stored state answers without the RPC.
    const same = client({ rpcUrl: deadRpc, storage: store(), staleWhileRevalidate: true });
    expect((await same.v2!.agentHistory(agent)).length).toBe(8);

    // Another registry: the stored state is refused, so the sync must go to the (dead) RPC.
    const other = client({ rpcUrl: `${deadRpc}/other`, registry: s.accounts.stranger.address, storage: store(), staleWhileRevalidate: true });
    await expect(other.v2!.agentHistory(agent)).rejects.toThrow();
  });
});
