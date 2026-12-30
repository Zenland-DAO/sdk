/**
 * verifyOfferSignature for a seller that has code decides as the factory (EscrowFactoryV2._signatureValid; audit A-22).
 * No chain: a stub RPC answers the reads.
 * - The ERC-1271 answer must be the whole 32-byte word `0x1626ba7e00…00` (OpenZeppelin's isValidERC1271SignatureNow),
 *   not only its first 4 bytes.
 * - A 6492 envelope for a deployed seller is judged by ERC-1271 on its inner signature alone; the envelope's call is
 *   never run (viem's validator would run it and ask again).
 */
import { describe, expect, it } from "vitest";
import {
  createClient,
  custom,
  decodeFunctionData,
  keccak256,
  parseAbi,
  serializeErc6492Signature,
  toHex,
  zeroAddress,
  type Address,
  type Hex,
} from "viem";
import { randomSalt, verifyOfferSignature, type Offer, type OfferContext } from "../../src/v2/offer";

const SELLER: Address = "0x5e11e5e11e5e11e5e11e5e11e5e11e5e11e5e11e";
const ctx: OfferContext = { chainId: 1, factory: "0xba2c6322fd59e2703a28d82db572950297600129" };
const erc1271 = parseAbi(["function isValidSignature(bytes32 hash, bytes signature) view returns (bytes4)"]);

const offer: Offer = {
  seller: SELLER,
  buyer: zeroAddress,
  token: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
  amount: 250_000_000n,
  agent: zeroAddress,
  agentAssignmentFeeBps: 0n,
  agentDisputeFeeBps: 0n,
  buyerProtectionTime: 3n * 86_400n,
  termsHash: keccak256(toHex("terms")),
  title: "Logo and brand kit",
  salt: randomSalt(),
  validUntil: 2_000_000_000n,
  version: 2n,
  openMarket: true,
};

const word = (hex: string) => `0x${hex.replace(/^0x/, "").padEnd(64, "0")}` as Hex;

/**
 * A deployed seller wallet. `isValidSignature` called on the seller answers `answer1271`; any other `eth_call`
 * (viem's deployless ERC-6492 validator, which has no `to`) answers `answerValidator`.
 */
function stubClient(answer1271: Hex, answerValidator: Hex = "0x00") {
  return createClient({
    transport: custom({
      async request({ method, params }: { method: string; params: unknown[] }) {
        if (method === "eth_chainId") return "0x1";
        if (method === "eth_getCode") return "0x6080";
        if (method === "eth_call") {
          const tx = params[0] as { to?: Address; data?: Hex; input?: Hex };
          const data = (tx.data ?? tx.input) as Hex;
          if (tx.to && tx.to.toLowerCase() === SELLER.toLowerCase()) {
            decodeFunctionData({ abi: erc1271, data }); // throws if not isValidSignature
            return answer1271;
          }
          return answerValidator;
        }
        throw new Error(`stub: ${method}`);
      },
    }),
  });
}

const sig65 = `0x${"11".repeat(32)}${"22".repeat(32)}1b` as Hex;

describe("verifyOfferSignature: a seller that has code", () => {
  it("a wallet that answers the exact magic word is valid", async () => {
    expect(await verifyOfferSignature(stubClient(word("1626ba7e")), offer, sig65, ctx)).toBe(true);
  });

  it("a wallet that answers no is refused", async () => {
    expect(await verifyOfferSignature(stubClient(word("ffffffff")), offer, sig65, ctx)).toBe(false);
  });

  it("an answer of 0x1626ba7e followed by other bytes is refused (OpenZeppelin compares the whole word)", async () => {
    const dirty = `0x1626ba7e${"00".repeat(27)}01` as Hex;
    expect(await verifyOfferSignature(stubClient(dirty), offer, sig65, ctx)).toBe(false);
  });

  it("a 6492 envelope for a deployed seller is judged by the wallet's own ERC-1271 alone, without its call", async () => {
    const envelope = serializeErc6492Signature({
      address: SELLER,
      data: "0x12345678", // e.g. prepare(): a call that makes the wallet say yes afterwards
      signature: sig65,
    });
    // The wallet says no today; viem's validator (any other eth_call) reports "valid after running the call".
    const client = stubClient(word("ffffffff"), `0x${"0".repeat(63)}1`);
    expect(await verifyOfferSignature(client, offer, envelope, ctx)).toBe(false);
  });
});

describe("verifyOfferSignature: a seller that has code, more answers", () => {
  it("a 6492 envelope for a deployed seller whose own ERC-1271 says yes to the inner signature is valid", async () => {
    const envelope = serializeErc6492Signature({ address: SELLER, data: "0x12345678", signature: sig65 });
    expect(await verifyOfferSignature(stubClient(word("1626ba7e")), offer, envelope, ctx)).toBe(true);
  });

  it("a short answer (only the 4 magic bytes) is refused", async () => {
    expect(await verifyOfferSignature(stubClient("0x1626ba7e"), offer, sig65, ctx)).toBe(false);
  });

  it("a longer answer whose first word is the exact magic is valid (OpenZeppelin reads the first word)", async () => {
    expect(await verifyOfferSignature(stubClient(`${word("1626ba7e")}${"ab".repeat(32)}` as Hex), offer, sig65, ctx)).toBe(true);
  });
});
