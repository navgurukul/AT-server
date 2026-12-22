/**
 * Pure leave-year rules (ST-310 / ST-313 / ST-314). No DB access, so they are unit-tested directly.
 * Leave dates are stored at UTC midnight, so a date's leave year is its UTC year.
 */

export const HOURS_PER_DAY = 8;
const IST_OFFSET_MS = (5 * 60 + 30) * 60 * 1000;

export function yearOf(date: Date | string): number {
  if (typeof date === 'string' && /^\d{4}-\d{2}-\d{2}/.test(date)) {
    return Number(date.slice(0, 4));
  }
  return new Date(date).getUTCFullYear();
}

/** Current calendar year in IST. */
export function currentIstYear(now: Date = new Date()): number {
  return new Date(now.getTime() + IST_OFFSET_MS).getUTCFullYear();
}

/**
 * Pro-rata allocation (days) for a leave year. Joining on or before the 15th counts the
 * whole joining month, after the 15th counts half of it; result rounded down to 0.5.
 * Someone who joined in an earlier year gets the full allocation; a later year gets 0.
 */
export function proRataDays(baseDays: number, dateOfJoining: string, year: number): number {
  const [joinYear, joinMonth, joinDay] = dateOfJoining.slice(0, 10).split('-').map(Number);
  if (joinYear < year) return baseDays;
  if (joinYear > year) return 0;
  const eligibleMonths = joinDay <= 15 ? 12 - joinMonth + 1 : 12 - joinMonth + 0.5;
  return Math.floor((baseDays / 12) * eligibleMonths * 2) / 2;
}

/**
 * Year-end carry of one balance (hours). Carry = min(balance, cap), never below 0.
 * `remaining` stays in the old year (a negative balance stays there untouched);
 * `excess` is what is above the cap (listed for payout when the rule says so).
 */
export function carryForward(balanceHours: number, capDays: number): {
  carried: number;
  remaining: number;
  excess: number;
} {
  const cap = capDays * HOURS_PER_DAY;
  const carried = Math.max(0, Math.min(balanceHours, cap));
  return {
    carried,
    remaining: round2(balanceHours - carried),
    excess: Math.max(0, round2(balanceHours - cap)),
  };
}

/** Comp-off validity: 30 days before 1 Nov 2026, 60 days until 31 Dec 2026, 90 days from 1 Jan 2027. */
export function compOffExpiryDays(workDateKey: string): number {
  if (workDateKey < '2026-11-01') return 30;
  if (workDateKey < '2027-01-01') return 60;
  return 90;
}

/** Minimum hours worked on an off day for a half-day comp off: 3 h until 2026, 4.5 h from 2027. */
export function compOffHalfDayMinHours(workDateKey: string): number {
  return workDateKey < '2027-01-01' ? 3 : 4.5;
}

/**
 * End of the window in which last year's Casual Leave cannot be rejected or cancelled:
 * 07:00 IST on 26 Jan of `openedYear` (close of the salary cycle containing the year end).
 */
export function casualLockEnd(openedYear: number): Date {
  return new Date(Date.UTC(openedYear, 0, 26, 7, 0, 0, 0) - IST_OFFSET_MS);
}

/** Is the CL rejection lock active for leave dated in `leaveYear`? */
export function isCasualLockActive(
  now: Date,
  leaveYear: number,
  nextYearOpenedAt: Date | null | undefined,
): boolean {
  if (!nextYearOpenedAt) return false;
  return now >= nextYearOpenedAt && now < casualLockEnd(leaveYear + 1);
}

export type YearPart = { year: number; hours: number };

/**
 * Split a request's hours by leave year. Within one year: a single part.
 * Across years: `priorYearHours` go to the start year, the rest to the end year.
 */
export function balanceParts(
  startDate: Date | string,
  endDate: Date | string,
  hours: number,
  priorYearHours: number,
): YearPart[] {
  const startYear = yearOf(startDate);
  const endYear = yearOf(endDate);
  if (startYear === endYear || priorYearHours <= 0) {
    return [{ year: startYear === endYear ? startYear : endYear, hours }];
  }
  const rest = round2(hours - priorYearHours);
  return rest > 0
    ? [
        { year: startYear, hours: priorYearHours },
        { year: endYear, hours: rest },
      ]
    : [{ year: startYear, hours }];
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}
