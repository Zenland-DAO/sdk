/**
 * v2-plan F3 (2026-12-22): the launch fill-in (runbook L8) rehearsed on a real fresh stack. Core's F3 records
 * (test/fixtures/deployments/testnet-f3, copied from core deploy/deployments/testnet-f3) are the Z19 path run on Sepolia,
 * Arbitrum Sepolia and Base Sepolia from a new key under a DAOLand-made test DAO: every chain fresh (Sepolia included,
 * as Ethereum at launch), the 6492 helper new. So `fillChains` runs with mainnet's rules (no "upgraded" chain, the helper
 * constant filled once) on a copy of testnets.ts whose constants start empty, as chains.ts's do before launch.
 * Nothing in src/ changes: new.zen.land keeps reading test DAO 3's stack.
 */
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FillRefused, fillChains, readRecords, type ChainSet } from "../../scripts/fill-deployments";

const CHAINS = readFileSync(new URL("../../src/v2/chains.ts", import.meta.url), "utf8");
const TESTNETS = readFileSync(new URL("../../src/v2/testnets.ts", import.meta.url), "utf8");
const DIR = new URL("../fixtures/deployments", import.meta.url).pathname;

const F3_SET: ChainSet = {
  names: ["sepoliaF3", "arbitrumSepoliaF3", "baseSepoliaF3"],
  registryChain: "sepoliaF3",
  upgraded: null, // Z19: a fresh proxy on the Ethereum-side chain too
  factoryConst: "V2_F3_FACTORY",
  sigConst: "V2_F3_SIG_DEPLOYER",
  registryConst: "V2_F3_AGENT_REGISTRY",
  dir: "testnet-f3/",
  target: "testnets-f3.ts (test copy)",
};

const FACTORY = "0xe24Db82405EB5655BE9762324cCF276ac283444D";
const ESCROW = "0x1BfAC7E6fBbB48a707325D011A43E334b19778d4";
const SIG = "0x65eDF27C6e9f960BB588298a6d6e3eDFd8E06486";
const REGISTRY = "0xdee8F5E9E5502cE366F4c0c4E028aB1405bc091F";

/** testnets.ts as chains.ts is before launch: F3 names, constants null, no escrow, no first blocks, no registry. */
function emptyF3Source(): string {
  let s = TESTNETS.replace(
    /export const V2_TESTNET_FACTORY: Address = "0x[0-9a-fA-F]{40}";/,
    "export const V2_F3_FACTORY: Address | null = null;\nexport const V2_F3_SIG_DEPLOYER: Address | null = null;",
  );
  s = s.replaceAll("factory: V2_TESTNET_FACTORY,", "factory: V2_F3_FACTORY!,");
  for (const n of ["sepolia", "arbitrumSepolia", "baseSepolia"]) s = s.replace(`\n  ${n}: {\n`, `\n  ${n}F3: {\n`);
  s = s.replace(/(\n\s+escrowV2: )[^,\n]+,[^\n]*/g, "$1null,");
  s = s.replace(/(\n\s+factoryStartBlock: )[^,\n]+,[^\n]*/g, "$1null,");
  s = s.replace("export const V2_TESTNET_AGENT_REGISTRY", "export const V2_F3_AGENT_REGISTRY");
  s = s.replace(/(V2_F3_AGENT_REGISTRY[\s\S]*?\n\s+address: )[^,\n]+,[^\n]*/, "$1null,");
  s = s.replace(/(V2_F3_AGENT_REGISTRY[\s\S]*?\n\s+startBlock: )[^,\n]+,[^\n]*/, "$1null,");
  return s;
}

async function load(source: string): Promise<any> {
  const file = join(mkdtempSync(join(tmpdir(), "zenland-f3-")), "testnets-f3.ts");
  writeFileSync(file, source);
  return import(file);
}

describe("fill-deployments on the F3 stack (runbook L8 rehearsed)", () => {
  const records = () => readRecords(DIR, F3_SET);

  it("the empty copy has nothing filled in", async () => {
    const before = await load(emptyF3Source());
    expect(before.V2_F3_FACTORY).toBeNull();
    expect(before.V2_F3_SIG_DEPLOYER).toBeNull();
    expect(before.V2_F3_AGENT_REGISTRY.address).toBeNull();
    for (const c of Object.values(before.V2_TESTNET_CHAINS) as any[]) expect(c.escrowV2).toBeNull();
  });

  it("fills the factory and the 6492 helper once, escrow v2 and each proxy's block (Sepolia too), the registry on Sepolia", async () => {
    const out = await load(fillChains(emptyF3Source(), records(), F3_SET, CHAINS));
    expect(out.V2_F3_FACTORY).toBe(FACTORY);
    expect(out.V2_F3_SIG_DEPLOYER).toBe(SIG);
    const c = out.V2_TESTNET_CHAINS;
    for (const n of F3_SET.names) {
      expect(c[n].factory).toBe(FACTORY);
      expect(c[n].escrowV2).toBe(ESCROW);
    }
    expect(c.sepoliaF3.factoryStartBlock).toBe(12387081n);
    expect(c.arbitrumSepoliaF3.factoryStartBlock).toBe(339807120n);
    expect(c.baseSepoliaF3.factoryStartBlock).toBe(74937759n);
    expect(out.V2_F3_AGENT_REGISTRY).toEqual({ chainId: 11155111, address: REGISTRY, startBlock: 12387077n });
  });

  it("filling again changes nothing; a second stack with another factory is refused", () => {
    const once = fillChains(emptyF3Source(), records(), F3_SET, CHAINS);
    expect(fillChains(once, records(), F3_SET, CHAINS)).toBe(once);
    const r = records();
    const other = "0x0000000000000000000000000000000000000F30";
    expect(() => fillChains(once, { ...r, baseSepoliaF3: { ...r.baseSepoliaF3!, factory: other } }, F3_SET, CHAINS)).toThrow(FillRefused);
  });

  it("refuses records that disagree with the SDK: a token it doesn't list (A-26), another accept time, another helper", () => {
    const r = records();
    const src = emptyF3Source();
    const token = { ...r.arbitrumSepoliaF3!, tokens: [{ symbol: "USDT", address: "0x0000000000000000000000000000000000000001", decimals: 6 }] };
    expect(() => fillChains(src, { ...r, arbitrumSepoliaF3: token }, F3_SET, CHAINS)).toThrow(/A-26/);
    expect(() => fillChains(src, { ...r, sepoliaF3: { ...r.sepoliaF3!, sellerAcceptTime: "604800" } }, F3_SET, CHAINS)).toThrow(/sellerAcceptTime/);
    expect(() => fillChains(src, { ...r, baseSepoliaF3: { ...r.baseSepoliaF3!, sigDeployer: "0x0000000000000000000000000000000000006492" } }, F3_SET, CHAINS)).toThrow(/helper/);
    const { agentRegistryV2StartBlock: _, ...noBlock } = r.sepoliaF3!;
    expect(() => fillChains(src, { ...r, sepoliaF3: noBlock }, F3_SET, CHAINS)).toThrow(/agentRegistryV2StartBlock/);
  });
});
