/** Reading a payout tree file (core/docs/partners-spec.md §6.2), checked against @openzeppelin/merkle-tree. */
import { describe, expect, it } from "vitest";
import { StandardMerkleTree } from "@openzeppelin/merkle-tree";
import type { Address, Hex } from "viem";
import { loadPayoutTree, payoutLeafOf, PAYOUT_LEAF_TYPES, type PayoutTreeDump } from "../../src/partners/tree";

const CHAIN = 8453;
const PAYOUTS: Address = "0x4a28a6eE1689c09D6CEAE600fF6e2fe5f7Eb00C3";
const USDC: Address = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const USDT: Address = "0xfde4C96c8593536E31F229EA8f37b2ADa2699bb2";
const account = (i: number) => `0x${(i + 1).toString(16).padStart(40, "0")}` as Address;

function ozTree(n: number, chainId = CHAIN, payouts: Address = PAYOUTS) {
  const values = Array.from({ length: n }, (_, i) => [
    String(chainId),
    payouts.toLowerCase(),
    account(i),
    (i % 3 === 0 ? USDT : USDC).toLowerCase(),
    String(1_000_000n * BigInt(i + 1) + 7n),
  ]);
  return StandardMerkleTree.of(values, [...PAYOUT_LEAF_TYPES]);
}

describe("loadPayoutTree", () => {
  for (const n of [1, 2, 3, 7, 37]) {
    it(`${n} leaves: same proofs as OpenZeppelin's, every one verifies`, () => {
      const oz = ozTree(n);
      const tree = loadPayoutTree(oz.dump() as PayoutTreeDump, { chainId: CHAIN, payouts: PAYOUTS, root: oz.root as Hex });
      expect(tree.leaves).toHaveLength(n);
      for (const [i, v] of oz.entries()) {
        const leaf = payoutLeafOf(tree, v[2] as Address, v[3] as Address)!;
        expect(leaf.cumulative).toBe(BigInt(v[4]));
        expect(leaf.proof).toEqual(oz.getProof(i));
        expect(StandardMerkleTree.verify(oz.root, [...PAYOUT_LEAF_TYPES], v, leaf.proof)).toBe(true);
      }
      expect(payoutLeafOf(tree, account(n + 5), USDC)).toBeUndefined();
    });
  }

  it("refuses a file that doesn't match the chain's root", () => {
    const oz = ozTree(5);
    expect(() => loadPayoutTree(oz.dump() as PayoutTreeDump, { chainId: CHAIN, payouts: PAYOUTS, root: ozTree(6).root as Hex })).toThrow(/root/);
  });

  it("refuses leaves for another chain or another contract", () => {
    const other = ozTree(4, 42161);
    expect(() => loadPayoutTree(other.dump() as PayoutTreeDump, { chainId: CHAIN, payouts: PAYOUTS, root: other.root as Hex })).toThrow(/another chain/);
    const otherContract = ozTree(4, CHAIN, "0x9d34f61Db61d513f7246A665b2EE0b75e302c243");
    expect(() =>
      loadPayoutTree(otherContract.dump() as PayoutTreeDump, { chainId: CHAIN, payouts: PAYOUTS, root: otherContract.root as Hex }),
    ).toThrow(/another chain or contract/);
  });

  it("refuses an edited amount, an edited node, a hidden leaf, a wrong format", () => {
    const oz = ozTree(6);
    const root = oz.root as Hex;
    const ok = () => structuredClone(oz.dump()) as PayoutTreeDump;
    const exp = { chainId: CHAIN, payouts: PAYOUTS, root };
    expect(() => loadPayoutTree(ok(), exp)).not.toThrow();

    const amount = ok();
    amount.values[2]!.value[4] = "999999999999";
    expect(() => loadPayoutTree(amount, exp)).toThrow(/doesn't match its value/);

    const node = ok();
    node.tree[3] = `0x${"11".repeat(32)}`;
    expect(() => loadPayoutTree(node, exp)).toThrow(/node/);

    const hidden = ok();
    hidden.values.pop();
    expect(() => loadPayoutTree(hidden, exp)).toThrow(/leaves and values/);

    const dup = ok();
    dup.values[1]!.treeIndex = dup.values[0]!.treeIndex;
    expect(() => loadPayoutTree(dup, exp)).toThrow(/leaf index/);

    expect(() => loadPayoutTree({ ...ok(), format: "simple-v1" as "standard-v1" }, exp)).toThrow(/format/);
    expect(() => loadPayoutTree({ ...ok(), leafEncoding: ["address", "uint256"] }, exp)).toThrow(/leaf types/);
  });
});
