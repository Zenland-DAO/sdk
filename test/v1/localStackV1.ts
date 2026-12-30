/**
 * Zenland v1 as it runs on Ethereum today, on a local anvil chain: FeeManager, the v1 AgentRegistry, EscrowFactory
 * behind an ERC1967 proxy (`initialize(registry, feeManager, owner)`, escrow v1 registered as version 1 and default),
 * and Multicall3 at its canonical address (the sync engine reads v1 escrows' immutables through it).
 *
 * `upgradeToV2` then does what the testnet stacks' v1 copies get (spec D23; Z19 never upgrades the live Ethereum
 * factory): `upgradeToAndCall(factoryV2Impl, 0x)` on the same proxy (v1 slots kept), then
 * `registerImplementation(2, escrowV2)`. v1 escrows keep their implementation; the v1 path is gone after it.
 */
import { encodeFunctionData, type Address } from "viem";
import {
  createTestKit,
  deployTokensAndFees,
  escrowFactoryV2Abi,
  installMulticall3,
  type TestKit,
} from "../v2/localStack";

export interface V1Stack extends TestKit {
  usdc: Address;
  daoToken: Address;
  feeManager: Address;
  /** v1 AgentRegistry (stays the registry of v1 escrows after the upgrade) */
  registryV1: Address;
  escrowV1: Address;
  /** The proxy: v1 factory, and after `upgradeToV2` the v2 factory at the same address */
  factory: Address;
}

export interface V2Upgrade {
  escrowV2: Address;
  sigDeployer: Address;
  factoryV2Impl: Address;
}

export async function deployV1Stack(rpcUrl: string): Promise<V1Stack> {
  const kit = createTestKit(rpcUrl);
  const { deploy, send, abi, accounts } = kit;
  await installMulticall3(kit);
  const { usdc, daoToken, feeManager } = await deployTokensAndFees(kit);
  const registryV1 = await deploy("AgentRegistry", [accounts.dao.address, daoToken, feeManager]);
  const escrowV1 = await deploy("EscrowImplementation");
  const factoryImpl = await deploy("EscrowFactory");
  const init = encodeFunctionData({
    abi: abi("EscrowFactory"),
    functionName: "initialize",
    args: [registryV1, feeManager, accounts.dao.address],
  });
  const factory = await deploy("ERC1967Proxy", [factoryImpl, init]);
  await send("dao", factory, abi("EscrowFactory"), "registerImplementation", [1n, escrowV1]);
  await send("dao", factory, abi("EscrowFactory"), "setDefaultVersion", [1n]);
  await send("dao", registryV1, abi("AgentRegistry"), "setEscrowFactory", [factory]);
  return { ...kit, usdc, daoToken, feeManager, registryV1, escrowV1, factory };
}

/** The upgrade of a v1-storage proxy to the fresh-only factory, as the factory's owner (D23, deploy/v2 "upgrade"). */
export async function upgradeToV2(s: V1Stack): Promise<V2Upgrade> {
  const sigDeployer = await s.deploy("Erc6492Deployer");
  const escrowV2 = await s.deploy("EscrowImplementationV2");
  const factoryV2Impl = await s.deploy("EscrowFactoryV2", [sigDeployer]);
  await s.send("dao", s.factory, s.abi("EscrowFactory"), "upgradeToAndCall", [factoryV2Impl, "0x"]);
  await s.send("dao", s.factory, escrowFactoryV2Abi, "registerImplementation", [2n, escrowV2]);
  return { escrowV2, sigDeployer, factoryV2Impl };
}
