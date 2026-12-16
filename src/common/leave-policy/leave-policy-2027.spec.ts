import { strict as assert } from 'node:assert';
import { test } from 'node:test';

import {
  Person,
  casualCarryLimitDays,
  entitlementDays,
  internLeaveMonths,
  isLeavePolicyOn,
  isProbationDone,
  leaveKindOf,
  leaveYearStart,
  privilegeDaysForJoiner,
  splitAtLimit,
  staffKindOf,
  wellnessDaysForJoiner,
} from './leave-policy-2027';

test('the policy starts at midnight in India on 1 January 2027', () => {
  assert.equal(isLeavePolicyOn(new Date('2026-12-31T18:29:00Z')), false);
  assert.equal(isLeavePolicyOn(new Date('2026-12-31T18:30:00Z')), true);
});

test('a bad LEAVE_POLICY_2027_FROM is ignored', () => {
  process.env.LEAVE_POLICY_2027_FROM = 'soon';
  assert.equal(isLeavePolicyOn(new Date('2026-12-16T06:00:00Z')), false);
  process.env.LEAVE_POLICY_2027_FROM = '2026-12-01';
  assert.equal(isLeavePolicyOn(new Date('2026-12-16T06:00:00Z')), true);
  delete process.env.LEAVE_POLICY_2027_FROM;
});

test('employment types', () => {
  const expected: Array<[string | null, string]> = [
    ['Full Time Employee', 'employee'],
    ['Full-Time', 'employee'],
    ['FTE', 'employee'],
    ['Full Time Intern', 'intern'],
    ['Student Intern', 'intern'],
    ['CIF', 'intern'],
    ['Code India Fellow', 'intern'],
    ['CII', 'intern'],
    ['FTI', 'intern'],
    ['Full Time Consultant', 'consultant'],
    ['Full Time Consulant', 'consultant'],
    ['FTC', 'consultant'],
    ['Part Time/Hourly Consultant', 'consultant'],
    ['Part Time Employee', 'part_time'],
    ['International staff', 'unknown'],
    ['', 'unknown'],
    [null, 'unknown'],
  ];
  for (const [value, kind] of expected) assert.equal(staffKindOf(value), kind, String(value));
});

test('leave types are recognised by name, then by code', () => {
  const expected: Array<[string, string | null, string | null]> = [
    ['Casual Leave', 'CL', 'casual'],
    ['Wellness Leave', 'WL', 'wellness'],
    ['Exam Leave', 'EL', 'exam'],
    ['Election Leave', 'EL', 'election'],
    ['L&D Leave', 'LDL', 'learning'],
    ['Learning and Development', 'LD', 'learning'],
    ['Vipassana Course Leave', 'VCL', 'vipassana_course'],
    ['Vipassana Seva Leave', 'VSL', 'vipassana_seva'],
    ['Wedding Leave', null, 'wedding'],
    ['Bereavement Leave', null, 'bereavement'],
    ['Privilege Leave', 'PL', 'privilege'],
    ['Intern Leave', 'INTERN', 'intern'],
    ['Comp Off', 'COMP_OFF', null],
    ['Leave Without Pay', 'LWP', null],
    ['Maternity Leave', 'ML', null],
    ['Parental Leave', 'PL2', null],
    ['Adoption Leave (Adoptive Mother)', 'ADOPTION_MOTHER', null],
    ['SRS Leave', 'SRS', null],
  ];
  for (const [name, code, kind] of expected) assert.equal(leaveKindOf({ name, code }), kind, name);
});

const employee: Person = { staff: 'employee', alumni: false, probationDone: true };

test('what a full-time employee gets', () => {
  const days = (kind: Parameters<typeof entitlementDays>[0], person = employee) =>
    entitlementDays(kind, person);
  assert.equal(days('privilege'), 13);
  assert.equal(days('wellness'), 12);
  assert.equal(days('casual'), 0);
  assert.equal(days('learning'), 4);
  assert.equal(days('vipassana_course'), 10);
  assert.equal(days('vipassana_seva'), 10);
  assert.equal(days('wedding'), 5);
  assert.equal(days('bereavement'), 5);
  assert.equal(days('exam'), 0);
  assert.equal(days('exam', { ...employee, alumni: true }), 5);
  assert.equal(days('learning', { ...employee, probationDone: false }), 0);
  assert.equal(days('wedding', { ...employee, probationDone: false }), 0);
  assert.equal(days('intern'), 0);
});

test('interns and consultants', () => {
  const intern: Person = { staff: 'intern', alumni: true, probationDone: true };
  assert.equal(entitlementDays('bereavement', intern), 3);
  assert.equal(entitlementDays('exam', intern), 5);
  for (const kind of ['privilege', 'wellness', 'learning', 'wedding', 'vipassana_course'] as const) {
    assert.equal(entitlementDays(kind, intern), 0);
  }
  const consultant: Person = { staff: 'consultant', alumni: true, probationDone: true };
  for (const kind of ['privilege', 'wellness', 'bereavement', 'exam', 'election'] as const) {
    assert.equal(entitlementDays(kind, consultant), 0);
  }
});

test('people who join during the year get a share', () => {
  assert.equal(wellnessDaysForJoiner('2027-01-04'), 12);
  assert.equal(wellnessDaysForJoiner('2027-07-15'), 6);
  assert.equal(wellnessDaysForJoiner('2027-07-16'), 5.5);
  assert.equal(wellnessDaysForJoiner('2027-12-31'), 0.5);
  assert.equal(privilegeDaysForJoiner(275), 13);
  assert.equal(privilegeDaysForJoiner(130), 6.5);
  assert.equal(privilegeDaysForJoiner(19), 0.5);
  assert.equal(privilegeDaysForJoiner(0), 0);
});

test('probation is 90 days', () => {
  assert.equal(isProbationDone('2026-11-20', '2027-02-17'), false);
  assert.equal(isProbationDone('2026-11-20', '2027-02-18'), true);
  assert.equal(isProbationDone(null, '2027-01-01'), true);
});

test('a three-month internship always gives three months of leave', () => {
  const months = (joined: string, leaves: string) =>
    internLeaveMonths({ joined, leaves, today: '2027-12-31' }).length;
  assert.equal(months('2027-01-05', '2027-04-05'), 3);
  assert.equal(months('2027-01-20', '2027-04-20'), 3);
  assert.equal(months('2027-02-15', '2027-05-15'), 3);
  assert.equal(months('2027-02-16', '2027-05-16'), 3);
});

test('intern leave is added at the start of each month, from January 2027', () => {
  const months = (today: string, joined = '2026-10-01') =>
    internLeaveMonths({ joined, leaves: null, today });
  assert.deepEqual(months('2026-12-31'), []);
  assert.deepEqual(months('2027-01-01'), ['2027-01']);
  assert.deepEqual(months('2027-03-01'), ['2027-01', '2027-02', '2027-03']);
  assert.deepEqual(months('2027-02-10', '2027-01-20'), ['2027-02']);
});

test('leave years start on 1 January, the first one with the policy', () => {
  assert.equal(leaveYearStart('2027-01-01'), '2027-01-01');
  assert.equal(leaveYearStart('2027-12-31'), '2027-01-01');
  assert.equal(leaveYearStart('2028-01-01'), '2028-01-01');
  process.env.LEAVE_POLICY_2027_FROM = '2026-12-01';
  assert.equal(leaveYearStart('2026-12-20'), '2026-12-01');
  assert.equal(leaveYearStart('2027-01-01'), '2027-01-01');
  delete process.env.LEAVE_POLICY_2027_FROM;
});

test('unused leave moves up to the limit, and a negative balance moves nothing', () => {
  assert.deepEqual(splitAtLimit(10, 5), { carried: 5, above: 5 });
  assert.deepEqual(splitAtLimit(2.5, 5), { carried: 2.5, above: 0 });
  assert.deepEqual(splitAtLimit(0, 5), { carried: 0, above: 0 });
  assert.deepEqual(splitAtLimit(-3, 5), { carried: 0, above: 0 });
});

test('casual leave from before the policy lapses unless LEAVE_CASUAL_CARRY_DAYS is set', () => {
  assert.equal(casualCarryLimitDays(), 0);
  process.env.LEAVE_CASUAL_CARRY_DAYS = '5';
  assert.equal(casualCarryLimitDays(), 5);
  process.env.LEAVE_CASUAL_CARRY_DAYS = 'five';
  assert.equal(casualCarryLimitDays(), 0);
  delete process.env.LEAVE_CASUAL_CARRY_DAYS;
});
