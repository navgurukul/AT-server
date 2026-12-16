/** Leave that needs PnC and the manager, on a local Postgres, see src/testing/local-db.ts. */
import { strict as assert } from 'node:assert';
import { after, before, beforeEach, mock, test } from 'node:test';

import { and, eq } from 'drizzle-orm';

import { AuthenticatedUser } from '../../common/types/authenticated-user.interface';
import { DatabaseService } from '../../database/database.service';
import { DrizzleDatabase } from '../../database/drizzle.provider';
import {
  leaveBalancesTable,
  leavePoliciesTable,
  leaveRequestsTable,
  leaveTypesTable,
  orgsTable,
  rolesTable,
  userRoles,
  usersTable,
} from '../../db/schema';
import { localDatabase, skip } from '../../testing/local-db';
import { CalendarService } from '../calendar/calendar.service';
import { LeavesService } from './leaves.service';

const DAY = '2027-02-10';
// Wedding leave can't be asked for without one.
const DOCUMENT = [
  { buffer: Buffer.from('x'), originalname: 'card.pdf', mimetype: 'application/pdf', size: 1 },
];

let db: DrizzleDatabase;
let close: () => Promise<void>;
let reset: () => Promise<void>;
let leaves: LeavesService;
let orgId: number;
let wedding: number;
let casual: number;
let pnc: AuthenticatedUser;
let manager: AuthenticatedUser;
let employee: AuthenticatedUser;

type RoleKey = 'admin' | 'manager' | 'employee';

async function addUser(name: string, role: RoleKey, managerId: number | null) {
  const [user] = await db
    .insert(usersTable)
    .values({
      orgId,
      name,
      email: `${name}@example.org`,
      employmentType: 'Full Time Employee',
      managerId,
      dateOfJoining: '2020-04-01',
      status: 'active',
      passwordHash: 'none',
      rolePrimary: role,
    })
    .returning({ id: usersTable.id });
  const [row] = await db.select().from(rolesTable).where(eq(rolesTable.key, role));
  await db.insert(userRoles).values({ userId: user.id, roleId: row.id });
  for (const leaveTypeId of [wedding, casual]) {
    await db.insert(leaveBalancesTable).values({
      userId: user.id,
      leaveTypeId,
      balanceHours: '40',
      pendingHours: '0',
      bookedHours: '0',
      asOfDate: '2027-01-01',
    });
  }
  return { id: user.id, orgId, roles: [role], permissions: [] } as unknown as AuthenticatedUser;
}

async function addType(code: string, name: string, needsPncApproval: boolean, requiresApproval = true) {
  const [type] = await db
    .insert(leaveTypesTable)
    .values({ orgId, code, name, needsPncApproval, requiresApproval })
    .returning({ id: leaveTypesTable.id });
  await db.insert(leavePoliciesTable).values({
    orgId,
    leaveTypeId: type.id,
    validEmploymentTypes: ['Full Time Employee'],
    triggerEvent: 'DAY_1',
    baseAllocationDays: '5',
  });
  return type.id;
}

const ask = async (user: AuthenticatedUser, leaveTypeId: number, day = DAY) =>
  leaves.createLeaveRequest(user.id, orgId, {
    leaveTypeId,
    startDate: day,
    endDate: day,
    durationType: 'full_day',
    reason: 'Family',
  } as Parameters<LeavesService['createLeaveRequest']>[2], undefined, DOCUMENT);

const review = (actor: AuthenticatedUser, id: number, action: 'approve' | 'reject' = 'approve') =>
  leaves.reviewLeaveRequest(id, action, {}, actor);

async function stateOf(id: number) {
  const [row] = await db.select().from(leaveRequestsTable).where(eq(leaveRequestsTable.id, id));
  return row.state;
}

async function hours(user: AuthenticatedUser, leaveTypeId = wedding) {
  const [row] = await db
    .select()
    .from(leaveBalancesTable)
    .where(
      and(eq(leaveBalancesTable.userId, user.id), eq(leaveBalancesTable.leaveTypeId, leaveTypeId)),
    );
  return [row.balanceHours, row.pendingHours, row.bookedHours].map(Number);
}

before(async () => {
  if (skip) return;
  ({ db, reset, close } = localDatabase());
  await db
    .insert(rolesTable)
    .values((['admin', 'manager', 'employee'] as const).map((key) => ({ key, name: key })))
    .onConflictDoNothing();
  const database = new DatabaseService(db);
  leaves = Object.assign(Object.create(LeavesService.prototype), {
    database,
    calendarService: new CalendarService(database),
    auditService: { createLog: async () => undefined },
    configService: { get: () => undefined },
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
  // Switched off on purpose: a type that needs PnC must never approve itself.
  wedding = await addType('Wedding', 'Wedding Leave', true, false);
  casual = await addType('CL', 'Casual Leave', false);
  pnc = await addUser('pnc', 'admin', null);
  manager = await addUser('manager', 'manager', pnc.id);
  employee = await addUser('employee', 'employee', manager.id);
  mock.timers.enable({ apis: ['Date'], now: new Date('2027-02-01T06:00:00Z') });
});

after(async () => {
  mock.timers.reset();
  await close?.();
});

for (const order of ['manager first', 'PnC first']) {
  test(`both have to say yes, ${order}`, { skip }, async () => {
    const { id, state } = await ask(employee, wedding);
    assert.equal(state, 'pending');
    const [first, second] = order === 'manager first' ? [manager, pnc] : [pnc, manager];

    const half = await review(first, id);
    assert.equal(half.state, 'pending');
    assert.deepEqual('waitingFor' in half && half.waitingFor, [first === pnc ? 'manager' : 'pnc']);
    assert.deepEqual(await hours(employee), [32, 8, 0]);
    await assert.rejects(review(first, id), /already approved/);

    assert.equal((await review(second, id)).state, 'approved');
    assert.deepEqual(await hours(employee), [32, 0, 8]);
  });
}

test('one no is enough, also after a yes', { skip }, async () => {
  const { id } = await ask(employee, wedding);
  await review(manager, id);
  assert.equal((await review(pnc, id, 'reject')).state, 'rejected');
  assert.deepEqual(await hours(employee), [40, 0, 0]);
  await assert.rejects(review(manager, id), /Only pending/);
});

test('two people approving at the same moment both count', { skip }, async () => {
  const { id } = await ask(employee, wedding);
  await Promise.all([review(manager, id), review(pnc, id)]);
  assert.equal(await stateOf(id), 'approved');
  assert.deepEqual(await hours(employee), [32, 0, 8]);
});

test('an admin who is the manager answers for both', { skip }, async () => {
  const { id } = await ask(manager, wedding);
  assert.equal((await review(pnc, id)).state, 'approved');
});

test('PnC decides alone without a manager, or when the salary cycle is over', { skip }, async () => {
  const alone = await addUser('alone', 'employee', null);
  const first = await ask(alone, wedding);
  assert.equal((await review(pnc, first.id)).state, 'approved');

  const second = await ask(employee, wedding);
  assert.equal((await review(pnc, second.id)).state, 'pending');
  mock.timers.setTime(new Date('2027-04-10T06:00:00Z').getTime());
  await assert.rejects(review(manager, second.id), /past salary cycles/);
  assert.equal((await review(pnc, second.id)).state, 'approved');
});

test('other leave still needs one person', { skip }, async () => {
  const { id } = await ask(employee, casual);
  assert.equal((await review(manager, id)).state, 'approved');
  assert.deepEqual(await hours(employee, casual), [32, 0, 8]);
});

test('approving several at once finishes only the complete ones', { skip }, async () => {
  const special = await ask(employee, wedding);
  const normal = await ask(employee, casual, '2027-02-11');
  const requestIds = [special.id, normal.id];

  const first = await leaves.bulkReviewLeaveRequests({ requestIds }, 'approve', manager);
  assert.deepEqual(first.updatedRequestIds, [normal.id]);
  assert.deepEqual(first.waiting, [{ id: special.id, waitingFor: ['pnc'] }]);
  assert.equal(await stateOf(special.id), 'pending');
  assert.deepEqual(await hours(employee), [32, 8, 0]);

  const again = await leaves.bulkReviewLeaveRequests(
    { requestIds: [special.id] },
    'approve',
    manager,
  );
  assert.equal(again.updatedCount, 0);

  const last = await leaves.bulkReviewLeaveRequests({ requestIds: [special.id] }, 'approve', pnc);
  assert.deepEqual(last.updatedRequestIds, [special.id]);
  assert.deepEqual(await hours(employee), [32, 0, 8]);
});

test('changing the request asks both again', { skip }, async () => {
  const { id } = await ask(employee, wedding);
  await review(manager, id);
  await leaves.adminEditLeaveRequest(pnc, id, {
    leaveTypeId: wedding,
    startDate: '2027-02-17',
    endDate: '2027-02-17',
    durationType: 'full_day',
  } as Parameters<LeavesService['adminEditLeaveRequest']>[2]);
  assert.equal((await review(pnc, id)).state, 'pending');
  assert.equal((await review(manager, id)).state, 'approved');
});

test('the lists show who is still missing', { skip }, async () => {
  const special = await ask(employee, wedding);
  await ask(employee, casual, '2027-02-11');
  await review(manager, special.id);

  const seenBy = async (actor: AuthenticatedUser) =>
    (await leaves.listLeaveRequests({ actor })).map((row) => row.approvals);
  const [casualRow, forManager] = await seenBy(manager);
  assert.equal(casualRow, null);
  assert.deepEqual(forManager?.waitingFor, ['pnc']);
  assert.equal(forManager?.manager?.name, 'manager');
  assert.equal(forManager?.canApprove, false);
  assert.equal((await seenBy(pnc))[1]?.canApprove, true);

  const mine = await leaves.listUserLeaveHistory(employee.id, orgId);
  assert.deepEqual(mine[1].approvals?.waitingFor, ['pnc']);
  assert.equal(mine[1].approvals?.canApprove, false);
});
