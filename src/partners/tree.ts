/**
 * The payout tree of one PartnerPayouts contract (core/docs/partners-spec.md §6.2), read back from the file the
 * monthly script publishes (`tree-<chain>.json`, OpenZeppelin `StandardMerkleTree.dump()` format "standard-v1") at the
 * URL of the latest `RootSet`. zen.land takes a partner's proof from here.
 *
 * Rules (each tested, also against @openzeppelin/merkle-tree):
 * - Leaf values: [chain id, PartnerPayouts address, account, token, cumulative amount] with the types below; leaf =
 *   keccak256(keccak256(abi.encode(values))), a node = keccak256 of its two children sorted. Same as the contract.
 * - A tree is used only when every node is consistent, every leaf has exactly one value, the root equals the one
 *   on-chain (`root()`), and every leaf names this chain and this contract. Otherwise `loadPayoutTree` throws: a
 *   wrong file must never produce a proof (it would revert anyway, but the page must say why).
 */

import { concat, encodeAbiParameters, getAddress, isAddressEqual, keccak256, type Address, type Hex } from "viem";

export const PAYOUT_LEAF_TYPES = ["uint256", "address", "address", "address", "uint256"] as const;

/** `StandardMerkleTree.dump()` of a payout tree. */
export interface PayoutTreeDump {
  format: "standard-v1";
  leafEncoding: string[];
  tree: Hex[];
  values: { value: [string, string, string, string, string]; treeIndex: number }[];
}

export interface PayoutLeaf {
  account: Address;
  token: Address;
  /** Everything owed to `account` in `token` since the program began. */
  cumulative: bigint;
  proof: Hex[];
}

export interface PayoutTree {
  root: Hex;
  chainId: number;
  payouts: Address;
  leaves: PayoutLeaf[];
}

export function payoutLeafHash(chainId: number | bigint, payouts: Address, account: Address, token: Address, cumulative: bigint): Hex {
  const encoded = encodeAbiParameters(
    PAYOUT_LEAF_TYPES.map((type) => ({ type })),
    [BigInt(chainId), payouts, account, token, cumulative],
  );
  return keccak256(keccak256(encoded));
}

function hashPair(a: Hex, b: Hex): Hex {
  return BigInt(a) < BigInt(b) ? keccak256(concat([a, b])) : keccak256(concat([b, a]));
}

/**
 * Checks a dumped tree against the chain and returns every leaf with its proof. `root` = `PartnerPayouts.root()` on
 * `chainId` for contract `payouts`. Throws with the reason when the file can't be trusted.
 */
export function loadPayoutTree(dump: PayoutTreeDump, expected: { chainId: number; payouts: Address; root: Hex }): PayoutTree {
  if (dump.format !== "standard-v1") throw new Error(`payout tree: unknown format ${String(dump.format)}`);
  if (JSON.stringify(dump.leafEncoding) !== JSON.stringify(PAYOUT_LEAF_TYPES)) throw new Error("payout tree: wrong leaf types");
  const tree = dump.tree.map((h) => h.toLowerCase() as Hex);
  const n = tree.length;
  if (n === 0 || n % 2 === 0) throw new Error("payout tree: not a complete binary tree");
  for (let i = 0; 2 * i + 2 < n; i++) {
    if (tree[i] !== hashPair(tree[2 * i + 1]!, tree[2 * i + 2]!)) throw new Error(`payout tree: node ${i} doesn't match its children`);
  }
  if (tree[0] !== expected.root.toLowerCase()) throw new Error("payout tree: its root isn't the contract's root");
  const firstLeaf = (n - 1) / 2;
  if (dump.values.length !== n - firstLeaf) throw new Error("payout tree: leaves and values don't match");
  const seenIndex = new Set<number>();
  const seenKey = new Set<string>();
  const leaves = dump.values.map(({ value, treeIndex }) => {
    if (!Number.isInteger(treeIndex) || treeIndex < firstLeaf || treeIndex >= n || seenIndex.has(treeIndex)) {
      throw new Error(`payout tree: bad leaf index ${treeIndex}`);
    }
    seenIndex.add(treeIndex);
    const [chainId, payouts, account, token, cumulative] = value;
    if (BigInt(chainId) !== BigInt(expected.chainId) || !isAddressEqual(payouts as Address, expected.payouts)) {
      throw new Error("payout tree: a leaf names another chain or contract");
    }
    const leaf = payoutLeafHash(BigInt(chainId), payouts as Address, account as Address, token as Address, BigInt(cumulative));
    if (leaf !== tree[treeIndex]) throw new Error(`payout tree: leaf ${treeIndex} doesn't match its value`);
    const key = `${account.toLowerCase()}:${token.toLowerCase()}`;
    if (seenKey.has(key)) throw new Error(`payout tree: two leaves for ${key}`);
    seenKey.add(key);
    const proof: Hex[] = [];
    for (let i = treeIndex; i > 0; i = Math.floor((i - 1) / 2)) proof.push(tree[i % 2 === 1 ? i + 1 : i - 1]!);
    return { account: getAddress(account), token: getAddress(token), cumulative: BigInt(cumulative), proof };
  });
  return { root: tree[0]!, chainId: expected.chainId, payouts: getAddress(expected.payouts), leaves };
}

/** The leaf for (account, token), or undefined when the tree owes it nothing. */
export function payoutLeafOf(tree: PayoutTree, account: Address, token: Address): PayoutLeaf | undefined {
  return tree.leaves.find((l) => isAddressEqual(l.account, account) && isAddressEqual(l.token, token));
}
