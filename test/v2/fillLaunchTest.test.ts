/**
 * scripts/fill-deployments.ts on the records of a real test launch (test/fixtures/deployments/testnet-launch-test): the
 * mainnet deployment steps run on Sepolia, Arbitrum Sepolia and Base Sepolia from a new deploy key. Every chain got a
 * new factory proxy (Sepolia too, as Ethereum did at launch) and the ERC-6492 helper a new address. So `fillChains`
 * runs with mainnet's rules (no "upgraded" chain, the helper constant filled once) on a copy of testnets.ts whose
 * constants start empty, as chains.ts's did before launch. Nothing in src/ uses this test launch.
 */
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FillRefused, fillChains, readRecords, type ChainSet } from "../../scripts/fill-deployments";

const CHAINS = readFileSync(new URL("../../src/v2/chains.ts", import.meta.url), "utf8");
const TESTNETS = readFileSync(new URL("../../src/v2/testnets.ts", import.meta.url), "utf8");
const DIR = new URL("../fixtures/deployments", import.meta.url).pathname;

const LAUNCH_TEST_SET: ChainSet = {
  names: ["sepoliaLaunchTest", "arbitrumSepoliaLaunchTest", "baseSepoliaLaunchTest"],
  registryChain: "sepoliaLaunchTest",
  upgraded: null, // a new proxy on the Ethereum-side chain too
  factoryConst: "V2_LAUNCH_TEST_FACTORY",
  sigConst: "V2_LAUNCH_TEST_SIG_DEPLOYER",
  registryConst: "V2_LAUNCH_TEST_AGENT_REGISTRY",
  dir: "testnet-launch-test/",
  target: "testnets-launch-test.ts (test copy)",
};

const FACTORY = "0xe24Db82405EB5655BE9762324cCF276ac283444D";
const ESCROW = "0x1BfAC7E6fBbB48a707325D011A43E334b19778d4";
const SIG = "0x65eDF27C6e9f960BB588298a6d6e3eDFd8E06486";
const REGISTRY = "0xdee8F5E9E5502cE366F4c0c4E028aB1405bc091F";

/** testnets.ts as chains.ts was before launch: the test launch's names, constants null, no escrow, no first blocks, no registry. */
function emptyLaunchTestSource(): string {
  let s = TESTNETS.replace(
    /export const V2_TESTNET_FACTORY: Address = "0x[0-9a-fA-F]{40}";/,
    "export const V2_LAUNCH_TEST_FACTORY: Address | null = null;\nexport const V2_LAUNCH_TEST_SIG_DEPLOYER: Address | null = null;",
  );
  s = s.replaceAll("factory: V2_TESTNET_FACTORY,", "factory: V2_LAUNCH_TEST_FACTORY!,");
  for (const n of ["sepolia", "arbitrumSepolia", "baseSepolia"]) s = s.replace(`\n  ${n}: {\n`, `\n  ${n}LaunchTest: {\n`);
  s = s.replace(/(\n\s+escrowV2: )[^,\n]+,[^\n]*/g, "$1null,");
  s = s.replace(/(\n\s+factoryStartBlock: )[^,\n]+,[^\n]*/g, "$1null,");
  s = s.replace("export const V2_TESTNET_AGENT_REGISTRY", "export const V2_LAUNCH_TEST_AGENT_REGISTRY");
  s = s.replace(/(V2_LAUNCH_TEST_AGENT_REGISTRY[\s\S]*?\n\s+address: )[^,\n]+,[^\n]*/, "$1null,");
  s = s.replace(/(V2_LAUNCH_TEST_AGENT_REGISTRY[\s\S]*?\n\s+startBlock: )[^,\n]+,[^\n]*/, "$1null,");
  return s;
}

async function load(source: string): Promise<any> {
  const file = join(mkdtempSync(join(tmpdir(), "zenland-launch-test-")), "testnets-launch-test.ts");
  writeFileSync(file, source);
  return import(file);
}

describe("fill-deployments on the records of a test launch", () => {
  const records = () => readRecords(DIR, LAUNCH_TEST_SET);

  it("the empty copy has nothing filled in", async () => {
    const before = await load(emptyLaunchTestSource());
    expect(before.V2_LAUNCH_TEST_FACTORY).toBeNull();
    expect(before.V2_LAUNCH_TEST_SIG_DEPLOYER).toBeNull();
    expect(before.V2_LAUNCH_TEST_AGENT_REGISTRY.address).toBeNull();
    for (const c of Object.values(before.V2_TESTNET_CHAINS) as any[]) expect(c.escrowV2).toBeNull();
  });

  it("fills the factory and the 6492 helper once, escrow v2 and each proxy's block (Sepolia too), the registry on Sepolia", async () => {
    const out = await load(fillChains(emptyLaunchTestSource(), records(), LAUNCH_TEST_SET, CHAINS));
    expect(out.V2_LAUNCH_TEST_FACTORY).toBe(FACTORY);
    expect(out.V2_LAUNCH_TEST_SIG_DEPLOYER).toBe(SIG);
    const c = out.V2_TESTNET_CHAINS;
    for (const n of LAUNCH_TEST_SET.names) {
      expect(c[n].factory).toBe(FACTORY);
      expect(c[n].escrowV2).toBe(ESCROW);
    }
    expect(c.sepoliaLaunchTest.factoryStartBlock).toBe(12387081n);
    expect(c.arbitrumSepoliaLaunchTest.factoryStartBlock).toBe(339807120n);
    expect(c.baseSepoliaLaunchTest.factoryStartBlock).toBe(74937759n);
    expect(out.V2_LAUNCH_TEST_AGENT_REGISTRY).toEqual({ chainId: 11155111, address: REGISTRY, startBlock: 12387077n });
  });

  it("filling again changes nothing; a second stack with another factory is refused", () => {
    const once = fillChains(emptyLaunchTestSource(), records(), LAUNCH_TEST_SET, CHAINS);
    expect(fillChains(once, records(), LAUNCH_TEST_SET, CHAINS)).toBe(once);
    const r = records();
    const other = "0x0000000000000000000000000000000000000F30";
    expect(() => fillChains(once, { ...r, baseSepoliaLaunchTest: { ...r.baseSepoliaLaunchTest!, factory: other } }, LAUNCH_TEST_SET, CHAINS)).toThrow(FillRefused);
  });

  it("refuses records that disagree with the SDK: a token it doesn't list, another accept time, another helper", () => {
    const r = records();
    const src = emptyLaunchTestSource();
    const token = { ...r.arbitrumSepoliaLaunchTest!, tokens: [{ symbol: "USDT", address: "0x0000000000000000000000000000000000000001", decimals: 6 }] };
    expect(() => fillChains(src, { ...r, arbitrumSepoliaLaunchTest: token }, LAUNCH_TEST_SET, CHAINS)).toThrow(/FeeManager tokens/);
    expect(() => fillChains(src, { ...r, sepoliaLaunchTest: { ...r.sepoliaLaunchTest!, sellerAcceptTime: "604800" } }, LAUNCH_TEST_SET, CHAINS)).toThrow(/sellerAcceptTime/);
    expect(() => fillChains(src, { ...r, baseSepoliaLaunchTest: { ...r.baseSepoliaLaunchTest!, sigDeployer: "0x0000000000000000000000000000000000006492" } }, LAUNCH_TEST_SET, CHAINS)).toThrow(/helper/);
    const { agentRegistryV2StartBlock: _, ...noBlock } = r.sepoliaLaunchTest!;
    expect(() => fillChains(src, { ...r, sepoliaLaunchTest: noBlock }, LAUNCH_TEST_SET, CHAINS)).toThrow(/agentRegistryV2StartBlock/);
  });
});
