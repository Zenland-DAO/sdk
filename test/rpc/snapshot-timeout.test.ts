/**
 * A snapshot download that stalls must not stall the reads (v2-plan S1: zen.land's agent picker showed "Loading
 * agents…" for good on a phone). After `snapshotTimeoutMs` the sync gives up on the snapshot and scans from the
 * deployment block itself. A local HTTP server plays both the stalled snapshot route and an empty chain's RPC.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createChainSync } from "../../src/rpc/sync";

let server: Server;
let base = "";
const seen: { method: string; params: unknown[] }[] = [];
let snapshotRequests = 0;
let snapshotAborted = 0;

function rpc(req: IncomingMessage, res: ServerResponse) {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const call = JSON.parse(body) as { id: number; method: string; params: unknown[] };
    seen.push({ method: call.method, params: call.params });
    const result = call.method === "eth_blockNumber" ? "0x64" : call.method === "eth_getLogs" ? [] : null;
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ jsonrpc: "2.0", id: call.id, result }));
  });
}

beforeAll(async () => {
  server = createServer((req, res) => {
    if (req.url?.startsWith("/snapshot")) {
      snapshotRequests++;
      req.on("close", () => snapshotAborted++);
      return; // never answers
    }
    rpc(req, res);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => {
  server.closeAllConnections();
  server.close();
});

describe("snapshot download time limit", () => {
  it("gives up on a stalled snapshot and scans from the deployment block", async () => {
    const sync = createChainSync({
      chainId: 31337,
      rpcUrl: `${base}/rpc`,
      deployment: { escrowFactory: "0x00000000000000000000000000000000000000f1", agentRegistry: null, startBlock: 10n },
      snapshotUrl: `${base}/snapshot`,
      snapshotTimeoutMs: 300,
      staleWhileRevalidate: true,
      confirmations: 0,
      blockLag: 0,
    });
    const started = Date.now();
    const state = await sync.sync();
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(state.chainId).toBe(31337);
    expect(sync.isSynced).toBe(true);
    expect(snapshotRequests).toBe(1);
    // The stalled request was cancelled, not left open.
    await new Promise((r) => setTimeout(r, 100));
    expect(snapshotAborted).toBe(1);
    // The scan read the whole history from the deployment block.
    const logs = seen.find((c) => c.method === "eth_getLogs");
    expect((logs?.params[0] as { fromBlock: string }).fromBlock).toBe("0xa");
  });
});
