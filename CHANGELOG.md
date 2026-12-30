# Changelog

## 1.1.0 (2026-12-30)

The partner program is live on Ethereum, Arbitrum and Base (Polygon to follow).

### Added

- Mainnet addresses and first blocks: `PARTNER_CODES.mainnet` (Base, the address 1.0.0 already carried),
  `PARTNER_PAYOUTS` for Ethereum, Arbitrum and Base, and `PARTNER_DEPLOY_BLOCKS` for all of them. Polygon's payout
  contract stays `null` until Zenland's v2 contracts are there.

### Changed

- The partner helpers are stable now. No function or type changed since 1.0.0.

## 1.0.0 (2026-12-30)

Zenland v2, live on Ethereum, Arbitrum and Base (Polygon to follow): seller offers, buyer orders and an open market.
The SDK reads the chain directly (`createZenlandClient({ rpc: … })`).

### Added

- **RPC mode for v2** (`createZenlandClient({ rpc: … })`): `client.v2` reads offers, buyer orders and applications, the
  open market with its terms texts, every deal of a wallet on every chain (`userDeals`), and agents with their history.
  `offersAt` finds a published offer by the escrow address it would create, for short links (`/d/<escrow>`).
- **Agent coverage** (`agentCoverage`, the MAV rule): whether an agent's stake covers a deal on top of its other
  committed deals on all chains. MAV is the maximum value of deals an agent's stake can cover.
- **Offer helpers:** EIP-712 typed data, escrow address prediction, signature checks that match the factory (EOA,
  ERC-1271, ERC-6492), compact offer links (`encodeOfferLink`, `decodeOfferLink`), the terms document and `termsHash`.
- **Locked terms** for private offers and orders (`lockTerms`, `unlockTerms`, `offerPrivateText`, `orderPrivateText`,
  `newTermsKey`, `lockedTermsFit`): the terms are saved on-chain encrypted (AES-256-GCM), and the key is only in the
  link's `#` part.
- **Chains and addresses:** `V2_CHAINS`, `V2_FACTORY`, `V2_AGENT_REGISTRY`, `V2_SIG_DEPLOYER`, and `V1_FACTORY` for deals
  made on Ethereum before v2. The v2 factory has the same address on every chain. Testnets (Sepolia, Arbitrum Sepolia,
  Base Sepolia) are in `V2_TESTNET_CHAINS` and are never mixed into `V2_CHAINS`.
- `ZenlandDeployment.escrowFactoryV1` lets one chain show the deals of a v1 factory next to its v2 one (Ethereum);
  `buildDeployments` builds the deployment table.
- `STATE_VERSION`: the snapshot format (now 9). Snapshots saved by older versions are dropped and synced again.
- **Partner program helpers** (the contracts went live with 1.1.0): `partnerSuffix` (ERC-8021
  bytes to append to a paying call), `partnerCodeOfDeal` (the code a deal's transaction carries), reads of `PartnerCodes`
  and `PartnerPayouts`, the monthly cycle, and a partner's deals and estimated earnings (`findPartnerDeals`,
  `summarizePartner`).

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
