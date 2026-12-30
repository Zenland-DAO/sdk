import { createClient, custom, type Address } from "viem";
import { baseSepolia } from "viem/chains";
import { describe, expect, it } from "vitest";
import { getPartnerLogs, partnerLogsStart, PARTNER_LOG_RANGE } from "../../src/partners/logs";
import { PARTNER_CODES, PARTNER_DEPLOY_BLOCKS, PARTNER_PAYOUTS, partnerDeployBlock } from "../../src/partners/deployments";

const CODES = PARTNER_CODES.testnet.address;
const HEAD = 77_400_000n;
const hex = (n: bigint) => `0x${n.toString(16)}`;

/** A node that refuses ranges over `maxRange` blocks (as publicnode does) and has one log every 10,000 blocks. */
function fakeNode(maxRange: bigint) {
  const calls: [bigint, bigint][] = [];
  const client = createClient({
    chain: baseSepolia,
    transport: custom({
      async request({ method, params }: { method: string; params: any }) {
        if (method === "eth_blockNumber") return hex(HEAD);
        if (method === "eth_chainId") return hex(84532n);
        if (method !== "eth_getLogs") throw new Error(method);
        const from = BigInt(params[0].fromBlock);
        const to = BigInt(params[0].toBlock);
        calls.push([from, to]);
        if (to - from + 1n > maxRange) throw new Error("exceed maximum block range: 50000");
        const logs = [];
        for (let b = ((from + 9_999n) / 10_000n) * 10_000n; b <= to; b += 10_000n) {
          logs.push({
            address: CODES,
            blockNumber: hex(b),
            blockHash: `0x${"11".repeat(32)}`,
            transactionHash: `0x${"22".repeat(32)}`,
            transactionIndex: "0x0",
            logIndex: "0x0",
            removed: false,
            data: "0x",
            topics: [`0x${"33".repeat(32)}`],
          });
        }
        return logs;
      },
    }, { retryCount: 0 }),
  });
  return { client, calls };
}

describe("partner log reads in ranges", () => {
  it("knows every testnet deploy block, and only those", () => {
    expect(partnerDeployBlock(84532, CODES)).toBe(77_194_609n);
    expect(partnerDeployBlock(8453, CODES)).toBe(77_198_589n);
    expect(partnerDeployBlock(1, CODES)).toBeUndefined();
    for (const id of [1, 42161, 8453, 11155111, 421614, 84532]) {
      expect(partnerDeployBlock(id, PARTNER_PAYOUTS[id] as Address)).toBe(PARTNER_DEPLOY_BLOCKS[id]![PARTNER_PAYOUTS[id]!.toLowerCase()]);
    }
  });

  it("starts at the deploy block, splits the range and keeps chain order", async () => {
    const { client, calls } = fakeNode(50_000n);
    expect(await partnerLogsStart(client, CODES)).toBe(77_194_609n);
    const logs = await getPartnerLogs<{ blockNumber: bigint }>(client, { address: CODES }, {});
    expect(calls.every(([a, b]) => b - a + 1n <= PARTNER_LOG_RANGE)).toBe(true);
    expect(calls[0]![0]).toBe(77_194_609n);
    expect(calls.at(-1)![1]).toBe(HEAD);
    const blocks = logs.map((l) => l.blockNumber);
    expect(blocks[0]).toBe(77_200_000n);
    expect(blocks).toEqual([...blocks].sort((a, b) => (a < b ? -1 : 1)));
    expect(blocks.length).toBe(Number((HEAD - 77_200_000n) / 10_000n) + 1);
  });

  it("halves a range the node refuses", async () => {
    const { client, calls } = fakeNode(10_000n);
    const logs = await getPartnerLogs(client, { address: CODES }, { fromBlock: 77_300_000n });
    expect(logs.length).toBe(11);
    expect(calls.some(([a, b]) => b - a + 1n > 10_000n)).toBe(true); // tried, refused, split
  });

  it("throws when even a small range is refused, and returns nothing for an empty window", async () => {
    const { client } = fakeNode(500n);
    await expect(getPartnerLogs(client, { address: CODES }, { fromBlock: 77_300_000n })).rejects.toThrow(/maximum block range/);
    expect(await getPartnerLogs(client, { address: CODES }, { fromBlock: 10n, toBlock: 9n })).toEqual([]);
  });
});
