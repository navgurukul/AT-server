import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron } from '@nestjs/schedule';
import { and, asc, eq, gte, inArray, isNull, lt, lte, or, sql } from 'drizzle-orm';
import nodemailer from 'nodemailer';
import { DatabaseService } from '../../database/database.service';
import {
  leaveAllocationLogsTable,
  leaveBalancesTable,
  leavePoliciesTable,
  leaveRequestsTable,
  leaveTypesTable,
  leaveYearRunsTable,
  usersTable,
} from '../../db/schema';
import { getYYYYMMDD } from '../../common/utils/access-control.util';
import { endMaintenance, startMaintenance } from '../../common/maintenance/maintenance';
import { carryForward, HOURS_PER_DAY, proRataDays } from '../leaves/leave-year.rules';
import { normalizeEmploymentType } from './leave-allocation.service';

type Tx = DatabaseService['connection'];

/** carry_forward_rule of a policy: carry up to `cap_days` of this year's balance into `target_code` next year. */
interface CarryRule {
  type: 'carry';
  cap_days: number;
  target_code: string;
  payout_excess?: boolean;
}

export interface YearEndReport {
  year: number;
  dryRun: boolean;
  generatedAt: string;
  totals: {
    activeUsers: number;
    processed: number;
    alreadyProcessed: number;
    carriedHours: number;
  };
  byEmploymentType: Record<string, number>;
  negativeBalances: { userId: number; email: string; leaveTypeCode: string; balanceHours: number }[];
  payouts: { userId: number; email: string; leaveTypeCode: string; balanceHours: number; carriedHours: number; payoutHours: number }[];
  missingEmploymentType: { userId: number; email: string }[];
  leavesInNewYear: number;
  users: {
    userId: number;
    email: string;
    employmentType: string | null;
    carried: Record<string, number>;
    allocated: Record<string, number>;
  }[];
}

class DryRunRollback extends Error {
  constructor(readonly report: YearEndReport) {
    super('dry run');
  }
}

const YEAR_END_LOCK_NAMESPACE = 91001;
const MAINTENANCE_MESSAGE =
  'STUB is being updated for the new leave year. Please try again in a few minutes.';

/**
 * ST-313: leave year-end automation. On 1 Jan (run_at in leave_year_runs) it carries last year's
 * balances forward per each policy's carry_forward_rule, creates the new year's allocations from the
 * new year's policies, and then opens the year for leave. One transaction: a failure changes nothing
 * and the year stays blocked. Safe to re-run: each user is processed once per year (YEAR_<year> log).
 */
@Injectable()
export class LeaveYearEndService {
  private readonly logger = new Logger(LeaveYearEndService.name);
  private running = false;

  constructor(
    private readonly databaseService: DatabaseService,
    private readonly configService: ConfigService,
  ) {}

  @Cron('*/15 * * * *', { name: 'leave-year-end', timeZone: 'Asia/Kolkata' })
  async runDueYearEnd() {
    const [due] = await this.databaseService.connection
      .select({ year: leaveYearRunsTable.year })
      .from(leaveYearRunsTable)
      .where(
        and(
          eq(leaveYearRunsTable.status, 'scheduled'),
          lte(leaveYearRunsTable.runAt, new Date()),
        ),
      )
      .orderBy(asc(leaveYearRunsTable.year))
      .limit(1);
    if (!due) {
      return;
    }
    try {
      await this.run(due.year, { dryRun: false });
    } catch (error: any) {
      this.logger.error(`Leave year-end run for ${due.year} failed: ${error?.message ?? error}`);
    }
  }

  async getStatus(year: number) {
    const [row] = await this.databaseService.connection
      .select()
      .from(leaveYearRunsTable)
      .where(eq(leaveYearRunsTable.year, year))
      .limit(1);
    if (!row) {
      throw new NotFoundException(`No leave year-end run configured for ${year}`);
    }
    return row;
  }

  async run(year: number, { dryRun }: { dryRun: boolean }): Promise<YearEndReport> {
    const db = this.databaseService.connection;
    const runRow = await this.getStatus(year);
    const previous = await this.getStatus(year - 1).catch(() => null);
    if (!previous?.openedAt) {
      throw new BadRequestException(`Leave year ${year - 1} is not open, so ${year} cannot be run`);
    }
    if (this.running) {
      throw new ConflictException('A leave year-end run is already in progress');
    }

    this.running = true;
    if (!dryRun) {
      startMaintenance(MAINTENANCE_MESSAGE);
      await db
        .update(leaveYearRunsTable)
        .set({ status: 'running', startedAt: new Date(), finishedAt: null, error: null })
        .where(eq(leaveYearRunsTable.year, year));
    }
    this.logger.log(`Leave year-end ${dryRun ? 'dry run' : 'run'} for ${year} started`);

    try {
      const report = await db
        .transaction(async (tx) => {
          await tx.execute(sql`select pg_advisory_xact_lock(${YEAR_END_LOCK_NAMESPACE}, ${year})`);
          const result = await this.processYear(tx, year, dryRun);
          if (dryRun) {
            throw new DryRunRollback(result);
          }
          const now = new Date();
          await tx
            .update(leaveYearRunsTable)
            .set({
              status: 'completed',
              finishedAt: now,
              openedAt: runRow.openedAt ?? now,
              report: result,
              error: null,
            })
            .where(eq(leaveYearRunsTable.year, year));
          return result;
        })
        .catch((error) => {
          if (error instanceof DryRunRollback) {
            return error.report;
          }
          throw error;
        });

      this.logger.log(
        `Leave year-end ${dryRun ? 'dry run' : 'run'} for ${year} finished: ${report.totals.processed} users processed`,
      );
      if (!dryRun) {
        await this.sendEmail(runRow.alertEmail, `Leave year ${year} opened`, this.formatReport(report));
      }
      return report;
    } catch (error: any) {
      const message = error?.message ?? String(error);
      if (!dryRun) {
        await db
          .update(leaveYearRunsTable)
          .set({ status: 'failed', finishedAt: new Date(), error: message })
          .where(eq(leaveYearRunsTable.year, year));
        await this.sendEmail(
          runRow.alertEmail,
          `Leave year ${year} run FAILED`,
          `The ${year} leave year-end run failed and was rolled back. ${year} dates stay blocked.\n\nError: ${message}`,
        );
      }
      throw error;
    } finally {
      this.running = false;
      if (!dryRun) {
        endMaintenance();
      }
    }
  }

  private async processYear(tx: Tx, year: number, dryRun: boolean): Promise<YearEndReport> {
    const previousYear = year - 1;
    const startOfYear = `${year}-01-01`;
    // Past probation on 1 Jan: joined at least 90 days earlier (same rule as the DAY_91 cron).
    const probationCutoff = getYYYYMMDD(new Date(Date.UTC(year, 0, 1) - 90 * 24 * 60 * 60 * 1000));

    const types = await tx
      .select({ id: leaveTypesTable.id, code: leaveTypesTable.code })
      .from(leaveTypesTable);
    const codeById = new Map(types.map((type) => [type.id, type.code]));

    const newPolicies = await tx
      .select()
      .from(leavePoliciesTable)
      .where(eq(leavePoliciesTable.year, year));
    if (newPolicies.length === 0) {
      throw new Error(`No ${year} leave policies configured`);
    }
    const carryRules = (
      await tx.select().from(leavePoliciesTable).where(eq(leavePoliciesTable.year, previousYear))
    )
      .map((policy) => ({ policy, rule: policy.carryForwardRule as CarryRule | null }))
      .filter(({ rule }) => rule?.type === 'carry' && Number(rule.cap_days) >= 0 && rule.target_code);

    const users = await tx
      .select({
        id: usersTable.id,
        orgId: usersTable.orgId,
        email: usersTable.email,
        employmentType: usersTable.employmentType,
        dateOfJoining: usersTable.dateOfJoining,
        alumniStatus: usersTable.alumniStatus,
      })
      .from(usersTable)
      .where(
        and(
          eq(usersTable.status, 'active'),
          or(isNull(usersTable.dateOfExit), gte(usersTable.dateOfExit, startOfYear)),
          // Joiners from 1 Jan are allocated by their own DAY_1 run.
          or(isNull(usersTable.dateOfJoining), lt(usersTable.dateOfJoining, startOfYear)),
        ),
      );

    const logType = `YEAR_${year}`;
    const alreadyProcessed = new Set(
      (
        await tx
          .select({ userId: leaveAllocationLogsTable.userId })
          .from(leaveAllocationLogsTable)
          .where(eq(leaveAllocationLogsTable.allocationType, logType))
      ).map((row) => row.userId),
    );

    const report: YearEndReport = {
      year,
      dryRun,
      generatedAt: new Date().toISOString(),
      totals: { activeUsers: users.length, processed: 0, alreadyProcessed: 0, carriedHours: 0 },
      byEmploymentType: {},
      negativeBalances: [],
      payouts: [],
      missingEmploymentType: [],
      leavesInNewYear: 0,
      users: [],
    };

    for (const user of users) {
      if (alreadyProcessed.has(user.id)) {
        report.totals.alreadyProcessed += 1;
        continue;
      }

      const employmentType = normalizeEmploymentType(user.employmentType);
      report.byEmploymentType[employmentType || '(empty)'] =
        (report.byEmploymentType[employmentType || '(empty)'] ?? 0) + 1;
      if (!employmentType) {
        report.missingEmploymentType.push({ userId: user.id, email: user.email });
      }

      const dateOfJoining = user.dateOfJoining ? getYYYYMMDD(user.dateOfJoining) : null;
      const pastProbation = !dateOfJoining || dateOfJoining <= probationCutoff;
      const isAlumni =
        typeof user.alumniStatus === 'string' &&
        ['alumni', 'yes', 'true'].includes(user.alumniStatus.trim().toLowerCase());
      const orgPolicies = newPolicies.filter((policy) => policy.orgId === user.orgId);

      // Employment type is read now (at run time); the new year's policy decides who is allocated.
      const isEligible = (policy: (typeof newPolicies)[number]) =>
        Array.isArray(policy.validEmploymentTypes) &&
        policy.validEmploymentTypes.some((type) => type?.trim().toUpperCase() === employmentType) &&
        (policy.requiresAlumni === true ? isAlumni : policy.requiresAlumni === false ? !isAlumni : true);

      // 1. Carry forward last year's balances (only to users who are allocated the target type).
      const carryInto = new Map<string, number>();
      const carried: Record<string, number> = {};
      for (const { policy, rule } of carryRules) {
        if (policy.orgId !== user.orgId || !rule) continue;
        const targetPolicy = orgPolicies.find((p) => codeById.get(p.leaveTypeId) === rule.target_code);
        if (!targetPolicy) {
          throw new Error(`Carry target ${rule.target_code} has no ${year} policy`);
        }
        if (!isEligible(targetPolicy)) continue;

        const [row] = await tx
          .select()
          .from(leaveBalancesTable)
          .where(
            and(
              eq(leaveBalancesTable.userId, user.id),
              eq(leaveBalancesTable.leaveTypeId, policy.leaveTypeId),
              eq(leaveBalancesTable.year, previousYear),
            ),
          )
          .limit(1);
        if (!row) continue;

        const sourceCode = codeById.get(policy.leaveTypeId) ?? String(policy.leaveTypeId);
        const balanceHours = Number(row.balanceHours ?? 0);
        const { carried: carriedHours, excess } = carryForward(balanceHours, Number(rule.cap_days));
        if (balanceHours < 0) {
          // The negative stays in last year; PnC is alerted.
          report.negativeBalances.push({ userId: user.id, email: user.email, leaveTypeCode: sourceCode, balanceHours });
        }
        if (rule.payout_excess && excess > 0) {
          report.payouts.push({
            userId: user.id,
            email: user.email,
            leaveTypeCode: sourceCode,
            balanceHours,
            carriedHours,
            payoutHours: excess,
          });
        }
        if (carriedHours > 0) {
          // Carried hours leave last year's balance (and allocation) so they are not used twice.
          await tx
            .update(leaveBalancesTable)
            .set({
              balanceHours: (balanceHours - carriedHours).toFixed(2),
              allocatedHours: Math.max(0, Number(row.allocatedHours ?? 0) - carriedHours).toFixed(2),
              updatedAt: new Date(),
            })
            .where(eq(leaveBalancesTable.id, row.id));
          carryInto.set(rule.target_code, (carryInto.get(rule.target_code) ?? 0) + carriedHours);
          carried[sourceCode] = carriedHours;
          report.totals.carriedHours += carriedHours;
        }
      }

      // 2. New year's allocation from the new year's policies (+ carried hours).
      const allocated: Record<string, number> = {};
      for (const policy of orgPolicies) {
        const code = codeById.get(policy.leaveTypeId) ?? String(policy.leaveTypeId);
        if (code === 'COMP_OFF') continue; // comp-off is not mapped to a year
        // Not past probation yet: the DAY_91 cron allocates these types later in the year.
        if (policy.triggerEvent === 'DAY_91' && !pastProbation) continue;

        const baseDays = Number(policy.baseAllocationDays ?? 0);
        const days = !isEligible(policy)
          ? 0
          : policy.isProrated
            ? proRataDays(baseDays, dateOfJoining ?? `${previousYear}-01-01`, year)
            : baseDays;
        const hours = days * HOURS_PER_DAY + (carryInto.get(code) ?? 0);

        const [existing] = await tx
          .select({ id: leaveBalancesTable.id, balanceHours: leaveBalancesTable.balanceHours, allocatedHours: leaveBalancesTable.allocatedHours })
          .from(leaveBalancesTable)
          .where(
            and(
              eq(leaveBalancesTable.userId, user.id),
              eq(leaveBalancesTable.leaveTypeId, policy.leaveTypeId),
              eq(leaveBalancesTable.year, year),
            ),
          )
          .limit(1);
        if (existing) {
          if (hours > 0) {
            await tx
              .update(leaveBalancesTable)
              .set({
                balanceHours: (Number(existing.balanceHours ?? 0) + hours).toFixed(2),
                allocatedHours: (Number(existing.allocatedHours ?? 0) + hours).toFixed(2),
                updatedAt: new Date(),
              })
              .where(eq(leaveBalancesTable.id, existing.id));
          }
        } else {
          await tx.insert(leaveBalancesTable).values({
            userId: user.id,
            leaveTypeId: policy.leaveTypeId,
            year,
            allocatedHours: hours.toFixed(2),
            balanceHours: hours.toFixed(2),
            pendingHours: '0.00',
            bookedHours: '0.00',
            asOfDate: startOfYear,
          });
        }
        allocated[code] = hours;
      }

      await tx.insert(leaveAllocationLogsTable).values({
        userId: user.id,
        allocationType: logType,
        processedAt: new Date(),
      });
      report.totals.processed += 1;
      report.users.push({ userId: user.id, email: user.email, employmentType: user.employmentType, carried, allocated });
    }

    // PnC deletes leave already applied for the new year before the run; this confirms none remain.
    const [leftover] = await tx
      .select({ count: sql<number>`count(*)::int` })
      .from(leaveRequestsTable)
      .where(
        and(
          inArray(leaveRequestsTable.state, ['pending', 'approved']),
          gte(leaveRequestsTable.endDate, new Date(Date.UTC(year, 0, 1))),
        ),
      );
    report.leavesInNewYear = Number(leftover?.count ?? 0);

    return report;
  }

  private formatReport(report: YearEndReport): string {
    const hoursToDays = (hours: number) => (hours / HOURS_PER_DAY).toFixed(1);
    const lines = [
      `Leave year ${report.year} is open.`,
      '',
      `Active users: ${report.totals.activeUsers}`,
      `Processed now: ${report.totals.processed}`,
      `Already processed earlier: ${report.totals.alreadyProcessed}`,
      `Total carried forward: ${hoursToDays(report.totals.carriedHours)} days`,
      `By employment type: ${Object.entries(report.byEmploymentType)
        .map(([type, count]) => `${type} ${count}`)
        .join(', ')}`,
      `Pending/approved leave still dated in ${report.year} or later: ${report.leavesInNewYear}`,
      '',
      `Negative balances (left in ${report.year - 1}, nothing carried): ${report.negativeBalances.length}`,
      ...report.negativeBalances.map(
        (row) => `  ${row.email}  ${row.leaveTypeCode}  ${hoursToDays(row.balanceHours)} days`,
      ),
      '',
      `Payout (balance above the carry limit): ${report.payouts.length}`,
      ...report.payouts.map(
        (row) =>
          `  ${row.email}  ${row.leaveTypeCode}  balance ${hoursToDays(row.balanceHours)}, carried ${hoursToDays(row.carriedHours)}, payout ${hoursToDays(row.payoutHours)} days`,
      ),
      '',
      `No employment type (given 0 balances): ${report.missingEmploymentType.length}`,
      ...report.missingEmploymentType.map((row) => `  ${row.email}`),
    ];
    return lines.join('\n');
  }

  private async sendEmail(to: string | null, subject: string, text: string) {
    const smtpHost = this.configService.get<string>('SMTP_HOST');
    const smtpPort = Number(this.configService.get<string>('SMTP_PORT') ?? '587');
    const smtpUser = this.configService.get<string>('SMTP_USER');
    const smtpPass = this.configService.get<string>('SMTP_PASSWORD');
    const from =
      this.configService.get<string>('SMTP_FROM') ??
      this.configService.get<string>('MAIL_FROM') ??
      smtpUser;
    if (!to || !smtpHost || !from) {
      this.logger.warn(`Leave year-end email not sent (missing recipient or SMTP config): ${subject}`);
      return;
    }
    try {
      await nodemailer
        .createTransport({
          host: smtpHost,
          port: smtpPort,
          secure: this.configService.get<string>('SMTP_SECURE') === 'true',
          auth: smtpUser && smtpPass ? { user: smtpUser, pass: smtpPass } : undefined,
        })
        .sendMail({ from, to, subject, text });
    } catch (error: any) {
      this.logger.error(`Leave year-end email failed (${subject}): ${error?.message ?? error}`);
    }
  }
}
