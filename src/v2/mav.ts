/**
 * The agent coverage rule, or MAV rule. MAV = the maximum value of deals an agent's stake can cover. Escrow v2 lets any
 * address be the agent and checks no stake, so the SDK, and the interfaces built on it, enforce coverage here instead.
 *
 * Rule: an agent covers a deal when
 *     registered and eligible on the Ethereum AgentRegistryV2 (`isEligible`), and
 *     MAV ≥ this deal's amount + the amounts of the agent's other committed v2 deals on ALL chains,
 * with MAV = `getMaxArbitratableValue(agent)` (stablecoin stake in WAD × multiplier) and amounts normalised to WAD by
 * their token's decimals. Every v2 token is a USD stablecoin, so 1 token unit = 1 USD unit.
 *
 * - "Committed" = a seller is bound: ACTIVE, FULFILLED, DISPUTED, AGENT_INVITED. An OPEN or PENDING order has no
 *   counterparty yet, puts nothing at the agent's risk, and its buyer can cancel it for a full refund, so it doesn't
 *   count (otherwise anyone could take an agent out of the picker for free). An interface must check coverage again
 *   when an order becomes committed (seller's accept, buyer's assign).
 * - "Open" = any non-terminal state (committed + OPEN + PENDING): what the agents pages list as the agent's open deals.
 * - v1 escrows are not counted: they are backed by the v1 registry's stake, which the v1 registry keeps until their
 *   cases close.
 * - The deal being checked is never counted twice: an open deal with the same chain + escrow address is skipped.
 * - The open market and the agent picker show only agents with `covers: true`. A private link may name anyone;
 *   it shows `coveredWad` ("this agent's stake covers $X of this $Y deal") or the unregistered-agent warning.
 */

export const WAD_DECIMALS = 18;

export const OPEN_STATES = ["OPEN", "PENDING", "ACTIVE", "FULFILLED", "DISPUTED", "AGENT_INVITED"] as const;

/** States that use up an agent's MAV: a seller is bound to the deal. */
export const COMMITTED_STATES = ["ACTIVE", "FULFILLED", "DISPUTED", "AGENT_INVITED"] as const;

/** What the Ethereum registry says about the agent; null = no stake record (not registered). */
export interface RegistryAgentView {
  /** `isEligible(agent)`: active, available, not frozen, not leaving, both stakes ≥ minimums */
  eligible: boolean;
  /** `getMaxArbitratableValue(agent)`, in WAD (18 decimals) */
  mavWad: bigint;
}

export interface DealAmount {
  chainId: number;
  /** The escrow address, if it exists or is predicted; used to skip the deal itself among open deals */
  escrow?: string;
  amount: bigint;
  decimals: number;
}

export interface AgentOpenDeal extends DealAmount {
  escrow: string;
  /** Escrow implementation version (1 = v1, not counted) */
  version: number;
  /** State name as the SDK's store writes it, e.g. "ACTIVE" */
  state: string;
}

export type AgentCoverageProblem = "NOT_REGISTERED" | "NOT_ELIGIBLE" | "INSUFFICIENT_MAV";

export interface AgentCoverage {
  covers: boolean;
  problem: AgentCoverageProblem | null;
  mavWad: bigint;
  /** Sum of the agent's other committed v2 deals, all chains */
  committedWad: bigint;
  /** MAV left for this deal (never negative) */
  availableWad: bigint;
  dealWad: bigint;
  /** How much of this deal the stake covers: min(available, deal) */
  coveredWad: bigint;
}

/** Token units → WAD. Decimals above 18 are refused (the registry refuses them too). */
export function toWad(amount: bigint, decimals: number): bigint {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > WAD_DECIMALS) {
    throw new Error(`toWad: unsupported decimals ${decimals}`);
  }
  return amount * 10n ** BigInt(WAD_DECIMALS - decimals);
}

/** Whether a state is open (not finished): listed among the agent's open deals. */
export function isOpen(state: string): boolean {
  return (OPEN_STATES as readonly string[]).includes(state);
}

/** Whether a state counts against the agent's MAV. */
export function isCommitted(state: string): boolean {
  return (COMMITTED_STATES as readonly string[]).includes(state);
}

function sameDeal(a: DealAmount, b: DealAmount): boolean {
  return a.chainId === b.chainId && !!a.escrow && !!b.escrow && a.escrow.toLowerCase() === b.escrow.toLowerCase();
}

/** Whether the agent's stake covers this deal on top of its other committed deals (the full rule: this file's header). */
export function agentCoverage(args: {
  agent: RegistryAgentView | null;
  deal: DealAmount;
  /** Every escrow naming this agent, on every chain (any state; the function counts committed v2 deals only) */
  openDeals: AgentOpenDeal[];
}): AgentCoverage {
  const { agent, deal } = args;
  const dealWad = toWad(deal.amount, deal.decimals);
  const mavWad = agent?.mavWad ?? 0n;

  let committedWad = 0n;
  for (const d of args.openDeals) {
    if (d.version < 2 || !isCommitted(d.state) || sameDeal(d, deal)) continue;
    committedWad += toWad(d.amount, d.decimals);
  }
  const availableWad = mavWad > committedWad ? mavWad - committedWad : 0n;
  const coveredWad = availableWad < dealWad ? availableWad : dealWad;

  let problem: AgentCoverageProblem | null = null;
  if (!agent) problem = "NOT_REGISTERED";
  else if (!agent.eligible) problem = "NOT_ELIGIBLE";
  else if (availableWad < dealWad) problem = "INSUFFICIENT_MAV";

  return { covers: problem === null, problem, mavWad, committedWad, availableWad, dealWad, coveredWad };
}
