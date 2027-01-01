import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { and, asc, eq, gte, inArray } from 'drizzle-orm';

import { AuthenticatedUser } from '../../common/types/authenticated-user.interface';
import { SalaryCycleUtil } from '../../common/utils/salary-cycle.util';
import { DatabaseService } from '../../database/database.service';
import {
  departmentsTable,
  leaveRequestsTable,
  projectsTable,
  usersTable,
} from '../../db/schema';
import {
  getHourInIST,
  getTodayInIST,
  TimesheetsService,
} from '../timesheets/timesheets.service';
import { CallLimiter } from './call-limiter';
import { ConnectorConfig } from './connector.config';
import {
  AD_HOC_PROJECT,
  businessDay,
  CycleFacts,
  dayStatus,
  earliestOpenDay,
  isLocked,
  MAX_AD_HOC_HOURS,
  roundHours,
} from './tracker.rules';

type Dashboard = Awaited<ReturnType<TimesheetsService['getMonthlyDashboard']>>;
type DashboardDay = Dashboard['days'][number];

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const MAX_CHANGES_PER_HOUR = 60;
const RECENT_PROJECTS = 10;

export interface DayInput {
  date: string;
  entries: { project_id: number; hours: number; description: string }[];
}

export interface SaveDayInput extends DayInput {
  hours_already_logged: number;
  use_lifeline?: boolean;
}

export interface CorrectEntryInput {
  entry_id: number;
  project_id?: number;
  hours?: number;
  description?: string;
}

/** A "no" from STUB's rules, with the part of the entry it is about, so a form can point at it. */
export class EntryRefused extends BadRequestException {
  constructor(
    readonly about: 'day' | 'hours' | 'project' | 'lifeline',
    readonly why: string,
    nextStepForClaude = '',
  ) {
    super(`Nothing was saved. ${why} ${nextStepForClaude}`.trim());
  }
}

/**
 * What Claude and the Slack form can do with a person's tracker. Everything is read and saved through
 * TimesheetsService, always as the signed-in person, so the website's rules, lifelines, comp-off
 * and channel posts all apply. Admins get no extra rights here.
 */
@Injectable()
export class TrackerService {
  private readonly changes = new CallLimiter(MAX_CHANGES_PER_HOUR, HOUR_MS);
  private readonly lastChange = new Map<number, Promise<unknown>>();

  constructor(
    private readonly timesheets: TimesheetsService,
    private readonly database: DatabaseService,
    private readonly config: ConnectorConfig,
  ) {}

  async getTracker(user: AuthenticatedUser, cycle: 'current' | 'previous') {
    if (cycle === 'current') {
      return this.getCurrentTracker(user);
    }
    this.requirePermission(user, ['timesheet:view', 'timesheet:view:self']);
    const { period, days } = await this.loadPreviousCycle(user);
    return {
      salary_cycle: period.cycleLabel,
      days: days.map((day) => this.describe(day)),
    };
  }

  async getCurrentTracker(user: AuthenticatedUser) {
    this.requirePermission(user, ['timesheet:view', 'timesheet:view:self']);

    const { facts, label, lifelinesPerCycle, dateOfJoining, days } =
      await this.loadCurrentCycle(user);
    const empty = days.filter(
      (day) =>
        day.kind === 'working day' &&
        day.logged_hours === 0 &&
        !day.leave?.startsWith('full day') &&
        day.date <= facts.today &&
        day.date >= (dateOfJoining ?? ''),
    );
    return {
      name: user.name,
      today: facts.today,
      weekday: weekday(facts.today),
      salary_cycle: label,
      lifelines_left: facts.lifelinesLeft,
      lifelines_per_cycle: lifelinesPerCycle,
      days_to_fill: empty
        .filter((day) => day.can_add_hours)
        .map((day) => day.date),
      days_missed: empty
        .filter((day) => !day.can_add_hours)
        .map((day) => day.date),
      days: days.filter((day) => day.date <= facts.today),
    };
  }

  async listProjects(user: AuthenticatedUser, search = '') {
    this.requirePermission(user, ['project:view']);

    const now = new Date();
    const [active, current, previous] = await Promise.all([
      this.database.connection
        .select({
          project_id: projectsTable.id,
          name: projectsTable.name,
          department: departmentsTable.name,
        })
        .from(projectsTable)
        .leftJoin(
          departmentsTable,
          eq(departmentsTable.id, projectsTable.departmentId),
        )
        .where(
          and(
            eq(projectsTable.orgId, user.orgId),
            eq(projectsTable.status, 'active'),
          ),
        )
        .orderBy(asc(projectsTable.name)),
      this.loadDashboard(user, SalaryCycleUtil.getCurrentSalaryCycle(now)),
      this.loadPreviousCycle(user),
    ]);

    const projects = active.map((project) => ({
      ...project,
      ...(project.name === AD_HOC_PROJECT && {
        most_hours_per_day: MAX_AD_HOC_HOURS,
      }),
    }));

    const hours = new Map<number, number>();
    for (const day of [...previous.days, ...current.days]) {
      for (const entry of day.timesheet?.entries ?? []) {
        const id = entry.projectId ?? 0;
        hours.set(id, roundHours((hours.get(id) ?? 0) + entry.hours));
      }
    }
    const words = search.toLowerCase().split(/\s+/).filter(Boolean);
    return {
      recently_used: projects
        .filter((project) => hours.has(project.project_id))
        .map((project) => ({
          ...project,
          hours_in_last_two_cycles: hours.get(project.project_id) ?? 0,
        }))
        .sort((a, b) => b.hours_in_last_two_cycles - a.hours_in_last_two_cycles)
        .slice(0, RECENT_PROJECTS),
      projects: projects.filter((project) => {
        const text = `${project.name} ${project.department}`.toLowerCase();
        return words.every((word) => text.includes(word));
      }),
    };
  }

  /** What saving this would do, after every check that saving makes. Nothing is saved. */
  async previewDay(user: AuthenticatedUser, input: DayInput) {
    this.requirePermission(user, ['timesheet:edit:self']);
    const { day, hours, projects, facts } = await this.checkDay(
      user,
      input,
      new Date(),
    );
    return { day, hours, projects, lifelines_left: facts.lifelinesLeft };
  }

  saveDay(user: AuthenticatedUser, input: SaveDayInput) {
    this.requirePermission(user, ['timesheet:edit:self']);

    return this.oneAtATime(user.id, async () => {
      const now = new Date();
      const { day, facts } = await this.checkDay(
        user,
        input,
        now,
        input.hours_already_logged,
      );
      if (day.uses_lifeline && !input.use_lifeline) {
        throw new EntryRefused(
          'lifeline',
          `${day.date} is a past day, so saving it uses 1 of the ` +
            `${facts.lifelinesLeft} lifelines left in this salary cycle.`,
          'Ask the person, and if they agree call this again with use_lifeline set to true.',
        );
      }

      this.countChange(user);
      await this.timesheets.createOrUpsert(
        {
          workDate: input.date,
          entries: input.entries.map((entry) => ({
            projectId: entry.project_id,
            hours: entry.hours,
            taskDescription: entry.description,
          })),
        },
        user.id,
        user.orgId,
        { now },
      );
      return this.savedDay(user, input.date);
    });
  }

  correctEntry(user: AuthenticatedUser, input: CorrectEntryInput) {
    this.requirePermission(user, ['timesheet:edit:self']);

    return this.oneAtATime(user.id, async () => {
      const { days } = await this.loadCurrentCycle(user);
      const day = days.find(({ entries }) =>
        entries.some((entry) => entry.entry_id === input.entry_id),
      );
      const entry = day?.entries.find(
        ({ entry_id }) => entry_id === input.entry_id,
      );
      if (!day || !entry) {
        throw new NotFoundException(
          'Nothing was changed. This entry is not in your tracker for the current salary cycle.',
        );
      }
      if (!entry.can_edit) {
        throw new BadRequestException(
          'Nothing was changed. An entry can be corrected only until 7 AM on the day after it ' +
            'was saved. For older entries, ask an admin.',
        );
      }
      if (
        input.project_id !== undefined &&
        input.project_id !== entry.project_id
      ) {
        await this.requireActiveProjects(user, [input.project_id]);
        // STUB keeps one entry per project and day, and its Ad-hoc limit counts on that.
        if (day.entries.some((e) => e.project_id === input.project_id)) {
          throw new BadRequestException(
            'Nothing was changed. This day already has an entry for that project.',
          );
        }
      }

      this.countChange(user);
      await this.timesheets.updateTimesheetEntry(
        input.entry_id,
        user.id,
        {
          projectId: input.project_id,
          hours: input.hours,
          activities: input.description,
        },
        user.orgId,
        user,
      );
      return this.savedDay(user, day.date);
    });
  }

  private async checkDay(
    user: AuthenticatedUser,
    input: DayInput,
    now: Date,
    hoursAlreadyLogged?: number,
  ) {
    const { days, facts } = await this.loadCurrentCycle(user, now);
    const day = days.find(({ date }) => date === input.date);
    if (!day) {
      throw new EntryRefused(
        'day',
        'This day is outside the current salary cycle.',
      );
    }
    if (
      hoursAlreadyLogged !== undefined &&
      roundHours(hoursAlreadyLogged) !== day.logged_hours
    ) {
      throw new ConflictException(
        `Nothing was saved. ${day.date} has ${day.logged_hours} hours logged, not ` +
          `${hoursAlreadyLogged}. This work may be saved already. The day now has: ` +
          JSON.stringify(day.entries),
      );
    }
    if (!day.can_add_hours) {
      throw new EntryRefused('day', day.why_not);
    }
    const hours = roundHours(
      input.entries.reduce((sum, entry) => sum + entry.hours, 0),
    );
    if (hours > day.most_hours_to_add) {
      throw new EntryRefused(
        'hours',
        `This adds ${hours} hours, and the day can take only ${day.most_hours_to_add} more.`,
      );
    }
    const projects = await this.requireActiveProjects(
      user,
      input.entries.map((entry) => entry.project_id),
    );
    const adHoc = projects.find(({ name }) => name === AD_HOC_PROJECT);
    const adHocHours = [...day.entries, ...input.entries]
      .filter((entry) => entry.project_id === adHoc?.id)
      .reduce((sum, entry) => sum + entry.hours, 0);
    if (adHoc && adHocHours > MAX_AD_HOC_HOURS) {
      throw new EntryRefused(
        'hours',
        `${AD_HOC_PROJECT} can take at most ${MAX_AD_HOC_HOURS} hours a day, and this would ` +
          `make it ${roundHours(adHocHours)}.`,
      );
    }
    return { day, hours, projects, facts };
  }

  /** The day as it is saved now. */
  async savedDay(user: AuthenticatedUser, date: string) {
    const { days, facts } = await this.loadCurrentCycle(user);
    return {
      saved: true,
      day: days.find((day) => day.date === date),
      lifelines_left: facts.lifelinesLeft,
      see_it_in_stub: `${this.config.siteUrl}/?date=${date}`,
    };
  }

  private async loadCurrentCycle(user: AuthenticatedUser, now = new Date()) {
    const cycle = SalaryCycleUtil.getCurrentSalaryCycle(now);
    const [dashboard, lifelines, [person], leaves] = await Promise.all([
      this.loadDashboard(user, cycle),
      this.timesheets.getCurrentCycleBackfill({
        orgId: user.orgId,
        userId: user.id,
      }),
      this.database.connection
        .select({
          dateOfJoining: usersTable.dateOfJoining,
          dateOfExit: usersTable.dateOfExit,
        })
        .from(usersTable)
        .where(eq(usersTable.id, user.id)),
      this.database.connection
        .select({
          from: leaveRequestsTable.startDate,
          to: leaveRequestsTable.endDate,
          state: leaveRequestsTable.state,
          durationType: leaveRequestsTable.durationType,
        })
        .from(leaveRequestsTable)
        .where(
          and(
            eq(leaveRequestsTable.userId, user.id),
            gte(
              leaveRequestsTable.endDate,
              new Date(cycle.start.getTime() - DAY_MS),
            ),
          ),
        ),
    ]);

    const facts: CycleFacts = {
      today: businessDay(getTodayInIST(now), getHourInIST(now)),
      start: dashboard.period.start,
      end: dashboard.period.end,
      lifelinesLeft: lifelines.remaining,
      dateOfExit: person?.dateOfExit ?? null,
    };
    const earliest = earliestOpenDay(dashboard.days, facts.today);
    return {
      facts,
      label: dashboard.period.cycleLabel,
      lifelinesPerCycle: lifelines.limit,
      dateOfJoining: person?.dateOfJoining ?? null,
      days: dashboard.days.map((day) => {
        const editable =
          day.timesheet !== null &&
          this.timesheets.isTimesheetEditable(
            new Date(day.date),
            day.timesheet.createdAt,
            now,
          );
        // The dashboard leaves out the days off inside a leave, but STUB takes no hours on them.
        const date = new Date(day.date);
        const leave = activeLeave([
          ...(day.leaves?.entries ?? []),
          ...leaves.filter(({ from, to }) => from <= date && date <= to),
        ]);
        return {
          ...this.describe(
            day,
            leave,
            editable && !isLocked(day.timesheet?.state ?? ''),
          ),
          ...dayStatus(
            {
              date: day.date,
              isWorkingDay: day.isWorkingDay,
              sheet: day.timesheet && {
                state: day.timesheet.state,
                hours: day.timesheet.totalHours,
                editable,
              },
              leave: leave?.duration ?? null,
            },
            facts,
            earliest,
          ),
        };
      }),
    };
  }

  private loadPreviousCycle(user: AuthenticatedUser, now = new Date()) {
    const { year, month } = SalaryCycleUtil.getCurrentSalaryCycle(now);
    return this.loadDashboard(
      user,
      month === 1 ? { year: year - 1, month: 12 } : { year, month: month - 1 },
    );
  }

  private loadDashboard(
    user: AuthenticatedUser,
    { year, month }: { year: number; month: number },
  ) {
    return this.timesheets.getMonthlyDashboard({
      userId: user.id,
      orgId: user.orgId,
      year,
      month,
    });
  }

  /** One day as Claude sees it. The reason and type of a leave are private, so they stay out. */
  private describe(
    day: DashboardDay,
    leave = activeLeave(day.leaves?.entries ?? []),
    canEdit = false,
  ) {
    return {
      date: day.date,
      weekday: weekday(day.date),
      kind: day.isHoliday
        ? `holiday (${day.holidayName})`
        : day.isWorkingDay
          ? 'working day'
          : 'weekly off',
      logged_hours: roundHours(day.timesheet?.totalHours ?? 0),
      entries: (day.timesheet?.entries ?? []).map((entry) => ({
        entry_id: entry.id,
        project_id: entry.projectId,
        project: entry.projectName,
        hours: entry.hours,
        description: entry.taskDescription,
        can_edit: canEdit,
      })),
      ...(leave && {
        leave: `${leave.duration.replace('_', ' ')}, ${leave.state}`,
      }),
      ...(day.isLifeline && { lifeline_used: true }),
    };
  }

  private async requireActiveProjects(user: AuthenticatedUser, ids: number[]) {
    const found = await this.database.connection
      .select({ id: projectsTable.id, name: projectsTable.name })
      .from(projectsTable)
      .where(
        and(
          inArray(projectsTable.id, ids),
          eq(projectsTable.orgId, user.orgId),
          eq(projectsTable.status, 'active'),
        ),
      );
    const active = new Set(found.map(({ id }) => id));
    const missing = ids.filter((id) => !active.has(id));
    if (missing.length > 0) {
      throw new EntryRefused(
        'project',
        'This project is closed. Pick another.',
        `Not active: ${missing.join(', ')}. Use list_projects to find the right ones.`,
      );
    }
    return found;
  }

  private requirePermission(user: AuthenticatedUser, anyOf: string[]) {
    if (!anyOf.some((permission) => user.permissions.includes(permission))) {
      throw new ForbiddenException(
        'This STUB account does not have permission for that.',
      );
    }
  }

  private countChange(user: AuthenticatedUser) {
    if (!this.changes.allow(user.id)) {
      throw new HttpException(
        `Nothing was saved. The limit is ${MAX_CHANGES_PER_HOUR} changes an hour. Try later.`,
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
  }

  /**
   * A person's changes run one after another, so a call that is sent twice sees what the first one
   * saved instead of adding the same hours again.
   * shortcut: held in memory, so it covers one container; use a database lock if the API ever runs
   * on more than one.
   */
  private oneAtATime<T>(userId: number, work: () => Promise<T>): Promise<T> {
    const previous = this.lastChange.get(userId) ?? Promise.resolve();
    const current = previous.catch(() => undefined).then(work);
    this.lastChange.set(userId, current);
    return current.finally(() => {
      if (this.lastChange.get(userId) === current) {
        this.lastChange.delete(userId);
      }
    });
  }
}

/** Pending leave counts too: STUB refuses hours on a day with a pending full-day leave. */
function activeLeave(leaves: { state: string; durationType: string }[]) {
  const active = leaves.filter(({ state }) =>
    ['approved', 'pending'].includes(state),
  );
  for (const duration of ['full_day', 'half_day'] as const) {
    const leave = active.find((entry) => entry.durationType === duration);
    if (leave) {
      return { duration, state: leave.state };
    }
  }
  return null;
}

function weekday(date: string): string {
  return new Date(date).toLocaleDateString('en-US', {
    weekday: 'long',
    timeZone: 'UTC',
  });
}
