/**
 * Starts a throwaway local anvil chain for a test file. Needs Foundry's `anvil` (PATH or ~/.foundry/bin).
 * Local only: nothing here talks to a real network.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface Anvil {
  url: string;
  stop(): Promise<void>;
}

function anvilBinary(): string {
  const local = join(homedir(), ".foundry", "bin", "anvil");
  return existsSync(local) ? local : "anvil";
}

async function rpcReady(url: string): Promise<boolean> {
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }),
    });
    return res.ok;
  } catch {
    return false;
  }
}

/** `chainId` defaults to anvil's 31337; give two chains different ids to test several chains at once. */
export async function startAnvil(chainId?: number): Promise<Anvil> {
  const port = 20_000 + Math.floor(Math.random() * 20_000);
  const args = ["--port", String(port), "--silent", ...(chainId ? ["--chain-id", String(chainId)] : [])];
  const proc: ChildProcess = spawn(anvilBinary(), args, { stdio: "ignore" });
  let exited = false;
  proc.on("exit", () => (exited = true));
  const url = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) {
    if (exited) throw new Error("anvil exited on start (is Foundry installed? see README)");
    if (await rpcReady(url)) {
      return {
        url,
        stop: () =>
          new Promise<void>((resolve) => {
            if (exited) return resolve();
            proc.once("exit", () => resolve());
            proc.kill();
          }),
      };
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  proc.kill();
  throw new Error("anvil did not answer within 10 s");
}
