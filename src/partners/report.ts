/**
 * The monthly report's numbers the partner page shows (core/docs/partners-spec.md §5.6, §9): what a code still has
 * pending below the minimum, per chain and token. Written by core's `deploy/partners/cycle.ts run` as `report.json`,
 * published next to the tree files, so its URL is the tree URL of the latest `RootSet` with `report.json` as the file
 * name (no backend, Z2).
 *
 * Only the fields read here are typed; core's `deploy/partners/cycle-count.ts` `Report` is the full format. A report
 * is not checked against the chain (it carries no root zen.land could compare for pending amounts): it is shown as
 * "pending, per the <cycle> report", never as money that can be claimed. Claims come from the tree (payouts.ts).
 */

import { getAddress, type Address } from "viem";

export interface PartnerReportAmount {
  chainId: number;
  token: Address;
  symbol: string;
  /** Carried to the next cycle: below the minimum, or the code is dropped. Token units. */
  pending: bigint;
  /** Released only at or above this. Token units. */
  minimum: bigint;
  /** Released to the payout address in this cycle (now in the tree). Token units. */
  released: bigint;
}

export interface PartnerReportOfCode {
  /** "2027-04" */
  cycle: string;
  /** The DAO dropped the code: nothing is released while it stays dropped. */
  dropped: boolean;
  amounts: PartnerReportAmount[];
}

interface ReportJson {
  format: number;
  cycle: string;
  chains: Record<string, { chainId: number }>;
  codes: {
    code: string;
    dropped: boolean;
    amounts: { chain: string; token: string; symbol: string; minimum: string; released: string; pending: string }[];
  }[];
}

/** Where the report of the cycle whose tree is at `treeUri` lives: the same folder, file `report.json`. */
export function partnerReportUrl(treeUri: string): string {
  const slash = treeUri.lastIndexOf("/");
  if (slash < 0) throw new Error(`not a URL: ${treeUri}`);
  return `${treeUri.slice(0, slash + 1)}report.json`;
}

/** `code`'s line of a report (null when the report doesn't name it). Throws on a file that isn't a format-1 report. */
export function partnerReportOfCode(report: unknown, code: string): PartnerReportOfCode | null {
  const r = report as ReportJson;
  if (r?.format !== 1 || typeof r.cycle !== "string" || !Array.isArray(r.codes) || typeof r.chains !== "object") {
    throw new Error("not a partner report (format 1)");
  }
  const c = r.codes.find((x) => x.code === code);
  if (!c) return null;
  return {
    cycle: r.cycle,
    dropped: c.dropped,
    amounts: c.amounts.map((a) => {
      const chainId = r.chains[a.chain]?.chainId;
      if (chainId === undefined) throw new Error(`report: no chain "${a.chain}"`);
      return {
        chainId,
        token: getAddress(a.token),
        symbol: a.symbol,
        pending: BigInt(a.pending),
        minimum: BigInt(a.minimum),
        released: BigInt(a.released),
      };
    }),
  };
}

/** Fetches the report next to `treeUri` and returns `code`'s line. `fetchJson` defaults to `fetch`. */
export async function fetchPartnerReport(
  treeUri: string,
  code: string,
  fetchJson: (url: string) => Promise<unknown> = async (url) => {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
    return res.json();
  },
): Promise<PartnerReportOfCode | null> {
  return partnerReportOfCode(await fetchJson(partnerReportUrl(treeUri)), code);
}
