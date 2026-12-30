/**
 * The decoder's rule 3 (b), user operations (src/partners/decode.ts), on real NYKNYC wallet transactions: Kernel 3.3
 * through EntryPoint v0.7, made by NYKNYC's own wallet code on an anvil fork of Base Sepolia with Zenland's testnet
 * factory and recorded in test/fixtures/partners-4337.json.
 */
import { describe, expect, it } from "vitest";
import { toEventSelector, type Address, type Hex } from "viem";
import { entryPoint07Abi } from "viem/account-abstraction";
import fixture from "../fixtures/partners-4337.json";
import { partnerCodeOfDeal, partnerDealsOfLogs, type PartnerLog } from "../../src/partners/decode";
import { PARTNER_CODES } from "../../src/partners/deployments";

const factory = fixture.factory as Address;
const registry = { address: fixture.registry.address as Address, chainId: fixture.registry.chainId };

describe("NYKNYC 4337 transactions", () => {
  it("names the testnet PartnerCodes as the registry", () => {
    expect(registry).toEqual(PARTNER_CODES.testnet);
  });

  for (const c of fixture.cases) {
    it(c.name, () => {
      const logs = c.logs as PartnerLog[];
      const tx = { from: c.tx.from as Address, to: c.tx.to as Address, input: c.tx.input as Hex };
      const deals = partnerDealsOfLogs(logs, factory);
      expect(deals).toHaveLength(c.expected.length);
      deals.forEach((deal, i) => {
        expect(partnerCodeOfDeal({ tx, logs, deal, factory, registry })).toEqual({
          kind: "code",
          code: c.expected[i]!.code,
          via: "userop",
        });
      });
    });
  }

  it("a failed op doesn't count: without its UserOperationEvent success the deal has no readable code", () => {
    const c = fixture.cases[2]!;
    const logs = c.logs as PartnerLog[];
    const tx = { from: c.tx.from as Address, to: c.tx.to as Address, input: c.tx.input as Hex };
    const [deal] = partnerDealsOfLogs(logs, factory);
    // Drop every UserOperationEvent: no op is known to have succeeded.
    const topic = toEventSelector(entryPoint07Abi.find((x) => x.type === "event" && x.name === "UserOperationEvent")!);
    const noEvents = logs.filter((l) => l.topics[0] !== topic);
    expect(noEvents.length).toBe(logs.length - 2);
    expect(partnerCodeOfDeal({ tx, logs: noEvents, deal: deal!, factory, registry })).toMatchObject({
      kind: "not-readable",
      reason: "not-from-buyer",
      registryBytes: true,
    });
  });

  it("the deal of another buyer in the same bundle is not this one's", () => {
    const c = fixture.cases[0]!;
    const logs = c.logs as PartnerLog[];
    const tx = { from: c.tx.from as Address, to: c.tx.to as Address, input: c.tx.input as Hex };
    const [deal] = partnerDealsOfLogs(logs, factory);
    const other = { ...deal!, buyer: "0x000000000000000000000000000000000000dEaD" as Address };
    expect(partnerCodeOfDeal({ tx, logs, deal: other, factory, registry }).kind).toBe("not-readable");
  });

  it("another registry reads no code", () => {
    const c = fixture.cases[0]!;
    const logs = c.logs as PartnerLog[];
    const tx = { from: c.tx.from as Address, to: c.tx.to as Address, input: c.tx.input as Hex };
    const [deal] = partnerDealsOfLogs(logs, factory);
    expect(partnerCodeOfDeal({ tx, logs, deal: deal!, factory, registry: PARTNER_CODES.mainnet })).toEqual({ kind: "none", via: "userop" });
  });
});
