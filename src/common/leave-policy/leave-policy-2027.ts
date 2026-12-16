/**
 * The Leave Policy 2027 rules: who gets which leave, how much, and from when.
 *
 * This file only holds rules. The leave policy job (modules/leave-allocation) applies them to
 * the database, and modules/leaves uses them when someone asks for leave.
 */

/** The day the policy starts, unless LEAVE_POLICY_2027_FROM says otherwise. */
const POLICY_START = '2027-01-01';

/**
 * The first day the new rules apply (YYYY-MM-DD). Dev sets LEAVE_POLICY_2027_FROM to an earlier
 * day, to try the rules before they start for everyone. Production leaves it unset.
 */
export function leavePolicyStart(): string {
  const override = (process.env.LEAVE_POLICY_2027_FROM ?? '').trim();
  return /^\d{4}-\d{2}-\d{2}$/.test(override) ? override : POLICY_START;
}

/** Today's date in India (YYYY-MM-DD). */
export function todayInIndia(now: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(now);
}

export function isLeavePolicyOn(now: Date = new Date()): boolean {
  return todayInIndia(now) >= leavePolicyStart();
}

// ---------------------------------------------------------------------------
// Who is who

export type StaffKind = 'employee' | 'intern' | 'consultant' | 'part_time' | 'unknown';

/** Reads the employment type PnC writes in their sheet. */
export function staffKindOf(employmentType: string | null | undefined): StaffKind {
  const value = (employmentType ?? '').trim().toLowerCase().replace(/[^a-z]+/g, ' ').trim();
  if (!value) return 'unknown';
  // "consulant" is a spelling that exists in the data.
  if (/consult?ant|consulant/.test(value) || value === 'ftc') return 'consultant';
  if (/\bintern(ship|s)?\b|\bfellow(s|ship)?\b/.test(value) || /^(fti|cif|cii)s?$/.test(value)) {
    return 'intern';
  }
  if (/part time/.test(value)) return 'part_time';
  if (/^full time( employee)?$/.test(value) || value === 'fte') return 'employee';
  return 'unknown';
}

export function isAlumni(alumniStatus: string | null | undefined): boolean {
  return ['alumni', 'yes', 'true'].includes((alumniStatus ?? '').trim().toLowerCase());
}

// ---------------------------------------------------------------------------
// Leave types

export type LeaveKind =
  | 'privilege'
  | 'wellness'
  | 'intern'
  | 'casual'
  | 'learning'
  | 'vipassana_course'
  | 'vipassana_seva'
  | 'wedding'
  | 'bereavement'
  | 'exam'
  | 'election';

interface LeaveTypeLabels {
  name?: string | null;
  code?: string | null;
}

const clean = (value?: string | null) =>
  (value ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

const FAMILY_LEAVE = /maternity|paternity|parental|adopti|miscarriage|tubectomy|commissioning/;

/**
 * Which of the policy's leaves a row in leave_types is, by its name and then its code. Leaves
 * that PnC grants by hand (maternity and other family leave, SRS, leave without pay) and
 * comp-off give null: the leave policy job never touches their balances.
 */
export function leaveKindOf(leaveType: LeaveTypeLabels): LeaveKind | null {
  const name = clean(leaveType.name).replace(/ leaves?$/, '');
  const code = clean(leaveType.code).replace(/ leaves?$/, '');
  // Parental leave can have the code PL too.
  if (FAMILY_LEAVE.test(name)) return null;

  const match = (value: string): LeaveKind | null => {
    if (/^(privilege|privileged)$/.test(value)) return 'privilege';
    if (value === 'wellness') return 'wellness';
    if (value === 'intern') return 'intern';
    if (value === 'casual') return 'casual';
    if (/^(l d|l and d|lnd|learning|learning and development|learning development)$/.test(value)) {
      return 'learning';
    }
    if (/vipassana/.test(value)) return /seva|sewa/.test(value) ? 'vipassana_seva' : 'vipassana_course';
    if (value === 'wedding') return 'wedding';
    if (value === 'bereavement') return 'bereavement';
    if (/^exam(ination)?$/.test(value)) return 'exam';
    if (value === 'election' || value === 'election day') return 'election';
    return null;
  };

  const byShortCode: Record<string, LeaveKind> = { pl: 'privilege', wl: 'wellness', cl: 'casual' };
  return match(name) ?? match(code) ?? byShortCode[code] ?? null;
}

export function isSrsLeave(leaveType: LeaveTypeLabels): boolean {
  return /\bsrs\b|reassignment/.test(`${clean(leaveType.name)} ${clean(leaveType.code)}`);
}

const BLOCKED_IN_NOTICE: ReadonlySet<LeaveKind> = new Set([
  'privilege',
  'casual',
  'learning',
  'vipassana_course',
  'vipassana_seva',
  'wedding',
  'exam',
]);

/** Leave that can't be requested for someone's notice period. */
export function isBlockedInNotice(leaveType: LeaveTypeLabels): boolean {
  const kind = leaveKindOf(leaveType);
  return kind ? BLOCKED_IN_NOTICE.has(kind) : isSrsLeave(leaveType);
}

/** Leave types the policy adds. The job creates the ones an organisation doesn't have. */
export const NEW_LEAVE_TYPES: ReadonlyArray<{ code: string; name: string; description: string }> = [
  {
    code: 'PL',
    name: 'Privilege Leave',
    description: 'Planned time off: holidays, travel and rest. 13 days a year.',
  },
  {
    code: 'INTERN',
    name: 'Intern Leave',
    description: 'For interns and fellows: 1.5 days for every month.',
  },
  {
    code: 'MISCARRIAGE',
    name: 'Miscarriage Leave',
    description:
      '6 weeks after a miscarriage or medical termination. Needs a medical certificate.',
  },
  {
    code: 'MISCARRIAGE_PARTNER',
    name: 'Miscarriage Leave (Partner)',
    description: '1 week if your partner has a miscarriage.',
  },
  {
    code: 'TUBECTOMY',
    name: 'Tubectomy Leave',
    description: '2 weeks after the operation. Needs a medical certificate.',
  },
  {
    code: 'ADOPTION_MOTHER',
    name: 'Adoption Leave (Adoptive Mother)',
    description: '12 weeks from the day the child is handed over.',
  },
  {
    code: 'COMMISSIONING_MOTHER',
    name: 'Commissioning Mother Leave',
    description:
      '12 weeks from the day the child is handed over, for a child born through surrogacy.',
  },
];

// ---------------------------------------------------------------------------
// How much

const PRIVILEGE_DAYS = 13;
const WELLNESS_DAYS = 12;
const WORKING_DAYS_PER_PRIVILEGE_DAY = 20;
export const INTERN_DAYS_PER_MONTH = 1.5;
/** Full-time employees get the AFTER_PROBATION leaves once they have been here this long. */
export const PROBATION_DAYS = 90;

/** Given from the first day. Employees also get privilege and wellness leave, see below. */
const FROM_DAY_ONE: Record<'employee' | 'intern', Partial<Record<LeaveKind, number>>> = {
  employee: { bereavement: 5, election: 1 },
  intern: { bereavement: 3, election: 1 },
};
const EXAM_DAYS_FOR_ALUMNI = 5;

/** Not given during probation, and always the full amount. */
const AFTER_PROBATION: Partial<Record<LeaveKind, number>> = {
  learning: 4,
  vipassana_course: 10,
  vipassana_seva: 10,
  wedding: 5,
};

/** The full amount is there again each time it happens. */
export const PER_EVENT: ReadonlySet<LeaveKind> = new Set(['bereavement', 'wedding']);

export const AFTER_PROBATION_KINDS = Object.keys(AFTER_PROBATION) as LeaveKind[];

const halfDayDown = (days: number) => Math.floor(days * 2 + 1e-9) / 2;

/** A joiner's wellness leave: joining after the 15th counts that month as half. */
export function wellnessDaysForJoiner(joined: string): number {
  const month = Number(joined.slice(5, 7));
  const day = Number(joined.slice(8, 10));
  const months = 12 - month + (day <= 15 ? 1 : 0.5);
  return halfDayDown((WELLNESS_DAYS / 12) * months);
}

/** A joiner's privilege leave: 1 day for every 20 working days left in the year. */
export function privilegeDaysForJoiner(workingDaysLeftInYear: number): number {
  return Math.min(
    PRIVILEGE_DAYS,
    halfDayDown(workingDaysLeftInYear / WORKING_DAYS_PER_PRIVILEGE_DAY),
  );
}

export interface Person {
  staff: 'employee' | 'intern' | 'consultant';
  alumni: boolean;
  probationDone: boolean;
  /** For someone who joined after the policy started: their share of the year. */
  share?: { joined: string; workingDaysLeftInYear: number };
}

/** Days of each leave a person starts with. Monthly intern leave is added separately. */
export function entitlementDays(kind: LeaveKind, person: Person): number {
  if (person.staff === 'consultant') return 0;
  if (kind === 'exam') return person.alumni ? EXAM_DAYS_FOR_ALUMNI : 0;

  if (person.staff === 'employee') {
    if (kind === 'privilege') {
      return person.share
        ? privilegeDaysForJoiner(person.share.workingDaysLeftInYear)
        : PRIVILEGE_DAYS;
    }
    if (kind === 'wellness') {
      return person.share ? wellnessDaysForJoiner(person.share.joined) : WELLNESS_DAYS;
    }
    if (AFTER_PROBATION[kind] !== undefined) {
      return person.probationDone ? AFTER_PROBATION[kind]! : 0;
    }
  }
  return FROM_DAY_ONE[person.staff][kind] ?? 0;
}

const addDays = (day: string, days: number): string => {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
};

export function isProbationDone(joined: string | null, today: string): boolean {
  return joined === null || addDays(joined, PROBATION_DAYS) <= today;
}

/**
 * The months (YYYY-MM) an intern has earned leave for so far. Leave is added at the start of a
 * month. A month counts if they joined by the 15th and don't leave by the 15th, so three months
 * of internship always give 4.5 days.
 */
export function internLeaveMonths(params: {
  joined: string | null;
  leaves: string | null;
  today: string;
}): string[] {
  const months: string[] = [];
  const last = params.today.slice(0, 7);
  let [year, month] = leavePolicyStart().slice(0, 7).split('-').map(Number);

  for (;;) {
    const key = `${year}-${String(month).padStart(2, '0')}`;
    if (key > last) return months;
    const joinedInTime = !params.joined || params.joined <= `${key}-15`;
    const stillHere = !params.leaves || params.leaves > `${key}-15`;
    if (joinedInTime && stillHere) months.push(key);
    month += 1;
    if (month > 12) {
      month = 1;
      year += 1;
    }
  }
}
