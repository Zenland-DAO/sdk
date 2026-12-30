/** Which agent registry a client reads: by default Ethereum's, and a client without Ethereum still works (no agents). */
import { describe, expect, it } from "vitest";
import { createZenlandClient } from "../../src";

const rpcUrl = "http://127.0.0.1:1"; // never called: creating a client reads nothing

describe("the default agent registry", () => {
  it("a client without Ethereum is created, as in 0.3.0, and has no agents", async () => {
    for (const chainId of [42161, 8453, 11155111]) {
      const client = createZenlandClient({ rpc: { chains: [{ chainId, rpcUrl }] } });
      expect(await client.v2!.agents()).toEqual([]);
    }
  });

  it("a registry passed without a way to reach its chain is refused", () => {
    const agentRegistry = { chainId: 1, address: "0xF771dea07993d55AEAcD9bB9889a1F6C680F6b70" as const };
    expect(() => createZenlandClient({ rpc: { chains: [{ chainId: 8453, rpcUrl }], agentRegistry } })).toThrow(/agent registry is on chain 1/);
  });
});
