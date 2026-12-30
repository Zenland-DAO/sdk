/**
 * Snapshots must survive apps that patch BigInt.prototype.toJSON (zen.land
 * does, for WalletConnect). Without the bigint tags decodeSnapshot rejects the
 * snapshot and every browser rescans the whole event history.
 */
import { afterEach, describe, expect, it } from "vitest";
import { decodeSnapshot, encodeSnapshot, type ChainSnapshot } from "../../src/rpc/snapshot";
import { createChainState, STATE_VERSION, type AgentRow } from "../../src/rpc/store";

function sampleSnapshot(): ChainSnapshot {
  const state = createChainState(1);
  state.agents.set("0xa", { id: "0xa", stablecoinStake: 193_000_000n } as unknown as AgentRow);
  return {
    version: STATE_VERSION,
    chainId: 1,
    escrowFactory: "0xf",
    agentRegistryV2: null,
    startBlock: 24_525_702n,
    block: 26_669_336n,
    knownEscrows: [],
    state,
  };
}

const proto = BigInt.prototype as unknown as { toJSON?: () => string };

describe("snapshot encoding", () => {
  afterEach(() => {
    delete proto.toJSON;
  });

  it("round-trips bigints", () => {
    const decoded = decodeSnapshot(encodeSnapshot(sampleSnapshot()));
    expect(decoded?.startBlock).toBe(24_525_702n);
    expect(decoded?.block).toBe(26_669_336n);
  });

  it("round-trips bigints while BigInt.prototype.toJSON is patched", () => {
    proto.toJSON = function (this: bigint) {
      return this.toString();
    };
    const decoded = decodeSnapshot(encodeSnapshot(sampleSnapshot()));
    expect(decoded?.startBlock).toBe(24_525_702n);
    expect(decoded?.block).toBe(26_669_336n);
    const agent = decoded?.state.agents.get("0xa") as unknown as { stablecoinStake: bigint };
    expect(agent.stablecoinStake).toBe(193_000_000n);
  });
});
