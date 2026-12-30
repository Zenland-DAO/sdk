/** The suffix bytes (core/docs/partners-spec.md §3.1) and the code format (§1.1). */
import { describe, expect, it } from "vitest";
import { Attribution } from "ox/erc8021";
import { hexToBytes, size, type Hex } from "viem";
import {
  isPartnerCodeFormat,
  parseSuffixFrom,
  partnerCodeAt,
  partnerSuffix,
} from "../../src/partners/suffix";
import { PARTNER_CODES } from "../../src/partners/deployments";

const ours = PARTNER_CODES.mainnet;
const CODES = ["alice", "bob-tg", "a1b", "x".repeat(20), "0-9", "abc", "freelance-ua-2027"];

describe("partnerSuffix", () => {
  it("is exactly ox's ERC-8021 schema 1 bytes, lower case, for both registries", () => {
    for (const registry of [PARTNER_CODES.mainnet, PARTNER_CODES.testnet, { address: "0x00000000000000000000000000000000000000C0" as const, chainId: 1 }]) {
      for (const code of CODES) {
        const expected = Attribution.toDataSuffix({ codes: [code], codeRegistry: registry }).toLowerCase();
        expect(partnerSuffix(code, registry)).toBe(expected);
        expect(Attribution.fromData(`0xdeadbeef${partnerSuffix(code, registry).slice(2)}`)).toMatchObject({ id: 1, codes: [code] });
      }
    }
  });

  it('"alice" is 46 bytes', () => {
    expect(size(partnerSuffix("alice", ours))).toBe(46);
  });

  it("refuses a code PartnerCodes would refuse for its format", () => {
    for (const bad of ["ab", "x".repeat(21), "Alice", "-ab", "ab-", "a--b", "a_b", "a b", "", "ал"]) {
      expect(() => partnerSuffix(bad, ours)).toThrow(/not a partner code/);
      expect(isPartnerCodeFormat(bad)).toBe(false);
    }
    for (const good of CODES) expect(isPartnerCodeFormat(good)).toBe(true);
  });
});

describe("reading suffixes", () => {
  const bytes = (...parts: Hex[]) => hexToBytes(`0x${parts.map((p) => p.slice(2)).join("")}`);
  const call: Hex = "0x11223344aabbccdd";

  it("reads our code right where the call ends", () => {
    expect(partnerCodeAt(bytes(call, partnerSuffix("alice", ours)), 8, ours)).toBe("alice");
  });

  it("not where the call ends → no code (a suffix must start exactly there)", () => {
    expect(partnerCodeAt(bytes(call, "0x00", partnerSuffix("alice", ours)), 8, ours)).toBeNull();
    expect(partnerCodeAt(bytes(call, partnerSuffix("alice", ours)), 7, ours)).toBeNull();
  });

  it("follows up to 3 suffixes: a wallet's own after ours, or before ours", () => {
    const base = Attribution.toDataSuffix({ codes: ["baseapp"] }) as Hex; // schema 0, another registry
    expect(partnerCodeAt(bytes(call, partnerSuffix("alice", ours), base), 8, ours)).toBe("alice");
    expect(partnerCodeAt(bytes(call, base, partnerSuffix("alice", ours)), 8, ours)).toBe("alice");
    expect(partnerCodeAt(bytes(call, base, base, partnerSuffix("alice", ours)), 8, ours)).toBe("alice");
    expect(partnerCodeAt(bytes(call, base, base, base, partnerSuffix("alice", ours)), 8, ours)).toBeNull();
  });

  it("first of ours wins", () => {
    expect(partnerCodeAt(bytes(call, partnerSuffix("alice", ours), partnerSuffix("bob-tg", ours)), 8, ours)).toBe("alice");
  });

  it("an unknown schema ends the search", () => {
    const unknown: Hex = `0x616263030280218021802180218021802180218021`; // "abc", length 3, schema 2
    expect(parseSuffixFrom(bytes(call, unknown), 8)).toMatchObject({ schema: 2, start: -1 });
    expect(partnerCodeAt(bytes(call, unknown, partnerSuffix("alice", ours)), 8, ours)).toBeNull();
  });

  it("not ours: another registry, the other network's registry, two codes, a code with a bad format", () => {
    const other = { address: "0x000000000000000000000000000000000000bEEF" as const, chainId: 8453 };
    expect(partnerCodeAt(bytes(call, partnerSuffix("alice", other)), 8, ours)).toBeNull();
    expect(partnerCodeAt(bytes(call, partnerSuffix("alice", PARTNER_CODES.testnet)), 8, ours)).toBeNull();
    const two = Attribution.toDataSuffix({ codes: ["alice", "bob"], codeRegistry: ours }).toLowerCase() as Hex;
    expect(partnerCodeAt(bytes(call, two), 8, ours)).toBeNull();
    const upper = Attribution.toDataSuffix({ codes: ["Alice"], codeRegistry: ours }).toLowerCase() as Hex;
    expect(partnerCodeAt(bytes(call, upper), 8, ours)).toBeNull();
  });

  it("parses schema 0 and schema 1 with their exact bounds", () => {
    const base = Attribution.toDataSuffix({ codes: ["baseapp"] }) as Hex;
    expect(parseSuffixFrom(bytes(call, base), 0)).toEqual({ start: 8, end: 8 + size(base), schema: 0, codes: ["baseapp"] });
    const s = partnerSuffix("alice", ours);
    expect(parseSuffixFrom(bytes(call, s), 0)).toMatchObject({ start: 8, end: 8 + size(s), schema: 1, codes: ["alice"], registry: ours });
  });

  it("truncated: a marker without enough bytes before it reads nothing", () => {
    const s = partnerSuffix("alice", ours);
    const cut = hexToBytes(s).subarray(10); // starts inside the registry address
    expect(partnerCodeAt(cut, 0, ours)).toBeNull();
  });
});
