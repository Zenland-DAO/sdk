# @zenland/sdk

Official SDK for the Zenland escrow protocol: offers, orders, the open market and escrows on Ethereum, Arbitrum and Base (Polygon to follow), read straight from the chain through your own RPC endpoints.

## Installation

```bash
npm install @zenland/sdk
# or
yarn add @zenland/sdk
# or
pnpm add @zenland/sdk
```

## Usage

### Core SDK (Framework Agnostic)

The core SDK works in any JavaScript/TypeScript environment (Node.js, browsers, etc.):

```typescript
import { createZenlandClient } from '@zenland/sdk';

// Read from the chain: one entry per chain, with your own RPC endpoint (it must serve eth_getLogs for old
// blocks too; many free Ethereum endpoints don't)
const client = createZenlandClient({
  rpc: {
    chains: [
      { chainId: 1, rpcUrl: 'https://...' },
      { chainId: 42161, rpcUrl: 'https://...' },
      { chainId: 8453, rpcUrl: 'https://...' },
    ],
  },
});

// v2: offers waiting for a buyer, on every chain above
const offers = await client.v2!.marketOffers();

// Fetch escrows
const { items, totalCount } = await client.escrows.list({ limit: 10 });

// Fetch a specific escrow
const escrow = await client.escrows.getById('0x...');

// Fetch escrows for a user
const userEscrows = await client.escrows.getByUser('0x...', {
  states: ['ACTIVE', 'PENDING'],
});

// Fetch agents
const agents = await client.agents.list({ onlyActive: true });

// Fetch a specific agent
const agent = await client.agents.getById('0x...');

// Fetch protocol stats
const stats = await client.protocolStats.get();

// Fetch transaction logs for an escrow
const logs = await client.transactionLogs.getByEscrow('0x...');
```

The hosted indexer at `api.zen.land` is retired and answers 410, so a client needs `rpc`. `baseUrl` is only for a
Zenland indexer you host yourself.

### React Hooks

For React applications, use the React integration with built-in caching via React Query:

```tsx
import { ZenlandProvider, useEscrows, useAgent, useProtocolStats } from '@zenland/sdk/react';

// Wrap your app with the provider
function App() {
  return (
    <ZenlandProvider config={{ rpc: { chains: [{ chainId: 8453, rpcUrl: 'https://...' }] } }}>
      <MyComponent />
    </ZenlandProvider>
  );
}

// Use the hooks in your components
function MyComponent() {
  // Fetch escrows for a connected user
  const { data: escrows, isLoading } = useEscrows({
    address: '0x...', // User's wallet address
    role: 'buyer',    // Filter by role: 'all' | 'buyer' | 'seller' | 'agent'
    stateTab: 'ACTIVE', // Filter by state group
  });

  // Fetch a single agent
  const { data: agent } = useAgent('0x...');

  // Fetch protocol stats
  const { data: stats } = useProtocolStats();

  if (isLoading) return <div>Loading...</div>;

  return (
    <ul>
      {escrows?.items.map(escrow => (
        <li key={escrow.id}>{escrow.state}</li>
      ))}
    </ul>
  );
}
```

### Peer Dependencies for React

When using `@zenland/sdk/react`, you need to have these peer dependencies installed:

```bash
npm install react @tanstack/react-query
```

## API Reference

### Core Client

#### `createZenlandClient(config?)`

Creates a new Zenland SDK client.

```typescript
interface ZenlandClientConfig {
  rpc?: ZenlandRpcConfig; // Read from the chain (use this)
  baseUrl?: string; // A self-hosted indexer; the default, api.zen.land, is retired
}
```

#### RPC mode

With `rpc`, the client reads protocol events with `eth_getLogs` and builds the
same rows as the indexer in memory. The first sync scans the full history,
which is slow, so it can be cached:

```typescript
const client = createZenlandClient({
  rpc: {
    chains: [{ chainId: 1, rpcUrl: 'https://...' }],
    // Persist confirmed blocks; later sessions only fetch new blocks
    storage: window.localStorage,
    // Seed first visits from a server running `client.rpc.snapshot(chainId)`
    snapshotUrl: '/api/zenland/snapshot',
    // Answer with cached data at once, sync in the background
    staleWhileRevalidate: true,
  },
});

// Server route serving `snapshotUrl` (`?chainId=` is appended)
const snapshot = await serverClient.rpc?.snapshot(chainId); // JSON string
```

Only blocks older than `confirmations` (default 64) are cached, so reorgs never
end up in a snapshot. `client.subscribe(listener)` fires when a sync finds new
events; `ZenlandProvider` uses it to refetch Zenland queries.

#### v2: offers and orders

Contract spec: [`docs/v2-spec.md`](https://github.com/Zenland-DAO/core/blob/main/docs/v2-spec.md) in `Zenland-DAO/core`.

```typescript
import { V2_CHAINS, offerTypedData, randomSalt, encodeOfferLink, decodeOfferLink,
  checkOfferTerms, checkOfferAuthorisation, predictOfferEscrow, agentCoverage, readRegistryAgent } from '@zenland/sdk';

const ctx = { chainId: 8453, factory: V2_CHAINS.base.factory! };
const offer = { seller, buyer: zeroAddress, token, amount, agent, /* … */ salt: randomSalt(), version: 2n, openMarket: false };
const signature = await walletClient.signTypedData({ account, ...offerTypedData(offer, ctx) }); // EOA, 1271 or 6492
const link = encodeOfferLink({ chainId: ctx.chainId, offer, signature, terms: "" }); // compressed, URL-safe

// Buyer side: decode, check the terms and the seller's authorisation (revoked / approved on-chain / signature)
const { chainId, offer: o, signature: sig } = decodeOfferLink(link);
checkOfferTerms(o, { now, taker });                         // [] = the terms are fine; a set o.buyer means only that wallet can accept
await checkOfferAuthorisation(baseClient, o, sig, ctx);    // { authorised, status, signatureValid }

// MAV rule: the agent's stake (Ethereum registry) covers this deal + its committed deals on all chains
// (MAV = the maximum value of deals an agent's stake can cover)
// (ACTIVE, FULFILLED, DISPUTED, AGENT_INVITED; an OPEN or PENDING order has no seller bound yet and doesn't count)
agentCoverage({ agent: await readRegistryAgent(ethClient, registry, o.agent), deal, openDeals });
```

A chain is live when its `factoryStartBlock` in `V2_CHAINS` isn't `null`. Polygon's still is.

**`client.v2` (RPC mode):** the same reads over every configured chain. Rows keep bigints (not the GraphQL string
shape) and are copies.

```typescript
const client = createZenlandClient({ rpc: { chains: [{ chainId: 1, rpcUrl }, { chainId: 8453, rpcUrl: baseRpc }] } });

await client.v2!.marketOffers();                 // open-market offers on all chains ({ chainId } narrows)
await client.v2!.marketOrders();                 // open buyer orders waiting for a seller
await client.v2!.applications(order, 8453);      // sellers applying to an order
await client.v2!.escrow(address, 8453);          // pass chainId: one creator + salt = one address on every chain
await client.v2!.agents();                       // AgentRegistryV2 on Ethereum (getAgentList + one multicall)
await client.v2!.agentCoverage({ agent, deal: { chainId: 8453, amount, decimals: 6 } }); // MAV over all chains
```

The registry defaults to `V2_AGENT_REGISTRY` read through the chain 1 entry (`agentRegistry: { chainId, address,
rpcUrl? }` overrides it). **Without a chain 1 entry `agents()` is empty**, because the registry lives on Ethereum. Configure every chain Zenland
is on, or the MAV rule under-counts the agent's open deals.

#### `zenland`

Deprecated: a client for the retired hosted indexer. Its reads fail with HTTP 410.

### Escrows

```typescript
// List escrows with filters
client.escrows.list({
  limit?: number,
  offset?: number,
  buyer?: string,
  seller?: string,
  agent?: string,
  user?: string,     // Search across all roles
  state?: string,
  states?: string[], // Multiple states
});

// Get a single escrow
client.escrows.getById(id: string);

// Get escrows for a user (all roles)
client.escrows.getByUser(address: string, options?);

// Get escrows by state group
client.escrows.getByStateGroup('ACTIVE' | 'IN_DISPUTE' | 'COMPLETED', options?);
```

### Agents

```typescript
// List agents
client.agents.list({
  limit?: number,
  offset?: number,
  onlyActive?: boolean,
  onlyAvailable?: boolean,
});

// Get a single agent
client.agents.getById(id: string);

// Get available agents
client.agents.getAvailable(options?);
```

### Protocol Stats

```typescript
// Get global protocol statistics
client.protocolStats.get();

// Get raw stats (without BigInt conversion)
client.protocolStats.getRaw();
```

### Transaction Logs

```typescript
// List transaction logs
client.transactionLogs.list({
  escrowAddress?: string,
  limit?: number,
  offset?: number,
});

// Get logs for an escrow
client.transactionLogs.getByEscrow(escrowAddress: string, options?);

// Parse event data
client.transactionLogs.parseEventData(eventData: string);
```

## State Groups

Escrows can be filtered by state groups:

```typescript
import { STATE_GROUPS } from '@zenland/sdk';

// STATE_GROUPS.ACTIVE = ['OPEN', 'PENDING', 'ACTIVE', 'FULFILLED']
// STATE_GROUPS.IN_DISPUTE = ['DISPUTED', 'AGENT_INVITED']
// STATE_GROUPS.COMPLETED = ['RELEASED', 'AGENT_RESOLVED', 'REFUNDED', 'SPLIT']
```

## Error Handling

```typescript
import { ZenlandGraphQLError, ZenlandRequestError } from '@zenland/sdk';

try {
  const escrow = await client.escrows.getById('0x...');
} catch (error) {
  if (error instanceof ZenlandGraphQLError) {
    console.error('GraphQL errors:', error.errors);
  } else if (error instanceof ZenlandRequestError) {
    console.error('Request failed:', error.status, error.statusText);
  }
}
```

## TypeScript

The SDK is fully typed. You can import types directly:

```typescript
import type {
  GqlEscrow,
  GqlAgent,
  GqlProtocolStats,
  GqlEscrowPage,
  GqlAgentPage,
} from '@zenland/sdk';
```

## License

MIT
