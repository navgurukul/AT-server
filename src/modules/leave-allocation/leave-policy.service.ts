import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { and, asc, desc, eq, gte, inArray, isNull, or, sql } from 'drizzle-orm';

import {
  AFTER_PROBATION_KINDS,
  INTERN_DAYS_PER_MONTH,
  LeaveKind,
  NEW_LEAVE_TYPES,
  PER_EVENT,
  PRIVILEGE_CARRY_LIMIT_DAYS,
  Person,
  StaffKind,
  casualCarryLimitDays,
  entitlementDays,
  internLeaveMonths,
  isAlumni,
  isLeavePolicyOn,
  isProbationDone,
  leaveKindOf,
  leavePolicyStart,
  leaveYearStart,
  splitAtLimit,
  staffKindOf,
  todayInIndia,
} from '../../common/leave-policy/leave-policy-2027';
import { getYYYYMMDD } from '../../common/utils/access-control.util';
import { cronEnabled } from '../../common/utils/runtime-switches.util';
import { DatabaseService } from '../../database/database.service';
import {
  leaveAllocationLogsTable,
  leaveBalanceClosingsTable,
  leaveBalancesTable,
  leavePoliciesTable,
  leaveRequestsTable,
  leaveTypesTable,
  orgsTable,
  usersTable,
} from '../../db/schema';
import { CalendarService } from '../calendar/calendar.service';

const HOURS_PER_DAY = 8;

/** What has been done for a person is recorded in leave_allocation_logs, so it happens once. */
const STARTED: Record<'employee' | 'intern' | 'consultant', string> = {
  employee: 'POLICY27_EMPLOYEE',
  intern: 'POLICY27_INTERN',
  consultant: 'POLICY27_CONSULTANT',
};
const PROBATION_LOG = 'POLICY27_PROBATION';
const internMonthLog = (month: string) => `INTERN_${month}`;
const yearLog = (yearStart: string) => `YEAR_${yearStart.slice(0, 4)}`;

type Tx = DatabaseService['connection'];
type TypesByKind = Map<LeaveKind, number>;

interface PolicyUser {
  id: number;
  orgId: number;
  employmentType: string | null;
  alumniStatus: string | null;
  dateOfJoining: string | null;
  dateOfExit: string | null;
}

export interface LeavePolicyReport {
  dryRun: boolean;
  policyStart: string;
  today: string;
  people: { employees: number; interns: number; consultants: number };
  /** Employees who got L&D, Vipassana and wedding leave in this run. */
  probationCompleted: number;
  /** Months of intern leave added in this run. */
  internMonthsAdded: number;
  /** Interns who became employees: their unused intern leave moved into privilege leave. */
  internsNowEmployees: number[];
  /** Casual leave requests for days under the new policy, now privilege leave. */
  casualRequestsMoved: number[];
  /** People whose leave already requested is more than they now get. It stays approved. */
  moreRequestedThanAllowed: Array<{ userId: number; leave: LeaveKind; hours: number }>;
  /** People whose leave was closed for the old year and given again for the new one. */
  yearsClosed: number;
  /** Unused leave that moved into the new year in this run. */
  carriedForward: Array<{ userId: number; leave: LeaveKind; hours: number }>;
  /** Unused privilege leave above the limit. PnC pays this with the January salary. */
  toPayOut: Array<{ userId: number; hours: number }>;
  /** Balances below zero at the end of the year. Nothing moves from these. */
  negativeBalances: Array<{ userId: number; leave: LeaveKind; hours: number }>;
  /** People the job left alone. Someone has to look at these. */
  skipped: Array<{ userId: number; employmentType: string | null; reason: string }>;
  /** Leave types whose balances it never changes. A yearly leave listed here is a mistake. */
  otherLeaveTypes: string[];
}

const emptyReport = (dryRun: boolean, today: string): LeavePolicyReport => ({
  dryRun,
  policyStart: leavePolicyStart(),
  today,
  people: { employees: 0, interns: 0, consultants: 0 },
  probationCompleted: 0,
  internMonthsAdded: 0,
  internsNowEmployees: [],
  casualRequestsMoved: [],
  moreRequestedThanAllowed: [],
  yearsClosed: 0,
  carriedForward: [],
  toPayOut: [],
  negativeBalances: [],
  skipped: [],
  otherLeaveTypes: [],
});

class DryRunDone extends Error {}

/**
 * Applies Leave Policy 2027. The rules are in common/leave-policy; this service writes them to
 * people's balances. It runs every night and can run any number of times: each step is logged per
 * person and done once.
 *
 * On the first run from the day the policy starts, it keeps everyone's old balances in
 * leave_balance_closings and gives them their new leave. After that it handles people who join,
 * finish probation or go from intern to employee, and adds the monthly intern leave. On the first
 * run of every later year it closes the old year and gives everyone their leave again.
 */
@Injectable()
export class LeavePolicyService {
  private readonly logger = new Logger(LeavePolicyService.name);

  constructor(
    private readonly database: DatabaseService,
    private readonly calendar: CalendarService,
  ) {}

  @Cron('10 0 * * *', { name: 'leave-policy', timeZone: 'Asia/Kolkata' })
  async runNightly() {
    if (!cronEnabled() || !isLeavePolicyOn()) return;
    try {
      const report = await this.run({ dryRun: false });
      this.logger.log(`Leave policy job done: ${JSON.stringify(report)}`);
    } catch (error) {
      this.logger.error(
        `Leave policy job failed, nothing was changed: ${error instanceof Error ? error.stack : error}`,
      );
    }
  }

  /**
   * Runs the job for every organisation, all or nothing. A dry run does the same work, undoes
   * it, and returns what would have happened. It works before the policy starts too, and for any
   * later day (`on`), such as the next 1 January.
   */
  async run(options: { dryRun: boolean; on?: string }): Promise<LeavePolicyReport> {
    const policyStart = leavePolicyStart();
    if (options.on && !options.dryRun) {
      throw new BadRequestException('Only a preview can be made for another day');
    }
    let today = options.on ?? todayInIndia();
    if (today < policyStart) {
      if (!options.dryRun) {
        throw new BadRequestException(`The 2027 leave policy starts on ${policyStart}`);
      }
      today = policyStart;
    }

    const report = emptyReport(options.dryRun, today);
    try {
      await this.database.connection.transaction(async (tx) => {
        await this.lock(tx);
        const orgs = await tx
          .select({ id: orgsTable.id })
          .from(orgsTable)
          .where(eq(orgsTable.status, 'active'));

        for (const org of orgs) {
          await this.runForOrg(tx, org.id, today, report);
        }
        if (options.dryRun) throw new DryRunDone();
      });
    } catch (error) {
      if (!(error instanceof DryRunDone)) throw error;
    }
    return report;
  }

  /** Gives one person their leave, for someone who signs in for the first time. */
  async runForUser(userId: number): Promise<{ success: boolean; message: string }> {
    return this.database.connection.transaction(async (tx) => {
      await this.lock(tx);
      const [user] = await this.findUsers(tx, eq(usersTable.id, userId));
      if (!user) return { success: false, message: 'User not found' };

      const types = await this.prepareLeaveTypes(tx, user.orgId);
      if (!types) return { success: true, message: 'No leave types configured.' };

      const today = todayInIndia();
      const report = emptyReport(false, today);
      await this.applyToUser(tx, user, types.byKind, today, report);
      const [skipped] = report.skipped;
      return {
        success: true,
        message: skipped ? `Skipped: ${skipped.reason}` : 'Leave is up to date.',
      };
    });
  }

  /** One run at a time: two at once would both see the same steps as not done. */
  private async lock(tx: Tx) {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('stub.leave-policy-2027'))`);
  }

  private async runForOrg(tx: Tx, orgId: number, today: string, report: LeavePolicyReport) {
    const types = await this.prepareLeaveTypes(tx, orgId);
    if (!types) return;
    report.otherLeaveTypes.push(...types.others);

    const users = await this.findUsers(
      tx,
      and(
        eq(usersTable.orgId, orgId),
        eq(usersTable.status, 'active'),
        or(isNull(usersTable.dateOfExit), gte(usersTable.dateOfExit, today)),
      ),
    );
    for (const user of users) {
      if (user.dateOfJoining && user.dateOfJoining > today) continue;
      await this.applyToUser(tx, user, types.byKind, today, report);
    }
  }

  private async findUsers(tx: Tx, where: ReturnType<typeof and>): Promise<PolicyUser[]> {
    const rows = await tx
      .select({
        id: usersTable.id,
        orgId: usersTable.orgId,
        employmentType: usersTable.employmentType,
        alumniStatus: usersTable.alumniStatus,
        dateOfJoining: usersTable.dateOfJoining,
        dateOfExit: usersTable.dateOfExit,
      })
      .from(usersTable)
      .where(where)
      .orderBy(usersTable.id);

    return rows.map((row) => ({
      ...row,
      dateOfJoining: row.dateOfJoining ? getYYYYMMDD(row.dateOfJoining) : null,
      dateOfExit: row.dateOfExit ? getYYYYMMDD(row.dateOfExit) : null,
    }));
  }

  /**
   * Creates the leave types the policy adds, switches casual leave off, and returns the types by
   * kind. Organisations without leave types are left alone.
   */
  private async prepareLeaveTypes(
    tx: Tx,
    orgId: number,
  ): Promise<{ byKind: TypesByKind; others: string[] } | null> {
    const list = () =>
      tx
        .select({
          id: leaveTypesTable.id,
          code: leaveTypesTable.code,
          name: leaveTypesTable.name,
          isActive: leaveTypesTable.isActive,
        })
        .from(leaveTypesTable)
        .where(eq(leaveTypesTable.orgId, orgId))
        .orderBy(leaveTypesTable.id);

    const existing = await list();
    if (existing.length === 0) return null;

    for (const type of NEW_LEAVE_TYPES) {
      const present = existing.some(
        (row) =>
          row.code.trim().toUpperCase() === type.code ||
          row.name.trim().toLowerCase() === type.name.toLowerCase(),
      );
      if (present) continue;

      const [created] = await tx
        .insert(leaveTypesTable)
        .values({ orgId, ...type, paid: true, requiresApproval: true, createdAt: new Date() })
        .returning({ id: leaveTypesTable.id });
      // Leave can only be requested for a type with a policy row. This trigger keeps the
      // allocation rules from before 2027 from using it.
      await tx.insert(leavePoliciesTable).values({
        orgId,
        leaveTypeId: created.id,
        validEmploymentTypes: [],
        requiresAlumni: null,
        triggerEvent: 'POLICY_2027',
        baseAllocationDays: '0.00',
        isProrated: false,
      });
    }

    const byKind: TypesByKind = new Map();
    const others: string[] = [];
    for (const row of await list()) {
      const kind = leaveKindOf(row);
      if (!kind) {
        others.push(row.name);
      } else if (!byKind.has(kind)) {
        byKind.set(kind, row.id);
      }
      if (kind === 'casual' && row.isActive) {
        await tx
          .update(leaveTypesTable)
          .set({ isActive: false })
          .where(eq(leaveTypesTable.id, row.id));
      }
    }
    return { byKind, others };
  }

  private async applyToUser(
    tx: Tx,
    user: PolicyUser,
    types: TypesByKind,
    today: string,
    report: LeavePolicyReport,
  ) {
    const staff = staffKindOf(user.employmentType);
    const skip = (reason: string) =>
      report.skipped.push({ userId: user.id, employmentType: user.employmentType, reason });

    if (staff === 'part_time') return skip('Part-time employee: leave has to be set by hand');
    if (staff === 'unknown') return skip('Employment type is missing or not recognised');

    const logs = new Set(
      (
        await tx
          .select({ type: leaveAllocationLogsTable.allocationType })
          .from(leaveAllocationLogsTable)
          .where(eq(leaveAllocationLogsTable.userId, user.id))
      ).map((row) => row.type),
    );
    const startedAs = (Object.keys(STARTED) as Array<keyof typeof STARTED>).filter((kind) =>
      logs.has(STARTED[kind]),
    );

    if (startedAs.length === 0) {
      if (!(await this.start(tx, user, staff, types, today, report))) {
        return skip('Joining date is missing');
      }
    } else {
      const becomesEmployee = staff === 'employee' && !startedAs.includes('employee');
      if (startedAs.includes(staff) || (becomesEmployee && startedAs.includes('intern'))) {
        await this.startYear(tx, user, becomesEmployee ? 'intern' : staff, types, today, logs, report);
      }
    }
    if (startedAs.length > 0 && !startedAs.includes(staff)) {
      if (staff === 'employee' && startedAs.includes('intern')) {
        await this.internBecomesEmployee(tx, user, types, today);
        report.internsNowEmployees.push(user.id);
      } else {
        return skip(`Was ${startedAs.join(' and ')}, now ${staff}: leave has to be set by hand`);
      }
    }

    await this.carryCasual(tx, user, staff, types, today, report);

    if (
      staff === 'employee' &&
      !logs.has(PROBATION_LOG) &&
      isProbationDone(user.dateOfJoining, today)
    ) {
      const person = this.personOf(user, staff, today);
      for (const kind of AFTER_PROBATION_KINDS) {
        await this.setEntitlement(tx, user, types, kind, entitlementDays(kind, person), today);
      }
      await this.log(tx, user.id, PROBATION_LOG);
      report.probationCompleted += 1;
    }

    if (staff === 'intern') {
      const months = internLeaveMonths({
        joined: user.dateOfJoining,
        leaves: user.dateOfExit,
        today,
      }).filter((month) => !logs.has(internMonthLog(month)));
      for (const month of months) {
        await this.addHours(tx, user.id, types.get('intern'), INTERN_DAYS_PER_MONTH, today);
        await this.log(tx, user.id, internMonthLog(month));
      }
      report.internMonthsAdded += months.length;
    }
  }

  private personOf(
    user: PolicyUser,
    staff: Exclude<StaffKind, 'part_time' | 'unknown'>,
    today: string,
  ): Person {
    return {
      staff,
      alumni: isAlumni(user.alumniStatus),
      probationDone: isProbationDone(user.dateOfJoining, today),
    };
  }

  /** First time for this person: closes their old balances and gives them their new leave. */
  private async start(
    tx: Tx,
    user: PolicyUser,
    staff: 'employee' | 'intern' | 'consultant',
    types: TypesByKind,
    today: string,
    report: LeavePolicyReport,
  ): Promise<boolean> {
    const yearStart = leaveYearStart(today);
    const person = this.personOf(user, staff, today);

    if (!user.dateOfJoining) {
      // Long-standing staff can lack a joining date. Someone new can't get leave without one.
      const [balance] = await tx
        .select({ id: leaveBalancesTable.id })
        .from(leaveBalancesTable)
        .where(eq(leaveBalancesTable.userId, user.id))
        .limit(1);
      if (!balance) return false;
    } else if (user.dateOfJoining >= yearStart) {
      person.share = await this.shareFrom(user.orgId, user.dateOfJoining);
    }

    // Casual leave already asked for under the new policy is planned time off.
    const casual = types.get('casual');
    const privilege = types.get('privilege');
    if (staff === 'employee' && casual && privilege) {
      const moved = await tx
        .update(leaveRequestsTable)
        .set({ leaveTypeId: privilege, updatedAt: new Date() })
        .where(
          and(
            eq(leaveRequestsTable.userId, user.id),
            eq(leaveRequestsTable.leaveTypeId, casual),
            inArray(leaveRequestsTable.state, ['pending', 'approved']),
            gte(leaveRequestsTable.startDate, new Date(leavePolicyStart())),
          ),
        )
        .returning({
          id: leaveRequestsTable.id,
          hours: leaveRequestsTable.hours,
          state: leaveRequestsTable.state,
        });
      report.casualRequestsMoved.push(...moved.map((row) => row.id));
      await this.releaseMovedCasual(tx, user.id, casual, moved);
    }

    for (const [kind, leaveTypeId] of types) {
      await this.close(tx, user.id, leaveTypeId, yearStart);
      // Probation leaves are given by their own step, so that it happens once.
      const days =
        staff === 'employee' && AFTER_PROBATION_KINDS.includes(kind)
          ? 0
          : entitlementDays(kind, person);
      const over = await this.setEntitlement(tx, user, types, kind, days, today);
      const isGivenLater =
        (staff === 'employee' && AFTER_PROBATION_KINDS.includes(kind)) || kind === 'intern';
      if (over > 0 && !isGivenLater) {
        report.moreRequestedThanAllowed.push({ userId: user.id, leave: kind, hours: over });
      }
    }

    await this.log(tx, user.id, STARTED[staff]);
    await this.log(tx, user.id, yearLog(yearStart));
    // The sign-in flow looks for this one.
    await this.log(tx, user.id, 'DAY_1');

    const counter = { employee: 'employees', intern: 'interns', consultant: 'consultants' } as const;
    report.people[counter[staff]] += 1;
    return true;
  }

  /**
   * The first run of a new leave year: closes the old year and gives this person their leave for
   * the new one. Unused privilege leave moves along up to the limit, and what is above it is paid
   * out. Everything else lapses. Intern leave is left alone: it runs for the whole internship.
   */
  private async startYear(
    tx: Tx,
    user: PolicyUser,
    staff: 'employee' | 'intern' | 'consultant',
    types: TypesByKind,
    today: string,
    logs: Set<string>,
    report: LeavePolicyReport,
  ) {
    const yearStart = leaveYearStart(today);
    if (yearStart === leavePolicyStart() || logs.has(yearLog(yearStart))) return;

    const person = this.personOf(user, staff, today);
    for (const [kind, leaveTypeId] of types) {
      if (kind === 'intern' || kind === 'casual') continue;

      const closing = await this.close(tx, user.id, leaveTypeId, yearStart);
      const unused = Number(closing?.balanceHours ?? 0);
      if (unused < 0) report.negativeBalances.push({ userId: user.id, leave: kind, hours: unused });

      let carriedHours = 0;
      if (closing && staff === 'employee' && kind === 'privilege') {
        const limit = PRIVILEGE_CARRY_LIMIT_DAYS * HOURS_PER_DAY;
        const { carried, above } = splitAtLimit(unused, limit);
        carriedHours = carried;
        await tx
          .update(leaveBalanceClosingsTable)
          .set({
            balanceHours: this.hours(unused - carried - above),
            carryLimitHours: this.hours(limit),
            carriedHours: this.hours(carried),
            paidOutHours: this.hours(above),
            carriedToLeaveTypeId: leaveTypeId,
            updatedAt: new Date(),
          })
          .where(eq(leaveBalanceClosingsTable.id, closing.id));
        if (carried > 0) report.carriedForward.push({ userId: user.id, leave: kind, hours: carried });
        if (above > 0) report.toPayOut.push({ userId: user.id, hours: above });
      }

      const days = entitlementDays(kind, person) + carriedHours / HOURS_PER_DAY;
      const over = await this.setEntitlement(tx, user, types, kind, days, today);
      if (over > 0) {
        report.moreRequestedThanAllowed.push({ userId: user.id, leave: kind, hours: over });
      }
    }
    await this.log(tx, user.id, yearLog(yearStart));
    report.yearsClosed += 1;
  }

  /**
   * Moves unused casual leave from before the policy into privilege leave (intern leave for
   * interns), up to LEAVE_CASUAL_CARRY_DAYS. Each run moves only what has not moved yet, so the
   * setting can also be turned on or raised later.
   */
  private async carryCasual(
    tx: Tx,
    user: PolicyUser,
    staff: 'employee' | 'intern' | 'consultant',
    types: TypesByKind,
    today: string,
    report: LeavePolicyReport,
  ) {
    const limit = casualCarryLimitDays() * HOURS_PER_DAY;
    const casual = types.get('casual');
    const target = types.get(staff === 'intern' ? 'intern' : 'privilege');
    if (limit === 0 || staff === 'consultant' || !casual || !target) return;

    const [closing] = await tx
      .select()
      .from(leaveBalanceClosingsTable)
      .where(
        and(
          eq(leaveBalanceClosingsTable.userId, user.id),
          eq(leaveBalanceClosingsTable.leaveTypeId, casual),
        ),
      )
      .orderBy(asc(leaveBalanceClosingsTable.closedOn))
      .limit(1);
    if (!closing) return;

    const unused = Number(closing.balanceHours);
    const firstTime = closing.carryLimitHours === null;
    if (unused < 0 && firstTime) {
      report.negativeBalances.push({ userId: user.id, leave: 'casual', hours: unused });
    }
    const already = Number(closing.carriedHours);
    const { carried } = splitAtLimit(unused, Math.max(0, limit - already));
    if (carried === 0 && !firstTime) return;

    await tx
      .update(leaveBalanceClosingsTable)
      .set({
        balanceHours: this.hours(unused - carried),
        carryLimitHours: this.hours(limit),
        carriedHours: this.hours(already + carried),
        carriedToLeaveTypeId: target,
        updatedAt: new Date(),
      })
      .where(eq(leaveBalanceClosingsTable.id, closing.id));
    if (carried > 0) {
      await this.addHours(tx, user.id, target, carried / HOURS_PER_DAY, today);
      report.carriedForward.push({ userId: user.id, leave: 'casual', hours: carried });
    }
  }

  private async shareFrom(orgId: number, joined: string): Promise<NonNullable<Person['share']>> {
    const workingDays = await this.calendar.getWorkingDaysMap(
      orgId,
      new Date(joined),
      new Date(`${joined.slice(0, 4)}-12-31`),
    );
    return { joined, workingDaysLeftInYear: workingDays.size };
  }

  /** Puts the hours of moved requests back into casual leave, before its balance is closed. */
  private async releaseMovedCasual(
    tx: Tx,
    userId: number,
    leaveTypeId: number,
    moved: Array<{ hours: string; state: string }>,
  ) {
    if (moved.length === 0) return;
    const row = await this.currentBalance(tx, userId, leaveTypeId);
    if (!row) return;
    const sum = (state: string) =>
      moved.filter((m) => m.state === state).reduce((total, m) => total + Number(m.hours), 0);
    const booked = sum('approved');
    const pending = sum('pending');
    await tx
      .update(leaveBalancesTable)
      .set({
        bookedHours: this.hours(Math.max(0, Number(row.bookedHours) - booked)),
        pendingHours: this.hours(Math.max(0, Number(row.pendingHours) - pending)),
        balanceHours: this.hours(Number(row.balanceHours) + booked + pending),
      })
      .where(eq(leaveBalancesTable.id, row.id));
  }

  /**
   * Copies a balance into leave_balance_closings, without the requests for days in the new year:
   * those count against the new balance.
   */
  private async close(tx: Tx, userId: number, leaveTypeId: number, yearStart: string) {
    const row = await this.currentBalance(tx, userId, leaveTypeId);
    if (!row) return undefined;
    const ahead = await this.requestedFrom(tx, userId, leaveTypeId, yearStart);
    const [closing] = await tx
      .insert(leaveBalanceClosingsTable)
      .values({
        userId,
        leaveTypeId,
        closedOn: yearStart,
        bookedHours: this.hours(Math.max(0, Number(row.bookedHours) - ahead.booked)),
        pendingHours: this.hours(Math.max(0, Number(row.pendingHours) - ahead.pending)),
        balanceHours: this.hours(Number(row.balanceHours) + ahead.booked + ahead.pending),
        allocatedHours: row.allocatedHours,
      })
      .onConflictDoNothing()
      .returning();
    return closing;
  }

  /**
   * Sets what someone gets of one leave, minus what they have already asked for in this leave
   * year. Returns the hours they asked for beyond it; those stay approved.
   */
  private async setEntitlement(
    tx: Tx,
    user: PolicyUser,
    types: TypesByKind,
    kind: LeaveKind,
    days: number,
    today: string,
  ): Promise<number> {
    const leaveTypeId = types.get(kind);
    if (!leaveTypeId) return 0;

    const entitled = days * HOURS_PER_DAY;
    const row = await this.currentBalance(tx, user.id, leaveTypeId);
    const ahead = await this.requestedFrom(tx, user.id, leaveTypeId, leaveYearStart(today));
    const used = ahead.booked + ahead.pending;
    if (!row && entitled === 0 && used === 0) return 0;

    const perEvent = PER_EVENT.has(kind) && entitled > 0;
    const balance = perEvent ? entitled : Math.max(0, entitled - used);
    const values = {
      allocatedHours: this.hours(balance + used),
      balanceHours: this.hours(balance),
      bookedHours: this.hours(ahead.booked),
      pendingHours: this.hours(ahead.pending),
      perEventHours: perEvent ? this.hours(entitled) : null,
      asOfDate: today,
      updatedAt: new Date(),
    };
    if (row) {
      await tx.update(leaveBalancesTable).set(values).where(eq(leaveBalancesTable.id, row.id));
    } else {
      await tx.insert(leaveBalancesTable).values({ userId: user.id, leaveTypeId, ...values });
    }
    return perEvent ? 0 : Math.max(0, used - entitled);
  }

  /**
   * Their unused intern leave moves into privilege leave, and their own leave starts today. What
   * they already took as an intern stays where it is.
   */
  private async internBecomesEmployee(
    tx: Tx,
    user: PolicyUser,
    types: TypesByKind,
    today: string,
  ) {
    const internType = types.get('intern');
    const unused = internType ? await this.currentBalance(tx, user.id, internType) : undefined;
    const person: Person = {
      ...this.personOf(user, 'employee', today),
      share: await this.shareFrom(user.orgId, today),
    };

    for (const kind of types.keys()) {
      if (kind === 'intern' || AFTER_PROBATION_KINDS.includes(kind)) continue;
      await this.setEntitlement(tx, user, types, kind, entitlementDays(kind, person), today);
    }
    if (unused && Number(unused.balanceHours) > 0) {
      const days = Number(unused.balanceHours) / HOURS_PER_DAY;
      await this.addHours(tx, user.id, internType, -days, today);
      await this.addHours(tx, user.id, types.get('privilege'), days, today);
    }
    await this.log(tx, user.id, STARTED.employee);
  }

  private async addHours(
    tx: Tx,
    userId: number,
    leaveTypeId: number | undefined,
    days: number,
    today: string,
  ) {
    if (!leaveTypeId) return;
    const hours = days * HOURS_PER_DAY;
    const row = await this.currentBalance(tx, userId, leaveTypeId);
    if (!row) {
      await tx.insert(leaveBalancesTable).values({
        userId,
        leaveTypeId,
        allocatedHours: this.hours(hours),
        balanceHours: this.hours(hours),
        asOfDate: today,
      });
      return;
    }
    await tx
      .update(leaveBalancesTable)
      .set({
        allocatedHours: this.hours(Number(row.allocatedHours) + hours),
        balanceHours: this.hours(Number(row.balanceHours) + hours),
        updatedAt: new Date(),
      })
      .where(eq(leaveBalancesTable.id, row.id));
  }

  /** The same row the leave screens use. */
  private async currentBalance(tx: Tx, userId: number, leaveTypeId: number) {
    const [row] = await tx
      .select()
      .from(leaveBalancesTable)
      .where(
        and(
          eq(leaveBalancesTable.userId, userId),
          eq(leaveBalancesTable.leaveTypeId, leaveTypeId),
        ),
      )
      .orderBy(desc(leaveBalancesTable.asOfDate))
      .limit(1);
    return row;
  }

  /** Hours asked for on or after a day. The first day of leave decides. */
  private async requestedFrom(tx: Tx, userId: number, leaveTypeId: number, from: string) {
    const rows = await tx
      .select({
        state: leaveRequestsTable.state,
        hours: sql<string>`COALESCE(SUM(${leaveRequestsTable.hours}), 0)`,
      })
      .from(leaveRequestsTable)
      .where(
        and(
          eq(leaveRequestsTable.userId, userId),
          eq(leaveRequestsTable.leaveTypeId, leaveTypeId),
          inArray(leaveRequestsTable.state, ['pending', 'approved']),
          gte(leaveRequestsTable.startDate, new Date(from)),
        ),
      )
      .groupBy(leaveRequestsTable.state);
    const of = (state: string) => Number(rows.find((row) => row.state === state)?.hours ?? 0);
    return { booked: of('approved'), pending: of('pending') };
  }

  private async log(tx: Tx, userId: number, allocationType: string) {
    await tx
      .insert(leaveAllocationLogsTable)
      .values({ userId, allocationType, processedAt: new Date() })
      .onConflictDoNothing();
  }

  private hours(value: number): string {
    return (Math.round(value * 100) / 100).toFixed(2);
  }
}
