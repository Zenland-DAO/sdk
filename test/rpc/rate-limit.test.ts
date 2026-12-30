/**
 * A provider that rate-limits must not make the sync fail (partners P10, 2026-12-28: publicnode answered HTTP 429
 * "Rate limit exceeded" during new.zen.land's first Base Sepolia sync; the SDK took it for "range too large", halved
 * the range, doubled the requests, and the snapshot route answered 502). A rate-limited eth_getLogs waits and is sent
 * again with the same range, and at most a few eth_getLogs are in flight at once. A local HTTP server plays the RPC.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createChainSync } from "../../src/rpc/sync";

type Call = { id: number; method: string; params: { fromBlock: string; toBlock: string }[] };

let server: Server;
let base = "";
/** eth_getLogs ranges answered with a result, and the ones refused */
let answered: [number, number][] = [];
let limited = 0;
let inFlight = 0;
let maxInFlight = 0;
/** What the provider does: refuse with 429 the first `rateLimitFirst` eth_getLogs; refuse ranges over `maxRange` */
let rateLimitFirst = 0;
let rateLimitStatus = 429;
let maxRange = Number.MAX_SAFE_INTEGER;
let head = 100;

function send(res: ServerResponse, status: number, body: unknown) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json");
  res.end(JSON.stringify(body));
}

function rpc(req: IncomingMessage, res: ServerResponse) {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const call = JSON.parse(body) as Call;
    if (call.method === "eth_blockNumber") return send(res, 200, { jsonrpc: "2.0", id: call.id, result: `0x${head.toString(16)}` });
    if (call.method !== "eth_getLogs") return send(res, 200, { jsonrpc: "2.0", id: call.id, result: null });
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    setTimeout(() => {
      inFlight--;
      const from = Number(call.params[0].fromBlock);
      const to = Number(call.params[0].toBlock);
      if (limited < rateLimitFirst) {
        limited++;
        const error = { code: -32005, message: "Rate limit exceeded. To obtain higher limits, please request a personal token" };
        return send(res, rateLimitStatus, { jsonrpc: "2.0", id: call.id, error });
      }
      if (to - from > maxRange) {
        return send(res, 200, { jsonrpc: "2.0", id: call.id, error: { code: -32600, message: "block range exceeds the limit" } });
      }
      answered.push([from, to]);
      send(res, 200, { jsonrpc: "2.0", id: call.id, result: [] });
    }, 20);
  });
}

beforeAll(async () => {
  server = createServer(rpc);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => {
  server.closeAllConnections();
  server.close();
});

beforeEach(() => {
  answered = [];
  limited = inFlight = maxInFlight = 0;
  rateLimitFirst = 0;
  rateLimitStatus = 429;
  maxRange = Number.MAX_SAFE_INTEGER;
  head = 100;
});

function newSync(rateLimitDelaysMs = [10, 10, 10, 10, 10]) {
  return createChainSync({
    chainId: 31337,
    rpcUrl: `${base}/rpc`,
    deployment: { escrowFactory: "0x00000000000000000000000000000000000000f1", agentRegistry: null, startBlock: 10n },
    rateLimitDelaysMs,
    confirmations: 0,
    blockLag: 0,
  });
}

/** Blocks covered by the answered ranges, each counted once per answer */
function covered(): number {
  return answered.reduce((n, [from, to]) => n + to - from + 1, 0);
}

describe("rate-limited provider", () => {
  it("waits and re-sends the same range on HTTP 429 instead of splitting it", async () => {
    // viem itself retries a 429 three times; 6 refusals outlast those and reach the SDK's own waits.
    rateLimitFirst = 6;
    await newSync().sync();
    expect(limited).toBe(6);
    // The factory scan and the (empty) created-escrows scan: no split, one range from the start block to the head.
    expect(answered).toEqual([[10, 100]]);
  });

  it("does the same when the rate limit comes as a JSON-RPC error with HTTP 200", async () => {
    rateLimitFirst = 6;
    rateLimitStatus = 200;
    await newSync().sync();
    expect(answered).toEqual([[10, 100]]);
  });

  it("gives up after its waits, without splitting the range", async () => {
    rateLimitFirst = 1_000;
    await expect(newSync([5, 5]).sync()).rejects.toThrow(/rate limit/i);
    expect(answered).toEqual([]);
    // 3 SDK attempts (1 + 2 waits), each with viem's own 1 + 3 tries: never more, never a smaller range.
    expect(limited).toBe(12);
  });
});

describe("eth_getLogs in flight", () => {
  it("never sends more than 6 at once while splitting a big first scan", async () => {
    head = 1_000_000;
    maxRange = 20_000;
    await newSync().sync();
    // The whole history read exactly once, in ranges the provider accepts...
    expect(covered()).toBe(1_000_000 - 10 + 1);
    expect(answered.every(([from, to]) => to - from <= 20_000)).toBe(true);
    // ...with up to 64 ranges ready at the same moment, but at most 6 on the wire.
    expect(maxInFlight).toBeLessThanOrEqual(6);
    expect(maxInFlight).toBeGreaterThan(1);
  });
});
