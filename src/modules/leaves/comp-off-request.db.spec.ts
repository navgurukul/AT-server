/** Comp-off that starts with the timesheet, on a local Postgres, see src/testing/local-db.ts. */
import { strict as assert } from 'node:assert';
import { after, before, beforeEach, mock, test } from 'node:test';

import { and, eq } from 'drizzle-orm';

import { AuthenticatedUser } from '../../common/types/authenticated-user.interface';
import { DatabaseService } from '../../database/database.service';
import { DrizzleDatabase } from '../../database/drizzle.provider';
import {
  compOffCreditsTable,
  leaveBalancesTable,
  orgsTable,
  timesheetsTable,
  usersTable,
} from '../../db/schema';
import { localDatabase, skip } from '../../testing/local-db';
import { CalendarService } from '../calendar/calendar.service';
import { LeavesService } from './leaves.service';

const SUNDAY = '2027-01-10';
const MONDAY = '2027-01-11';

let db: DrizzleDatabase;
let close: () => Promise<void>;
let reset: () => Promise<void>;
let leaves: LeavesService;
let orgId: number;
let manager: AuthenticatedUser;
let otherManager: AuthenticatedUser;
let employee: AuthenticatedUser;

async function addUser(
  name: string,
  role: string,
  managerId: number | null = null,
  employmentType = 'Full Time Employee',
) {
  const [user] = await db
    .insert(usersTable)
    .values({
      orgId,
      name,
      email: `${name}@example.org`,
      employmentType,
      managerId,
      dateOfJoining: '2020-04-01',
      status: 'active',
      passwordHash: 'none',
      rolePrimary: 'employee',
    })
    .returning({ id: usersTable.id });
  return { id: user.id, orgId, roles: [role], permissions: [] } as unknown as AuthenticatedUser;
}

/** Saves a day's hours the way the timesheet service does, then lets comp-off react. */
async function fillTimesheet(user: AuthenticatedUser, day: string, hours: number) {
  const workDate = new Date(`${day}T00:00:00Z`);
  const [sheet] = await db
    .insert(timesheetsTable)
    .values({ orgId, userId: user.id, workDate, totalHours: String(hours) })
    .onConflictDoUpdate({
      target: [timesheetsTable.orgId, timesheetsTable.userId, timesheetsTable.workDate],
      set: { totalHours: String(hours) },
    })
    .returning({ id: timesheetsTable.id });
  await leaves.tryProcessCompOffForTimesheet(orgId, user.id, workDate, sheet.id, hours);
  return sheet.id;
}

/** The manager's older route: raise it first, credited once the timesheet is there. */
const raise = (actor: AuthenticatedUser, user: AuthenticatedUser) =>
  leaves.grantCompOffCredit(actor, {
    userId: user.id,
    workDate: SUNDAY,
    duration: 'full_day',
  } as Parameters<LeavesService['grantCompOffCredit']>[1]);

const credits = (user: AuthenticatedUser) =>
  db.select().from(compOffCreditsTable).where(eq(compOffCreditsTable.userId, user.id));

async function balanceHours(user: AuthenticatedUser) {
  const rows = await db
    .select()
    .from(leaveBalancesTable)
    .where(and(eq(leaveBalancesTable.userId, user.id)));
  return rows.reduce((sum, row) => sum + Number(row.balanceHours), 0);
}

before(() => {
  if (skip) return;
  ({ db, reset, close } = localDatabase());
  const database = new DatabaseService(db);
  leaves = Object.assign(Object.create(LeavesService.prototype), {
    database,
    calendarService: new CalendarService(database),
    auditService: { createLog: async () => undefined },
    logger: { log() {}, warn() {}, error() {}, debug() {} },
  });
});

beforeEach(async () => {
  if (skip) return;
  mock.timers.reset();
  await reset();
  const [org] = await db
    .insert(orgsTable)
    .values({ name: 'Test', code: 'TEST', status: 'active' })
    .returning({ id: orgsTable.id });
  orgId = org.id;
  manager = await addUser('manager', 'manager');
  otherManager = await addUser('other', 'manager');
  employee = await addUser('employee', 'employee', manager.id);
  mock.timers.enable({ apis: ['Date'], now: new Date(`${MONDAY}T06:00:00Z`) });
});

after(async () => {
  mock.timers.reset();
  await close?.();
});

test('working an off day asks the manager, and one approval credits it', { skip }, async () => {
  await fillTimesheet(employee, SUNDAY, 8);
  const [request] = await credits(employee);
  assert.equal(request.status, 'requested');
  assert.equal(request.managerId, manager.id);
  assert.equal(await balanceHours(employee), 0);

  const result = await leaves.reviewCompOffRequest(manager, request.id, 'approve');
  assert.deepEqual(result, { id: request.id, status: 'granted', creditedHours: 8 });
  assert.equal(await balanceHours(employee), 8);

  await assert.rejects(leaves.reviewCompOffRequest(manager, request.id, 'approve'), /not waiting/);
  assert.equal(await balanceHours(employee), 8);
});

test('the hours decide between nothing, half a day and a full day', { skip }, async () => {
  await fillTimesheet(employee, SUNDAY, 4);
  assert.equal((await credits(employee)).length, 0);

  await fillTimesheet(employee, SUNDAY, 5);
  const [request] = await credits(employee);
  assert.equal(request.durationType, 'half_day');
  const result = await leaves.reviewCompOffRequest(manager, request.id, 'approve');
  assert.equal(result.creditedHours, 4);
  assert.equal((await credits(employee))[0].durationType, 'half_day');
});

test('a working day asks for nothing', { skip }, async () => {
  await fillTimesheet(employee, MONDAY, 8);
  assert.equal((await credits(employee)).length, 0);
});

test('the request follows the timesheet until it is answered', { skip }, async () => {
  const sheet = await fillTimesheet(employee, SUNDAY, 8);
  await fillTimesheet(employee, SUNDAY, 2);
  assert.equal((await credits(employee)).length, 0);

  await fillTimesheet(employee, SUNDAY, 8);
  assert.equal((await credits(employee)).length, 1);

  // Deleting the day's last entry deletes the timesheet. The request must not stand in the way.
  await db.delete(timesheetsTable).where(eq(timesheetsTable.id, sheet));
  await leaves.tryProcessCompOffForTimesheet(orgId, employee.id, new Date(SUNDAY), sheet, 0);
  assert.equal((await credits(employee)).length, 0);
});

test('an entry moved to another day takes its request back', { skip }, async () => {
  const sheet = await fillTimesheet(employee, SUNDAY, 8);
  await db
    .update(timesheetsTable)
    .set({ workDate: new Date(MONDAY) })
    .where(eq(timesheetsTable.id, sheet));
  // The timesheet service passes the hours of the moved timesheet for the old day.
  await leaves.tryProcessCompOffForTimesheet(orgId, employee.id, new Date(SUNDAY), sheet, 8);
  await leaves.tryProcessCompOffForTimesheet(orgId, employee.id, new Date(MONDAY), sheet, 8);
  assert.equal((await credits(employee)).length, 0);
});

test('a rejected day is not asked again', { skip }, async () => {
  await fillTimesheet(employee, SUNDAY, 8);
  const [request] = await credits(employee);
  await leaves.reviewCompOffRequest(manager, request.id, 'reject', 'Not agreed');
  await fillTimesheet(employee, SUNDAY, 9);
  const rows = await credits(employee);
  assert.deepEqual(rows.map((row) => row.status), ['rejected']);
  assert.equal(rows[0].notes, 'Rejected: Not agreed');
  assert.equal(await balanceHours(employee), 0);
});

test('only the reporting chain or an admin can answer', { skip }, async () => {
  await fillTimesheet(employee, SUNDAY, 8);
  await fillTimesheet(manager, SUNDAY, 8);
  const [request] = await credits(employee);
  const [own] = await credits(manager);
  await assert.rejects(leaves.reviewCompOffRequest(otherManager, request.id, 'approve'), /chain/);
  await assert.rejects(leaves.reviewCompOffRequest(manager, own.id, 'approve'), /your own/);

  const admin = await addUser('admin', 'admin');
  assert.equal((await leaves.reviewCompOffRequest(admin, own.id, 'approve')).status, 'granted');
});

test('a request the manager raised first is credited without asking again', { skip }, async () => {
  await raise(manager, employee);
  await fillTimesheet(employee, SUNDAY, 8);
  assert.deepEqual((await credits(employee)).map((row) => row.status), ['granted']);
  assert.equal(await balanceHours(employee), 8);
});

test('raising it for a day that is already requested answers that request', { skip }, async () => {
  await fillTimesheet(employee, SUNDAY, 8);
  await raise(manager, employee);
  assert.deepEqual((await credits(employee)).map((row) => row.status), ['granted']);
  assert.equal(await balanceHours(employee), 8);
});

test('nobody can raise a comp-off for themselves', { skip }, async () => {
  await assert.rejects(raise(manager, manager), /for yourself/);
  assert.equal((await credits(manager)).length, 0);
});

test('an unanswered request expires and is not asked again', { skip }, async () => {
  await fillTimesheet(employee, SUNDAY, 8);
  const [request] = await credits(employee);

  mock.timers.setTime(new Date('2027-04-12T06:00:00Z').getTime());
  await assert.rejects(leaves.reviewCompOffRequest(manager, request.id, 'approve'), /expired/);
  const mine = await leaves.listMyCompOffCredits(employee);
  assert.deepEqual(mine.credits.map((item) => item.status), ['expired']);

  await fillTimesheet(employee, SUNDAY, 9);
  assert.deepEqual((await credits(employee)).map((row) => row.status), ['expired']);
  assert.equal(await balanceHours(employee), 0);
});

test('consultants get no comp-off under the 2027 policy', { skip }, async () => {
  const consultant = await addUser('consultant', 'employee', manager.id, 'Full Time Consultant');
  await fillTimesheet(consultant, SUNDAY, 8);
  assert.equal((await credits(consultant)).length, 0);
});

test('two saves at once make one request', { skip }, async () => {
  const sheet = await fillTimesheet(employee, SUNDAY, 1);
  await db.update(timesheetsTable).set({ totalHours: '8' }).where(eq(timesheetsTable.id, sheet));
  await Promise.all(
    Array.from({ length: 12 }, () =>
      leaves.tryProcessCompOffForTimesheet(orgId, employee.id, new Date(SUNDAY), sheet, 8),
    ),
  );
  assert.equal((await credits(employee)).length, 1);
});

test('the list tells the manager what can be answered', { skip }, async () => {
  await fillTimesheet(employee, SUNDAY, 8);
  const list = (await leaves.listCompOffCredits(manager)) as {
    users: Array<{ credits: Array<{ id: number; canReview: boolean; status: string }> }>;
  };
  const [item] = list.users.flatMap((entry) => entry.credits);
  assert.equal(item.status, 'requested');
  assert.equal(item.canReview, true);

  const mine = await leaves.listMyCompOffCredits(employee);
  assert.equal(mine.credits[0].canReview, false);
  assert.equal(mine['comp-off'].total, 0);
});
