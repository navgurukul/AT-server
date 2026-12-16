/** Correcting what you submitted yourself, on a local Postgres, see src/testing/local-db.ts. */
import { strict as assert } from 'node:assert';
import { after, before, beforeEach, mock, test } from 'node:test';

import { and, asc, eq } from 'drizzle-orm';

import { AuthenticatedUser } from '../../common/types/authenticated-user.interface';
import { DatabaseService } from '../../database/database.service';
import { DrizzleDatabase } from '../../database/drizzle.provider';
import {
  auditLogs,
  backfillDatesTable,
  compOffCreditsTable,
  departmentsTable,
  leaveBalancesTable,
  leavePoliciesTable,
  leaveRequestsTable,
  leaveTypesTable,
  orgsTable,
  projectsTable,
  timesheetEntriesTable,
  timesheetsTable,
  usersTable,
} from '../../db/schema';
import { localDatabase, skip } from '../../testing/local-db';
import { AuditService } from '../audit/audit.service';
import { CalendarService } from '../calendar/calendar.service';
import { LeavesService } from '../leaves/leaves.service';
import { TimesheetsService } from './timesheets.service';

const MONDAY = '2027-01-11';
const TUESDAY = '2027-01-12';
const WEDNESDAY = '2027-01-13';
const THURSDAY = '2027-01-14';

let db: DrizzleDatabase;
let close: () => Promise<void>;
let reset: () => Promise<void>;
let timesheets: TimesheetsService;
let leaves: LeavesService;
let orgId: number;
let employee: AuthenticatedUser;
let website: number;
let hiring: number;

/** A time of day in India. */
const ist = (day: string, time: string) => new Date(`${day}T${time}:00+05:30`);

const goTo = (moment: Date) => mock.timers.setTime(moment.getTime());

/** Fills in a day. The database sets created_at by its own clock, so it is put right after. */
async function fillIn(day: string, projectId: number, hours: number) {
  const saved = await timesheets.createOrUpsert(
    {
      workDate: day,
      entries: [{ projectId, hours, taskDescription: 'Wrote the first draft' }],
    } as Parameters<TimesheetsService['createOrUpsert']>[0],
    employee.id,
    orgId,
  );
  await db
    .update(timesheetsTable)
    .set({ createdAt: new Date() })
    .where(eq(timesheetsTable.id, saved.id));
  return saved.entries.find((entry) => entry.projectId === projectId)!.id;
}

const edit = (
  entryId: number,
  change: Parameters<TimesheetsService['updateTimesheetEntry']>[2],
) => timesheets.updateTimesheetEntry(entryId, employee.id, change, orgId, employee);

async function entry(id: number) {
  const [row] = await db
    .select({
      hours: timesheetEntriesTable.hoursDecimal,
      projectId: timesheetEntriesTable.projectId,
      workDate: timesheetsTable.workDate,
      total: timesheetsTable.totalHours,
    })
    .from(timesheetEntriesTable)
    .innerJoin(timesheetsTable, eq(timesheetsTable.id, timesheetEntriesTable.timesheetId))
    .where(eq(timesheetEntriesTable.id, id));
  return {
    hours: Number(row.hours),
    projectId: row.projectId,
    day: new Date(row.workDate).toISOString().slice(0, 10),
    total: Number(row.total),
  };
}

async function lifelineDays() {
  const rows = await db
    .select({ day: backfillDatesTable.workDate })
    .from(backfillDatesTable)
    .where(eq(backfillDatesTable.userId, employee.id))
    .orderBy(asc(backfillDatesTable.workDate));
  return rows.map((row) => String(row.day).slice(0, 10));
}

/** The salary cycle from 26 December to 25 January goes by the month it starts in. */
async function dayOf(day: string) {
  const dashboard = await timesheets.getMonthlyDashboard({
    userId: employee.id,
    orgId,
    year: 2026,
    month: 12,
  });
  return dashboard.days.find((item) => item.date === day)!;
}

async function addType(code: string, name: string) {
  const [type] = await db
    .insert(leaveTypesTable)
    .values({ orgId, code, name })
    .returning({ id: leaveTypesTable.id });
  await db.insert(leavePoliciesTable).values({
    orgId,
    leaveTypeId: type.id,
    validEmploymentTypes: ['Full Time Employee'],
    triggerEvent: 'DAY_1',
    baseAllocationDays: '5',
  });
  await db.insert(leaveBalancesTable).values({
    userId: employee.id,
    leaveTypeId: type.id,
    balanceHours: '40',
    pendingHours: '0',
    bookedHours: '0',
    asOfDate: '2027-01-01',
  });
  return type.id;
}

/** Asks for the Thursday off at the given moment. */
async function askForLeave(leaveTypeId: number, moment: Date) {
  goTo(moment);
  const { id } = await leaves.createLeaveRequest(employee.id, orgId, {
    leaveTypeId,
    startDate: THURSDAY,
    endDate: THURSDAY,
    durationType: 'full_day',
    reason: 'Family',
  } as Parameters<LeavesService['createLeaveRequest']>[2]);
  await db
    .update(leaveRequestsTable)
    .set({ createdAt: moment })
    .where(eq(leaveRequestsTable.id, id));
  return id;
}

async function leaveHours(leaveTypeId: number) {
  const [row] = await db
    .select()
    .from(leaveBalancesTable)
    .where(
      and(
        eq(leaveBalancesTable.userId, employee.id),
        eq(leaveBalancesTable.leaveTypeId, leaveTypeId),
      ),
    );
  return [row.balanceHours, row.pendingHours].map(Number);
}

before(() => {
  if (skip) return;
  ({ db, reset, close } = localDatabase());
  const database = new DatabaseService(db);
  const shared = {
    database,
    calendarService: new CalendarService(database),
    auditService: new AuditService(database),
    configService: { get: () => undefined },
    logger: { log() {}, warn() {}, error() {}, debug() {} },
  };
  leaves = Object.assign(Object.create(LeavesService.prototype), shared);
  timesheets = Object.assign(Object.create(TimesheetsService.prototype), {
    ...shared,
    leavesService: leaves,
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
  const [user] = await db
    .insert(usersTable)
    .values({
      orgId,
      name: 'employee',
      email: 'employee@example.org',
      employmentType: 'Full Time Employee',
      dateOfJoining: '2020-04-01',
      status: 'active',
      passwordHash: 'none',
      rolePrimary: 'employee',
    })
    .returning({ id: usersTable.id });
  employee = { id: user.id, orgId, roles: ['employee'], permissions: [] } as unknown as AuthenticatedUser;
  const [department] = await db
    .insert(departmentsTable)
    .values({ orgId, name: 'Tech', code: 'TECH' })
    .returning({ id: departmentsTable.id });
  const projects = await db
    .insert(projectsTable)
    .values(
      ['Website', 'Hiring'].map((name) => ({
        orgId,
        name,
        code: name,
        status: 'active' as const,
        departmentId: department.id,
        projectManagerId: employee.id,
      })),
    )
    .returning({ id: projectsTable.id });
  [website, hiring] = projects.map((project) => project.id);
  mock.timers.enable({ apis: ['Date'], now: ist(WEDNESDAY, '11:00') });
});

after(async () => {
  mock.timers.reset();
  await close?.();
});

test('an entry can be changed until 7 AM the next day, without a lifeline', { skip }, async () => {
  const id = await fillIn(WEDNESDAY, website, 4);
  assert.deepEqual(
    (await dayOf(WEDNESDAY)).timesheet?.editableUntil,
    ist(THURSDAY, '07:00'),
  );

  await edit(id, { hours: 5, projectId: hiring });
  goTo(ist(THURSDAY, '06:59'));
  await edit(id, { hours: 6 });
  assert.deepEqual(await entry(id), { hours: 6, projectId: hiring, day: WEDNESDAY, total: 6 });

  goTo(ist(THURSDAY, '07:00'));
  await assert.rejects(edit(id, { hours: 7 }), /7:00 AM of the next day/);
  assert.deepEqual(await lifelineDays(), []);
});

test('a day filled in late can be changed until the morning after, for its one lifeline', { skip }, async () => {
  const id = await fillIn(MONDAY, website, 4);
  assert.deepEqual((await dayOf(MONDAY)).timesheet?.editableUntil, ist(THURSDAY, '07:00'));

  await edit(id, { hours: 5 });
  await edit(id, { hours: 6 });
  assert.deepEqual(await lifelineDays(), [MONDAY]);

  goTo(ist(THURSDAY, '07:00'));
  await assert.rejects(edit(id, { hours: 7 }), /7:00 AM of the next day/);
});

test('moving an entry to another past day uses that day’s lifeline once', { skip }, async () => {
  const id = await fillIn(MONDAY, website, 4);
  await edit(id, { date: TUESDAY });
  assert.equal((await entry(id)).day, TUESDAY);
  assert.deepEqual(await lifelineDays(), [MONDAY, TUESDAY]);

  await edit(id, { date: MONDAY });
  await edit(id, { date: TUESDAY });
  assert.deepEqual(await lifelineDays(), [MONDAY, TUESDAY]);
});

test('without lifelines left an entry stays where it is', { skip }, async () => {
  goTo(ist(TUESDAY, '11:00'));
  await fillIn('2027-01-07', hiring, 2);
  await fillIn('2027-01-08', hiring, 2);
  goTo(ist(WEDNESDAY, '11:00'));
  const id = await fillIn(MONDAY, website, 4);
  assert.equal((await lifelineDays()).length, 3);

  await assert.rejects(edit(id, { date: TUESDAY }), /limited to 3 days/);
  assert.equal((await entry(id)).day, MONDAY);
});

test('a day keeps one entry per project', { skip }, async () => {
  await fillIn(WEDNESDAY, website, 4);
  const id = await fillIn(WEDNESDAY, hiring, 2);

  await assert.rejects(edit(id, { projectId: website }), /already have an entry for this project/);
  await assert.rejects(edit(id, { projectId: 999 }), /not found in organisation/);
  await edit(id, { projectId: hiring, hours: 3 });
  assert.deepEqual(await entry(id), { hours: 3, projectId: hiring, day: WEDNESDAY, total: 7 });
});

test('a closed timesheet can’t be changed', { skip }, async () => {
  const id = await fillIn(WEDNESDAY, website, 4);
  await db.update(timesheetsTable).set({ state: 'locked' });

  await assert.rejects(edit(id, { hours: 5 }), /when it is locked/);
  assert.equal((await dayOf(WEDNESDAY)).timesheet?.editableUntil, null);
});

test('filling in, changing and taking back are logged', { skip }, async () => {
  const id = await fillIn(MONDAY, website, 4);
  await edit(id, { hours: 5 });
  const leave = await askForLeave(await addType('CL', 'Casual Leave'), new Date());
  await leaves.userDeleteLeaveRequest(employee, leave);

  const logs = await db.select().from(auditLogs).orderBy(asc(auditLogs.id));
  assert.deepEqual(
    logs.map((log) => [log.action, log.actorUserId]),
    [
      ['timesheet_submitted', employee.id],
      ['timesheet_edited', employee.id],
      ['leave_deleted_by_user', employee.id],
    ],
  );
  assert.deepEqual(logs[0].next, {
    workDate: MONDAY,
    usedLifeline: true,
    entries: [{ projectId: website, hours: 4, activities: 'Wrote the first draft' }],
  });
});

test('a leave can be taken back until 7 AM the day after asking', { skip }, async () => {
  const wellness = await addType('WL', 'Wellness Leave');
  // 1 AM in India is still the day before in UTC.
  const first = await askForLeave(wellness, ist(WEDNESDAY, '01:00'));
  assert.deepEqual(await leaveHours(wellness), [32, 8]);
  assert.deepEqual(
    (await dayOf(THURSDAY)).leaves?.entries[0].deletableUntil,
    ist(THURSDAY, '07:00'),
  );
  const [listed] = await leaves.listUserLeaveHistory(employee.id, orgId);
  assert.deepEqual(listed.deletableUntil, ist(THURSDAY, '07:00'));

  goTo(ist(WEDNESDAY, '20:00'));
  await leaves.userDeleteLeaveRequest(employee, first);
  assert.deepEqual(await leaveHours(wellness), [40, 0]);

  const second = await askForLeave(wellness, ist(WEDNESDAY, '21:00'));
  goTo(ist(THURSDAY, '07:00'));
  await assert.rejects(leaves.userDeleteLeaveRequest(employee, second), /until 7 AM/);
});

test('an answered leave and other leave types stay', { skip }, async () => {
  const casual = await askForLeave(await addType('CL', 'Casual Leave'), new Date());
  await db.update(leaveRequestsTable).set({ state: 'approved' });
  await assert.rejects(leaves.userDeleteLeaveRequest(employee, casual), /Only pending/);
  assert.equal((await dayOf(THURSDAY)).leaves?.entries[0].deletableUntil, null);

  await db.delete(leaveRequestsTable);
  const unpaid = await askForLeave(await addType('LWP', 'Leave Without Pay'), new Date());
  await assert.rejects(leaves.userDeleteLeaveRequest(employee, unpaid), /can be deleted/);
  assert.equal((await dayOf(THURSDAY)).leaves?.entries[0].deletableUntil, null);
});

test('taking back a comp-off leave frees its credit', { skip }, async () => {
  const compOff = await addType('COMP_OFF', 'Comp Off');
  await db
    .update(leaveBalancesTable)
    .set({ balanceHours: '8' })
    .where(eq(leaveBalancesTable.leaveTypeId, compOff));
  await db.insert(compOffCreditsTable).values({
    orgId,
    userId: employee.id,
    managerId: employee.id,
    createdBy: employee.id,
    workDate: '2027-01-10',
    durationType: 'full_day',
    creditedHours: '8',
    status: 'granted',
    expiresAt: ist('2027-04-10', '00:00'),
  });

  const id = await askForLeave(compOff, new Date());
  const credit = async () => (await db.select().from(compOffCreditsTable))[0];
  assert.equal((await credit()).leaveRequestId, id);

  await leaves.userDeleteLeaveRequest(employee, id);
  assert.equal((await credit()).leaveRequestId, null);
  assert.equal((await credit()).status, 'granted');
  assert.deepEqual(await leaveHours(compOff), [8, 0]);
});
