import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { and, eq, inArray, gte, lte, isNull, isNotNull, or, sql } from 'drizzle-orm';
import { DatabaseService } from '../../database/database.service';
import {
  usersTable,
  leaveTypesTable,
  leavePoliciesTable,
  leaveBalancesTable,
  leaveAllocationLogsTable,
  leaveYearRunsTable,
} from '../../db/schema';
import { getYYYYMMDD } from '../../common/utils/access-control.util';
import { currentIstYear, proRataDays, yearOf } from '../leaves/leave-year.rules';

const EMPLOYMENT_TYPE_MAPPING: { [key: string]: string } = {
  'FULL TIME EMPLOYEE': 'FTE',
  'FULL TIME CONSULTANT': 'FTC',
  'FULL TIME CONSULANT': 'FTC', // Handles typo "consulant" in DB
  'FULL TIME INTERN': 'FTI',
  'FTE': 'FTE',
  'FTC': 'FTC',
  'FTI': 'FTI',
};

/** FTE / FTC / FTI, or the upper-cased raw value for anything else ('' when missing). */
export function normalizeEmploymentType(employmentType?: string | null): string {
  const rawType = (employmentType ?? '').trim().toUpperCase();
  return EMPLOYMENT_TYPE_MAPPING[rawType] || rawType;
}

@Injectable()
export class LeaveAllocationService {
  private readonly logger = new Logger(LeaveAllocationService.name);
  private readonly STANDARD_WORKDAY_HOURS = 8;

  constructor(private readonly databaseService: DatabaseService) {}

  /** Leave types whose balances are not mapped to a year (COMP_OFF). */
  async getYearlessLeaveTypeIds(orgId: number): Promise<Set<number>> {
    const rows = await this.databaseService.connection
      .select({ id: leaveTypesTable.id })
      .from(leaveTypesTable)
      .where(and(eq(leaveTypesTable.orgId, orgId), eq(leaveTypesTable.code, 'COMP_OFF')));
    return new Set(rows.map((row) => row.id));
  }

  /** Current leave year for allocations: the IST calendar year, but never a year that is not open yet. */
  async getAllocationYear(): Promise<number> {
    const [row] = await this.databaseService.connection
      .select({ year: sql<number | null>`max(${leaveYearRunsTable.year})` })
      .from(leaveYearRunsTable)
      .where(isNotNull(leaveYearRunsTable.openedAt));
    const openYear = row?.year ? Number(row.year) : currentIstYear();
    return Math.min(currentIstYear(), openYear);
  }

  /** Rows of a leave year plus year-less (comp-off) rows: for "which types already have a row". */
  private balanceYearFilter(year: number) {
    return or(eq(leaveBalancesTable.year, year), isNull(leaveBalancesTable.year));
  }

  /**
   * Check whether a user's Date of Joining (DOJ) is less than one month ago.
   * Handles null, undefined, and invalid DOJ safely by returning false.
   */
  hasJoinedLessThanOneMonthAgo(
    dateOfJoining: string | Date | null | undefined,
    now: Date = new Date(),
  ): boolean {
    if (!dateOfJoining) {
      return false;
    }

    const dojStr = getYYYYMMDD(dateOfJoining);
    if (!dojStr || !/^\d{4}-\d{2}-\d{2}$/.test(dojStr)) {
      return false;
    }

    const oneMonthAgo = new Date(now);
    const targetMonth = oneMonthAgo.getMonth() - 1;
    oneMonthAgo.setMonth(targetMonth);
    // Snap to last day of previous month if month overflowed (e.g. March 31 -> March 3)
    if (oneMonthAgo.getMonth() !== (targetMonth + 12) % 12) {
      oneMonthAgo.setDate(0);
    }

    const oneMonthAgoStr = getYYYYMMDD(oneMonthAgo);
    return dojStr >= oneMonthAgoStr;
  }

  /**
   * Check whether Day-1 leave has already been allocated for a user.
   * Checks both leave allocation logs (DAY_1) and leave balances.
   */
  async hasLeaveBeenAllocated(userId: number): Promise<boolean> {
    const db = this.databaseService.connection;

    const [existingLog] = await db
      .select({ id: leaveAllocationLogsTable.id })
      .from(leaveAllocationLogsTable)
      .where(
        and(
          eq(leaveAllocationLogsTable.userId, userId),
          eq(leaveAllocationLogsTable.allocationType, 'DAY_1'),
        ),
      )
      .limit(1);

    if (existingLog) {
      return true;
    }

    // Only balances of the joining year count: a December joiner who first signs in after the
    // year-end run already has next-year rows but still needs the joining-year allocation.
    const [user] = await db
      .select({ dateOfJoining: usersTable.dateOfJoining })
      .from(usersTable)
      .where(eq(usersTable.id, userId))
      .limit(1);
    const joiningYear = user?.dateOfJoining ? yearOf(getYYYYMMDD(user.dateOfJoining)) : null;

    const [existingBalance] = await db
      .select({ id: leaveBalancesTable.id })
      .from(leaveBalancesTable)
      .where(
        and(
          eq(leaveBalancesTable.userId, userId),
          joiningYear === null ? undefined : eq(leaveBalancesTable.year, joiningYear),
        ),
      )
      .limit(1);

    return Boolean(existingBalance);
  }

  /**
   * Check whether all required fields for leave allocation are present in the user record.
   * Required fields: valid dateOfJoining and non-empty employmentType.
   */
  hasRequiredFieldsForAllocation<T extends { dateOfJoining?: string | Date | null; employmentType?: string | null }>(
    user?: T | null,
  ): user is T & { dateOfJoining: string | Date; employmentType: string } {
    if (!user) {
      return false;
    }
    const validDoj = Boolean(user.dateOfJoining && getYYYYMMDD(user.dateOfJoining));
    const validEmploymentType = Boolean(
      user.employmentType &&
      typeof user.employmentType === 'string' &&
      user.employmentType.trim().length > 0,
    );
    return validDoj && validEmploymentType;
  }

  /**
   * Check whether the employment type is Part Time/Hourly Consultant.
   */
  isPartTimeHourlyConsultant(employmentType?: string | null): boolean {
    return (
      typeof employmentType === 'string' &&
      employmentType.trim().toUpperCase() === 'PART TIME/HOURLY CONSULTANT'
    );
  }

  private async initializePartTimeConsultantBalances(user: {
    id: number;
    orgId: number;
    dateOfJoining: string | Date | null;
  }) {
    const db = this.databaseService.connection;
    const leaveTypes = await db
      .select({ id: leaveTypesTable.id })
      .from(leaveTypesTable)
      .where(eq(leaveTypesTable.orgId, user.orgId));

    if (leaveTypes.length === 0) {
      this.logger.warn(
        `Skip Part Time/Hourly Consultant leave balance initialization: No leave types configured for org ${user.orgId}`,
      );
      return { success: true, message: 'Skipped: No leave types found.' };
    }

    const parsedDoj = user.dateOfJoining ? getYYYYMMDD(user.dateOfJoining) : '';
    const asOfDate = /^\d{4}-\d{2}-\d{2}$/.test(parsedDoj)
      ? parsedDoj
      : getYYYYMMDD(new Date());
    const allocationYear = yearOf(asOfDate);
    const yearlessTypeIds = await this.getYearlessLeaveTypeIds(user.orgId);

    try {
      await db.transaction(async (tx) => {
        const existingBalances = await tx
          .select({ leaveTypeId: leaveBalancesTable.leaveTypeId })
          .from(leaveBalancesTable)
          .where(
            and(
              eq(leaveBalancesTable.userId, user.id),
              this.balanceYearFilter(allocationYear),
            ),
          );

        const existingLeaveTypeIds = new Set(
          existingBalances.map((balance) => balance.leaveTypeId),
        );

        for (const leaveType of leaveTypes) {
          if (existingLeaveTypeIds.has(leaveType.id)) {
            continue;
          }

          await tx.insert(leaveBalancesTable).values({
            userId: user.id,
            leaveTypeId: leaveType.id,
            year: yearlessTypeIds.has(leaveType.id) ? null : allocationYear,
            allocatedHours: '0.00',
            balanceHours: '0.00',
            bookedHours: '0.00',
            pendingHours: '0.00',
            asOfDate,
          });
        }

        const [existingLog] = await tx
          .select({ id: leaveAllocationLogsTable.id })
          .from(leaveAllocationLogsTable)
          .where(
            and(
              eq(leaveAllocationLogsTable.userId, user.id),
              eq(leaveAllocationLogsTable.allocationType, 'DAY_1'),
            ),
          )
          .limit(1);

        if (!existingLog) {
          await tx.insert(leaveAllocationLogsTable).values({
            userId: user.id,
            allocationType: 'DAY_1',
            processedAt: new Date(),
          });
        }
      });

      return {
        success: true,
        message: 'Processed Part Time/Hourly Consultant: initialized 0 leave balances for all leave types.',
      };
    } catch (txError: any) {
      if (txError && txError.code === '23505' && txError.constraint === 'uq_leave_allocation_log') {
        this.logger.log(
          `Concurrent DAY_1 log insertion detected for Part Time/Hourly Consultant user ${user.id}. Exiting successfully.`,
        );
        return { success: true, message: 'Allocation already processed concurrently.' };
      }
      throw txError;
    }
  }

  async initialize(userId: number) {
    const db = this.databaseService.connection;

    // Step 1: Load User
    const [user] = await db
      .select({
        id: usersTable.id,
        orgId: usersTable.orgId,
        dateOfJoining: usersTable.dateOfJoining,
        employmentType: usersTable.employmentType,
        alumniStatus: usersTable.alumniStatus,
        lastLoginAt: usersTable.lastLoginAt,
      })
      .from(usersTable)
      .where(eq(usersTable.id, userId))
      .limit(1);

    if (user && this.isPartTimeHourlyConsultant(user.employmentType)) {
      return this.initializePartTimeConsultantBalances(user);
    }

    // Step 2: Validate Required Fields
    if (!user || !this.hasRequiredFieldsForAllocation(user)) {
      this.logger.warn(`Skip leave allocation: Missing required fields for user ${userId}`);
      return { success: true, message: 'Skipped: Missing required user fields (dateOfJoining or employmentType)' };
    }

    const dateOfJoining = user.dateOfJoining as string;

    // Step 3: Join Date Validation (Joining date must be >= 2026-06-01)
    const joinDateStr = typeof user.dateOfJoining === 'string'
      ? user.dateOfJoining
      : new Date(user.dateOfJoining).toISOString().split('T')[0];

    if (joinDateStr < '2026-06-01') {
      this.logger.log(`Skip leave allocation: User joined before 2026-06-01 (joining date: ${joinDateStr})`);
      return { success: true, message: 'Exit: Join date is prior to 1 June 2026' };
    }

    // Step 4: Duplicate Processing Check
    const [existingLog] = await db
      .select()
      .from(leaveAllocationLogsTable)
      .where(
        and(
          eq(leaveAllocationLogsTable.userId, userId),
          eq(leaveAllocationLogsTable.allocationType, 'DAY_1')
        )
      )
      .limit(1);

    if (existingLog) {
      this.logger.log(`Skip leave allocation: DAY_1 allocation log already exists for user ${userId}`);
      return { success: true, message: 'Exit: DAY_1 allocation already completed' };
    }

    // Step 5: Load Day-1 Policies of the joining year (ST-310: allocations belong to a year)
    const allocationYear = yearOf(joinDateStr);
    const yearlessTypeIds = await this.getYearlessLeaveTypeIds(user.orgId);
    const policies = await db
      .select()
      .from(leavePoliciesTable)
      .where(
        and(
          eq(leavePoliciesTable.triggerEvent, 'DAY_1'),
          eq(leavePoliciesTable.orgId, user.orgId),
          eq(leavePoliciesTable.year, allocationYear)
        )
      );

    if (policies.length === 0) {
      this.logger.warn(`Skip leave allocation: No active Day-1 policies configured for org ${user.orgId}`);
      return { success: true, message: 'Skipped: No active Day-1 policies found.' };
    }

    // Step 5.5: Existing Leave Balance Safety Check
    const day1LeaveTypeIds = Array.from(new Set(policies.map((p) => p.leaveTypeId)));
    const existingBalances = await db
      .select()
      .from(leaveBalancesTable)
      .where(
        and(
          eq(leaveBalancesTable.userId, userId),
          inArray(leaveBalancesTable.leaveTypeId, day1LeaveTypeIds),
          eq(leaveBalancesTable.year, allocationYear)
        )
      );

    // Year-less rows (comp-off) may already exist from comp-off flows; never insert them twice.
    const existingYearlessTypeIds = new Set(
      (
        await db
          .select({ leaveTypeId: leaveBalancesTable.leaveTypeId })
          .from(leaveBalancesTable)
          .where(and(eq(leaveBalancesTable.userId, userId), isNull(leaveBalancesTable.year)))
      ).map((row) => row.leaveTypeId)
    );
    const skipExistingYearless = (leaveTypeId: number) =>
      yearlessTypeIds.has(leaveTypeId) && existingYearlessTypeIds.has(leaveTypeId);

    if (existingBalances.length > 0) {
      this.logger.log(`Existing leave balances found for user ${userId}. Logging completion and skipping allocation.`);
      try {
        await db.transaction(async (tx) => {
          await tx.insert(leaveAllocationLogsTable).values({
            userId,
            allocationType: 'DAY_1',
            processedAt: new Date(),
          });
        });
      } catch (logError: any) {
        if (logError && logError.code === '23505' && logError.constraint === 'uq_leave_allocation_log') {
          this.logger.log(`Concurrent DAY_1 log insertion detected for user ${userId}. Exiting successfully.`);
        } else {
          throw logError;
        }
      }
      return { success: true, message: 'Existing leave balances found. Created DAY_1 log and exited.' };
    }

    // Step 6: Employment Type Eligibility
    const normalizedType = normalizeEmploymentType(user.employmentType);

    const eligibleTypes = ['FTE', 'FTC', 'FTI'];
    const isEligible = eligibleTypes.includes(normalizedType);

    if (!isEligible) {
      this.logger.log(`User ${userId} is non-eligible (${user.employmentType}). Allocating 0 hours for all Day-1 leave types.`);
      try {
        await db.transaction(async (tx) => {
          for (const policy of policies) {
            if (skipExistingYearless(policy.leaveTypeId)) continue;
            await tx.insert(leaveBalancesTable).values({
              userId,
              leaveTypeId: policy.leaveTypeId,
              year: yearlessTypeIds.has(policy.leaveTypeId) ? null : allocationYear,
              allocatedHours: '0.00',
              balanceHours: '0.00',
              bookedHours: '0.00',
              pendingHours: '0.00',
              asOfDate: dateOfJoining, // base calculations on dateOfJoining
            });
          }
          await tx.insert(leaveAllocationLogsTable).values({
            userId,
            allocationType: 'DAY_1',
            processedAt: new Date(),
          });
        });
        return { success: true, message: 'Processed non-eligible employee: allocated 0 hours.' };
      } catch (txError: any) {
        if (txError && txError.code === '23505' && txError.constraint === 'uq_leave_allocation_log') {
          this.logger.log(`Concurrent DAY_1 log insertion detected for user ${userId} (non-eligible). Exiting successfully.`);
          return { success: true, message: 'Allocation already processed concurrently.' };
        }
        throw txError;
      }
    }

    // Step 7: Alumni Evaluation
    const isAlumni =
      typeof user.alumniStatus === 'string' &&
      ['alumni', 'yes', 'true'].includes(user.alumniStatus.trim().toLowerCase());

    // Step 8: Leave Allocation Logic & Step 9: Create Allocation Log
    try {
      await db.transaction(async (tx) => {
        for (const policy of policies) {
          if (skipExistingYearless(policy.leaveTypeId)) continue;
          // Check employment type match (null-safe)
          const isPolicyEligible = Array.isArray(policy.validEmploymentTypes) && policy.validEmploymentTypes.some(
            (type) => type && type.trim().toUpperCase() === normalizedType
          );

          // Check alumni validation
          let isAlumniEligible = true;
          if (policy.requiresAlumni === true) {
            isAlumniEligible = isAlumni;
          } else if (policy.requiresAlumni === false) {
            isAlumniEligible = !isAlumni;
          }

          let allocationDays = 0;

          if (isPolicyEligible && isAlumniEligible) {
            if (policy.isProrated) {
              // Prorated by joining month (15th rule), rounded down to 0.5 day
              allocationDays = proRataDays(
                parseFloat(policy.baseAllocationDays.toString()),
                dateOfJoining,
                allocationYear,
              );
            } else {
              // Fixed Leave using policy.baseAllocationDays
              allocationDays = parseFloat(policy.baseAllocationDays.toString());
            }
          } else {
            // Eligibility fails: allocatedDays = 0
            allocationDays = 0;
          }

          const hours = allocationDays * this.STANDARD_WORKDAY_HOURS;

          await tx.insert(leaveBalancesTable).values({
            userId,
            leaveTypeId: policy.leaveTypeId,
            year: yearlessTypeIds.has(policy.leaveTypeId) ? null : allocationYear,
            allocatedHours: hours.toFixed(2),
            balanceHours: hours.toFixed(2),
            bookedHours: '0.00',
            pendingHours: '0.00',
            asOfDate: dateOfJoining, // base on dateOfJoining
          });
        }

        // Create Day-1 allocation log
        await tx.insert(leaveAllocationLogsTable).values({
          userId,
          allocationType: 'DAY_1',
          processedAt: new Date(),
        });
      });

      return { success: true, message: 'Day-1 leaves successfully allocated.' };
    } catch (error: any) {
      if (error && error.code === '23505' && error.constraint === 'uq_leave_allocation_log') {
        this.logger.log(`Concurrent DAY_1 log insertion detected for user ${userId}. Exiting successfully.`);
        return { success: true, message: 'Allocation already completed.' };
      }
      this.logger.error(`Error executing Day-1 leave allocation transaction for user ${userId}: ${error.message}`);
      throw error;
    }
  }

  @Cron('0 3 * * *', {
    name: 'day-91-leave-allocation',
    timeZone: 'Asia/Kolkata',
  })
  async runDay91AllocationCron() {
    this.logger.log('Starting daily DAY_91 leave allocation cron job...');
    try {
      const db = this.databaseService.connection;

      // Compute YYYY-MM-DD string for current date minus 90 days
      const today = new Date();
      const probationThresholdDate = new Date(today.getTime() - 90 * 24 * 60 * 60 * 1000);
      const year = probationThresholdDate.getUTCFullYear();
      const month = String(probationThresholdDate.getUTCMonth() + 1).padStart(2, '0');
      const day = String(probationThresholdDate.getUTCDate()).padStart(2, '0');
      const probationThresholdStr = `${year}-${month}-${day}`;

      // Find all candidate users
      const candidates = await db
        .select({
          id: usersTable.id,
          orgId: usersTable.orgId,
          dateOfJoining: usersTable.dateOfJoining,
          employmentType: usersTable.employmentType,
          alumniStatus: usersTable.alumniStatus,
        })
        .from(usersTable)
        .where(
          and(
            gte(usersTable.dateOfJoining, '2026-06-01'),
            lte(usersTable.dateOfJoining, probationThresholdStr)
          )
        );

      this.logger.log(`Found ${candidates.length} potential candidates for DAY_91 allocation.`);

      for (const user of candidates) {
        try {
          await this.processDay91AllocationForUser(user.id);
        } catch (userError: any) {
          this.logger.error(`Failed to process DAY_91 allocation for user ${user.id}: ${userError.message}`);
        }
      }
      this.logger.log('Daily DAY_91 leave allocation cron job completed.');
    } catch (cronError: any) {
      this.logger.error(`Error in DAY_91 leave allocation cron job: ${cronError.message}`);
    }
  }

  async processDay91AllocationForUser(userId: number) {
    const db = this.databaseService.connection;

    // Load User details
    const [user] = await db
      .select({
        id: usersTable.id,
        orgId: usersTable.orgId,
        dateOfJoining: usersTable.dateOfJoining,
        employmentType: usersTable.employmentType,
        alumniStatus: usersTable.alumniStatus,
      })
      .from(usersTable)
      .where(eq(usersTable.id, userId))
      .limit(1);

    if (!user || !user.dateOfJoining || !user.employmentType) {
      this.logger.warn(`Skip DAY_91 allocation: Missing required fields for user ${userId}`);
      return { success: true, message: 'Skipped: Missing required user fields.' };
    }

    const dateOfJoining = user.dateOfJoining as string;

    // Check if DAY_91 log already exists (Source of Truth)
    const [existingLog] = await db
      .select()
      .from(leaveAllocationLogsTable)
      .where(
        and(
          eq(leaveAllocationLogsTable.userId, userId),
          eq(leaveAllocationLogsTable.allocationType, 'DAY_91')
        )
      )
      .limit(1);

    if (existingLog) {
      return { success: true, message: 'Exit: DAY_91 allocation already completed' };
    }

    // Load DAY_91 Policies of the current leave year
    const allocationYear = await this.getAllocationYear();
    const yearlessTypeIds = await this.getYearlessLeaveTypeIds(user.orgId);
    const policies = await db
      .select()
      .from(leavePoliciesTable)
      .where(
        and(
          eq(leavePoliciesTable.triggerEvent, 'DAY_91'),
          eq(leavePoliciesTable.orgId, user.orgId),
          eq(leavePoliciesTable.year, allocationYear)
        )
      );

    if (policies.length === 0) {
      this.logger.warn(`Skip DAY_91 allocation: No active DAY_91 policies configured for org ${user.orgId}`);
      return { success: true, message: 'Skipped: No active DAY_91 policies found.' };
    }

    // The early exit based on existingBalances is removed so that missing balances
    // are allocated policy-by-policy. Existing balances are skipped individually
    // via the checkExisting query inside the transaction, and the DAY_91 log is
    // written once all missing balances are successfully processed.

    // Employment Type Eligibility mapping
    const normalizedType = normalizeEmploymentType(user.employmentType);

    const eligibleTypes = ['FTE', 'FTC', 'FTI'];
    const isEligible = eligibleTypes.includes(normalizedType);

    if (!isEligible) {
      this.logger.log(`User ${userId} is non-eligible for DAY_91 (${user.employmentType}). Skipping balance allocation and logging.`);
      try {
        await db.transaction(async (tx) => {
          await tx.insert(leaveAllocationLogsTable).values({
            userId,
            allocationType: 'DAY_91',
            processedAt: new Date(),
          });
        });
        return { success: true, message: 'Processed non-eligible employee: logged DAY_91 with no balances.' };
      } catch (txError: any) {
        if (txError && txError.code === '23505' && txError.constraint === 'uq_leave_allocation_log') {
          this.logger.log(`Concurrent DAY_91 log insertion detected for user ${userId} (non-eligible). Exiting successfully.`);
          return { success: true, message: 'Allocation already processed concurrently.' };
        }
        throw txError;
      }
    }

    // Alumni status check
    const isAlumni =
      typeof user.alumniStatus === 'string' &&
      ['alumni', 'yes', 'true'].includes(user.alumniStatus.trim().toLowerCase());

    // Execute DAY_91 Allocation inside transaction
    try {
      await db.transaction(async (tx) => {
        for (const policy of policies) {
          // Double-check if balance already exists to prevent modifying existing balances
          const [checkExisting] = await tx
            .select()
            .from(leaveBalancesTable)
            .where(
              and(
                eq(leaveBalancesTable.userId, userId),
                eq(leaveBalancesTable.leaveTypeId, policy.leaveTypeId),
                eq(leaveBalancesTable.year, allocationYear)
              )
            )
            .limit(1);

          if (checkExisting) {
            continue; // Do not modify or overwrite existing balance
          }

          // Check individual eligibility
          const isPolicyEligible = Array.isArray(policy.validEmploymentTypes) && policy.validEmploymentTypes.some(
            (type) => type && type.trim().toUpperCase() === normalizedType
          );

          let isAlumniEligible = true;
          if (policy.requiresAlumni === true) {
            isAlumniEligible = isAlumni;
          } else if (policy.requiresAlumni === false) {
            isAlumniEligible = !isAlumni;
          }

          let allocationDays = 0;

          if (isPolicyEligible && isAlumniEligible) {
            if (policy.isProrated) {
              // Prorated by joining month; full allocation if joined in an earlier year
              allocationDays = proRataDays(
                parseFloat(policy.baseAllocationDays.toString()),
                dateOfJoining,
                allocationYear,
              );
            } else {
              allocationDays = parseFloat(policy.baseAllocationDays.toString());
            }
          }

          const hours = allocationDays * this.STANDARD_WORKDAY_HOURS;

          await tx.insert(leaveBalancesTable).values({
            userId,
            leaveTypeId: policy.leaveTypeId,
            year: yearlessTypeIds.has(policy.leaveTypeId) ? null : allocationYear,
            allocatedHours: hours.toFixed(2),
            balanceHours: hours.toFixed(2),
            bookedHours: '0.00',
            pendingHours: '0.00',
            asOfDate: dateOfJoining,
          });
        }

        // Insert DAY_91 log as the final step inside the transaction
        await tx.insert(leaveAllocationLogsTable).values({
          userId,
          allocationType: 'DAY_91',
          processedAt: new Date(),
        });
      });

      return { success: true, message: 'DAY_91 leaves successfully allocated.' };
    } catch (error: any) {
      if (error && error.code === '23505' && error.constraint === 'uq_leave_allocation_log') {
        this.logger.log(`Concurrent DAY_91 log insertion detected for user ${userId}. Exiting successfully.`);
        return { success: true, message: 'Allocation already completed.' };
      }
      throw error;
    }
  }
}
