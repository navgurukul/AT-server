import { strict as assert } from 'node:assert';
import { test } from 'node:test';

import {
  Person,
  entitlementDays,
  internLeaveMonths,
  isBlockedInNotice,
  isLeavePolicyOn,
  isProbationDone,
  leaveKindOf,
  privilegeDaysForJoiner,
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
    ['Parental Leave', 'PL', null],
    ['Paternity Leave', 'PL', null],
    ['Earned Leave', 'PL', 'privilege'],
    ['Adoption Leave (Adoptive Mother)', 'ADOPTION_MOTHER', null],
    ['SRS Leave', 'SRS', null],
  ];
  for (const [name, code, kind] of expected) assert.equal(leaveKindOf({ name, code }), kind, name);
});

test('what can be requested during the notice period', () => {
  const blocked: Array<[string, string]> = [
    ['Privilege Leave', 'PL'],
    ['Casual Leave', 'CL'],
    ['L&D Leave', 'LDL'],
    ['Vipassana Course Leave', 'VCL'],
    ['Vipassana Seva Leave', 'VS'],
    ['Wedding Leave', 'WDL'],
    ['Exam Leave', 'EL'],
    ['SRS Leave', 'SRS'],
    ['Sex Reassignment Surgery', 'SRS_LEAVE'],
  ];
  const allowed: Array<[string, string]> = [
    ['Wellness Leave', 'WL'],
    ['Bereavement Leave', 'BL'],
    ['Election Leave', 'EL'],
    ['Intern Leave', 'INTERN'],
    ['Comp Off', 'COMP_OFF'],
    ['Leave Without Pay', 'LWP'],
    ['Maternity Leave', 'ML'],
    ['Parental Leave', 'PL'],
    ['Miscarriage Leave', 'MISCARRIAGE'],
  ];
  for (const [name, code] of blocked) assert.equal(isBlockedInNotice({ name, code }), true, name);
  for (const [name, code] of allowed) assert.equal(isBlockedInNotice({ name, code }), false, name);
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
