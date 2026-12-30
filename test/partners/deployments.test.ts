/** The mainnet addresses a partner's money and codes depend on, pinned to what core deployed on 2026-12-30. */
import { describe, expect, it } from "vitest";
import { getAddress } from "viem";
import { PARTNER_CODES, PARTNER_DEPLOY_BLOCKS, PARTNER_PAYOUTS, partnerRegistryFor } from "../../src/partners/deployments";

describe("partner deployments", () => {
  it("mainnet: PartnerCodes on Base, one PartnerPayouts per live chain, none on Polygon", () => {
    expect(PARTNER_CODES.mainnet).toEqual({ address: "0x6F1C1e10B3F34EA6a889eE639304001C52750821", chainId: 8453 });
    expect(PARTNER_PAYOUTS[1]).toBe("0xEaa32254a13AE01BB7AE133e07458DCCDf7D9d25");
    expect(PARTNER_PAYOUTS[42161]).toBe("0x5c31737C36299F520874f0bcBb3006EB2CDD37DD");
    expect(PARTNER_PAYOUTS[8453]).toBe(PARTNER_PAYOUTS[42161]);
    expect(PARTNER_PAYOUTS[137]).toBeNull();
  });

  it("every address is checksummed and has a first block; mainnet and testnet registries never mix", () => {
    for (const [id, address] of Object.entries(PARTNER_PAYOUTS)) {
      if (!address) continue;
      expect(getAddress(address)).toBe(address);
      expect(PARTNER_DEPLOY_BLOCKS[Number(id)]![address.toLowerCase()]).toBeGreaterThan(0n);
    }
    for (const id of [1, 42161, 8453, 137]) expect(partnerRegistryFor(id)).toBe(PARTNER_CODES.mainnet);
    for (const id of [11155111, 421614, 84532]) expect(partnerRegistryFor(id)).toBe(PARTNER_CODES.testnet);
  });
});
