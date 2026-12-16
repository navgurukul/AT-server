/**
 * Runs the leave policy job against a real, empty Postgres. Skipped unless TEST_DATABASE_URL is
 * set, and it refuses any database that is not on this computer, because it deletes everything.
 *
 *   TEST_DATABASE_URL=postgres://postgres:local@127.0.0.1:55471/stub_test npm test
 */
import { strict as assert } from 'node:assert';
import { after, before, beforeEach, mock, test } from 'node:test';

import { and, eq } from 'drizzle-orm';
import { Pool } from 'pg';

import { DatabaseService } from '../../database/database.service';
import { DrizzleDatabase, createDrizzleClient } from '../../database/drizzle.provider';
import {
  leaveBalanceClosingsTable,
  leaveBalancesTable,
  leaveRequestsTable,
  leaveTypesTable,
  orgsTable,
  usersTable,
} from '../../db/schema';
import { CalendarService } from '../calendar/calendar.service';
import { LeavesService } from '../leaves/leaves.service';
import { LeavePolicyService } from './leave-policy.service';

const url = process.env.TEST_DATABASE_URL;
const skip = url ? false : 'TEST_DATABASE_URL is not set';
if (url && !['127.0.0.1', 'localhost'].includes(new URL(url).hostname)) {
  throw new Error('TEST_DATABASE_URL must be a database on this computer');
}

let pool: Pool;
let db: DrizzleDatabase;
let job: LeavePolicyService;
let orgId: number;
let types: Record<string, number>;

const DAY = 8;
const at = (day: string) => {
  mock.timers.reset();
  mock.timers.enable({ apis: ['Date'], now: new Date(`${day}T06:00:00+05:30`) });
};
const runOn = async (day: string) => {
  at(day);
  return job.run({ dryRun: false });
};

async function addUser(name: string, employmentType: string, joined: string) {
  const [user] = await db
    .insert(usersTable)
    .values({
      orgId,
      name,
      email: `${name}@example.org`,
      employmentType,
      dateOfJoining: joined,
      status: 'active',
      passwordHash: 'none',
      rolePrimary: 'employee',
    })
    .returning({ id: usersTable.id });
  return user.id;
}

async function setDays(userId: number, code: string, days: number) {
  await db.insert(leaveBalancesTable).values({
    userId,
    leaveTypeId: types[code],
    balanceHours: String(days * DAY),
    allocatedHours: String(Math.max(0, days) * DAY),
    asOfDate: '2026-01-01',
  });
}

async function typeId(code: string) {
  const [row] = await db
    .select({ id: leaveTypesTable.id })
    .from(leaveTypesTable)
    .where(and(eq(leaveTypesTable.orgId, orgId), eq(leaveTypesTable.code, code)));
  return row.id;
}

/** Days left of one leave. */
async function days(userId: number, code: string) {
  const [row] = await db
    .select()
    .from(leaveBalancesTable)
    .where(
      and(
        eq(leaveBalancesTable.userId, userId),
        eq(leaveBalancesTable.leaveTypeId, await typeId(code)),
      ),
    );
  return row ? Number(row.balanceHours) / DAY : null;
}

async function use(userId: number, code: string, count: number) {
  const id = await typeId(code);
  const [row] = await db
    .select()
    .from(leaveBalancesTable)
    .where(and(eq(leaveBalancesTable.userId, userId), eq(leaveBalancesTable.leaveTypeId, id)));
  await db
    .update(leaveBalancesTable)
    .set({
      balanceHours: String(Number(row.balanceHours) - count * DAY),
      bookedHours: String(Number(row.bookedHours) + count * DAY),
    })
    .where(eq(leaveBalancesTable.id, row.id));
}

async function addRequest(userId: number, code: string, day: string, count: number) {
  await db.insert(leaveRequestsTable).values({
    orgId,
    userId,
    leaveTypeId: await typeId(code),
    startDate: new Date(day),
    endDate: new Date(day),
    durationType: 'full_day',
    hours: String(count * DAY),
    state: 'approved',
  });
}

async function closing(userId: number, code: string, closedOn: string) {
  const [row] = await db
    .select()
    .from(leaveBalanceClosingsTable)
    .where(
      and(
        eq(leaveBalanceClosingsTable.userId, userId),
        eq(leaveBalanceClosingsTable.leaveTypeId, await typeId(code)),
        eq(leaveBalanceClosingsTable.closedOn, closedOn),
      ),
    );
  return row;
}

/** Gives hours back for a leave on a day, as rejecting an approved leave does. */
async function giveBack(userId: number, code: string, day: string, count: number) {
  const leaves = Object.create(LeavesService.prototype);
  const leaveTypeId = await typeId(code);
  await db.transaction((tx) =>
    leaves.adjustLeaveBalance(
      tx,
      userId,
      leaveTypeId,
      { bookedHours: -count * DAY, balanceHours: count * DAY },
      new Date(day),
    ),
  );
}

before(() => {
  if (skip) return;
  pool = new Pool({ connectionString: url });
  db = createDrizzleClient(pool);
  const database = new DatabaseService(db);
  job = new LeavePolicyService(database, new CalendarService(database));
});

beforeEach(async () => {
  if (skip) return;
  mock.timers.reset();
  delete process.env.LEAVE_CASUAL_CARRY_DAYS;
  await pool.query('TRUNCATE orgs, users, leave_types RESTART IDENTITY CASCADE');
  const [org] = await db
    .insert(orgsTable)
    .values({ name: 'Test', code: 'TEST', status: 'active' })
    .returning({ id: orgsTable.id });
  orgId = org.id;
  types = {};
  for (const [code, name] of [
    ['CL', 'Casual Leave'],
    ['WL', 'Wellness Leave'],
    ['BL', 'Bereavement Leave'],
    ['LDL', 'L&D Leave'],
  ]) {
    const [row] = await db
      .insert(leaveTypesTable)
      .values({ orgId, code, name, paid: true, requiresApproval: true })
      .returning({ id: leaveTypesTable.id });
    types[code] = row.id;
  }
});

after(async () => {
  mock.timers.reset();
  await pool?.end();
});

test('1 January 2027: casual leave lapses when nothing is set', { skip }, async () => {
  const user = await addUser('employee', 'Full Time Employee', '2020-04-01');
  await setDays(user, 'CL', 7);
  const report = await runOn('2027-01-01');
  assert.equal(await days(user, 'PL'), 13);
  assert.equal(await days(user, 'WL'), 12);
  assert.deepEqual(report.carriedForward, []);
  assert.equal(Number((await closing(user, 'CL', '2027-01-01')).balanceHours), 7 * DAY);
});

test('casual leave moves once, up to the limit, also when it is set later', { skip }, async () => {
  const many = await addUser('many', 'Full Time Employee', '2020-04-01');
  const few = await addUser('few', 'Full Time Employee', '2020-04-01');
  const minus = await addUser('minus', 'Full Time Employee', '2020-04-01');
  const intern = await addUser('intern', 'Full Time Intern', '2026-10-01');
  const consultant = await addUser('consultant', 'Full Time Consultant', '2020-04-01');
  await setDays(many, 'CL', 10);
  await setDays(few, 'CL', 2.5);
  await setDays(minus, 'CL', -1);
  await setDays(intern, 'CL', 3);
  await setDays(consultant, 'CL', 6);

  await runOn('2027-01-01');
  assert.equal(await days(many, 'PL'), 13);

  process.env.LEAVE_CASUAL_CARRY_DAYS = '5';
  const report = await runOn('2027-01-10');
  assert.equal(await days(many, 'PL'), 18);
  assert.equal(await days(few, 'PL'), 15.5);
  assert.equal(await days(minus, 'PL'), 13);
  assert.equal(await days(intern, 'INTERN'), 1.5 + 3);
  assert.equal((await days(consultant, 'PL')) ?? 0, 0);
  assert.deepEqual(report.negativeBalances, [{ userId: minus, leave: 'casual', hours: -DAY }]);

  const again = await runOn('2027-01-11');
  assert.equal(await days(many, 'PL'), 18);
  assert.deepEqual(again.carriedForward, []);
  assert.deepEqual(again.negativeBalances, []);
});

test('1 January 2028: the year closes once', { skip }, async () => {
  const user = await addUser('employee', 'Full Time Employee', '2020-04-01');
  await runOn('2027-01-01');
  await use(user, 'PL', 3);
  await use(user, 'WL', 4);
  await use(user, 'LDL', 4);

  const report = await runOn('2028-01-01');
  assert.equal(report.yearsClosed, 1);
  assert.equal(await days(user, 'PL'), 10 + 13);
  assert.equal(await days(user, 'WL'), 12);
  assert.equal(await days(user, 'LDL'), 4);

  const again = await runOn('2028-01-02');
  assert.equal(again.yearsClosed, 0);
  assert.equal(await days(user, 'PL'), 23);
});

test('privilege leave above 30 days is paid out', { skip }, async () => {
  const user = await addUser('saver', 'Full Time Employee', '2020-04-01');
  await runOn('2027-01-01');
  await use(user, 'PL', -21);
  const report = await runOn('2028-01-01');
  assert.deepEqual(report.toPayOut, [{ userId: user, hours: 4 * DAY }]);
  assert.equal(await days(user, 'PL'), 30 + 13);
  assert.equal(Number((await closing(user, 'PL', '2028-01-01')).paidOutHours), 4 * DAY);
});

test('leave already booked for the new year counts against the new year', { skip }, async () => {
  const user = await addUser('planner', 'Full Time Employee', '2020-04-01');
  await runOn('2027-01-01');
  await use(user, 'PL', 2);
  await addRequest(user, 'PL', '2028-01-10', 2);
  await runOn('2028-01-01');
  assert.equal(await days(user, 'PL'), 13 + 13 - 2);
});

test('a 2027 leave cancelled in 2028 goes to the new year, up to the limit', { skip }, async () => {
  const user = await addUser('canceller', 'Full Time Employee', '2020-04-01');
  await runOn('2027-01-01');
  await use(user, 'PL', 5);
  await use(user, 'WL', 2);
  await runOn('2028-01-01');
  assert.equal(await days(user, 'PL'), 8 + 13);

  await giveBack(user, 'PL', '2027-12-20', 2);
  assert.equal(await days(user, 'PL'), 10 + 13);
  assert.equal(Number((await closing(user, 'PL', '2028-01-01')).balanceHours), 0);

  // Wellness lapses, so it only goes back to the old year.
  await giveBack(user, 'WL', '2027-12-20', 2);
  assert.equal(await days(user, 'WL'), 12);
  assert.equal(Number((await closing(user, 'WL', '2028-01-01')).balanceHours), 12 * DAY);
});

test('someone who joins mid-year gets a share, then the full year', { skip }, async () => {
  await runOn('2027-01-01');
  const user = await addUser('joiner', 'Full Time Employee', '2027-07-01');
  at('2027-07-01');
  await job.runForUser(user);
  const share = await days(user, 'PL');
  assert.ok(share !== null && share > 0 && share < 13, String(share));
  assert.equal(await days(user, 'WL'), 6);
  assert.equal((await days(user, 'LDL')) ?? 0, 0);

  await runOn('2027-10-01');
  assert.equal(await days(user, 'LDL'), 4);
  assert.equal(await days(user, 'PL'), share);

  await runOn('2028-01-01');
  assert.equal(await days(user, 'PL'), share! + 13);
  assert.equal(await days(user, 'WL'), 12);
});

test('intern leave keeps running over the new year', { skip }, async () => {
  const user = await addUser('intern', 'Full Time Intern', '2027-11-01');
  await runOn('2027-12-01');
  assert.equal(await days(user, 'INTERN'), 3);
  await runOn('2028-01-01');
  assert.equal(await days(user, 'INTERN'), 4.5);
  assert.equal(await days(user, 'BL'), 3);
});

test('a preview of the next year-end changes nothing', { skip }, async () => {
  const user = await addUser('employee', 'Full Time Employee', '2020-04-01');
  await runOn('2027-01-01');
  const report = await job.run({ dryRun: true, on: '2028-01-01' });
  assert.equal(report.yearsClosed, 1);
  assert.equal(await days(user, 'PL'), 13);
  await assert.rejects(job.run({ dryRun: false, on: '2028-01-01' }));
});
