/**
 * Which days a person can fill, and how much. These are the website's rules, so Claude can do
 * exactly what the person could do on the tracker page. TimesheetsService checks them again when
 * saving; knowing them here lets Claude explain a "no" and see that a day costs a lifeline before
 * anything is saved.
 *
 * Dates are YYYY-MM-DD strings, which also compare in date order.
 */

export const MIN_HOURS_PER_ENTRY = 0.5;
export const MAX_HOURS_PER_DAY = 12;
export const MAX_HOURS_WITH_HALF_DAY_LEAVE = 5.5;
export const PAST_WORKING_DAYS = 3;
export const AD_HOC_PROJECT = 'Ad-hoc tasks';
export const MAX_AD_HOC_HOURS = 2;
export const MIN_DESCRIPTION_LENGTH = 10;

const LOCKED_STATES = ['submitted', 'approved', 'locked'];

export interface DayFacts {
  date: string;
  isWorkingDay: boolean;
  /** Null when nothing was ever saved for the day. */
  sheet: { state: string; hours: number; editable: boolean } | null;
  leave: 'full_day' | 'half_day' | null;
}

export interface CycleFacts {
  /** The day STUB is on. Until 7 AM in India that is still yesterday. */
  today: string;
  start: string;
  end: string;
  lifelinesLeft: number;
  dateOfExit: string | null;
}

export type DayStatus =
  | { can_add_hours: false; why_not: string }
  | {
      can_add_hours: true;
      most_hours_to_add: number;
      uses_lifeline: boolean;
    };

export function businessDay(todayInIndia: Date, hourInIndia: number): string {
  const day = new Date(todayInIndia);
  if (hourInIndia < 7) {
    day.setUTCDate(day.getUTCDate() - 1);
  }
  return day.toISOString().slice(0, 10);
}

/** The third working day before today; days off in between can be filled too. */
export function earliestOpenDay(
  days: Pick<DayFacts, 'date' | 'isWorkingDay'>[],
  today: string,
): string {
  const workingDays = days
    .filter((day) => day.date < today && day.isWorkingDay)
    .map((day) => day.date)
    .sort()
    .slice(-PAST_WORKING_DAYS);
  return workingDays.length < PAST_WORKING_DAYS ? '' : workingDays[0];
}

export function isLocked(state: string): boolean {
  return LOCKED_STATES.includes(state);
}

export function dayStatus(
  day: DayFacts,
  cycle: CycleFacts,
  earliest: string,
): DayStatus {
  const no = (why_not: string): DayStatus => ({
    can_add_hours: false,
    why_not,
  });

  if (day.date > cycle.today) {
    return no('This day has not started yet in STUB.');
  }
  if (day.date < cycle.start || day.date > cycle.end) {
    return no('This day is outside the current salary cycle.');
  }
  if (cycle.dateOfExit && day.date > cycle.dateOfExit) {
    return no('This day is after the date of exit.');
  }
  if (day.leave === 'full_day') {
    return no('There is a full-day leave on this day.');
  }
  if (day.sheet && isLocked(day.sheet.state)) {
    return no(`The timesheet for this day is already ${day.sheet.state}.`);
  }
  if (day.sheet && !day.sheet.editable) {
    return no(
      'This day was saved earlier, and more can be added only until 7 AM on the day after that.',
    );
  }
  if (day.date < earliest) {
    return no(
      `Only the last ${PAST_WORKING_DAYS} working days can still be filled.`,
    );
  }

  const usesLifeline = !day.sheet && day.date < cycle.today;
  if (usesLifeline && cycle.lifelinesLeft <= 0) {
    return no(
      'A past day needs a lifeline, and none are left in this salary cycle.',
    );
  }

  const limit =
    day.leave === 'half_day'
      ? MAX_HOURS_WITH_HALF_DAY_LEAVE
      : MAX_HOURS_PER_DAY;
  const room = roundHours(limit - (day.sheet?.hours ?? 0));
  if (room < MIN_HOURS_PER_ENTRY) {
    return no(
      `This day already has the most hours it can take (${limit}${
        day.leave === 'half_day' ? ' with a half-day leave' : ''
      }).`,
    );
  }
  return {
    can_add_hours: true,
    most_hours_to_add: room,
    uses_lifeline: usesLifeline,
  };
}

/** Hours are stored with two decimals; this keeps 0.1 + 0.2 from becoming 0.30000000000000004. */
export function roundHours(hours: number): number {
  return Math.round(hours * 100) / 100;
}

/** Postgres cannot store \0. STUB joins a day's descriptions with commas, so no full stops at the end. */
export function cleanDescription(text: string): string {
  return text
    .split('\0')
    .join('')
    .trim()
    .replace(/[.\s]+$/, '');
}
