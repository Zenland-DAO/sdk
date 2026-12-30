/** The monthly cycle and its 30-day hold (core/docs/partners-spec.md §5.1). */
import { describe, expect, it } from "vitest";
import { nextPartnerCycle, partnerCycle, partnerCycleOfFee, PARTNER_HOLD_SECONDS } from "../../src/partners/cycles";

const t = (iso: string) => BigInt(Date.parse(iso) / 1000);

describe("partner cycles", () => {
  it("names, numbers and cut-offs", () => {
    expect(partnerCycle("2027-04")).toEqual({ name: "2027-04", number: 202704, cutoff: t("2027-04-01T00:00:00Z") });
    expect(partnerCycle(202712)).toEqual({ name: "2027-12", number: 202712, cutoff: t("2027-12-01T00:00:00Z") });
    for (const bad of ["2027-13", "2027-00", "27-04", "april"]) expect(() => partnerCycle(bad)).toThrow();
  });

  it("a fee counts in the first cycle whose cut-off is at least 30 days later", () => {
    // Window of 2027-04: (2027-03-01 − 30 d, 2027-04-01 − 30 d] = (2027-01-30, 2027-03-02].
    expect(partnerCycleOfFee(t("2027-03-02T00:00:00Z")).name).toBe("2027-04"); // the window's last second
    expect(partnerCycleOfFee(t("2027-03-02T00:00:01Z")).name).toBe("2027-05");
    expect(partnerCycleOfFee(t("2027-01-30T00:00:01Z")).name).toBe("2027-04");
    expect(partnerCycleOfFee(t("2027-01-30T00:00:00Z")).name).toBe("2027-03");
    // Over the year's end.
    expect(partnerCycleOfFee(t("2027-12-15T12:00:00Z")).name).toBe("2028-02");
    for (const iso of ["2027-01-01T00:00:00Z", "2027-02-28T23:59:59Z", "2028-02-29T10:00:00Z"]) {
      const fee = t(iso);
      const c = partnerCycleOfFee(fee);
      expect(c.cutoff - PARTNER_HOLD_SECONDS >= fee).toBe(true);
      const prev = partnerCycle(c.number % 100 === 1 ? (Math.floor(c.number / 100) - 1) * 100 + 12 : c.number - 1);
      expect(prev.cutoff - PARTNER_HOLD_SECONDS < fee).toBe(true);
    }
  });

  it("next cycle after now", () => {
    expect(nextPartnerCycle(t("2027-04-15T00:00:00Z")).name).toBe("2027-05");
    expect(nextPartnerCycle(t("2027-04-01T00:00:00Z")).name).toBe("2027-05"); // that cut-off is now: counting has begun
    expect(nextPartnerCycle(t("2027-03-31T23:59:59Z")).name).toBe("2027-04");
  });
});
