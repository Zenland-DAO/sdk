/**
 * Launch fill-in (scripts/fill-deployments.ts): core's deployment records → src/v2/chains.ts. The fixtures in
 * test/fixtures/deployments/mainnet-v2 are core's `deploymentRecord` shape with made-up blocks, deployer, owner and 6492 helper,
 * the factory at the made-up deployer's nonce 10 (Z19: a fresh proxy on Ethereum too); Polygon has no file (it follows
 * a week later), so it must stay as it is.
 */
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FillRefused, TESTNET_SET, fillChains, readRecords, type DeploymentRecord } from "../../scripts/fill-deployments";
import type * as Chains from "../../src/v2/chains";
import { V1_FACTORY, V2_AGENT_REGISTRY, V2_CHAINS, V2_FACTORY, V2_SIG_DEPLOYER, isSigDeployer } from "../../src/v2/chains";
import { ZENLAND_DEPLOYMENTS, buildDeployments } from "../../src/rpc/deployments";
import { V2_TESTNET_AGENT_REGISTRY, V2_TESTNET_CHAINS, V2_TESTNET_FACTORY } from "../../src/v2/testnets";

/** chains.ts as it is: filled in with the real launch (2026-12-30). */
const LIVE = readFileSync(new URL("../../src/v2/chains.ts", import.meta.url), "utf8");
/** chains.ts as it was before the launch: every filled value back to null, so the fill can be run on it. */
const SOURCE = LIVE.replace(/(export const (?:V2_FACTORY|V2_SIG_DEPLOYER): Address \| null = )[^;]+;[^\n]*/g, "$1null;")
  .replace(/(\n\s+(?:escrowV2|factoryStartBlock): )(?:"0x|\d)[^,\n]*,[^\n]*/g, "$1null,")
  .replace(/(V2_AGENT_REGISTRY[\s\S]*?\n\s+address: )[^,\n]+,[^\n]*(\n\s+startBlock: )[^,\n]+,[^\n]*/, "$1null,$2null,");
const DIR = new URL("../fixtures/deployments", import.meta.url).pathname;
const records = () => readRecords(DIR);

/** Imports a generated chains.ts (its only import is a type, erased). */
async function load(source: string): Promise<typeof Chains> {
  const file = join(mkdtempSync(join(tmpdir(), "zenland-chains-")), "chains.ts");
  writeFileSync(file, source);
  return import(file);
}

const FRESH_FACTORY = "0x207b5d2C9E04D54BF027d1998b2efBB4Aa8ed18b";
const FRESH_SIG = "0x6492000000000000000000000000000000006492";

describe("fill-deployments", () => {
  it("live since 2026-12-30: the real addresses on Ethereum, Arbitrum and Base; Polygon isn't deployed", () => {
    expect(V2_FACTORY).toBe("0xF6b204a9C178e1B1f4F8CA474c4942b657AEFc3F");
    expect(V2_SIG_DEPLOYER).toBe("0x888866b5877353898EBdbb1b29F2260Fa2D3101f");
    expect(V2_AGENT_REGISTRY).toEqual({ chainId: 1, address: "0xF771dea07993d55AEAcD9bB9889a1F6C680F6b70", startBlock: 26741936n });
    const live = { ethereum: 26741941n, arbitrum: 537997982n, base: 77146162n } as const;
    for (const [name, block] of Object.entries(live)) {
      const c = V2_CHAINS[name as keyof typeof live];
      expect(c.factoryStartBlock).toBe(block);
      expect(c.escrowV2).toBe("0xC7FaD69aD3902d987144aE32922C5d78708D07a9");
    }
    expect(V2_CHAINS.polygon.factoryStartBlock).toBeNull();
    expect(V2_CHAINS.polygon.escrowV2).toBeNull();
    expect(ZENLAND_DEPLOYMENTS[1]).toMatchObject({ escrowFactory: V2_FACTORY!.toLowerCase(), escrowFactoryV1: V1_FACTORY.address.toLowerCase(), startBlock: V1_FACTORY.startBlock });
    expect(ZENLAND_DEPLOYMENTS[137]).toBeUndefined();
  });

  it("fills the factory and 6492 helper once, escrow v2, every chain's proxy block (Ethereum too, Z19) and the registry; leaves Polygon", async () => {
    const out = await load(fillChains(SOURCE, records()));
    const escrow = "0x8433E303C566cB15EAf015a575b8d48278E93beb";
    expect(out.V2_FACTORY).toBe(FRESH_FACTORY);
    expect(out.V2_SIG_DEPLOYER).toBe(FRESH_SIG);
    expect(out.isSigDeployer(FRESH_SIG)).toBe(true);
    for (const c of Object.values(out.V2_CHAINS)) expect(c.factory).toBe(FRESH_FACTORY);
    expect(out.V1_FACTORY).toEqual(V1_FACTORY);
    expect(out.V2_CHAINS.ethereum.escrowV2).toBe(escrow);
    expect(out.V2_CHAINS.ethereum.factoryStartBlock).toBe(24700123n);
    expect(out.V2_CHAINS.arbitrum.escrowV2).toBe(escrow);
    expect(out.V2_CHAINS.arbitrum.factoryStartBlock).toBe(540000001n);
    expect(out.V2_CHAINS.base.factoryStartBlock).toBe(72000002n);
    expect(out.V2_CHAINS.polygon.escrowV2).toBeNull();
    expect(out.V2_CHAINS.polygon.factoryStartBlock).toBeNull();
    expect(out.V2_AGENT_REGISTRY).toEqual({ chainId: 1, address: "0x2aeefAc855AF2eb032E4484e2fDBb9C581B14f4C", startBlock: 24700117n });
    // Everything else is untouched.
    expect(out.V2_CHAINS.arbitrum.tokens).toEqual((await load(SOURCE)).V2_CHAINS.arbitrum.tokens);
  });

  it("after the fill, Ethereum's sync follows the fresh factory and still replays the v1 one from its block", async () => {
    const out = await load(fillChains(SOURCE, records()));
    const table = buildDeployments(out.V2_CHAINS);
    expect(table[1]).toEqual({
      escrowFactory: FRESH_FACTORY.toLowerCase(),
      escrowFactoryV1: V1_FACTORY.address.toLowerCase(),
      agentRegistry: "0x3406c744958b182d6edd2615ff9e53f0fbc60802",
      startBlock: V1_FACTORY.startBlock,
    });
    expect(table[42161]).toEqual({ escrowFactory: FRESH_FACTORY.toLowerCase(), agentRegistry: null, startBlock: 540000001n });
    expect(table[137]).toBeUndefined();
  });

  it("once filled, a later file with another factory or 6492 helper is refused", () => {
    const once = fillChains(SOURCE, records());
    const r = records();
    expect(() => fillChains(once, { base: { ...r.base!, factory: "0x" + "12".repeat(20) } })).toThrow(/one address on every chain/);
    expect(() => fillChains(once, { base: { ...r.base!, sigDeployer: "0x" + "56".repeat(20) } })).toThrow(/V2_SIG_DEPLOYER/);
  });

  it("is idempotent, and Polygon's file a week later only adds Polygon", async () => {
    const once = fillChains(SOURCE, records());
    expect(fillChains(once, records())).toBe(once);
    const polygon: DeploymentRecord = {
      ...records().arbitrum!,
      chain: "polygon",
      chainId: 137,
      factoryStartBlock: "99500000",
      tokens: [
        { symbol: "USDC", address: "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359", decimals: 6 },
        { symbol: "USDT0", address: "0xc2132D05D31c914a87C6611C10748AEb04B58e8F", decimals: 6 },
      ],
    };
    const later = fillChains(once, { ...records(), polygon });
    const diff = later.split("\n").filter((l, i) => l !== once.split("\n")[i]);
    expect(diff).toHaveLength(2);
    expect((await load(later)).V2_CHAINS.polygon.factoryStartBlock).toBe(99500000n);
  });

  it("refuses files that disagree with the SDK, writing nothing", () => {
    const r = records();
    const bad: [string, Partial<Record<string, DeploymentRecord>>, RegExp][] = [
      ["factories differ", { ...r, arbitrum: { ...r.arbitrum!, factory: "0x" + "12".repeat(20) } }, /one address on every chain/],
      ["the v1 factory (Z19)", { ethereum: { ...r.ethereum!, factory: V1_FACTORY.address } }, /V1_FACTORY/],
      ["6492 helpers differ", { ...r, base: { ...r.base!, sigDeployer: "0x" + "56".repeat(20) } }, /V2_SIG_DEPLOYER/],
      ["no Ethereum proxy block", { ethereum: { ...r.ethereum!, factoryStartBlock: undefined } }, /factoryStartBlock/],
      ["escrow v2 differs", { ...r, base: { ...r.base!, escrowV2: "0x" + "34".repeat(20) } }, /one address on every chain/],
      ["token not in the SDK (A-26)", { base: { ...r.base!, tokens: [...r.base!.tokens, { symbol: "USDT", address: "0x" + "78".repeat(20), decimals: 6 }] } }, /A-26/],
      ["other decimals", { base: { ...r.base!, tokens: [{ ...r.base!.tokens[0], decimals: 18 }] } }, /A-26/],
      ["other accept time", { arbitrum: { ...r.arbitrum!, sellerAcceptTime: "3600" } }, /sellerAcceptTime/],
      ["chain id mix-up", { base: { ...r.base!, chainId: 42161 } }, /chainId/],
      ["no proxy block", { base: { ...r.base!, factoryStartBlock: undefined } }, /factoryStartBlock/],
      ["no registry", { ethereum: { ...r.ethereum!, agentRegistryV2: undefined } }, /agentRegistryV2/],
      ["no registry block", { ethereum: { ...r.ethereum!, agentRegistryV2StartBlock: undefined } }, /agentRegistryV2StartBlock/],
      ["nothing", {}, /no deployment files/],
    ];
    for (const [what, files, message] of bad) {
      expect(() => fillChains(SOURCE, files), what).toThrow(FillRefused);
      expect(() => fillChains(SOURCE, files), what).toThrow(message);
    }
  });
});

describe("fill-deployments --testnet (v2-plan T2c, test DAO 3)", () => {
  const TESTNETS = readFileSync(new URL("../../src/v2/testnets.ts", import.meta.url), "utf8");
  const testRecords = () => readRecords(DIR, TESTNET_SET);

  it("the testnet launch's records (core, 2026-12-18) are already in testnets.ts: filling changes nothing", () => {
    expect(Object.keys(testRecords())).toEqual(["sepolia", "arbitrumSepolia", "baseSepolia"]);
    expect(fillChains(TESTNETS, testRecords(), TESTNET_SET, SOURCE)).toBe(TESTNETS);
  });

  it("one factory and escrow v2 on the three testnets, the registry on Sepolia, the 6492 helper known as a non-party", () => {
    const f = V2_TESTNET_FACTORY;
    for (const c of Object.values(V2_TESTNET_CHAINS)) {
      expect(c.factory).toBe(f);
      expect(c.escrowV2).toBe("0xE9dB49695864b80D2e1Ebbf1D189F5b544bCC16f");
      expect(c.factoryStartBlock).not.toBeNull();
    }
    expect(V2_TESTNET_AGENT_REGISTRY.address).toBe("0x3C99aEC3641ba7640D4629f85e00194f6E042013");
    expect(isSigDeployer(testRecords().baseSepolia!.sigDeployer)).toBe(true);
  });

  it("refuses a testnet record whose token isn't in testnets.ts (A-26), and a factory that isn't V2_TESTNET_FACTORY", () => {
    const r = testRecords();
    const otherToken = { ...r.baseSepolia!, tokens: [{ symbol: "X", address: "0x" + "12".repeat(20), decimals: 6 }] };
    expect(() => fillChains(TESTNETS, { ...r, baseSepolia: otherToken }, TESTNET_SET, SOURCE)).toThrow(FillRefused);
    expect(() => fillChains(TESTNETS, { ...r, sepolia: { ...r.sepolia!, factory: "0xBA2C6322Fd59E2703A28D82Db572950297600129" } }, TESTNET_SET, SOURCE)).toThrow(/V2_TESTNET_FACTORY|factory/);
  });
});
