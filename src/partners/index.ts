/**
 * The partner program (not live on any mainnet; addresses and terms may still change): the suffix a paying call
 * carries, the decoder that finds it in a deal's transaction, PartnerCodes and PartnerPayouts reads, the payout tree,
 * the monthly cycle and the partner page's summary. The escrow contracts never read the suffix: the DAO's monthly
 * payout script and zen.land do.
 */

export { partnerCodesAbi, partnerPayoutsAbi } from "./abis";
export { PARTNER_CODES, PARTNER_PAYOUTS, PARTNER_SHARE_BPS, PARTNER_ENTRY_POINTS, PARTNER_DEPLOY_BLOCKS, partnerDeployBlock, partnerRegistryFor } from "./deployments";
export { getPartnerLogs, partnerLogsStart, PARTNER_LOG_RANGE } from "./logs";
export type { PartnerRegistry } from "./deployments";
export { PARTNER_CODE_PATTERN, ERC8021_MARKER, isPartnerCodeFormat, partnerSuffix, partnerCodeAt, parseSuffixFrom } from "./suffix";
export type { ParsedSuffix } from "./suffix";
export { partnerCodeOfDeal, partnerDealsOfLogs, PARTNER_PAYING_SELECTORS } from "./decode";
export type { PartnerCodeResult, PartnerDealRef, PartnerLog, PartnerTx, PartnerVia } from "./decode";
export { checkPartnerCode, readPartnerCode, partnerCodeOf, partnerPayoutHistory, partnerCodeHash } from "./codes";
export type { PartnerCodeStatus, PartnerCodeInfo, PayoutChange } from "./codes";
export { PAYOUT_LEAF_TYPES, payoutLeafHash, loadPayoutTree, payoutLeafOf } from "./tree";
export type { PayoutTree, PayoutTreeDump, PayoutLeaf } from "./tree";
export { readPayoutsRoot, fetchPayoutTree, readPayoutBalance, payoutBalance, partnerClaims } from "./payouts";
export type { PayoutsRoot, PayoutBalance, PartnerClaim } from "./payouts";
export { PARTNER_HOLD_SECONDS, partnerCycle, partnerCycleOfFee, nextPartnerCycle } from "./cycles";
export type { PartnerCycle } from "./cycles";
export { partnerReportUrl, partnerReportOfCode, fetchPartnerReport } from "./report";
export type { PartnerReportAmount, PartnerReportOfCode } from "./report";
export { partnerDealFacts, findPartnerDeals, summarizePartner, isPartnerTokenListed } from "./summary";
export type { PartnerDealFacts, PartnerDeal, PartnerDealLine, PartnerDealReason, PartnerTotals } from "./summary";
