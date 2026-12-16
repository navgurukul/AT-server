/**
 * Comp-off rules, by the date the person worked.
 *
 * Every rule set applies to work dates from its `from` date until the next one
 * starts, so work done in 2026 keeps the 2026 rules even if the timesheet is
 * filled in 2027.
 */

import { leavePolicyStart } from "../../../common/leave-policy/leave-policy-2027";

export type CompOffDuration = "half_day" | "full_day";

type CompOffValidity = { days: number } | { months: number };

interface CompOffRuleSet {
  /** First work date (YYYY-MM-DD) the rules apply to. */
  from: string;
  halfDayMinHours: number;
  fullDayMinHours: number;
  validity: CompOffValidity;
}

/** The rules before Leave Policy 2027, oldest first. */
const EARLIER_RULE_SETS: readonly CompOffRuleSet[] = [
  { from: "0000-01-01", halfDayMinHours: 3, fullDayMinHours: 6, validity: { days: 30 } },
  { from: "2026-11-01", halfDayMinHours: 3, fullDayMinHours: 6, validity: { days: 60 } },
];

/**
 * Leave Policy 2027: half day from 4.5 hours, to be used within 3 months. The policy gives no
 * figure for a full day; it stays at 6 hours.
 */
const POLICY_2027_RULES: Omit<CompOffRuleSet, "from"> = {
  halfDayMinHours: 4.5,
  fullDayMinHours: 6,
  validity: { months: 3 },
};

function toUtcDay(value: Date | string): Date {
  const date = new Date(value);
  return new Date(
    Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()),
  );
}

function ruleSetFor(workDate: Date | string): Omit<CompOffRuleSet, "from"> {
  const key = toUtcDay(workDate).toISOString().slice(0, 10);
  if (key >= leavePolicyStart()) {
    return POLICY_2027_RULES;
  }
  let match = EARLIER_RULE_SETS[0];
  for (const ruleSet of EARLIER_RULE_SETS) {
    if (ruleSet.from <= key) {
      match = ruleSet;
    }
  }
  return match;
}

/** What the hours worked on an off day earn, or null if they are too few. */
export function getCompOffDuration(
  workDate: Date | string,
  timesheetHours: number,
): CompOffDuration | null {
  const rules = ruleSetFor(workDate);
  if (timesheetHours >= rules.fullDayMinHours) {
    return "full_day";
  }
  if (timesheetHours >= rules.halfDayMinHours) {
    return "half_day";
  }
  return null;
}

/** The fewest hours on an off day that earn any comp-off. */
export function getCompOffMinHours(workDate: Date | string): number {
  return ruleSetFor(workDate).halfDayMinHours;
}

/** The end (UTC) of the last day the comp-off can be used. */
export function getCompOffExpiryAt(workDate: Date | string): Date {
  const { validity } = ruleSetFor(workDate);
  const expiry = toUtcDay(workDate);

  if ("months" in validity) {
    const day = expiry.getUTCDate();
    expiry.setUTCDate(1);
    expiry.setUTCMonth(expiry.getUTCMonth() + validity.months);
    // 30 November + 3 months is the last day of February, not early March.
    const lastDayOfMonth = new Date(
      Date.UTC(expiry.getUTCFullYear(), expiry.getUTCMonth() + 1, 0),
    ).getUTCDate();
    expiry.setUTCDate(Math.min(day, lastDayOfMonth));
  } else {
    expiry.setUTCDate(expiry.getUTCDate() + validity.days);
  }

  expiry.setUTCHours(23, 59, 59, 999);
  return expiry;
}
