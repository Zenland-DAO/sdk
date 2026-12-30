# Changelog

## 1.0.0 (2026-12-30)

Zenland v2, live on Ethereum, Arbitrum and Base (Polygon to follow): seller offers, buyer orders and an open market.
The SDK reads the chain directly (`createZenlandClient({ rpc: … })`).

### Added

- `client.v2`: offers, orders and order applications, published offers by the escrow they would create
  (`offersAt`, for short links `/d/<escrow>`; pure form `publishedOffersAt`), the open market (listings with their on-chain terms text),
  every deal a wallet is in on every chain (`userDeals`), typed v2 escrows, agents from `AgentRegistryV2` on Ethereum
  and their history (`agentHistory`), and the MAV rule across all chains (an agent's stake must cover the deal plus
  its open committed deals everywhere).
- Offer helpers: EIP-712 typed data, escrow address prediction, signature checks as the factory does them (EOA,
  ERC-1271, ERC-6492), offer links (format 3: packed and deflate-compressed with `fflate`, ~3× shorter for a
  smart-wallet seller; older format-2 links still open; one offer = one link), the terms document and `termsHash`, listing texts.
- Chains: Ethereum, Arbitrum, Base, Polygon (`V2_CHAINS`, `V2_FACTORY`, `V2_SIG_DEPLOYER`, `V2_AGENT_REGISTRY`,
  `SIG_DEPLOYERS`); a chain joins RPC mode once its factory's address and first block are known. The v2 factory is a
  new proxy on every chain, Ethereum included; Ethereum's v1
  factory is `V1_FACTORY` and keeps the deals made before v2.
- `ZenlandDeployment.escrowFactoryV1`: a chain can replay a v1 factory next to its v2 one (Ethereum);
  only its v1 events are read, and snapshots remember it. `buildDeployments` builds the deployment table.
- The testnet launch (new.zen.land): `V2_TESTNET_CHAINS` (Sepolia, Arbitrum Sepolia, Base Sepolia),
  `V2_TESTNET_FACTORY`, `V2_TESTNET_AGENT_REGISTRY`, `V1_TESTNET_AGENT_REGISTRY`, `V2_TESTNET_DAO`; filled by
  `fill-deployments.ts --testnet`. Not part of `V2_CHAINS`: zen.land never reads them.
- RPC mode replays v2 events (offers, orders, applications, held fees) next to v1 escrows, on the same factory
  (the testnet's upgraded v1 copy) or on two (Ethereum).
- Locked terms for private offers (`lockTerms`, `unlockTerms`, `offerPrivateText`, `newTermsKey`, `lockedTermsFit`):
  the terms saved on-chain encrypted (AES-256-GCM, `zl1.` texts), the key only in the short link's `#` part
  (`/d/<escrow>#<key>`); the store keeps up to 3 per private offer (`OfferRow.lockedTexts`). Frozen vectors in
  `test/fixtures/locked-terms-vectors.json`.
- `STATE_VERSION` export (now 9): snapshots saved by older versions are dropped and synced again.
- `scripts/fill-deployments.ts` (repository only): copies core's deployment records into `src/v2/chains.ts`,
  filling in the factory and 6492 helper once, refusing any record that disagrees with the SDK (factory, the v1
  factory, escrow v2, 6492 helper, tokens, accept time).
- First tests (vitest): v1 and v2 replays on anvil, offers, market, MAV, live testnet flows.
- Partner program helpers, **not live on any mainnet; addresses and terms may still change**: `partnerSuffix(code,
  registry)` (ERC-8021 schema 1 bytes to append to a paying call), `partnerCodeOfDeal` (which code a deal's creation
  transaction carries: EOA, EntryPoint v0.7/v0.8 user operations, the buyer's own wallet), `PartnerCodes` reads
  (`checkPartnerCode`, `readPartnerCode`, `partnerCodeOf`, `partnerPayoutHistory`), `PartnerPayouts` reads
  (`readPayoutsRoot`, `fetchPayoutTree` checked against the on-chain root, `readPayoutBalance`, `partnerClaims`), the
  monthly cycle (`partnerCycleOfFee`, `nextPartnerCycle`) and the partner page's estimate (`partnerDealFacts`,
  `findPartnerDeals`, `summarizePartner`). Addresses in `src/partners/deployments.ts` follow core's production build
  and move with any contract edit. `scripts/gen-partner-abis.mjs` regenerates the ABIs from core.

### Changed

- **The hosted indexer (`api.zen.land`) is retired** and answers 410, also for older SDK versions. Use `rpc`; the
  default `zenland` client is deprecated.
- Breaking type: `ZenlandDeployment.agentRegistry` is now `string | null`.
- `STATE_GROUPS.ACTIVE` also contains `"OPEN"` (a v2 order waiting for a seller).
- New dependency: `fflate`.
- v1 amounts after an agent's decision subtract the agent's fee first.
- An agent is cleared from a v1 escrow on timeout.
- RPC mode splits an `eth_getLogs` address list when the provider refuses that many addresses (publicnode takes 10),
  instead of failing the sync once a chain has more escrows than that, and keeps that cap for later syncs.

## 0.3.0

RPC mode caches its sync state: persisted storage, server snapshots, stale-while-revalidate (v1 escrows on Ethereum and Sepolia).
