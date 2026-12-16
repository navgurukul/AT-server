import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { and, asc, eq, gte, lte } from 'drizzle-orm';

import { DatabaseService } from '../../database/database.service';
import { orgHolidaysTable } from '../../db/schema';
import { CreateHolidayDto } from './dto/create-holiday.dto';
import { UpdateHolidayDto } from './dto/update-holiday.dto';

function normalizeDateString(input: string): string {
  const date = new Date(input);
  if (Number.isNaN(date.valueOf())) {
    throw new Error('Invalid date');
  }
  return date.toISOString().slice(0, 10);
}

export interface HolidayListItem {
  id: number | null;
  orgId: number | null;
  date: string;
  name: string;
  day: string;
  isWorkingDay: boolean;
  createdAt: Date | null;
  updatedAt: Date | null;
}

@Injectable()
export class HolidaysService {
  constructor(private readonly database: DatabaseService) {}

  private weekdayName(date: string): string {
    return new Date(date).toLocaleDateString('en-US', {
      weekday: 'long',
      timeZone: 'UTC',
    });
  }

  /** National holidays that apply every year, even with no row in the table. */
  private fixedHolidaysForYear(year: number): HolidayListItem[] {
    const dates = [
      { monthDay: '01-26', name: 'Republic Day' },
      { monthDay: '08-15', name: 'Independence Day' },
      { monthDay: '10-02', name: 'Gandhi Jayanti' },
      { monthDay: '12-31', name: "New Year's Eve" },
    ];

    return dates.map(({ monthDay, name }) => {
      const date = `${year}-${monthDay}`;
      return {
        id: null,
        orgId: null,
        date,
        name,
        day: this.weekdayName(date),
        isWorkingDay: false,
        createdAt: null,
        updatedAt: null,
      };
    });
  }

  /**
   * The organisation's holiday calendar, plus the fixed national holidays it
   * doesn't list. With no dates it covers the current year.
   */
  async list(
    orgId: number | undefined,
    params: { from?: string; to?: string },
  ): Promise<HolidayListItem[]> {
    const { from, to } = this.resolveRange(params);
    const byDate = new Map<string, HolidayListItem>();

    const lastYear = Number(to.slice(0, 4));
    for (let year = Number(from.slice(0, 4)); year <= lastYear; year += 1) {
      for (const holiday of this.fixedHolidaysForYear(year)) {
        if (holiday.date >= from && holiday.date <= to) {
          byDate.set(holiday.date, holiday);
        }
      }
    }

    if (orgId !== undefined) {
      const rows = await this.database.connection
        .select()
        .from(orgHolidaysTable)
        .where(
          and(
            eq(orgHolidaysTable.orgId, orgId),
            gte(orgHolidaysTable.date, from),
            lte(orgHolidaysTable.date, to),
          ),
        )
        .orderBy(asc(orgHolidaysTable.date));

      for (const row of rows) {
        byDate.set(row.date, { ...row, day: this.weekdayName(row.date) });
      }
    }

    return [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
  }

  private resolveRange(params: { from?: string; to?: string }) {
    const parse = (value: string) => {
      try {
        return normalizeDateString(value);
      } catch {
        throw new BadRequestException('from and to must be valid dates');
      }
    };
    const from = params.from ? parse(params.from) : undefined;
    const to = params.to ? parse(params.to) : undefined;
    const year = (from ?? to ?? new Date().toISOString()).slice(0, 4);

    return { from: from ?? `${year}-01-01`, to: to ?? `${year}-12-31` };
  }

  async create(payload: CreateHolidayDto) {
    const db = this.database.connection;
    const date = normalizeDateString(payload.date);

    const [created] = await db
      .insert(orgHolidaysTable)
      .values({
        orgId: payload.orgId,
        date,
        name: payload.name,
        isWorkingDay: payload.isWorkingDay ?? false,
      })
      .onConflictDoUpdate({
        target: [orgHolidaysTable.orgId, orgHolidaysTable.date],
        set: {
          name: payload.name,
          isWorkingDay: payload.isWorkingDay ?? false,
          updatedAt: new Date(),
        },
      })
      .returning();

    return created;
  }

  async update(id: number, payload: UpdateHolidayDto) {
    const db = this.database.connection;

    const [existing] = await db
      .select()
      .from(orgHolidaysTable)
      .where(eq(orgHolidaysTable.id, id))
      .limit(1);

    if (!existing) {
      throw new NotFoundException(`Holiday ${id} not found`);
    }

    const [updated] = await db
      .update(orgHolidaysTable)
      .set({
        name: payload.name ?? existing.name,
        isWorkingDay:
          payload.isWorkingDay === undefined
            ? existing.isWorkingDay
            : payload.isWorkingDay,
        updatedAt: new Date(),
      })
      .where(eq(orgHolidaysTable.id, id))
      .returning();

    return updated;
  }

  async delete(id: number) {
    const db = this.database.connection;

    const result = await db
      .delete(orgHolidaysTable)
      .where(eq(orgHolidaysTable.id, id))
      .returning({ id: orgHolidaysTable.id });

    if (result.length === 0) {
      throw new NotFoundException(`Holiday ${id} not found`);
    }

    return { id };
  }
}

