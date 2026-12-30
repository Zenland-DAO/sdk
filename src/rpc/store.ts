/**
 * In-memory replica of the indexer tables, built by replaying onchain events.
 *
 * `applyEvent` is a port of the Ponder handlers in `indexer/src/index.ts` so
 * that the RPC data source produces the same rows the indexer would.
 * Keep the two in sync when handler logic changes.
 *
 * v2 events (core/docs/v2-spec.md §7) have no indexer handler: the indexer stays v1-only (W14). They are handled
 * only here. Invariants (test/rpc/replay-v2.test.ts replays real contract logs and compares with chain reads):
 * - an escrow row's `state` equals the escrow's `state()` after every event;
 * - `currentTVL` = sum of `amount` over non-terminal escrows (held order fees are not counted);
 * - held order fees are 0 once the seller committed (FeesPaid) or the order was refunded.
 */

import type { Address } from "viem";
import { MAX_SIGNATURE_BYTES, ROLE_ORDER, type Offer } from "../v2/offer";
import { MAX_LISTING_TERMS_BYTES, offerTermsMatch } from "../v2/terms";
import { isLockedTerms } from "../v2/lockedTerms";

/** Published signatures kept per offer hash (OfferRow.signatures, audit AU9-N5). */
export const MAX_OFFER_SIGNATURES = 3;
/** Locked terms texts kept per private offer (OfferRow.lockedTexts): the seller's first few publishes. */
export const MAX_LOCKED_TEXTS = 3;

/**
 * Version of the rows `applyEvent` produces. Bump it whenever handler logic
 * or row shapes change: persisted snapshots with another version are
 * discarded and rebuilt from chain.
 */
export const STATE_VERSION = 9; // 9: up to 3 locked terms texts per private offer (lockedTexts, v2-plan S3b); 8: an offer keeps only the terms text that rebuilds its termsHash (spec §7); 7: up to 3 published signatures per offer (audit AU9-N5); 6: listing terms texts (spec D21: OfferTermsText, OrderTermsText); 5: offer approve/revoke kept per sender, only the seller's counts (audit A-16); 4: listings keep the shortest signature under the cap (D17); 3: AgentRegistryV2 history (agentHistory); 2: v2 escrows (offers, orders), offers, order applications; agent cleared on timeout

/** Zero address (lowercase) */
const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

const TERMINAL_STATES = ["RELEASED", "AGENT_RESOLVED", "REFUNDED", "SPLIT"];

/** EscrowState numbers (v1 0–8, v2 adds OPEN = 9; core/docs/v2-spec.md §5.2) */
export const ESCROW_STATE_NAMES = [
  "PENDING",
  "ACTIVE",
  "FULFILLED",
  "RELEASED",
  "DISPUTED",
  "AGENT_INVITED",
  "AGENT_RESOLVED",
  "REFUNDED",
  "SPLIT",
  "OPEN",
] as const;


/** How an escrow was created: v1 `createEscrow`, a v2 seller offer, or a v2 buyer order */
export type EscrowRole = "V1" | "OFFER" | "ORDER";

/** AGENT_REGISTRY = the v1 registry (agents table); AGENT_REGISTRY_V2 = AgentRegistryV2 (agentHistory only, Z11) */
export type ContractType = "FACTORY" | "AGENT_REGISTRY" | "AGENT_REGISTRY_V2" | "ESCROW";

export interface EscrowRow {
  id: string;
  chainId: number;
  buyer: string;
  seller: string;
  agent: string | null;
  token: string;
  amount: bigint;
  creationFee: bigint;
  buyerProtectionTime: bigint;
  termsHash: string;
  version: number;
  state: string;
  createdAt: bigint;
  fundedAt: bigint;
  sellerAcceptDeadline: bigint;
  sellerAcceptedAt: bigint | null;
  sellerDeclinedAt: bigint | null;
  cancelledExpiredAt: bigint | null;
  fulfilledAt: bigint | null;
  resolvedAt: bigint | null;
  agentInvitedAt: bigint | null;
  splitProposer: string | null;
  proposedBuyerBps: number | null;
  proposedSellerBps: number | null;
  buyerApprovedSplit: boolean | null;
  sellerApprovedSplit: boolean | null;
  buyerReceived: bigint | null;
  sellerReceived: bigint | null;
  agentFeeReceived: bigint | null;
  // v2 only (v1 rows: role "V1", the rest null / false / 0)
  role: EscrowRole;
  /** Signed title (spec D13), emitted, never stored on-chain */
  title: string | null;
  openMarket: boolean;
  finalSalt: string | null;
  /** Agent fees agreed in the terms (v2 never reads the registry) */
  agentAssignmentFee: bigint | null;
  agentDisputeFeeBps: number | null;
  /** Fees an order holds until the seller commits (paid out by FeesPaid, refunded on cancel/decline/expiry) */
  heldProtocolFee: bigint;
  heldAssignmentFee: bigint;
  /** The accepted offer's hash (role OFFER) */
  offerHash: string | null;
  /**
   * An open-market order's terms text from OrderTermsText (spec D21), with what its terms document needs beyond this
   * row. Not checked here: `orderListingText` (v2/terms.ts) keeps it only if it rebuilds `termsHash`.
   */
  orderTerms: OrderTermsRow | null;
}

/** What OrderTermsText adds to an order's row (spec D21). */
export interface OrderTermsRow {
  text: string;
  /** userSalt as sent to createOrder (EscrowCreatedV2 carries only finalSalt) */
  salt: string;
  /** EscrowCreatedV2 carries the fee amount; the terms document has the bps */
  agentAssignmentFeeBps: number;
  /** The seller as created (zero for an open order); the row's `seller` changes when one is assigned */
  seller: string;
}

/** A seller's application to an open order (v2, spec §4.2) */
export interface ApplicationRow {
  /** `${escrow}-${seller}` */
  id: string;
  escrow: string;
  seller: string;
  /** ≤ 280 bytes, emitted only; the interface may hide it (Z5) */
  note: string;
  appliedAt: bigint;
  /** Set while withdrawn; a new application clears it */
  withdrawnAt: bigint | null;
}

/** The Solidity `Offer` struct as decoded from OfferPublished (addresses as the chain returned them) */
export interface OfferData {
  seller: string;
  buyer: string;
  token: string;
  amount: bigint;
  agent: string;
  agentAssignmentFeeBps: bigint;
  agentDisputeFeeBps: bigint;
  buyerProtectionTime: bigint;
  termsHash: string;
  title: string;
  salt: string;
  validUntil: bigint;
  version: bigint;
  openMarket: boolean;
}

/** One sender's `approveOffer` / `revokeOffer` of an offer hash (unix seconds of the first of each). */
export interface OfferStatusEntry {
  approvedAt: bigint | null;
  revokedAt: bigint | null;
}

/**
 * A seller offer the chain has seen: published on the open market, approved or revoked on-chain, or accepted.
 * Private offers that were only signed and accepted appear with `offer: null` (their terms are in the escrow row).
 */
export interface OfferRow {
  /** offerHash (EIP-712 digest) */
  id: string;
  chainId: number;
  /**
   * The offer's seller, only from OfferPublished (the factory checked the signature) or EscrowCreatedV2; the zero
   * address until then. Never from approve/revoke: anyone can send those for any hash (audit A-16).
   */
  seller: string;
  offer: OfferData | null;
  /**
   * The shortest distinct signatures OfferPublished carried for this hash, shortest first, at most
   * MAX_OFFER_SIGNATURES, never above MAX_SIGNATURE_BYTES (spec §3.6, D17). Every one verified on-chain when it was
   * published, so a stranger's longer copy can't make each Pay dearer. More than one (audit AU9-N5): a form that
   * verified then can stop verifying (an EIP-7702 seller changes delegate, a 1271 wallet changes owner), so Pay uses
   * the first that still authorises (`firstAuthorisedSignature`, v2/offer.ts).
   */
  signatures: string[];
  /**
   * The terms text OfferTermsText carried for this hash (spec D21, §7): at most one, the first that rebuilds the
   * offer's `termsHash`. Anyone may republish a signed offer with any text; a text that doesn't match is dropped
   * when replayed, so wrong texts can neither crowd out the seller's nor grow anyone's snapshot.
   * `offerListingText` (v2/terms.ts) still re-checks it ("" when the hash commits to an empty text).
   */
  termsTexts: string[];
  /**
   * Locked terms texts (v2/lockedTerms.ts, "zl1." prefix) OfferTermsText carried for a private offer
   * (`openMarket = false`): the first MAX_LOCKED_TEXTS, at most MAX_LISTING_TERMS_BYTES each. They can't be checked
   * without the link's key, so they are kept unchecked; that is safe because the factory lets only the seller publish
   * a private offer (A-28), so no stranger can add one. `offerPrivateText` opens them and checks the `termsHash`.
   */
  lockedTexts: string[];
  /** First OfferPublished with a signature the store keeps (spec §3.6: the SDK dedupes by hash) */
  publishedAt: bigint | null;
  /** The seller's own approve/revoke (`statusBySender[seller]`); null while the seller is unknown */
  approvedAt: bigint | null;
  revokedAt: bigint | null;
  /**
   * approve/revoke by whoever sent them, keyed by lowercase sender, as the factory keys `offerStatus` (spec §3.2): a
   * stranger's revoke of this hash changes nothing on-chain, so it changes nothing here either. Use `offerStatusOf`
   * when you know the seller but the row doesn't yet (a private offer revoked before anyone paid it).
   */
  statusBySender: Record<string, OfferStatusEntry>;
  acceptedAt: bigint | null;
  escrow: string | null;
  buyer: string | null;
}

export interface AgentRow {
  id: string;
  isActive: boolean;
  isAvailable: boolean;
  stablecoinToken: string;
  stablecoinDecimals: number;
  stablecoinStake: bigint;
  daoTokenStake: bigint;
  disputeFeeBps: number;
  assignmentFeeBps: number;
  description: string;
  contact: string;
  totalResolved: number;
  activeCases: number;
  registrationTime: bigint;
  lastEngagementTimestamp: bigint;
  totalEscrowsAssigned: number;
  totalEarnings: bigint;
  totalSlashed: bigint;
}

export interface AgentCaseRow {
  id: string;
  agent: string;
  escrow: string;
  invitedAt: bigint;
  resolvedAt: bigint | null;
  timedOut: boolean;
  feeEarned: bigint | null;
}

export interface ProtocolStatsRow {
  id: string;
  chainId: number;
  totalEscrowsCreated: number;
  totalVolumeEscrowed: bigint;
  totalFeesCollected: bigint;
  currentTVL: bigint;
  activeEscrowCount: number;
  totalAgentsRegistered: number;
  activeAgentsCount: number;
}

export interface TransactionLogRow {
  id: string;
  txHash: string;
  blockNumber: bigint;
  logIndex: number;
  timestamp: bigint;
  eventName: string;
  contractAddress: string;
  contractType: ContractType;
  escrowAddress: string | null;
  agentAddress: string | null;
  userAddress: string | null;
  eventData: string;
}

export type AgentHistoryKind =
  | "REGISTERED"
  | "UNSTAKE_REQUESTED"
  | "UNSTAKE_CANCELLED"
  | "WITHDRAWN"
  | "SLASHED"
  | "FROZEN"
  | "UNFROZEN";

/**
 * One trust-relevant event of an agent in AgentRegistryV2 (spec §14), for profiles: who was slashed or frozen, and
 * when they asked to leave. Current values (stakes, status) are read live from the registry, not from here.
 */
export interface AgentHistoryRow {
  /** `${txHash}-${logIndex}` */
  id: string;
  agent: string;
  kind: AgentHistoryKind;
  txHash: string;
  blockNumber: bigint;
  timestamp: bigint;
  /** REGISTERED: stake put in; WITHDRAWN: paid out; SLASHED: taken. Token units. null otherwise. */
  stablecoinAmount: bigint | null;
  daoTokenAmount: bigint | null;
  /** SLASHED: who got the slashed stake */
  recipient: string | null;
  /** SLASHED, FROZEN, UNFROZEN: the reason the DAO gave */
  reason: string | null;
  /** UNSTAKE_REQUESTED: when withdraw opens */
  availableAt: bigint | null;
}

/** All indexed rows for a single chain */
export interface ChainState {
  chainId: number;
  escrows: Map<string, EscrowRow>;
  agents: Map<string, AgentRow>;
  agentCases: Map<string, AgentCaseRow>;
  offers: Map<string, OfferRow>;
  applications: Map<string, ApplicationRow>;
  stats: ProtocolStatsRow;
  logs: TransactionLogRow[];
  /** AgentRegistryV2 events, oldest first; only on the registry's chain (Ethereum) */
  agentHistory: AgentHistoryRow[];
  /**
   * Lowercase escrow v2 implementation (`escrowImplementations(2)`), needed to check listing texts. From the
   * factory's ImplementationRegistered, or read by the sync when its start block is later. A v2 factory never
   * re-registers a version, so the first value is final. null = not known: every OfferTermsText is dropped.
   */
  escrowV2Implementation: string | null;
}

/** A decoded onchain event, ready to be applied */
export interface ChainEvent {
  contractType: ContractType;
  eventName: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  args: Record<string, any>;
  /** Lowercase emitting contract address */
  address: string;
  txHash: string;
  blockNumber: bigint;
  logIndex: number;
  timestamp: bigint;
}

/** Immutable escrow params that are not part of the EscrowCreated event */
export interface EscrowImmutables {
  buyerProtectionTime: bigint;
  termsHash: string;
  sellerAcceptDeadline: bigint;
}

const CHAIN_ID_TO_STATS_ID: Record<number, string> = {
  1: "mainnet",
  11155111: "sepolia",
};

/** Stats ID used by the indexer for a chain ("mainnet", "sepolia", ...) */
export function getStatsIdForChain(chainId: number): string {
  return CHAIN_ID_TO_STATS_ID[chainId] ?? `chain-${chainId}`;
}

export function createChainState(chainId: number): ChainState {
  return {
    chainId,
    escrows: new Map(),
    agents: new Map(),
    agentCases: new Map(),
    offers: new Map(),
    applications: new Map(),
    stats: {
      id: getStatsIdForChain(chainId),
      chainId,
      totalEscrowsCreated: 0,
      totalVolumeEscrowed: 0n,
      totalFeesCollected: 0n,
      currentTVL: 0n,
      activeEscrowCount: 0,
      totalAgentsRegistered: 0,
      activeAgentsCount: 0,
    },
    logs: [],
    agentHistory: [],
    escrowV2Implementation: null,
  };
}

function utf8Length(text: string): number {
  return new TextEncoder().encode(text).length;
}

/** Escrow implementation version of escrow v2 (spec D12; v2/chains.ts V2_VERSION) */
const V2_ESCROW_VERSION = 2n;

/**
 * Does `text` rebuild this offer's termsHash (D16 document with the chain, the factory that emitted the event and
 * the predicted escrow)? Only escrow v2 offers can be checked; anything else is dropped (fail closed: no listing).
 */
function offerTextMatches(state: ChainState, factory: string, offer: OfferData, text: string): boolean {
  if (offer.version !== V2_ESCROW_VERSION || state.escrowV2Implementation === null) return false;
  try {
    return offerTermsMatch({
      chainId: state.chainId,
      factory: factory as Address,
      implementation: state.escrowV2Implementation as Address,
      offer: offer as unknown as Offer,
      terms: text,
    }).ok;
  } catch {
    return false; // a field termsDocument can't encode: no text anyone could check
  }
}

function lower(value: string): string {
  return value.toLowerCase();
}

function addLog(
  state: ChainState,
  event: ChainEvent,
  data: {
    escrowAddress?: string;
    agentAddress?: string;
    userAddress?: string;
    eventData: Record<string, unknown>;
  },
) {
  state.logs.push({
    id: `${event.txHash}-${event.logIndex}`,
    txHash: event.txHash,
    blockNumber: event.blockNumber,
    logIndex: event.logIndex,
    timestamp: event.timestamp,
    eventName: event.eventName,
    contractAddress: event.address,
    contractType: event.contractType,
    escrowAddress: data.escrowAddress ? lower(data.escrowAddress) : null,
    agentAddress: data.agentAddress ? lower(data.agentAddress) : null,
    userAddress: data.userAddress ? lower(data.userAddress) : null,
    eventData: JSON.stringify(data.eventData),
  });
}

function pushHistory(
  state: ChainState,
  event: ChainEvent,
  kind: AgentHistoryKind,
  data: Partial<Pick<AgentHistoryRow, "stablecoinAmount" | "daoTokenAmount" | "recipient" | "reason" | "availableAt">>,
) {
  state.agentHistory.push({
    id: `${event.txHash}-${event.logIndex}`,
    agent: lower(event.args.agent),
    kind,
    txHash: event.txHash,
    blockNumber: event.blockNumber,
    timestamp: event.timestamp,
    stablecoinAmount: data.stablecoinAmount ?? null,
    daoTokenAmount: data.daoTokenAmount ?? null,
    recipient: data.recipient ?? null,
    reason: data.reason ?? null,
    availableAt: data.availableAt ?? null,
  });
}

/** Funds left an escrow: update TVL + active escrow count */
function releaseTvl(state: ChainState, amount: bigint) {
  state.stats.currentTVL -= amount;
  state.stats.activeEscrowCount = Math.max(0, state.stats.activeEscrowCount - 1);
}

/**
 * Adds a published signature to an offer's candidates (OfferRow.signatures): distinct, shortest first, at most
 * MAX_OFFER_SIGNATURES; when full, a shorter one pushes out the longest, a longer one is dropped.
 */
function keepSignature(list: string[], signature: string) {
  if (list.includes(signature)) return;
  list.push(signature);
  list.sort((a, b) => a.length - b.length); // stable: equal lengths keep the order they arrived in
  if (list.length > MAX_OFFER_SIGNATURES) list.pop();
}

/** Get or create the row for an offer hash (seller unknown until `setOfferSeller`) */
function offerRow(state: ChainState, offerHash: string): OfferRow {
  const id = lower(offerHash);
  let row = state.offers.get(id);
  if (!row) {
    row = {
      id,
      chainId: state.chainId,
      seller: ZERO_ADDRESS,
      offer: null,
      signatures: [],
      termsTexts: [],
      lockedTexts: [],
      publishedAt: null,
      approvedAt: null,
      revokedAt: null,
      statusBySender: {},
      acceptedAt: null,
      escrow: null,
      buyer: null,
    };
    state.offers.set(id, row);
  }
  return row;
}

/** The approve/revoke that count for `seller`'s offer: only the seller's own (audit A-16). */
export function offerStatusOf(row: Pick<OfferRow, "statusBySender">, seller: string): OfferStatusEntry {
  return row.statusBySender[lower(seller)] ?? { approvedAt: null, revokedAt: null };
}

/** Only from events whose seller the factory vouches for (OfferPublished, EscrowCreatedV2). */
function setOfferSeller(row: OfferRow, seller: string) {
  row.seller = lower(seller);
  resolveOfferStatus(row);
}

function resolveOfferStatus(row: OfferRow) {
  const own = row.seller === ZERO_ADDRESS ? null : row.statusBySender[row.seller];
  row.approvedAt = own?.approvedAt ?? null;
  row.revokedAt = own?.revokedAt ?? null;
}

/**
 * Apply a single event to the chain state.
 *
 * Events must be applied in (blockNumber, logIndex) order.
 * Events without a handler in the indexer are ignored.
 */
export function applyEvent(
  state: ChainState,
  event: ChainEvent,
  immutables: Map<string, EscrowImmutables>,
): void {
  const key = `${event.contractType}:${event.eventName}`;
  const args = event.args;
  const timestamp = event.timestamp;

  switch (key) {
    // ============================================
    // ESCROW FACTORY
    // ============================================

    case "FACTORY:EscrowCreated": {
      const escrowAddress = lower(args.escrow);
      const agentAddr = lower(args.agent);
      const extra = immutables.get(escrowAddress);
      const buyerProtectionTime = extra?.buyerProtectionTime ?? 0n;
      const termsHash = extra?.termsHash ?? "0x";
      const sellerAcceptDeadline = extra?.sellerAcceptDeadline ?? 0n;

      state.escrows.set(escrowAddress, {
        id: escrowAddress,
        chainId: state.chainId,
        buyer: lower(args.buyer),
        seller: lower(args.seller),
        agent: agentAddr === ZERO_ADDRESS ? null : agentAddr,
        token: lower(args.token),
        amount: args.amount,
        creationFee: args.creationFee,
        buyerProtectionTime,
        termsHash: lower(termsHash),
        version: Number(args.version),
        state: "PENDING",
        createdAt: timestamp,
        fundedAt: timestamp,
        sellerAcceptDeadline,
        sellerAcceptedAt: null,
        sellerDeclinedAt: null,
        cancelledExpiredAt: null,
        fulfilledAt: null,
        resolvedAt: null,
        agentInvitedAt: null,
        splitProposer: null,
        proposedBuyerBps: null,
        proposedSellerBps: null,
        buyerApprovedSplit: null,
        sellerApprovedSplit: null,
        buyerReceived: null,
        sellerReceived: null,
        agentFeeReceived: null,
        role: "V1",
        title: null,
        openMarket: false,
        finalSalt: null,
        agentAssignmentFee: null,
        agentDisputeFeeBps: null,
        heldProtocolFee: 0n,
        heldAssignmentFee: 0n,
        offerHash: null,
        orderTerms: null,
      });

      if (agentAddr !== ZERO_ADDRESS) {
        const agentRecord = state.agents.get(agentAddr);
        if (agentRecord) agentRecord.totalEscrowsAssigned += 1;
      }

      state.stats.totalEscrowsCreated += 1;
      state.stats.totalVolumeEscrowed += args.amount;
      state.stats.currentTVL += args.amount;
      state.stats.activeEscrowCount += 1;

      addLog(state, event, {
        escrowAddress,
        userAddress: args.buyer,
        eventData: {
          buyer: args.buyer,
          seller: args.seller,
          agent: args.agent,
          token: args.token,
          amount: args.amount.toString(),
          creationFee: args.creationFee.toString(),
          version: Number(args.version),
          buyerProtectionTime: buyerProtectionTime.toString(),
          termsHash,
          sellerAcceptDeadline: sellerAcceptDeadline.toString(),
        },
      });
      return;
    }

    // ============================================
    // ESCROW FACTORY v2 (offers, orders)
    // ============================================

    case "FACTORY:EscrowCreatedV2": {
      const escrowAddress = lower(args.escrow);
      const t = args.terms;
      const agentAddr = lower(t.agent);
      const initialState = ESCROW_STATE_NAMES[Number(t.initialState)] ?? "PENDING";
      const isOrder = lower(t.role) === lower(ROLE_ORDER);
      // Orders hold their fees until the seller commits; offers paid them in this transaction.
      const holdsFees = isOrder && initialState !== "ACTIVE";
      // OfferAccepted came just before in the same transaction, without the seller.
      let offerHash: string | null = null;
      if (!isOrder) {
        for (const offer of state.offers.values()) {
          if (offer.escrow !== escrowAddress) continue;
          setOfferSeller(offer, args.seller);
          offerHash = offer.id;
        }
      }

      state.escrows.set(escrowAddress, {
        id: escrowAddress,
        chainId: state.chainId,
        buyer: lower(args.buyer),
        seller: lower(args.seller),
        agent: agentAddr === ZERO_ADDRESS ? null : agentAddr,
        token: lower(t.token),
        amount: t.amount,
        creationFee: t.protocolFee,
        buyerProtectionTime: t.buyerProtectionTime,
        termsHash: lower(t.termsHash),
        version: Number(t.version),
        state: initialState,
        createdAt: timestamp,
        fundedAt: timestamp,
        sellerAcceptDeadline: t.sellerAcceptDeadline,
        sellerAcceptedAt: initialState === "ACTIVE" ? timestamp : null,
        sellerDeclinedAt: null,
        cancelledExpiredAt: null,
        fulfilledAt: null,
        resolvedAt: null,
        agentInvitedAt: null,
        splitProposer: null,
        proposedBuyerBps: null,
        proposedSellerBps: null,
        buyerApprovedSplit: null,
        sellerApprovedSplit: null,
        buyerReceived: null,
        sellerReceived: null,
        agentFeeReceived: null,
        role: isOrder ? "ORDER" : "OFFER",
        title: t.title,
        openMarket: t.openMarket,
        finalSalt: lower(t.finalSalt),
        agentAssignmentFee: t.agentAssignmentFee,
        agentDisputeFeeBps: Number(t.agentDisputeFeeBps),
        heldProtocolFee: holdsFees ? t.protocolFee : 0n,
        heldAssignmentFee: holdsFees ? t.agentAssignmentFee : 0n,
        offerHash,
        orderTerms: null,
      });

      if (agentAddr !== ZERO_ADDRESS) {
        const agentRecord = state.agents.get(agentAddr);
        if (agentRecord) agentRecord.totalEscrowsAssigned += 1;
      }

      state.stats.totalEscrowsCreated += 1;
      state.stats.totalVolumeEscrowed += t.amount;
      state.stats.currentTVL += t.amount;
      state.stats.activeEscrowCount += 1;

      addLog(state, event, {
        escrowAddress,
        userAddress: args.buyer,
        eventData: {
          buyer: args.buyer,
          seller: args.seller,
          role: isOrder ? "ORDER" : "OFFER",
          initialState,
          agent: t.agent,
          token: t.token,
          amount: t.amount.toString(),
          protocolFee: t.protocolFee.toString(),
          agentAssignmentFee: t.agentAssignmentFee.toString(),
          agentDisputeFeeBps: Number(t.agentDisputeFeeBps),
          version: Number(t.version),
          buyerProtectionTime: t.buyerProtectionTime.toString(),
          termsHash: t.termsHash,
          sellerAcceptDeadline: t.sellerAcceptDeadline.toString(),
          openMarket: t.openMarket,
          title: t.title,
        },
      });
      return;
    }

    case "FACTORY:OfferPublished": {
      const row = offerRow(state, args.offerHash);
      setOfferSeller(row, args.seller); // the hash commits to the seller, so every publish names the same one
      const bytes = (args.signature.length - 2) / 2;
      // Factories before D17 emitted any length; one oversized log must not reach every user's snapshot.
      if (bytes <= MAX_SIGNATURE_BYTES) {
        if (row.publishedAt === null) {
          row.offer = { ...args.offer };
          row.publishedAt = timestamp;
        }
        keepSignature(row.signatures, lower(args.signature));
      }
      addLog(state, event, {
        userAddress: args.seller,
        eventData: { offerHash: args.offerHash, seller: args.seller, token: args.token, title: args.offer.title },
      });
      return;
    }

    case "FACTORY:OfferTermsText": {
      // Right after an OfferPublished of the same hash (spec D21). Kept only if it rebuilds the offer's termsHash,
      // and only the first such text (spec §7): a stranger can republish a signed offer with any text, so an
      // unchecked text could crowd out the seller's (audit A-27) and every kept text rides in every snapshot.
      const row = state.offers.get(lower(args.offerHash));
      const text: string = args.termsText;
      if (!row?.offer || utf8Length(text) > MAX_LISTING_TERMS_BYTES) return;
      if (row.termsTexts.length === 0 && offerTextMatches(state, event.address, row.offer, text)) {
        row.termsTexts.push(text);
      } else if (
        // A private offer's locked text (v2-plan S3b): only its seller can publish it (A-28), so it is kept unchecked.
        !row.offer.openMarket &&
        isLockedTerms(text) &&
        row.lockedTexts.length < MAX_LOCKED_TEXTS &&
        !row.lockedTexts.includes(text)
      ) {
        row.lockedTexts.push(text);
      }
      return;
    }

    case "FACTORY:ImplementationRegistered": {
      if (BigInt(args.version) === V2_ESCROW_VERSION && state.escrowV2Implementation === null) {
        state.escrowV2Implementation = lower(args.implementation);
      }
      return;
    }

    case "FACTORY:OrderTermsText": {
      // Only createOrder emits it, once, right after the order's EscrowCreatedV2 (spec D21).
      const row = state.escrows.get(lower(args.escrow));
      if (row && row.role === "ORDER" && row.orderTerms === null && utf8Length(args.termsText) <= MAX_LISTING_TERMS_BYTES) {
        row.orderTerms = {
          text: args.termsText,
          salt: lower(args.salt),
          agentAssignmentFeeBps: Number(args.agentAssignmentFeeBps),
          seller: row.seller,
        };
      }
      return;
    }

    case "FACTORY:OfferApproved":
    case "FACTORY:OfferRevoked": {
      // Keyed by the sender, as on-chain: a stranger's call only writes the stranger's entry (audit A-16).
      const row = offerRow(state, args.offerHash);
      const entry = (row.statusBySender[lower(args.seller)] ??= { approvedAt: null, revokedAt: null });
      if (event.eventName === "OfferApproved") entry.approvedAt ??= timestamp;
      else entry.revokedAt ??= timestamp;
      resolveOfferStatus(row);
      addLog(state, event, {
        userAddress: args.seller,
        eventData: { offerHash: args.offerHash, seller: args.seller },
      });
      return;
    }

    case "FACTORY:OfferAccepted": {
      // The seller isn't in this event; EscrowCreatedV2 in the same transaction has it, and
      // a published/approved offer already has a row.
      const id = lower(args.offerHash);
      const row = state.offers.get(id) ?? offerRow(state, args.offerHash);
      row.acceptedAt = timestamp;
      row.escrow = lower(args.escrow);
      row.buyer = lower(args.buyer);
      addLog(state, event, {
        escrowAddress: args.escrow,
        userAddress: args.buyer,
        eventData: { offerHash: args.offerHash, escrow: args.escrow, buyer: args.buyer },
      });
      return;
    }

    case "FACTORY:ProtocolFeePaid": {
      state.stats.totalFeesCollected += args.feeAmount;
      addLog(state, event, {
        userAddress: args.payer,
        eventData: { payer: args.payer, token: args.token, feeAmount: args.feeAmount.toString() },
      });
      return;
    }

    case "FACTORY:AgentAssignmentFeePaid": {
      const agentRecord = state.agents.get(lower(args.agent));
      if (agentRecord) agentRecord.totalEarnings += args.feeAmount;
      addLog(state, event, {
        agentAddress: args.agent,
        userAddress: args.payer,
        eventData: {
          payer: args.payer,
          agent: args.agent,
          token: args.token,
          feeAmount: args.feeAmount.toString(),
        },
      });
      return;
    }

    // ============================================
    // AGENT REGISTRY V2 (history rows only; the v1 agents table never sees these)
    // ============================================

    case "AGENT_REGISTRY_V2:AgentRegistered":
      pushHistory(state, event, "REGISTERED", {
        stablecoinAmount: args.stablecoinStake as bigint,
        daoTokenAmount: args.daoTokenStake as bigint,
      });
      return;
    case "AGENT_REGISTRY_V2:UnstakeRequested":
      pushHistory(state, event, "UNSTAKE_REQUESTED", { availableAt: args.availableAt as bigint });
      return;
    case "AGENT_REGISTRY_V2:UnstakeCancelled":
      pushHistory(state, event, "UNSTAKE_CANCELLED", {});
      return;
    case "AGENT_REGISTRY_V2:AgentUnstaked":
      pushHistory(state, event, "WITHDRAWN", {
        stablecoinAmount: args.stablecoinAmount as bigint,
        daoTokenAmount: args.daoTokenAmount as bigint,
      });
      return;
    case "AGENT_REGISTRY_V2:AgentSlashed":
      pushHistory(state, event, "SLASHED", {
        stablecoinAmount: args.stablecoinAmount as bigint,
        daoTokenAmount: args.daoTokenAmount as bigint,
        recipient: lower(args.recipient),
        reason: args.reason as string,
      });
      return;
    case "AGENT_REGISTRY_V2:AgentFrozen":
      pushHistory(state, event, args.frozen ? "FROZEN" : "UNFROZEN", { reason: args.reason as string });
      return;

    // ============================================
    // AGENT REGISTRY
    // ============================================

    case "AGENT_REGISTRY:AgentRegistered": {
      const agentAddr = lower(args.agent);
      const existing = state.agents.get(agentAddr);
      const profile = {
        isActive: true,
        isAvailable: true,
        stablecoinToken: lower(args.stablecoinToken),
        stablecoinDecimals: Number(args.stablecoinDecimals),
        stablecoinStake: args.stablecoinStake as bigint,
        daoTokenStake: args.daoTokenStake as bigint,
        disputeFeeBps: Number(args.disputeFeeBps),
        assignmentFeeBps: Number(args.assignmentFeeBps),
        description: args.description as string,
        contact: args.contact as string,
        totalResolved: 0,
        activeCases: 0,
        registrationTime: timestamp,
        lastEngagementTimestamp: 0n,
      };

      if (!existing) {
        state.agents.set(agentAddr, {
          id: agentAddr,
          ...profile,
          totalEscrowsAssigned: 0,
          totalEarnings: 0n,
          totalSlashed: 0n,
        });
        state.stats.totalAgentsRegistered += 1;
        state.stats.activeAgentsCount += 1;
      } else {
        // Re-registration after unstake: keep lifetime aggregates intact.
        if (!existing.isActive) state.stats.activeAgentsCount += 1;
        Object.assign(existing, profile);
      }

      addLog(state, event, {
        agentAddress: args.agent,
        eventData: {
          stablecoinToken: args.stablecoinToken,
          stablecoinDecimals: Number(args.stablecoinDecimals),
          stablecoinStake: args.stablecoinStake.toString(),
          daoTokenStake: args.daoTokenStake.toString(),
          disputeFeeBps: Number(args.disputeFeeBps),
          assignmentFeeBps: Number(args.assignmentFeeBps),
          description: args.description,
          contact: args.contact,
        },
      });
      return;
    }

    case "AGENT_REGISTRY:AgentDisputeFeeUpdated":
    case "AGENT_REGISTRY:AgentAssignmentFeeUpdated": {
      const agentRecord = state.agents.get(lower(args.agent));
      if (agentRecord) {
        if (event.eventName === "AgentDisputeFeeUpdated") {
          agentRecord.disputeFeeBps = Number(args.newFeeBps);
        } else {
          agentRecord.assignmentFeeBps = Number(args.newFeeBps);
        }
      }
      addLog(state, event, {
        agentAddress: args.agent,
        eventData: { oldFeeBps: Number(args.oldFeeBps), newFeeBps: Number(args.newFeeBps) },
      });
      return;
    }

    case "AGENT_REGISTRY:StablecoinStakeIncreased":
    case "AGENT_REGISTRY:DaoTokenStakeIncreased": {
      const agentRecord = state.agents.get(lower(args.agent));
      if (agentRecord) {
        if (event.eventName === "StablecoinStakeIncreased") {
          agentRecord.stablecoinStake = args.newTotal;
        } else {
          agentRecord.daoTokenStake = args.newTotal;
        }
      }
      addLog(state, event, {
        agentAddress: args.agent,
        eventData: { newTotal: args.newTotal.toString() },
      });
      return;
    }

    case "AGENT_REGISTRY:AgentUnstaked": {
      const agentRecord = state.agents.get(lower(args.agent));
      if (agentRecord) {
        agentRecord.isActive = false;
        agentRecord.isAvailable = false;
        agentRecord.stablecoinStake = 0n;
        agentRecord.daoTokenStake = 0n;
      }
      state.stats.activeAgentsCount = Math.max(0, state.stats.activeAgentsCount - 1);
      addLog(state, event, {
        agentAddress: args.agent,
        eventData: {
          stablecoinAmount: args.stablecoinAmount.toString(),
          daoTokenAmount: args.daoTokenAmount.toString(),
        },
      });
      return;
    }

    case "AGENT_REGISTRY:AgentProfileUpdated": {
      const agentRecord = state.agents.get(lower(args.agent));
      if (agentRecord) {
        agentRecord.description = args.description;
        agentRecord.contact = args.contact;
      }
      addLog(state, event, {
        agentAddress: args.agent,
        eventData: { description: args.description, contact: args.contact },
      });
      return;
    }

    case "AGENT_REGISTRY:AgentAvailabilitySet": {
      const agentRecord = state.agents.get(lower(args.agent));
      if (agentRecord) agentRecord.isAvailable = args.available;
      addLog(state, event, {
        agentAddress: args.agent,
        eventData: { available: args.available },
      });
      return;
    }

    case "AGENT_REGISTRY:ResolutionRecorded": {
      const agentRecord = state.agents.get(lower(args.agent));
      if (agentRecord) {
        agentRecord.totalResolved += 1;
        agentRecord.lastEngagementTimestamp = timestamp;
      }
      addLog(state, event, {
        agentAddress: args.agent,
        eventData: { timedOut: args.timedOut },
      });
      return;
    }

    case "AGENT_REGISTRY:StablecoinSlashed":
    case "AGENT_REGISTRY:DaoTokenSlashed": {
      const agentRecord = state.agents.get(lower(args.agent));
      if (agentRecord) {
        if (event.eventName === "StablecoinSlashed") {
          agentRecord.stablecoinStake -= args.amount;
        } else {
          agentRecord.daoTokenStake -= args.amount;
        }
        agentRecord.totalSlashed += args.amount;
      }
      addLog(state, event, {
        agentAddress: args.agent,
        eventData: { amount: args.amount.toString(), recipient: args.recipient },
      });
      return;
    }

    // ============================================
    // ESCROW INSTANCES
    // ============================================

    case "ESCROW:SellerAccepted": {
      const escrowRecord = state.escrows.get(event.address);
      if (escrowRecord) {
        escrowRecord.state = "ACTIVE";
        escrowRecord.sellerAcceptedAt = args.timestamp;
      }
      addLog(state, event, {
        escrowAddress: event.address,
        userAddress: args.seller,
        eventData: { seller: args.seller, timestamp: args.timestamp.toString() },
      });
      return;
    }

    case "ESCROW:SellerDeclined": {
      const escrowRecord = state.escrows.get(event.address);
      if (escrowRecord) {
        escrowRecord.state = "REFUNDED";
        escrowRecord.resolvedAt = args.timestamp;
        escrowRecord.sellerDeclinedAt = args.timestamp;
        escrowRecord.buyerReceived = escrowRecord.amount;
        releaseTvl(state, escrowRecord.amount);
      }
      addLog(state, event, {
        escrowAddress: event.address,
        userAddress: args.seller,
        eventData: { seller: args.seller, timestamp: args.timestamp.toString() },
      });
      return;
    }

    case "ESCROW:EscrowCancelledExpired": {
      const escrowRecord = state.escrows.get(event.address);
      if (escrowRecord) {
        escrowRecord.state = "REFUNDED";
        escrowRecord.resolvedAt = timestamp;
        escrowRecord.cancelledExpiredAt = timestamp;
        escrowRecord.buyerReceived = args.amount;
        releaseTvl(state, escrowRecord.amount);
      }
      addLog(state, event, {
        escrowAddress: event.address,
        userAddress: args.buyer,
        eventData: { buyer: args.buyer, amount: args.amount.toString() },
      });
      return;
    }

    case "ESCROW:FulfillmentConfirmed": {
      const escrowRecord = state.escrows.get(event.address);
      if (escrowRecord) {
        escrowRecord.state = "FULFILLED";
        escrowRecord.fulfilledAt = args.timestamp;
      }
      addLog(state, event, {
        escrowAddress: event.address,
        userAddress: args.seller,
        eventData: { seller: args.seller, timestamp: args.timestamp.toString() },
      });
      return;
    }

    case "ESCROW:FundsReleased": {
      const escrowRecord = state.escrows.get(event.address);
      if (escrowRecord) {
        escrowRecord.state = "RELEASED";
        escrowRecord.resolvedAt = timestamp;
        escrowRecord.sellerReceived = args.amount;
        releaseTvl(state, escrowRecord.amount);
      }
      addLog(state, event, {
        escrowAddress: event.address,
        userAddress: args.to,
        eventData: { to: args.to, amount: args.amount.toString(), fee: args.fee.toString() },
      });
      return;
    }

    case "ESCROW:DisputeOpened": {
      const escrowRecord = state.escrows.get(event.address);
      if (escrowRecord) escrowRecord.state = "DISPUTED";
      addLog(state, event, {
        escrowAddress: event.address,
        userAddress: args.buyer,
        eventData: { buyer: args.buyer },
      });
      return;
    }

    case "ESCROW:AgentInvited": {
      const agentAddr = lower(args.agent);
      const escrowRecord = state.escrows.get(event.address);
      if (escrowRecord) {
        Object.assign(escrowRecord, {
          state: "AGENT_INVITED",
          agent: agentAddr,
          agentInvitedAt: timestamp,
          // State transition invalidates split negotiations
          splitProposer: null,
          proposedBuyerBps: null,
          proposedSellerBps: null,
          buyerApprovedSplit: null,
          sellerApprovedSplit: null,
        });
      }

      const caseId = `${agentAddr}-${event.address}`;
      state.agentCases.set(caseId, {
        id: caseId,
        agent: agentAddr,
        escrow: event.address,
        invitedAt: timestamp,
        resolvedAt: null,
        timedOut: false,
        feeEarned: null,
      });

      const agentRecord = state.agents.get(agentAddr);
      if (agentRecord) {
        agentRecord.activeCases += 1;
        agentRecord.lastEngagementTimestamp = timestamp;
      }

      addLog(state, event, {
        escrowAddress: event.address,
        agentAddress: args.agent,
        userAddress: args.inviter,
        eventData: { inviter: args.inviter, agent: args.agent },
      });
      return;
    }

    case "ESCROW:AgentResolved": {
      const escrowRecord = state.escrows.get(event.address);
      if (escrowRecord) {
        escrowRecord.state = "AGENT_RESOLVED";
        escrowRecord.resolvedAt = timestamp;
        // As both escrows pay it (v1 and v2 agentResolve): the agent's fee first, the split of what remains, the
        // seller gets the rounding remainder.
        const remaining = escrowRecord.amount - args.agentFeeAmount;
        escrowRecord.buyerReceived = (remaining * args.buyerBps) / 10000n;
        escrowRecord.sellerReceived = remaining - escrowRecord.buyerReceived;
        escrowRecord.agentFeeReceived = args.agentFeeAmount;

        if (escrowRecord.agent) {
          const agentCase = state.agentCases.get(`${escrowRecord.agent}-${event.address}`);
          if (agentCase) {
            agentCase.resolvedAt = timestamp;
            agentCase.feeEarned = args.agentFeeAmount;
          }
          const agentRecord = state.agents.get(escrowRecord.agent);
          if (agentRecord) {
            agentRecord.activeCases = Math.max(0, agentRecord.activeCases - 1);
            agentRecord.totalEarnings += args.agentFeeAmount;
          }
        }

        releaseTvl(state, escrowRecord.amount);
      }
      addLog(state, event, {
        escrowAddress: event.address,
        eventData: {
          buyerBps: Number(args.buyerBps),
          sellerBps: Number(args.sellerBps),
          agentFeeAmount: args.agentFeeAmount.toString(),
        },
      });
      return;
    }

    case "ESCROW:AgentTimedOut": {
      const agentAddr = lower(args.agent);
      const escrowRecord = state.escrows.get(event.address);
      if (escrowRecord) {
        escrowRecord.state = "DISPUTED";
        // The escrow sets agent = 0 (v1 and v2): nobody can be invited again, and the agent no longer carries this
        // deal for the MAV rule. The indexer kept the old agent here (zen.land's escrow page reads the agent on-chain
        // first, so it mostly hid that). The timed-out agent stays in agentCases (timedOut) and in the log.
        escrowRecord.agent = null;
      }

      const agentCase = state.agentCases.get(`${agentAddr}-${event.address}`);
      if (agentCase) agentCase.timedOut = true;

      const agentRecord = state.agents.get(agentAddr);
      if (agentRecord) agentRecord.activeCases = Math.max(0, agentRecord.activeCases - 1);

      addLog(state, event, {
        escrowAddress: event.address,
        agentAddress: args.agent,
        eventData: { agent: args.agent },
      });
      return;
    }

    case "ESCROW:Refunded": {
      const escrowRecord = state.escrows.get(event.address);
      if (escrowRecord) {
        // decline()/cancelExpired() emit their own event first and already
        // released TVL; avoid double-subtraction.
        const alreadyFinalized = TERMINAL_STATES.includes(escrowRecord.state);
        escrowRecord.state = "REFUNDED";
        escrowRecord.resolvedAt = timestamp;
        escrowRecord.buyerReceived = args.amount;
        // v2 orders refund their held fees with the amount (spec §4.3)
        escrowRecord.heldProtocolFee = 0n;
        escrowRecord.heldAssignmentFee = 0n;
        if (!alreadyFinalized) releaseTvl(state, escrowRecord.amount);
      }
      addLog(state, event, {
        escrowAddress: event.address,
        userAddress: args.buyer,
        eventData: { buyer: args.buyer, amount: args.amount.toString() },
      });
      return;
    }

    case "ESCROW:SplitProposed": {
      const escrowRecord = state.escrows.get(event.address);
      if (escrowRecord) {
        // Proposer auto-approves their own proposal
        const isBuyer = lower(args.proposer) === escrowRecord.buyer;
        escrowRecord.splitProposer = lower(args.proposer);
        escrowRecord.proposedBuyerBps = Number(args.buyerBps);
        escrowRecord.proposedSellerBps = Number(args.sellerBps);
        escrowRecord.buyerApprovedSplit = isBuyer;
        escrowRecord.sellerApprovedSplit = !isBuyer;
      }
      addLog(state, event, {
        escrowAddress: event.address,
        userAddress: args.proposer,
        eventData: {
          proposer: args.proposer,
          buyerBps: Number(args.buyerBps),
          sellerBps: Number(args.sellerBps),
        },
      });
      return;
    }

    case "ESCROW:SplitProposalCancelled": {
      const escrowRecord = state.escrows.get(event.address);
      if (escrowRecord) {
        escrowRecord.splitProposer = null;
        escrowRecord.proposedBuyerBps = null;
        escrowRecord.proposedSellerBps = null;
        escrowRecord.buyerApprovedSplit = null;
        escrowRecord.sellerApprovedSplit = null;
      }
      addLog(state, event, {
        escrowAddress: event.address,
        userAddress: args.previousProposer,
        eventData: {
          previousProposer: args.previousProposer,
          previousBuyerBps: Number(args.previousBuyerBps),
          previousSellerBps: Number(args.previousSellerBps),
        },
      });
      return;
    }

    case "ESCROW:SplitApproved": {
      const escrowRecord = state.escrows.get(event.address);
      if (escrowRecord) {
        if (lower(args.approver) === escrowRecord.buyer) {
          escrowRecord.buyerApprovedSplit = true;
        } else {
          escrowRecord.sellerApprovedSplit = true;
        }
      }
      addLog(state, event, {
        escrowAddress: event.address,
        userAddress: args.approver,
        eventData: { approver: args.approver },
      });
      return;
    }

    case "ESCROW:SplitExecuted": {
      const escrowRecord = state.escrows.get(event.address);
      if (escrowRecord) {
        Object.assign(escrowRecord, {
          state: "SPLIT",
          resolvedAt: timestamp,
          buyerReceived: args.buyerAmount,
          sellerReceived: args.sellerAmount,
          splitProposer: null,
          proposedBuyerBps: null,
          proposedSellerBps: null,
          buyerApprovedSplit: null,
          sellerApprovedSplit: null,
        });
        releaseTvl(state, escrowRecord.amount);
      }
      addLog(state, event, {
        escrowAddress: event.address,
        eventData: {
          buyerAmount: args.buyerAmount.toString(),
          sellerAmount: args.sellerAmount.toString(),
        },
      });
      return;
    }

    // ============================================
    // ESCROW v2 (open orders, held fees, seller claim)
    // ============================================

    case "ESCROW:SellerApplied": {
      const seller = lower(args.seller);
      const id = `${event.address}-${seller}`;
      state.applications.set(id, {
        id,
        escrow: event.address,
        seller,
        note: args.note,
        appliedAt: timestamp,
        withdrawnAt: null,
      });
      addLog(state, event, {
        escrowAddress: event.address,
        userAddress: args.seller,
        eventData: { seller: args.seller, note: args.note },
      });
      return;
    }

    case "ESCROW:ApplicationWithdrawn": {
      const application = state.applications.get(`${event.address}-${lower(args.seller)}`);
      if (application) application.withdrawnAt = timestamp;
      addLog(state, event, {
        escrowAddress: event.address,
        userAddress: args.seller,
        eventData: { seller: args.seller },
      });
      return;
    }

    case "ESCROW:SellerAssigned": {
      const escrowRecord = state.escrows.get(event.address);
      if (escrowRecord) {
        escrowRecord.seller = lower(args.seller);
        escrowRecord.state = "ACTIVE";
        escrowRecord.sellerAcceptedAt = timestamp;
      }
      addLog(state, event, {
        escrowAddress: event.address,
        userAddress: args.seller,
        eventData: { seller: args.seller },
      });
      return;
    }

    case "ESCROW:FeesPaid": {
      const escrowRecord = state.escrows.get(event.address);
      if (escrowRecord) {
        escrowRecord.heldProtocolFee = 0n;
        escrowRecord.heldAssignmentFee = 0n;
      }
      state.stats.totalFeesCollected += args.protocolFee;
      const agentRecord = state.agents.get(lower(args.agent));
      if (agentRecord) agentRecord.totalEarnings += args.assignmentFee;
      addLog(state, event, {
        escrowAddress: event.address,
        agentAddress: lower(args.agent) === ZERO_ADDRESS ? undefined : args.agent,
        eventData: {
          treasury: args.treasury,
          protocolFee: args.protocolFee.toString(),
          agent: args.agent,
          assignmentFee: args.assignmentFee.toString(),
        },
      });
      return;
    }

    case "ESCROW:OrderCancelled": {
      // Refunded follows in the same transaction and finalises the row.
      addLog(state, event, {
        escrowAddress: event.address,
        userAddress: args.buyer,
        eventData: { buyer: args.buyer, refunded: args.refunded.toString() },
      });
      return;
    }

    case "ESCROW:SellerClaimed": {
      // FundsReleased follows in the same transaction and finalises the row.
      addLog(state, event, {
        escrowAddress: event.address,
        userAddress: args.seller,
        eventData: { seller: args.seller, amount: args.amount.toString() },
      });
      return;
    }

    default:
      // Event has no indexer handler (e.g. ImplementationRegistered)
      return;
  }
}
