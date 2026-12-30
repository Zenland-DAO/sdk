/**
 * Launch fill-in (run at launch, and again when Polygon is deployed): copies the mainnet v2 deployments into `src/v2/chains.ts`.
 *
 *   node scripts/fill-deployments.ts ../core/deploy/deployments          # writes src/v2/chains.ts
 *   node scripts/fill-deployments.ts ../core/deploy/deployments --check   # prints what it would change, writes nothing
 *   node scripts/fill-deployments.ts ../core/deploy/deployments --testnet # the testnet launch (v2-plan T2c): reads
 *        testnet-launch-3/{sepolia,arbitrumSepolia,baseSepolia}-v2.json, writes src/v2/testnets.ts; Sepolia plays Ethereum
 *
 * Reads `mainnet-v2/<chain>-v2.json` for ethereum, arbitrum, base, polygon (format: core `deploy/v2/send.ts` `deploymentRecord`;
 * a chain without a file is left as it is, so Polygon can follow a week later). Writes:
 * - mainnet only, once: `V2_FACTORY` and `V2_SIG_DEPLOYER` while they are null (Z19: both follow from the launch key);
 * - per chain: `escrowV2` (one address on every chain) and `factoryStartBlock` = the proxy's block, Ethereum included
 *   (Z19: a fresh proxy; v1's deals stay on `V1_FACTORY`). Only the testnet's Sepolia, an upgraded v1 copy, keeps its
 *   v1 block (`upgraded`);
 * - `V2_AGENT_REGISTRY.address` and `.startBlock` from Ethereum's file.
 *
 * Refuses (writes nothing) when a file disagrees with what the SDK already says, because a wrong value here makes
 * zen.land read the wrong contract or miss deals:
 * - the files' factories differ, or differ from a `V2_FACTORY` already filled in, or name the v1 factory
 *   (`V1_FACTORY`: Z19 never upgrades it); chain id ≠ the chain's; escrow v2 differs between chains,
 * - the ERC-6492 helpers differ between the files, or (testnets, or mainnet once filled) the helper isn't the
 *   known one / in `SIG_DEPLOYERS`,
 * - the tokens (address + decimals) or `sellerAcceptTime` differ from `V2_CHAINS` (audit A-26: a token listed on a
 *   FeeManager must be in the SDK first, else an open deal in it makes that agent's deals unreadable),
 * - a new chain's file has no `factoryStartBlock`, or Ethereum's has no registry or registry block.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getAddress } from "viem";
import { fileURLToPath } from "node:url";

export const CHAIN_NAMES = ["ethereum", "arbitrum", "base", "polygon"] as const;
export type ChainName = string;

/** Which file the script fills: mainnet's chains.ts, or the testnet launch's testnets.ts (same shape, other names). */
export interface ChainSet {
  names: readonly string[];
  /** The chain that carries the agent registry. */
  registryChain: string;
  /** The chain whose v2 factory is an upgraded v1 proxy (keeps its v1 first block); null = every chain is fresh (Z19). */
  upgraded: string | null;
  factoryConst: string;
  /** The ERC-6492 helper's constant, filled like the factory (mainnet); null = the helper must be in SIG_DEPLOYERS. */
  sigConst: string | null;
  registryConst: string;
  /** Under core's deploy/deployments/. */
  dir: string;
  target: string;
}
export const MAINNET_SET: ChainSet = {
  names: CHAIN_NAMES,
  registryChain: "ethereum",
  upgraded: null,
  factoryConst: "V2_FACTORY",
  sigConst: "V2_SIG_DEPLOYER",
  registryConst: "V2_AGENT_REGISTRY",
  dir: "mainnet-v2/",
  target: "chains.ts",
};
export const TESTNET_SET: ChainSet = {
  names: ["sepolia", "arbitrumSepolia", "baseSepolia"],
  registryChain: "sepolia",
  upgraded: "sepolia",
  factoryConst: "V2_TESTNET_FACTORY",
  sigConst: null,
  registryConst: "V2_TESTNET_AGENT_REGISTRY",
  dir: "testnet-launch-3/", // the third testnet launch (v2-plan T2c, Z18: fast test DAO 3); earlier ones stay in testnet-launch{,-2}/
  target: "testnets.ts",
};

/** The fields of core's deployment record this script reads. */
export interface DeploymentRecord {
  chain: string;
  chainId: number;
  factory: string;
  escrowV2: string;
  sigDeployer: string;
  agentRegistryV2?: string;
  tokens: { symbol: string; address: string; decimals: number }[];
  sellerAcceptTime: string;
  factoryStartBlock?: string;
  agentRegistryV2StartBlock?: string;
}

export class FillRefused extends Error {}

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const BLOCK = /^[1-9][0-9]*$/;

/** The `<name>: { … }` block of `V2_CHAINS` in chains.ts, as [start, end) offsets. */
function chainBlock(source: string, name: ChainName): [number, number] {
  const start = source.indexOf(`\n  ${name}: {\n`);
  if (start < 0) throw new FillRefused(`chains.ts: no "${name}" entry in V2_CHAINS`);
  const end = source.indexOf("\n  },\n", start);
  if (end < 0) throw new FillRefused(`chains.ts: "${name}" entry has no end`);
  return [start, end];
}

/** A string or bigint/null literal of `key` inside `block` (first match). */
function readField(block: string, key: string): string {
  const m = block.match(new RegExp(`\\n\\s+${key}: ([^,\\n]+),`));
  if (!m) throw new FillRefused(`chains.ts: field "${key}" not found`);
  return m[1].trim();
}

function setField(block: string, key: string, literal: string, note: string): string {
  const re = new RegExp(`(\\n\\s+${key}: )[^,\\n]+,[^\\n]*`);
  if (!re.test(block)) throw new FillRefused(`chains.ts: field "${key}" not found`);
  return block.replace(re, `$1${literal}, // ${note}`);
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/**
 * A launch constant `export const NAME: Address[ | null] = "0x…" | null;` in `source`: its value (null = not filled
 * in yet) and a function that writes an address into it. Refuses if the declaration isn't there.
 */
function launchConst(source: string, name: string, file: string) {
  const re = new RegExp(`(export const ${name}: Address(?: \\| null)? = )("0x[0-9a-fA-F]{40}"|null);[^\\n]*`);
  const m = source.match(re);
  if (!m) throw new FillRefused(`${file}: ${name} not found`);
  return {
    value: m[2] === "null" ? null : m[2].slice(1, -1),
    write: (src: string, address: string, note: string) => src.replace(re, `$1"${address}"; // ${note}`),
  };
}

/**
 * Every check above against the current chains.ts (or testnets.ts), then the new source. Pure: the test runs it on
 * samples. `sigSource` is chains.ts, where SIG_DEPLOYERS lives (default: `source` itself).
 */
export function fillChains(source: string, records: Partial<Record<ChainName, DeploymentRecord>>, set: ChainSet = MAINNET_SET, sigSource: string = source): string {
  const sigDeployers = [...(sigSource.match(/SIG_DEPLOYERS[^=]*= \[([\s\S]*?)\];/)?.[1] ?? "").matchAll(/"(0x[0-9a-fA-F]{40})"/g)].map((m) => m[1]);
  const v1Factory = sigSource.match(/export const V1_FACTORY[\s\S]*?address: "(0x[0-9a-fA-F]{40})"/)?.[1];
  if (!v1Factory) throw new FillRefused("chains.ts: V1_FACTORY not found");

  const present = set.names.filter((n) => records[n]);
  if (present.length === 0) throw new FillRefused("no deployment files found");
  const first = records[present[0]]!;
  const escrowV2 = first.escrowV2;
  const firstFile = `core deploy/deployments/${set.dir}${present[0]}-v2.json`;

  // One factory proxy and one 6492 helper on every chain: the constants, filled in once (mainnet) or checked.
  let out = source;
  const factoryConst = launchConst(out, set.factoryConst, set.target);
  const factory = factoryConst.value ?? first.factory;
  if (!ADDRESS.test(factory)) throw new FillRefused(`${present[0]}: factory ${factory} is not an address`);
  if (same(factory, v1Factory)) throw new FillRefused(`${present[0]}: factory ${factory} is V1_FACTORY (Z19: v2 is a new proxy, the v1 one is never upgraded)`);
  if (factoryConst.value === null) out = factoryConst.write(out, getAddress(factory), `the launch key's proxy, ${firstFile}`);
  if (set.sigConst) {
    const sigConst = launchConst(out, set.sigConst, set.target);
    const sig = sigConst.value ?? first.sigDeployer;
    if (!ADDRESS.test(sig)) throw new FillRefused(`${present[0]}: ERC-6492 helper ${sig} is not an address`);
    if (sigConst.value === null) out = sigConst.write(out, getAddress(sig), `CreateX from the launch key, ${firstFile}`);
    sigDeployers.push(sig);
  }

  for (const name of present) {
    const r = records[name]!;
    const [start, end] = chainBlock(out, name);
    let block = out.slice(start, end);
    const file = `core deploy/deployments/${set.dir}${name}-v2.json`;

    if (r.chain !== name) throw new FillRefused(`${name}: file says chain "${r.chain}"`);
    if (String(r.chainId) !== readField(block, "chainId")) throw new FillRefused(`${name}: chainId ${r.chainId} ≠ chains.ts ${readField(block, "chainId")}`);
    if (!ADDRESS.test(r.factory) || !same(r.factory, factory)) throw new FillRefused(`${name}: factory ${r.factory} ≠ ${set.factoryConst} ${factory} (one address on every chain)`);
    if (!ADDRESS.test(r.escrowV2) || !same(r.escrowV2, escrowV2)) throw new FillRefused(`${name}: escrow v2 ${r.escrowV2} differs from ${present[0]}'s ${escrowV2} (one address on every chain)`);
    if (set.sigConst && !same(r.sigDeployer, sigDeployers.at(-1)!)) throw new FillRefused(`${name}: ERC-6492 helper ${r.sigDeployer} ≠ ${set.sigConst} ${sigDeployers.at(-1)} (one address on every chain)`);
    if (!sigDeployers.some((d) => same(d, r.sigDeployer))) throw new FillRefused(`${name}: ERC-6492 helper ${r.sigDeployer} is not in SIG_DEPLOYERS`);

    const sdkTokens = [...block.matchAll(/address: "(0x[0-9a-fA-F]{40})", decimals: (\d+)/g)].map((m) => `${m[1].toLowerCase()}:${m[2]}`).sort();
    const fileTokens = r.tokens.map((t) => `${t.address.toLowerCase()}:${t.decimals}`).sort();
    if (sdkTokens.join() !== fileTokens.join()) {
      throw new FillRefused(`${name}: FeeManager tokens ${fileTokens.join(", ")} ≠ V2_CHAINS tokens ${sdkTokens.join(", ")} (audit A-26: the SDK lists them first)`);
    }
    const acceptLit = readField(block, "sellerAcceptTime"); // "3600n" or "7n * DAY"
    const accept = acceptLit.match(/^(\d+)n( \* DAY)?$/);
    if (!accept) throw new FillRefused(`chains.ts: ${name} sellerAcceptTime "${acceptLit}" not understood`);
    const acceptSdk = BigInt(accept[1]) * (accept[2] ? 86_400n : 1n);
    if (String(acceptSdk) !== r.sellerAcceptTime) throw new FillRefused(`${name}: sellerAcceptTime ${r.sellerAcceptTime} ≠ chains.ts ${acceptSdk}`);

    block = setField(block, "escrowV2", `"${r.escrowV2}"`, `${file}`);
    if (name !== set.upgraded) {
      if (!r.factoryStartBlock || !BLOCK.test(r.factoryStartBlock)) throw new FillRefused(`${name}: no factoryStartBlock in the file (is the proxy deployed?)`);
      block = setField(block, "factoryStartBlock", `${r.factoryStartBlock}n`, `the proxy's block, ${file}`);
    }
    out = out.slice(0, start) + block + out.slice(end);

    if (name === set.registryChain) {
      if (!r.agentRegistryV2 || !ADDRESS.test(r.agentRegistryV2)) throw new FillRefused(`${name}: no agentRegistryV2 in the file`);
      if (!r.agentRegistryV2StartBlock || !BLOCK.test(r.agentRegistryV2StartBlock)) throw new FillRefused(`${name}: no agentRegistryV2StartBlock in the file`);
      const rs = out.indexOf(`export const ${set.registryConst}`);
      const re = out.indexOf("\n};\n", rs);
      if (rs < 0 || re < 0) throw new FillRefused(`${set.target}: ${set.registryConst} not found`);
      let reg = out.slice(rs, re);
      reg = setField(reg, "address", `"${r.agentRegistryV2}"`, file);
      reg = setField(reg, "startBlock", `${r.agentRegistryV2StartBlock}n`, `the registry's block, ${file}`);
      out = out.slice(0, rs) + reg + out.slice(re);
    }
  }
  return out;
}

export function readRecords(dir: string, set: ChainSet = MAINNET_SET): Partial<Record<ChainName, DeploymentRecord>> {
  const records: Partial<Record<ChainName, DeploymentRecord>> = {};
  for (const name of set.names) {
    const file = join(dir, set.dir, `${name}-v2.json`);
    if (existsSync(file)) records[name] = JSON.parse(readFileSync(file, "utf8")) as DeploymentRecord;
  }
  return records;
}

function main() {
  const args = process.argv.slice(2);
  const check = args.includes("--check");
  const set = args.includes("--testnet") ? TESTNET_SET : MAINNET_SET;
  const dir = args.find((a) => !a.startsWith("--"));
  if (!dir) throw new FillRefused("usage: node scripts/fill-deployments.ts <core/deploy/deployments> [--testnet] [--check]");
  const v2 = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "v2");
  const target = join(v2, set.target);
  const records = readRecords(dir, set);
  const before = readFileSync(target, "utf8");
  const after = fillChains(before, records, set, readFileSync(join(v2, "chains.ts"), "utf8"));
  console.log(`files: ${set.names.filter((n) => records[n]).join(", ") || "none"}`);
  const changed = after.split("\n").filter((line, i) => line !== before.split("\n")[i]);
  console.log(changed.length ? changed.join("\n") : "nothing to change");
  if (!check && after !== before) {
    writeFileSync(target, after);
    console.log(`written: src/v2/${set.target} (now: npm test, npm run build, CHANGELOG, version)`);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    main();
  } catch (e) {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  }
}
