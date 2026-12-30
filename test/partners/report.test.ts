/**
 * The monthly report's pending amounts for the partner page (core/docs/partners-spec.md §5.6, §9). The fixture is a
 * real report.json written by core's monthly script in its local two-chain test (core
 * test/typescript/partners/PartnerCycle.test.ts with PARTNERS_REPORT_FIXTURE set): cycle 2027-04, where alice has
 * amounts below the minimum on two chains, bob-tg was released, and carol is dropped with her pending kept.
 */
import { describe, expect, it } from "vitest";
import report from "../fixtures/partners-report.json";
import { fetchPartnerReport, partnerReportOfCode, partnerReportUrl } from "../../src/partners";

describe("partner report", () => {
  it("lives next to the tree file", () => {
    expect(partnerReportUrl("https://raw.githubusercontent.com/Zenland-DAO/core/main/deploy/partners/cycles/2027-04/tree-base.json")).toBe(
      "https://raw.githubusercontent.com/Zenland-DAO/core/main/deploy/partners/cycles/2027-04/report.json",
    );
    expect(partnerReportUrl(report.chains.base.treeUri!)).toMatch(/\/2027-04\/report\.json$/);
  });

  it("a code's pending below the minimum, per chain id and token", () => {
    const alice = partnerReportOfCode(report, "alice")!;
    expect(alice.cycle).toBe("2027-04");
    expect(alice.dropped).toBe(false);
    expect(alice.amounts.map((a) => [a.chainId, a.symbol, a.pending, a.minimum, a.released])).toEqual([
      [31338, "USDC", 2_500_000n, 20_000_000n, 0n],
      [31337, "USDC", 15_000_000n, 20_000_000n, 0n],
    ]);
    expect(partnerReportOfCode(report, "bob-tg")!.amounts).toMatchObject([{ chainId: 31337, pending: 0n, released: 22_500_000n }]);
    expect(partnerReportOfCode(report, "carol")).toMatchObject({ dropped: true, amounts: [{ pending: 3_000_000n }] });
    expect(partnerReportOfCode(report, "nobody")).toBeNull();
  });

  it("refuses a file that isn't a report", () => {
    expect(() => partnerReportOfCode({ format: 2 }, "alice")).toThrow(/not a partner report/);
    expect(() => partnerReportOfCode(null, "alice")).toThrow();
  });

  it("fetches it from the tree's folder", async () => {
    const urls: string[] = [];
    const line = await fetchPartnerReport("https://example.org/cycles/2027-04/tree-arbitrum.json", "alice", async (url) => (urls.push(url), report));
    expect(urls).toEqual(["https://example.org/cycles/2027-04/report.json"]);
    expect(line!.amounts).toHaveLength(2);
  });
});
