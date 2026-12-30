/**
 * @zenland/sdk
 *
 * Official SDK for the Zenland escrow protocol.
 *
 * @example
 * ```typescript
 * import { createZenlandClient } from '@zenland/sdk';
 *
 * const client = createZenlandClient({ rpc: { chains: [{ chainId: 8453, rpcUrl: 'https://...' }] } });
 * const offers = await client.v2!.marketOffers();
 * ```
 */

// Main client
export { createZenlandClient, zenland } from "./client";
export type {
  ZenlandClient,
  ZenlandClientConfig,
  ZenlandRpcConfig,
  ZenlandRpcChainConfig,
  ZenlandRpcControls,
} from "./client";
export type { ZenlandRpcStorage } from "./rpc/snapshot";
export type { ZenlandV2Domain, ZenlandV2RegistryConfig } from "./rpc/v2Domain";
export { ZENLAND_DEPLOYMENTS, buildDeployments } from "./rpc/deployments";
export type { ZenlandDeployment } from "./rpc/deployments";
/** `STATE_VERSION` is the snapshot format: a server that serves snapshots and the clients that read them must run the same one. */
export { ESCROW_STATE_NAMES, STATE_VERSION, MAX_OFFER_SIGNATURES, MAX_LOCKED_TEXTS, offerStatusOf } from "./rpc/store";
export type {
  ChainState,
  EscrowRow,
  EscrowRole,
  OfferRow,
  OfferData,
  OfferStatusEntry,
  OrderTermsRow,
  ApplicationRow,
  AgentRow,
  AgentHistoryRow,
  AgentHistoryKind,
} from "./rpc/store";

// Domain modules (for advanced usage)
export {
  createEscrowsDomain,
  createAgentsDomain,
  createProtocolStatsDomain,
  createTransactionLogsDomain,
  STATE_GROUPS,
} from "./domains";
export type {
  EscrowsDomain,
  AgentsDomain,
  ProtocolStatsDomain,
  TransactionLogsDomain,
  ListEscrowsArgs,
  ListAgentsArgs,
  ListTransactionLogsArgs,
  StateGroup,
  ProtocolStats,
} from "./domains";

// Types
export type {
  // GraphQL types
  GqlAgent,
  GqlAgentCase,
  GqlAgentCasePage,
  GqlAgentPage,
  GqlAgentFilter,
  GqlEscrow,
  GqlEscrowPage,
  GqlEscrowFilter,
  GqlProtocolStats,
  GqlTransactionLog,
  GqlTransactionLogPage,
  GqlTransactionLogFilter,
  GqlPageInfo,
  BigIntScalar,
  Maybe,
  InputMaybe,
} from "./generated/types";

// Protocol / business-logic utilities
export {
  computeAgentMavUsd,
  isAgentEligibleForEscrow,
} from "./agents/eligibility";
export type {
  IndexerAgent,
  AgentEligibilityFailureReason,
  AgentEligibilityResult,
} from "./agents/eligibility";

// Errors
export { ZenlandGraphQLError, ZenlandRequestError } from "./request";

// v2: offers, orders, chains, the agent coverage rule (contract spec: docs/v2-spec.md in Zenland-DAO/core)
export * from "./v2";

// Partner program: codes in deals, payouts, a partner's earnings (spec: docs/partners-spec.md in Zenland-DAO/core)
export * from "./partners";
