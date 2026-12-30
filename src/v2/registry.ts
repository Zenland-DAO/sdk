/**
 * Reads AgentRegistryV2 on Ethereum (spec §14.3). Every chain's deals use this one registry (Z11).
 */

import type { Address, Client } from "viem";
import { multicall, readContract } from "viem/actions";
import { agentRegistryV2Abi } from "./abis";
import type { RegistryAgentView } from "./mav";

export interface RegistryAgent extends RegistryAgentView {
  address: Address;
  isActive: boolean;
  isAvailable: boolean;
  frozen: boolean;
  stablecoinToken: Address;
  stablecoinDecimals: number;
  stablecoinStake: bigint;
  daoTokenStake: bigint;
  assignmentFeeBps: bigint;
  disputeFeeBps: bigint;
  registrationTime: bigint;
  /** 0 = not leaving; else the time `withdraw` opens */
  unstakeAvailableAt: bigint;
  description: string;
  contact: string;
}

/** The agent's record, or null if the address has no stake record (never registered, or withdrew). */
export async function readRegistryAgent(
  client: Client,
  registry: Address,
  agent: Address,
): Promise<RegistryAgent | null> {
  const base = { address: registry, abi: agentRegistryV2Abi, args: [agent] } as const;
  const [info, eligible, mavWad] = await Promise.all([
    readContract(client, { ...base, functionName: "getAgentInfo" }),
    readContract(client, { ...base, functionName: "isEligible" }),
    readContract(client, { ...base, functionName: "getMaxArbitratableValue" }),
  ]);
  if (!info.isActive) return null;
  return { ...info, address: agent, eligible, mavWad };
}

/** Multicall3, at the same address on every supported chain (and put there by the tests on anvil). */
export const MULTICALL3_ADDRESS: Address = "0xcA11bde05977b3631167028862bE2a173976CA11";

/**
 * Every agent with a stake record (`getAgentList`: registered, including those waiting to withdraw), with the same
 * fields as `readRegistryAgent`. One `getAgentList` call, then one multicall for all agents.
 */
export async function readRegistryAgents(client: Client, registry: Address): Promise<RegistryAgent[]> {
  const list = await readContract(client, { address: registry, abi: agentRegistryV2Abi, functionName: "getAgentList" });
  if (list.length === 0) return [];
  const calls = list.flatMap((agent) =>
    (["getAgentInfo", "isEligible", "getMaxArbitratableValue"] as const).map((functionName) => ({
      address: registry,
      abi: agentRegistryV2Abi,
      functionName,
      args: [agent],
    })),
  );
  const values = await multicall(client, { contracts: calls, allowFailure: false, multicallAddress: MULTICALL3_ADDRESS });
  const out: RegistryAgent[] = [];
  list.forEach((agent, i) => {
    const info = values[i * 3] as Omit<RegistryAgent, "address" | "eligible" | "mavWad">;
    if (!info.isActive) return;
    out.push({ ...info, address: agent, eligible: values[i * 3 + 1] as boolean, mavWad: values[i * 3 + 2] as bigint });
  });
  return out;
}
