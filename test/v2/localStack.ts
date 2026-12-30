/**
 * The v2 contracts from core (test/fixtures/v2-contracts.json, written by scripts/gen-v2-abis.mjs) deployed on a
 * local anvil chain, as core's own tests deploy them: FeeManager with a 6-decimal USDC mock ($1 minimum, 1 % fee,
 * $0.50–$50), escrow v2, Erc6492Deployer, the factory behind an ERC1967 proxy with `initializeFresh`, and
 * AgentRegistryV2 with a mock DAO token.
 */
import {
  createPublicClient,
  createTestClient,
  createWalletClient,
  defineChain,
  encodeFunctionData,
  http,
  parseUnits,
  type Abi,
  type Address,
  type Hex,
  type PublicClient,
  type TestClient,
  type WalletClient,
} from "viem";
import { mnemonicToAccount, type HDAccount } from "viem/accounts";
import { foundry } from "viem/chains";
import fixture from "../fixtures/v2-contracts.json";
import { agentRegistryV2Abi, escrowFactoryV2Abi } from "../../src/v2/abis";
import { MULTICALL3_ADDRESS } from "../../src/v2/registry";

type ContractName = keyof typeof fixture.contracts;

/** Anvil's well-known public test mnemonic (its default accounts; never holds real funds). */
const TEST_MNEMONIC = "test test test test test test test test test test test junk";

export const ROLES = [
  "dao",
  "seller",
  "buyer",
  "agent",
  "treasury",
  "stranger",
  "walletOwner",
  "seller2",
  "agent2",
] as const;
export type Role = (typeof ROLES)[number];

/** Accounts, clients and deploy/send helpers on one local chain (shared by the v1 and v2 stacks). */
export interface TestKit {
  publicClient: PublicClient;
  testClient: TestClient;
  accounts: Record<Role, HDAccount>;
  wallet(role: Role): WalletClient;
  chainId: number;
  abi(name: ContractName): Abi;
  deploy(name: ContractName, args?: unknown[], role?: Role): Promise<Address>;
  /** Sends a contract call and waits for it; throws if it reverts. */
  send(role: Role, address: Address, abi: Abi, functionName: string, args?: unknown[]): Promise<Hex>;
}

export interface LocalStack extends TestKit {
  usdc: Address;
  daoToken: Address;
  feeManager: Address;
  escrowV2: Address;
  sigDeployer: Address;
  factory: Address;
  registry: Address;
  walletFactory: Address;
}

/** `chainId` must match the anvil's (startAnvil(chainId)); default 31337. */
export function createTestKit(rpcUrl: string, chainId: number = foundry.id): TestKit {
  const chain = defineChain({ ...foundry, id: chainId });
  const transport = http(rpcUrl);
  const publicClient = createPublicClient({ chain, transport });
  const testClient = createTestClient({ chain, transport, mode: "anvil" });
  const accounts = Object.fromEntries(
    ROLES.map((r, i) => [r, mnemonicToAccount(TEST_MNEMONIC, { addressIndex: i })]),
  ) as Record<Role, HDAccount>;
  const wallets = new Map<Role, WalletClient>();
  const wallet = (role: Role) => {
    if (!wallets.has(role)) wallets.set(role, createWalletClient({ chain, transport, account: accounts[role] }));
    return wallets.get(role)!;
  };
  const abi = (name: ContractName) => fixture.contracts[name].abi as Abi;

  async function deploy(name: ContractName, args: unknown[] = [], role: Role = "dao"): Promise<Address> {
    const w = wallet(role);
    const hash = await w.deployContract({
      abi: abi(name),
      bytecode: fixture.contracts[name].bytecode as Hex,
      args,
      account: w.account!,
      chain,
    });
    const receipt = await publicClient.waitForTransactionReceipt({ hash });
    if (!receipt.contractAddress) throw new Error(`${name}: no contract address`);
    return receipt.contractAddress;
  }

  async function send(role: Role, address: Address, contractAbi: Abi, functionName: string, args: unknown[] = []) {
    const w = wallet(role);
    const { request } = await publicClient.simulateContract({
      address,
      abi: contractAbi,
      functionName,
      args,
      account: w.account!,
    });
    const hash = await w.writeContract(request);
    const receipt = await publicClient.waitForTransactionReceipt({ hash });
    if (receipt.status !== "success") throw new Error(`${functionName} reverted`);
    return hash;
  }

  return { publicClient: publicClient as PublicClient, testClient, accounts, wallet, chainId, abi, deploy, send };
}

/** Multicall3's runtime code at its canonical address (deployed once elsewhere, then copied with anvil_setCode). */
export async function installMulticall3(kit: TestKit) {
  const hash = await kit.wallet("dao").deployContract({
    abi: [],
    bytecode: fixture.contracts.Multicall3.bytecode as Hex,
    account: kit.accounts.dao,
    chain: kit.publicClient.chain,
  });
  const { contractAddress } = await kit.publicClient.waitForTransactionReceipt({ hash });
  const code = await kit.publicClient.getCode({ address: contractAddress! });
  await kit.testClient.setCode({ address: MULTICALL3_ADDRESS, bytecode: code! });
}

/** USDC mock + FeeManager as core's tests set them up: $1 minimum, 1 % fee, $0.50–$50. */
export async function deployTokensAndFees(kit: TestKit) {
  const { deploy, send, abi, accounts } = kit;
  const usdc = await deploy("MockERC20", ["USD Coin", "USDC", 6]);
  const daoToken = await deploy("MockDAOToken", ["Zenland", "ZEN"]);
  const feeManager = await deploy("FeeManager", [accounts.dao.address, accounts.treasury.address]);
  await send("dao", feeManager, abi("FeeManager"), "addWhitelistedToken", [
    usdc,
    parseUnits("1", 6),
    100n,
    parseUnits("0.5", 6),
    parseUnits("50", 6),
  ]);
  return { usdc, daoToken, feeManager };
}

export async function deployLocalStack(rpcUrl: string, chainId?: number): Promise<LocalStack> {
  const kit = createTestKit(rpcUrl, chainId);
  const { deploy, accounts } = kit;
  const { usdc, daoToken, feeManager } = await deployTokensAndFees(kit);
  const sigDeployer = await deploy("Erc6492Deployer");
  const escrowV2 = await deploy("EscrowImplementationV2");
  const factoryImpl = await deploy("EscrowFactoryV2", [sigDeployer]);
  const init = encodeFunctionData({
    abi: escrowFactoryV2Abi,
    functionName: "initializeFresh",
    args: [feeManager, accounts.dao.address, escrowV2, 7n * 86_400n],
  });
  const factory = await deploy("ERC1967Proxy", [factoryImpl, init]);
  const registry = await deploy("AgentRegistryV2", [accounts.dao.address, daoToken, feeManager]);
  const walletFactory = await deploy("MockSmartWalletFactory");

  return { ...kit, usdc, daoToken, feeManager, escrowV2, sigDeployer, factory, registry, walletFactory };
}

export { agentRegistryV2Abi, escrowFactoryV2Abi };
