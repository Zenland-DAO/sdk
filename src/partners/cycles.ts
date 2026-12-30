/**
 * The monthly partner cycle (core/docs/partners-spec.md §5.1). Cycle "2027-04" has its cut-off at
 * 2027-04-01T00:00:00Z and counts the fees paid in (previous cut-off − 30 days, cut-off − 30 days]. So a fee counts in
 * the first cycle whose cut-off is at least 30 days after it was paid (the 30-day hold). On-chain the cycle is the
 * number 202704. Times are unix seconds (block times).
 */

export const PARTNER_HOLD_SECONDS = 30n * 86_400n;

export interface PartnerCycle {
  /** "2027-04" */
  name: string;
  /** 202704, as `PartnerPayouts.setRoot` takes it */
  number: number;
  /** 00:00 UTC on the 1st of the month, unix seconds */
  cutoff: bigint;
}

function cycleAt(year: number, month: number): PartnerCycle {
  const d = new Date(Date.UTC(year, month - 1, 1));
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth() + 1;
  return { name: `${y}-${String(m).padStart(2, "0")}`, number: y * 100 + m, cutoff: BigInt(d.getTime() / 1000) };
}

/** The cycle with this name ("2027-04") or number (202704). */
export function partnerCycle(nameOrNumber: string | number): PartnerCycle {
  const s = String(nameOrNumber);
  const m = /^(\d{4})-?(\d{2})$/.exec(s);
  const month = m ? Number(m[2]) : 0;
  if (!m || month < 1 || month > 12) throw new Error(`not a cycle: ${s}`);
  return cycleAt(Number(m[1]), month);
}

/** The first cycle whose cut-off is at or after `time`. */
function firstCutoffAtOrAfter(time: bigint): PartnerCycle {
  const d = new Date(Number(time) * 1000);
  const thisMonth = cycleAt(d.getUTCFullYear(), d.getUTCMonth() + 1);
  return thisMonth.cutoff >= time ? thisMonth : cycleAt(d.getUTCFullYear(), d.getUTCMonth() + 2);
}

/** The cycle that counts a fee paid at `feeTime` (its 30-day hold over). */
export function partnerCycleOfFee(feeTime: bigint): PartnerCycle {
  return firstCutoffAtOrAfter(feeTime + PARTNER_HOLD_SECONDS);
}

/** The next cycle to be counted after `now` ("next payout: after the vote of <name>"). */
export function nextPartnerCycle(now: bigint): PartnerCycle {
  return firstCutoffAtOrAfter(now + 1n);
}
