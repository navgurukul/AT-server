import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { JWT } from 'google-auth-library';
import { createHash } from 'crypto';
import { and, asc, count, desc, eq, gte, ilike, inArray, isNotNull, isNull, or, sql } from 'drizzle-orm';

import { AuthenticatedUser } from '../../common/types/authenticated-user.interface';
import { cronEnabled } from '../../common/utils/runtime-switches.util';
import { DatabaseService } from '../../database/database.service';
import { AuditService } from '../audit/audit.service';
import { TimesheetsService } from '../timesheets/timesheets.service';
import {
  auditLogsTable,
  employeeDepartmentsTable,
  permissionsTable,
  rolePermissionsTable,
  rolesTable,
  userRolesTable,
  usersTable,
} from '../../db/schema';
import { UpdateUserDto } from './dto/update-user.dto';

interface SearchUsersParams {
  managerId?: number;
  role?: string;
  query?: string;
  page?: number;
  limit?: number;
}

interface UsersDirectoryParams {
  query?: string;
  page?: number;
}

export interface SheetSyncResult {
  created: number;
  updated: number;
  missingManagers: string[];
}

export interface ManagerRoleSyncResult {
  roleKey: string;
  totalManagers: number;
  newlyAssigned: number;
  alreadyAssigned: number;
}

async function runWithConcurrency<T>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  let index = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (index < items.length) {
      const i = index++;
      await worker(items[i]);
    }
  });
  await Promise.all(runners);
}

function datesEqual(a: Date | null | undefined, b: Date | null | undefined): boolean {
  if (a == null && b == null) return true;
  if (a == null || b == null) return false;
  return new Date(a).getTime() === new Date(b).getTime();
}

function valuesEqual(a: unknown, b: unknown): boolean {
  if (a instanceof Date || b instanceof Date) {
    return datesEqual(a as Date, b as Date);
  }
  // treat null and undefined-from-db uniformly
  return (a ?? null) === (b ?? null);
}

@Injectable()
export class UsersService {
  constructor(
    private readonly database: DatabaseService,
    private readonly auditService: AuditService,
    private readonly timesheetsService: TimesheetsService,
  ) {}

  async findUserByEmailInOrg(params: { email: string; orgId: number }) {
    const email = params.email.trim().toLowerCase();

    if (!email) {
      throw new BadRequestException('email is required');
    }

    const [user] = await this.database.connection
      .select({
        id: usersTable.id,
        orgId: usersTable.orgId,
        email: usersTable.email,
        managerId: usersTable.managerId,
      })
      .from(usersTable)
      .where(
        and(
          eq(usersTable.orgId, params.orgId),
          ilike(usersTable.email, email),
        ),
      )
      .limit(1);

    if (!user) {
      throw new NotFoundException('Employee not found for this organisation');
    }

    return {
      id: Number(user.id),
      orgId: Number(user.orgId),
      email: user.email,
      managerId: user.managerId !== null && user.managerId !== undefined ? Number(user.managerId) : null,
    };
  }

  async searchUsers(params: SearchUsersParams) {
    const db = this.database.connection;
    const limit = params.limit && params.limit > 0 ? params.limit : 25;
    const page = params.page && params.page > 0 ? params.page : 1;
    const offset = (page - 1) * limit;

    const todayStr = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Kolkata',
    }).format(new Date());

    const filters = [
      or(
        isNull(usersTable.dateOfExit),
        gte(usersTable.dateOfExit, todayStr),
      ),
    ];

    if (params.managerId) {
      filters.push(eq(usersTable.managerId, params.managerId));
    }

    if (params.query) {
      const q = `%${params.query.toLowerCase()}%`;
      filters.push(
        or(ilike(usersTable.name, q), ilike(usersTable.email, q)),
      );
    }

    let roleFilteredUserIds: number[] | undefined;
    if (params.role) {
      const role = await db
        .select({ id: rolesTable.id })
        .from(rolesTable)
        .where(eq(rolesTable.key, params.role))
        .limit(1);

      if (role.length === 0) {
        return { data: [], page, limit, total: 0 };
      }

      const userRoleRows = await db
        .select({ userId: userRolesTable.userId })
        .from(userRolesTable)
        .where(eq(userRolesTable.roleId, role[0].id));

      roleFilteredUserIds = userRoleRows.map((row) => row.userId);
      if (roleFilteredUserIds.length === 0) {
        return { data: [], page, limit, total: 0 };
      }
      filters.push(inArray(usersTable.id, roleFilteredUserIds));
    }

    const whereClause = filters.length > 0 ? and(...(filters as any)) : undefined;

    const baseUsersQuery = db
      .select({
        id: usersTable.id,
        name: usersTable.name,
        email: usersTable.email,
        orgId: usersTable.orgId,
        status: usersTable.status,
        managerId: usersTable.managerId,
        employeeDepartmentId: usersTable.employeeDepartmentId,
        workLocationType: usersTable.workLocationType,
        dateOfJoining: usersTable.dateOfJoining,
        employmentType: usersTable.employmentType,
        employmentStatus: usersTable.employmentStatus,
        dateOfExit: usersTable.dateOfExit,
        slackId: usersTable.slackId,
        alumniStatus: usersTable.alumniStatus,
        gender: usersTable.gender,
        discordId: usersTable.discordId,
        rolePrimary: usersTable.rolePrimary,
        avatarUrl: usersTable.avatarUrl,
        createdAt: usersTable.createdAt,
        updatedAt: usersTable.updatedAt,
      })
      .from(usersTable);

    const usersQuery = whereClause
      ? baseUsersQuery.where(whereClause).orderBy(asc(usersTable.email))
      : baseUsersQuery.orderBy(asc(usersTable.email));

    const users = await usersQuery.limit(limit).offset(offset);

    const managerIds = Array.from(
      new Set(
        users
          .map((user) => user.managerId)
          .filter((id): id is number => id !== null && id !== undefined),
      ),
    );

    const managers =
      managerIds.length === 0
        ? []
        : await db
            .select({
              id: usersTable.id,
              name: usersTable.name,
              email: usersTable.email,
            })
            .from(usersTable)
            .where(inArray(usersTable.id, managerIds));

    const managersById = managers.reduce<
      Record<number, { id: number; name: string; email: string }>
    >((acc, curr) => {
      acc[curr.id] = {
        id: Number(curr.id),
        name: curr.name,
        email: curr.email,
      };
      return acc;
    }, {});

    const totalResultQuery = db
      .select({ value: count(usersTable.id) })
      .from(usersTable);
    const totalResult = await (
      whereClause
        ? totalResultQuery.where(whereClause)
        : totalResultQuery
    );

    const userIds = users.map((user) => user.id);
    const roleAssignments =
      userIds.length === 0
        ? []
        : await db
            .select({
              userId: userRolesTable.userId,
              roleKey: rolesTable.key,
            })
            .from(userRolesTable)
            .innerJoin(rolesTable, eq(userRolesTable.roleId, rolesTable.id))
            .where(inArray(userRolesTable.userId, userIds));

    const rolesByUser = roleAssignments.reduce<Record<number, string[]>>(
      (acc, curr) => {
        acc[curr.userId] = acc[curr.userId] ?? [];
        acc[curr.userId].push(curr.roleKey);
        return acc;
      },
      {},
    );

    const employeeDepartmentIds = Array.from(
      new Set(
        users
          .map((user) => user.employeeDepartmentId)
          .filter(
            (id): id is number => id !== null && id !== undefined,
          ),
      ),
    );

    const employeeDepartments =
      employeeDepartmentIds.length === 0
        ? []
        : await db
            .select({
              id: employeeDepartmentsTable.id,
              name: employeeDepartmentsTable.name,
              code: employeeDepartmentsTable.code,
              description: employeeDepartmentsTable.description,
            })
            .from(employeeDepartmentsTable)
            .where(inArray(employeeDepartmentsTable.id, employeeDepartmentIds));

    const employeeDepartmentsById = employeeDepartments.reduce<
      Record<
        number,
        { id: number; name: string; code: string | null; description: string | null }
      >
    >((acc, curr) => {
      acc[curr.id] = {
        id: Number(curr.id),
        name: curr.name,
        code: curr.code ?? null,
        description: curr.description ?? null,
      };
      return acc;
    }, {});

    const enrichedUsers = users.map((user) => ({
      ...user,
      roles: rolesByUser[user.id] ?? [],
      managerId:
        user.managerId !== null && user.managerId !== undefined
          ? Number(user.managerId)
          : null,
      employeeDepartmentId:
        user.employeeDepartmentId !== null && user.employeeDepartmentId !== undefined
          ? Number(user.employeeDepartmentId)
          : null,
      employeeDepartment:
        user.employeeDepartmentId !== null && user.employeeDepartmentId !== undefined
          ? employeeDepartmentsById[user.employeeDepartmentId] ?? null
          : null,
    }));

    const total = Number(totalResult[0]?.value ?? 0);

    return {
      data: enrichedUsers,
      page,
      limit,
      total,
    };
  }

  async listUsersDirectory(params: UsersDirectoryParams) {
    const db = this.database.connection;
    const limit = 10;
    const page = params.page && params.page > 0 ? params.page : 1;
    const offset = (page - 1) * limit;

    const filters = [];
    if (params.query) {
      const q = `%${params.query.toLowerCase()}%`;
      filters.push(or(ilike(usersTable.name, q), ilike(usersTable.email, q)));
    }

    const whereClause = filters.length > 0 ? and(...(filters as any)) : undefined;

    const baseUsersQuery = db
      .select({
        id: usersTable.id,
        name: usersTable.name,
        email: usersTable.email,
        managerId: usersTable.managerId,
        employeeDepartmentId: usersTable.employeeDepartmentId,
      })
      .from(usersTable);

    const usersQuery = whereClause
      ? baseUsersQuery.where(whereClause).orderBy(asc(usersTable.email))
      : baseUsersQuery.orderBy(asc(usersTable.email));

    const users = await usersQuery.limit(limit).offset(offset);

    const managerIds = Array.from(
      new Set(
        users
          .map((user) => user.managerId)
          .filter((id): id is number => id !== null && id !== undefined),
      ),
    );

    const managers =
      managerIds.length === 0
        ? []
        : await db
            .select({
              id: usersTable.id,
              name: usersTable.name,
              email: usersTable.email,
            })
            .from(usersTable)
            .where(inArray(usersTable.id, managerIds));

    const managersById = managers.reduce<
      Record<number, { id: number; name: string; email: string }>
    >((acc, curr) => {
      acc[curr.id] = {
        id: Number(curr.id),
        name: curr.name,
        email: curr.email,
      };
      return acc;
    }, {});

    const totalResultQuery = db
      .select({ value: count(usersTable.id) })
      .from(usersTable);
    const totalResult = await (
      whereClause
        ? totalResultQuery.where(whereClause)
        : totalResultQuery
    );

    const userIds = users.map((user) => user.id);
    const roleAssignments =
      userIds.length === 0
        ? []
        : await db
            .select({
              userId: userRolesTable.userId,
              roleKey: rolesTable.key,
            })
            .from(userRolesTable)
            .innerJoin(rolesTable, eq(userRolesTable.roleId, rolesTable.id))
            .where(inArray(userRolesTable.userId, userIds));

    const rolesByUser = roleAssignments.reduce<Record<number, string[]>>(
      (acc, curr) => {
        acc[curr.userId] = acc[curr.userId] ?? [];
        acc[curr.userId].push(curr.roleKey);
        return acc;
      },
      {},
    );

    const employeeDepartmentIds = Array.from(
      new Set(
        users
          .map((user) => user.employeeDepartmentId)
          .filter((id): id is number => id !== null && id !== undefined),
      ),
    );

    const employeeDepartments =
      employeeDepartmentIds.length === 0
        ? []
        : await db
            .select({
              id: employeeDepartmentsTable.id,
              name: employeeDepartmentsTable.name,
            })
            .from(employeeDepartmentsTable)
            .where(inArray(employeeDepartmentsTable.id, employeeDepartmentIds));

    const departmentsById = employeeDepartments.reduce<Record<number, string>>(
      (acc, curr) => {
        acc[curr.id] = curr.name;
        return acc;
      },
      {},
    );

    const auditLogs = await db
      .select({
        targetUserId: auditLogsTable.targetUserId,
        actorUserId: auditLogsTable.actorUserId,
        createdAt: auditLogsTable.createdAt,
      })
      .from(auditLogsTable)
      .where(
        and(
          eq(auditLogsTable.subjectType, 'user_role'),
          inArray(auditLogsTable.targetUserId, userIds.filter((id): id is number => id !== null))
        )
      )
      .orderBy(desc(auditLogsTable.createdAt), desc(auditLogsTable.id));

    const mostRecentAuditByUser = auditLogs.reduce<
      Record<number, { actorUserId: number | null; createdAt: Date }>
    >((acc, log) => {
      if (log.targetUserId && !acc[log.targetUserId]) {
        acc[log.targetUserId] = {
          actorUserId: log.actorUserId,
          createdAt: log.createdAt,
        };
      }
      return acc;
    }, {});

    const actorUserIds = Array.from(
      new Set(
        Object.values(mostRecentAuditByUser)
          .map((log) => log.actorUserId)
          .filter((id): id is number => id !== null && id !== undefined),
      ),
    );

    const actorUsers =
      actorUserIds.length === 0
        ? []
        : await db
            .select({
              id: usersTable.id,
              email: usersTable.email,
            })
            .from(usersTable)
            .where(inArray(usersTable.id, actorUserIds));

    const actorEmailsById = actorUsers.reduce<Record<number, string>>(
      (acc, curr) => {
        acc[curr.id] = curr.email;
        return acc;
      },
      {},
    );

    const data = users.map((user) => {
      const assignedRoles = rolesByUser[user.id] ?? [];
      const role = assignedRoles[0] ?? null;
      const auditLog = user.id ? mostRecentAuditByUser[user.id] : undefined;
      const assignedByEmail =
        auditLog && auditLog.actorUserId
          ? actorEmailsById[auditLog.actorUserId] ?? null
          : null;

      return {
        userId: Number(user.id),
        name: user.name,
        email: user.email,
        department:
          user.employeeDepartmentId !== null && user.employeeDepartmentId !== undefined
            ? departmentsById[user.employeeDepartmentId] ?? null
            : null,
        role,
        reportingManager:
          user.managerId !== null && user.managerId !== undefined
            ? managersById[user.managerId]?.email ?? null
            : null,
        assignedBy: assignedByEmail,
        lastUpdated: auditLog ? auditLog.createdAt : null,
      };
    });

    const total = Number(totalResult[0]?.value ?? 0);

    return {
      data,
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit),
    };
  }

  async listReferencedManagers(params: { query?: string; page?: number; limit?: number }) {
    const db = this.database.connection;

    const limit = params.limit && params.limit > 0 ? params.limit : 25;
    const page = params.page && params.page > 0 ? params.page : 1;
    const offset = (page - 1) * limit;

    const filters: unknown[] = [];
    if (params.query) {
      const q = `%${params.query.toLowerCase()}%`;
      filters.push(or(ilike(usersTable.name, q), ilike(usersTable.email, q)));
    }

    const whereClause = filters.length > 0 ? and(...(filters as any)) : undefined;

    const baseUsersQuery = db
      .select({
        id: usersTable.id,
        name: usersTable.name,
        email: usersTable.email,
        orgId: usersTable.orgId,
        status: usersTable.status,
        managerId: usersTable.managerId,
        employeeDepartmentId: usersTable.employeeDepartmentId,
        workLocationType: usersTable.workLocationType,
        dateOfJoining: usersTable.dateOfJoining,
        employmentType: usersTable.employmentType,
        employmentStatus: usersTable.employmentStatus,
        dateOfExit: usersTable.dateOfExit,
        slackId: usersTable.slackId,
        alumniStatus: usersTable.alumniStatus,
        gender: usersTable.gender,
        discordId: usersTable.discordId,
        rolePrimary: usersTable.rolePrimary,
        avatarUrl: usersTable.avatarUrl,
        createdAt: usersTable.createdAt,
        updatedAt: usersTable.updatedAt,
      })
      .from(usersTable);

    const usersQuery = whereClause
      ? baseUsersQuery.where(whereClause)
      : baseUsersQuery;

    const users = await usersQuery.limit(limit).offset(offset);

    const totalResultQuery = db
      .select({ value: count(usersTable.id) })
      .from(usersTable);
    const totalResult = await (
      whereClause
        ? totalResultQuery.where(whereClause)
        : totalResultQuery
    );

    const userIds = users.map((user) => user.id);
    const roleAssignments =
      userIds.length === 0
        ? []
        : await db
            .select({
              userId: userRolesTable.userId,
              roleKey: rolesTable.key,
            })
            .from(userRolesTable)
            .innerJoin(rolesTable, eq(userRolesTable.roleId, rolesTable.id))
            .where(inArray(userRolesTable.userId, userIds));

    const rolesByUser = roleAssignments.reduce<Record<number, string[]>>(
      (acc, curr) => {
        acc[curr.userId] = acc[curr.userId] ?? [];
        acc[curr.userId].push(curr.roleKey);
        return acc;
      },
      {},
    );

    const data = users.map((user) => {
      const roles = rolesByUser[user.id] ?? [];
      const filteredRoles =
        roles.includes('super_admin') || roles.includes('admin')
          ? roles.filter((r) => r !== 'manager')
          : roles;

      return {
        ...user,
        roles: Array.from(new Set(filteredRoles)),
        managerId:
          user.managerId !== null && user.managerId !== undefined
            ? Number(user.managerId)
            : null,
      };
    });

    return {
      data,
      page,
      limit,
      total: Number(totalResult[0]?.value ?? 0),
    };
  }

  async updateUser(id: number, payload: UpdateUserDto, actor?: AuthenticatedUser) {
    const db = this.database.connection;

    const [existing] = await db
      .select({
        id: usersTable.id,
        orgId: usersTable.orgId,
        managerId: usersTable.managerId,
        employeeDepartmentId: usersTable.employeeDepartmentId,
        workLocationType: usersTable.workLocationType,
        employmentType: usersTable.employmentType,
        employmentStatus: usersTable.employmentStatus,
        slackId: usersTable.slackId,
        alumniStatus: usersTable.alumniStatus,
        gender: usersTable.gender,
        discordId: usersTable.discordId,
        dateOfJoining: usersTable.dateOfJoining,
        dateOfExit: usersTable.dateOfExit,
      })
      .from(usersTable)
      .where(eq(usersTable.id, id))
      .limit(1);

    if (!existing) {
      throw new NotFoundException(`User with id ${id} not found`);
    }

    const currentRoles = await db
      .select({ roleKey: rolesTable.key })
      .from(userRolesTable)
      .innerJoin(rolesTable, eq(userRolesTable.roleId, rolesTable.id))
      .where(eq(userRolesTable.userId, id));

    const updateStatements: Record<string, unknown> = {};
    if (payload.managerId !== undefined) {
      if (payload.managerId === id) {
        throw new BadRequestException('A user cannot be their own manager');
      }

      if (payload.managerId !== null) {
        const [managerExists] = await db
          .select({ id: usersTable.id })
          .from(usersTable)
          .where(eq(usersTable.id, payload.managerId))
          .limit(1);

        if (!managerExists) {
          throw new NotFoundException(
            `Manager with id ${payload.managerId} not found`,
          );
        }

        const wouldCycle = await this.wouldCreateManagerCycle({
          db,
          employeeId: id,
          newManagerId: payload.managerId,
        });

        if (wouldCycle) {
          throw new BadRequestException(
            'Invalid manager assignment: this would create a reporting cycle',
          );
        }
      }

      updateStatements.managerId = payload.managerId;
    }

    if (payload.employeeDepartmentId !== undefined) {
      if (payload.employeeDepartmentId === null) {
        updateStatements.employeeDepartmentId = null;
      } else {
        const [employeeDepartment] = await db
          .select({ id: employeeDepartmentsTable.id })
          .from(employeeDepartmentsTable)
          .where(eq(employeeDepartmentsTable.id, payload.employeeDepartmentId))
          .limit(1);

        if (!employeeDepartment) {
          throw new NotFoundException(
            `Employee department with id ${payload.employeeDepartmentId} not found`,
          );
        }

        updateStatements.employeeDepartmentId = employeeDepartment.id;
      }
    }

    if (payload.workLocationType !== undefined) {
      updateStatements.workLocationType =
        payload.workLocationType?.trim().length ? payload.workLocationType.trim() : null;
    }

    if (payload.employmentType !== undefined) {
      updateStatements.employmentType =
        payload.employmentType?.trim().length ? payload.employmentType.trim() : null;
    }

    if (payload.employmentStatus !== undefined) {
      updateStatements.employmentStatus =
        payload.employmentStatus?.trim().length ? payload.employmentStatus.trim() : null;
    }

    if (payload.slackId !== undefined) {
      updateStatements.slackId =
        payload.slackId?.trim().length ? payload.slackId.trim() : null;
    }

    if (payload.alumniStatus !== undefined) {
      updateStatements.alumniStatus =
        payload.alumniStatus?.trim().length ? payload.alumniStatus.trim() : null;
    }

    if (payload.gender !== undefined) {
      updateStatements.gender =
        payload.gender?.trim().length ? payload.gender.trim() : null;
    }

    if (payload.discordId !== undefined) {
      updateStatements.discordId =
        payload.discordId?.trim().length ? payload.discordId.trim() : null;
    }

    if (payload.dateOfJoining !== undefined) {
      updateStatements.dateOfJoining = payload.dateOfJoining
        ? new Date(payload.dateOfJoining)
        : null;
    }

    if (payload.dateOfExit !== undefined) {
      updateStatements.dateOfExit = payload.dateOfExit
        ? new Date(payload.dateOfExit)
        : null;
    }

    if (Object.keys(updateStatements).length > 0) {
      await db
        .update(usersTable)
        .set(updateStatements)
        .where(eq(usersTable.id, id));
    }

    if (payload.roles) {
      const roles = await db
        .select({
          id: rolesTable.id,
          key: rolesTable.key,
        })
        .from(rolesTable)
        .where(inArray(rolesTable.key, payload.roles));

      const missingRoles = payload.roles.filter(
        (roleKey) => !roles.some((role) => role.key === roleKey),
      );
      if (missingRoles.length > 0) {
        throw new NotFoundException(
          `Roles not found: ${missingRoles.join(', ')}`,
        );
      }

      await db
        .delete(userRolesTable)
        .where(eq(userRolesTable.userId, id));

      if (roles.length > 0) {
        await db.insert(userRolesTable).values(
          roles.map((role) => ({
            roleId: role.id,
            userId: id,
          })),
        );
      }
    }

    const [user] = await db
      .select({
        id: usersTable.id,
        name: usersTable.name,
        email: usersTable.email,
        orgId: usersTable.orgId,
        status: usersTable.status,
        managerId: usersTable.managerId,
        employeeDepartmentId: usersTable.employeeDepartmentId,
        workLocationType: usersTable.workLocationType,
        dateOfJoining: usersTable.dateOfJoining,
        employmentType: usersTable.employmentType,
        employmentStatus: usersTable.employmentStatus,
        dateOfExit: usersTable.dateOfExit,
        slackId: usersTable.slackId,
        alumniStatus: usersTable.alumniStatus,
        gender: usersTable.gender,
        discordId: usersTable.discordId,
      })
      .from(usersTable)
      .where(eq(usersTable.id, id))
      .limit(1);

    const userRoles = await db
      .select({
        roleKey: rolesTable.key,
        permissions: permissionsTable.key,
      })
      .from(userRolesTable)
      .innerJoin(rolesTable, eq(userRolesTable.roleId, rolesTable.id))
      .innerJoin(
        rolePermissionsTable,
        eq(rolePermissionsTable.roleId, rolesTable.id),
      )
      .innerJoin(
        permissionsTable,
        eq(rolePermissionsTable.permissionId, permissionsTable.id),
      )
      .where(eq(userRolesTable.userId, id));

    const groupedRoles = userRoles.reduce<Record<string, string[]>>(
      (acc, curr) => {
        acc[curr.roleKey] = acc[curr.roleKey] ?? [];
        acc[curr.roleKey].push(curr.permissions);
        return acc;
      },
      {},
    );

    let employeeDepartment:
      | {
          id: number;
          name: string;
          code: string | null;
          description: string | null;
        }
      | null = null;
    if (
      user.employeeDepartmentId !== null &&
      user.employeeDepartmentId !== undefined
    ) {
      const [employeeDepartmentRow] = await db
        .select({
          id: employeeDepartmentsTable.id,
          name: employeeDepartmentsTable.name,
          code: employeeDepartmentsTable.code,
          description: employeeDepartmentsTable.description,
        })
        .from(employeeDepartmentsTable)
        .where(eq(employeeDepartmentsTable.id, user.employeeDepartmentId))
        .limit(1);

      if (employeeDepartmentRow) {
        employeeDepartment = {
          id: Number(employeeDepartmentRow.id),
          name: employeeDepartmentRow.name,
          code: employeeDepartmentRow.code ?? null,
          description: employeeDepartmentRow.description ?? null,
        };
      }
    }

    const response = {
      ...user,
      managerId:
        user.managerId !== null && user.managerId !== undefined
          ? Number(user.managerId)
          : null,
      employeeDepartmentId:
        user.employeeDepartmentId !== null &&
        user.employeeDepartmentId !== undefined
          ? Number(user.employeeDepartmentId)
          : null,
      employeeDepartment,
      roles: Object.keys(groupedRoles),
      permissions: [
        ...new Set(userRoles.map((assignment) => assignment.permissions)),
      ],
    };

    const actorRole = this.getPrivilegedActorRole(actor?.roles ?? []);
    if (actorRole) {
      await this.auditService.createLog({
        orgId: Number(existing.orgId),
        actorUserId: actor?.id,
        actorRole,
        action: 'profile_modified',
        subjectType: 'profile_modified',
        targetUserId: id,
        prev: {
          managerId: existing.managerId,
          employeeDepartmentId: existing.employeeDepartmentId,
          workLocationType: existing.workLocationType,
          employmentType: existing.employmentType,
          employmentStatus: existing.employmentStatus,
          slackId: existing.slackId,
          alumniStatus: existing.alumniStatus,
          gender: existing.gender,
          discordId: existing.discordId,
          dateOfJoining: existing.dateOfJoining,
          dateOfExit: existing.dateOfExit,
          roles: currentRoles.map((r) => r.roleKey),
        },
        next: {
          managerId: response.managerId,
          employeeDepartmentId: response.employeeDepartmentId,
          workLocationType: response.workLocationType,
          employmentType: response.employmentType,
          employmentStatus: response.employmentStatus,
          slackId: response.slackId,
          alumniStatus: response.alumniStatus,
          gender: response.gender,
          discordId: response.discordId,
          dateOfJoining: response.dateOfJoining,
          dateOfExit: response.dateOfExit,
          roles: response.roles,
        },
      });
    }

    return response;
  }

  async syncUsersFromSheet(): Promise<SheetSyncResult> {
    const db = this.database.connection;
 
  const serviceAccountEmail = process.env.GOOGLE_SA_CLIENT_EMAIL;
  const serviceAccountKeyRaw = process.env.GOOGLE_SA_PRIVATE_KEY;
  const spreadsheetId =
    process.env.GOOGLE_SHEETS_SPREADSHEET_ID ??
    '1sHDVjrejDg9T2TT0qGt853nU1EXBbOncMv61HB7bqD8';
  const range = process.env.GOOGLE_SHEETS_RANGE ?? 'PnC data for AT!A2:O1000';
 
  if (!serviceAccountEmail || !serviceAccountKeyRaw) {
    throw new BadRequestException(
      'Google service-account credentials are not configured',
    );
  }
 
  const serviceAccountKey = serviceAccountKeyRaw.replace(/\\n/g, '\n');
 
  const jwtClient = new JWT({
    email: serviceAccountEmail,
    key: serviceAccountKey,
    scopes: ['https://www.googleapis.com/auth/spreadsheets.readonly'],
  });
 
  const { access_token: accessToken } = await jwtClient.authorize();
  if (!accessToken) {
    throw new BadRequestException('Unable to obtain Google access token');
  }
 
  const sheetUrl = `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${encodeURIComponent(
    range,
  )}?majorDimension=ROWS`;
  const sheetResponse = await fetch(sheetUrl, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
 
  if (!sheetResponse.ok) {
    throw new BadRequestException(
      `Unable to fetch Google Sheet data (${sheetResponse.status})`,
    );
  }
 
  const sheetData = (await sheetResponse.json()) as { values?: string[][] };
  const rows = sheetData.values ?? [];
  if (rows.length === 0) {
    return { created: 0, updated: 0, missingManagers: [] };
  }
 
  // ---------- column indexes ----------
  const COL_EMAIL = 0;
  const COL_NAME = 1;
  const COL_WORK_LOCATION = 2;
  const COL_EMPLOYEE_DEPARTMENT = 3;
  const COL_DATE_OF_JOINING = 5;
  const COL_EMPLOYMENT_TYPE = 6;
  const COL_EMPLOYMENT_STATUS = 7;
  const COL_DATE_OF_EXIT = 8;
  const COL_SLACK_ID = 9;
  const COL_REPORTING_MANAGER_EMAIL = 11;
  const COL_ALUMNI = 12;
  const COL_GENDER = 13;
  const COL_DISCORD = 14;
 
  // ---------- PASS 1: parse the whole sheet in memory (no awaits) ----------
  type ParsedRow = {
    email: string;
    name: string | null;
    workLocationType: string | null | undefined;
    employeeDepartmentName: string | null | undefined;
    dateOfJoining: Date | null | undefined;
    employmentType: string | null | undefined;
    employmentStatus: string | null | undefined;
    dateOfExit: Date | null | undefined;
    slackId: string | null | undefined;
    managerEmail: string | null | undefined;
    alumniStatus: string | null | undefined;
    gender: string | null | undefined;
    discordId: string | null | undefined;
  };
 
  const parsedRows: ParsedRow[] = [];
  for (const row of rows) {
    if (!row || row.length === 0) continue;
    const emailCell = this.normalizeSheetString(row[COL_EMAIL]);
    if (!emailCell) continue;
 
    parsedRows.push({
      email: emailCell.toLowerCase(),
      name: this.normalizeSheetString(row[COL_NAME]) ?? null,
      workLocationType: this.normalizeSheetString(row[COL_WORK_LOCATION]),
      employeeDepartmentName: this.normalizeSheetString(
        row[COL_EMPLOYEE_DEPARTMENT],
      ),
      dateOfJoining: this.parseSheetDate(row[COL_DATE_OF_JOINING]),
      employmentType: this.normalizeSheetString(row[COL_EMPLOYMENT_TYPE]),
      employmentStatus: this.normalizeSheetString(row[COL_EMPLOYMENT_STATUS]),
      dateOfExit: this.parseSheetDate(row[COL_DATE_OF_EXIT]),
      slackId: this.normalizeSheetString(row[COL_SLACK_ID]),
      managerEmail:
        this.normalizeSheetString(row[COL_REPORTING_MANAGER_EMAIL])?.toLowerCase() ??
        this.normalizeSheetString(row[COL_REPORTING_MANAGER_EMAIL]),
      alumniStatus: this.normalizeSheetString(row[COL_ALUMNI]),
      gender: this.normalizeSheetString(row[COL_GENDER]),
      discordId: this.normalizeSheetString(row[COL_DISCORD]),
    });
  }
 
  // ---------- Load existing users WITH the synced fields so we can diff ----------
  const existingUsers = await db
    .select({
      id: usersTable.id,
      orgId: usersTable.orgId,
      email: usersTable.email,
      workLocationType: usersTable.workLocationType,
      employeeDepartmentId: usersTable.employeeDepartmentId,
      dateOfJoining: usersTable.dateOfJoining,
      employmentType: usersTable.employmentType,
      employmentStatus: usersTable.employmentStatus,
      status: usersTable.status,
      dateOfExit: usersTable.dateOfExit,
      slackId: usersTable.slackId,
      managerId: usersTable.managerId,
      alumniStatus: usersTable.alumniStatus,
      gender: usersTable.gender,
      discordId: usersTable.discordId,
    })
    .from(usersTable);
 
  type UserRecord = (typeof existingUsers)[number];
  const userByEmail = new Map<string, UserRecord>(
    existingUsers.map((u) => [u.email.toLowerCase(), u]),
  );
 
  // ---------- Departments: single bulk insert for missing ones ----------
  const employeeDepartmentRows = await db
    .select({
      id: employeeDepartmentsTable.id,
      name: employeeDepartmentsTable.name,
    })
    .from(employeeDepartmentsTable);
 
  const employeeDepartmentCache = new Map(
    employeeDepartmentRows.map((d) => [d.name.toLowerCase(), Number(d.id)]),
  );
 
  const missingDepts: string[] = [];
  const seenDeptKeys = new Set<string>();
  for (const r of parsedRows) {
    const name = r.employeeDepartmentName;
    if (!name) continue;
    const key = name.toLowerCase();
    if (!employeeDepartmentCache.has(key) && !seenDeptKeys.has(key)) {
      seenDeptKeys.add(key);
      missingDepts.push(name);
    }
  }
 
  if (missingDepts.length > 0) {
    const createdDepts = await db
      .insert(employeeDepartmentsTable)
      .values(missingDepts.map((name) => ({ name })))
      .returning({
        id: employeeDepartmentsTable.id,
        name: employeeDepartmentsTable.name,
      });
    for (const d of createdDepts) {
      employeeDepartmentCache.set(d.name.toLowerCase(), Number(d.id));
    }
  }
 
  // ---------- Users: single bulk insert for all new users (rows + managers) ----------
  let created = 0;
  const missingManagers = new Set<string>();
  const usersForPayableRecalc = new Map<number, number>();
  const historicalRecalcs: { userId: number; date: Date }[] = [];
 
  type NewUserSeed = {
    email: string;
    name: string;
    employmentStatus: string | undefined;
  };
  const newUserSeeds = new Map<string, NewUserSeed>();
 
  for (const r of parsedRows) {
    if (!userByEmail.has(r.email) && !newUserSeeds.has(r.email)) {
      newUserSeeds.set(r.email, {
        email: r.email,
        name: r.name?.trim().length ? r.name.trim() : r.email,
        employmentStatus: r.employmentStatus ?? undefined,
      });
    }
    // managers referenced in the sheet may not exist yet either
    const managerEmail = r.managerEmail;
    if (
      managerEmail &&
      !userByEmail.has(managerEmail) &&
      !newUserSeeds.has(managerEmail)
    ) {
      newUserSeeds.set(managerEmail, {
        email: managerEmail,
        name: managerEmail,
        employmentStatus: 'active',
      });
    }
  }
 
  if (newUserSeeds.size > 0) {
    const now = new Date();
    const initialStatusByEmail = new Map<string, 'active' | 'inactive'>();
    for (const seed of newUserSeeds.values()) {
      initialStatusByEmail.set(
        seed.email,
        this.isActiveEmployment(seed.employmentStatus) ? 'active' : 'inactive',
      );
    }

    const insertValues = Array.from(newUserSeeds.values()).map((seed) => ({
      orgId: 1,
      email: seed.email,
      name: seed.name,
      passwordHash: this.generatePlaceholderPassword(seed.email),
      status: initialStatusByEmail.get(seed.email) ?? 'inactive',
      rolePrimary: 'employee' as const,
      createdAt: now,
      updatedAt: now,
    }));

    const createdUsers = await db
      .insert(usersTable)
      .values(insertValues)
      .returning({
        id: usersTable.id,
        orgId: usersTable.orgId,
        email: usersTable.email,
      });

    for (const u of createdUsers) {
      const email = u.email.toLowerCase();
      const record: UserRecord = {
        id: Number(u.id),
        orgId: Number(u.orgId),
        email: u.email,
        workLocationType: null,
        employeeDepartmentId: null,
        dateOfJoining: null,
        employmentType: null,
        employmentStatus: null,
        status: initialStatusByEmail.get(email) ?? 'inactive',
        dateOfExit: null,
        slackId: null,
        managerId: null,
        alumniStatus: null,
        gender: null,
        discordId: null,
      };
      userByEmail.set(email, record);
      created += 1;
      // new users always get payable-days calculated
      usersForPayableRecalc.set(record.id, record.orgId);
    }
  }
 
  // ---------- PASS 2: build update payloads by DIFFING against existing values ----------
  type PendingUpdate = { userId: number; payload: Record<string, unknown> };
  const pendingUpdates: PendingUpdate[] = [];
  let updated = 0;
 
  for (const r of parsedRows) {
    const userRecord = userByEmail.get(r.email);
    if (!userRecord) continue; // shouldn't happen
 
    const payload: Record<string, unknown> = {};
 
    const maybeSet = (field: keyof UserRecord & string, value: unknown) => {
      if (value === undefined) return;
      if (!valuesEqual(userRecord[field], value)) {
        payload[field] = value;
      }
    };
 
    maybeSet('workLocationType', r.workLocationType);
 
    if (r.employeeDepartmentName !== undefined) {
      const deptId =
        r.employeeDepartmentName === null
          ? null
          : employeeDepartmentCache.get(r.employeeDepartmentName.toLowerCase()) ??
            null;
      maybeSet('employeeDepartmentId', deptId);
    }
 
    maybeSet('dateOfJoining', r.dateOfJoining);
    maybeSet('employmentType', r.employmentType);
 
    if (r.employmentStatus !== undefined) {
      maybeSet('employmentStatus', r.employmentStatus);
      maybeSet(
        'status',
        this.isActiveEmployment(r.employmentStatus ?? undefined)
          ? 'active'
          : 'inactive',
      );
    }
 
    maybeSet('dateOfExit', r.dateOfExit);
    maybeSet('slackId', r.slackId);
 
    if (r.managerEmail !== undefined) {
      if (r.managerEmail === null) {
        maybeSet('managerId', null);
      } else {
        const managerRecord = userByEmail.get(r.managerEmail);
        if (managerRecord) {
          maybeSet('managerId', managerRecord.id);
        } else {
          missingManagers.add(r.managerEmail);
        }
      }
    }
 
    maybeSet('alumniStatus', r.alumniStatus);
    maybeSet('gender', r.gender);
    maybeSet('discordId', r.discordId);
 
    if (Object.keys(payload).length === 0) continue;
 
    pendingUpdates.push({ userId: Number(userRecord.id), payload });
 
    if ('dateOfJoining' in payload || 'dateOfExit' in payload) {
  usersForPayableRecalc.set(Number(userRecord.id), Number(userRecord.orgId));
  for (const d of [r.dateOfJoining, r.dateOfExit]) {
    if (d instanceof Date && !isNaN(d.getTime())) {
      historicalRecalcs.push({ userId: Number(userRecord.id), date: d });
    }
  }
}
  }
 
  // ---------- Execute updates in parallel (bounded concurrency) ----------
  await runWithConcurrency(pendingUpdates, 20, async ({ userId, payload }) => {
    await db.update(usersTable).set(payload).where(eq(usersTable.id, userId));
    updated += 1;
  });
 
  await this.timesheetsService.recalculatePayableDaysForUsersCurrentCycle(
  1,
  Array.from(usersForPayableRecalc.keys()),
);

await this.timesheetsService.recalculatePayableDaysForSpecificCycles(
  1,
  historicalRecalcs,
);
 
  await this.ensureReportingManagersHaveManagerRole();
 
  return {
    created,
    updated,
    missingManagers: Array.from(missingManagers),
  };
  }

  @Cron(`0 1 * * *`, {
    name: 'users-google-sheet-sync',
  })
  async syncUsersFromSheetCron() {
    if (!cronEnabled()) return;
    await this.syncUsersFromSheet();
  }

  @Cron('30 1 * * *', {
    name: 'users-manager-roles-sync',
  })
  async syncManagerRolesCron() {
    if (!cronEnabled()) return;
    await this.ensureReportingManagersHaveManagerRole();
  }

  async ensureReportingManagersHaveManagerRole(): Promise<ManagerRoleSyncResult> {
    const db = this.database.connection;

    const [managerRole] = await db
      .select({
        id: rolesTable.id,
        key: rolesTable.key,
      })
      .from(rolesTable)
      .where(eq(rolesTable.key, 'manager'))
      .limit(1);

    if (!managerRole) {
      throw new NotFoundException("Role with key 'manager' not found");
    }

    const managerRows = await db
      .select({
        managerId: usersTable.managerId,
      })
      .from(usersTable)
      .where(isNotNull(usersTable.managerId));

    const managerIds = [
      ...new Set(
        managerRows
          .map((row) =>
            row.managerId === null || row.managerId === undefined
              ? null
              : Number(row.managerId),
          )
          .filter((value): value is number => typeof value === 'number' && !Number.isNaN(value)),
      ),
    ];

    if (managerIds.length === 0) {
      return {
        roleKey: managerRole.key,
        totalManagers: 0,
        newlyAssigned: 0,
        alreadyAssigned: 0,
      };
    }

    const existingAssignments = await db
      .select({
        userId: userRolesTable.userId,
      })
      .from(userRolesTable)
      .where(
        and(
          eq(userRolesTable.roleId, managerRole.id),
          inArray(userRolesTable.userId, managerIds),
        ),
      );

    const assignedSet = new Set(existingAssignments.map((assignment) => assignment.userId));
    const missingManagerIds = managerIds.filter((id) => !assignedSet.has(id));

    if (missingManagerIds.length > 0) {
      await db
        .insert(userRolesTable)
        .values(
          missingManagerIds.map((userId) => ({
            userId,
            roleId: managerRole.id,
          })),
        )
        .onConflictDoNothing();
    }

    return {
      roleKey: managerRole.key,
      totalManagers: managerIds.length,
      newlyAssigned: missingManagerIds.length,
      alreadyAssigned: managerIds.length - missingManagerIds.length,
    };
  }

  private normalizeSheetString(value?: string): string | null | undefined {
    if (value === undefined) {
      return undefined;
    }
    const trimmed = value.trim();
    if (!trimmed) {
      return null;
    }
    return trimmed;
  }

  private parseSheetDate(value?: string): Date | null | undefined {
    if (value === undefined) {
      return undefined;
    }
    const trimmed = value.trim();
    if (!trimmed) {
      return null;
    }
    const numericValue = Number(trimmed);
    if (!Number.isNaN(numericValue)) {
      const excelEpoch = new Date(Date.UTC(1899, 11, 30));
      return new Date(excelEpoch.getTime() + numericValue * 86400000);
    }
    const parsed = new Date(trimmed);
    if (Number.isNaN(parsed.getTime())) {
      return null;
    }
    return parsed;
  }

  private isActiveEmployment(status?: string | null): boolean {
    if (!status) {
      return false;
    }
    return status.trim().toLowerCase() === 'active';
  }

  private generatePlaceholderPassword(seed: string): string {
    return createHash('sha256').update(`navtrack:${seed}`).digest('hex');
  }

  private async wouldCreateManagerCycle(params: {
    db: DatabaseService['connection'];
    employeeId: number;
    newManagerId: number;
  }): Promise<boolean> {
    const maxDepth = 100;

    // Check if `employeeId` appears in the upward chain starting from `newManagerId`.
    // If yes, setting employee.manager_id = newManagerId would create a cycle.
    const result = await params.db.execute(sql`
      WITH RECURSIVE manager_chain AS (
        SELECT
          u.id,
          u.manager_id,
          ARRAY[u.id] AS path,
          1 AS depth
        FROM users u
        WHERE u.id = ${params.newManagerId}

        UNION ALL

        SELECT
          m.id,
          m.manager_id,
          mc.path || m.id,
          mc.depth + 1
        FROM manager_chain mc
        JOIN users m
          ON m.id = mc.manager_id
        WHERE mc.manager_id IS NOT NULL
          AND NOT (m.id = ANY(mc.path))
          AND mc.depth < ${maxDepth}
      )
      SELECT EXISTS (
        SELECT 1
        FROM manager_chain
        WHERE id = ${params.employeeId}
      ) AS would_cycle;
    `);

    return Boolean((result.rows[0] as { would_cycle: boolean } | undefined)?.would_cycle);
  }

  async updateUserRole(
    actor: { id: number; roles: string[] },
    userId: number,
    role: 'super_admin' | 'admin' | 'employee',
  ) {
    const isSuperAdmin = actor.roles.includes('super_admin');
    const isAdmin = actor.roles.includes('admin');

    if (actor.id === userId) {
      throw new ForbiddenException('You cannot modify your own role');
    }

    if (!isSuperAdmin && !isAdmin) {
      throw new ForbiddenException('Employees cannot assign or revoke roles');
    }

    const db = this.database.connection;

    // Fetch target user
    const [user] = await db
      .select({ id: usersTable.id, orgId: usersTable.orgId, name: usersTable.name, email: usersTable.email })
      .from(usersTable)
      .where(eq(usersTable.id, userId))
      .limit(1);

    if (!user) {
      throw new NotFoundException(`User with id ${userId} not found`);
    }

    // Fetch target user's current role
    const [currentRoleRow] = await db
      .select({ roleKey: rolesTable.key })
      .from(userRolesTable)
      .innerJoin(rolesTable, eq(userRolesTable.roleId, rolesTable.id))
      .where(eq(userRolesTable.userId, userId))
      .limit(1);

    const currentRole = currentRoleRow?.roleKey ?? null;

    if (!currentRole) {
      throw new BadRequestException('Target user does not have an assigned role');
    }

    // Admins can only manage the employee role.
    if (isAdmin && !isSuperAdmin) {
      if (currentRole !== 'employee' || role !== 'employee') {
        throw new ForbiddenException(
          'Admins can only assign or revoke the Employee role',
        );
      }
    }

    // A super admin cannot remove their own super admin role if they are the last one in the org.
    if (
      isSuperAdmin &&
      actor.id === userId &&
      currentRole === 'super_admin' &&
      role !== 'super_admin'
    ) {
      const [superAdminCountRow] = await db
        .select({ value: count(usersTable.id) })
        .from(usersTable)
        .where(
          and(
            eq(usersTable.orgId, Number(user.orgId)),
            eq(usersTable.rolePrimary, 'super_admin'),
          ),
        );

      const superAdminCount = Number(superAdminCountRow?.value ?? 0);
      if (superAdminCount <= 1) {
        throw new BadRequestException(
          'At least one Super Admin must exist. You cannot remove this role.',
        );
      }
    }

    // Fetch the role record
    const [roleRecord] = await db
      .select({ id: rolesTable.id, key: rolesTable.key, name: rolesTable.name })
      .from(rolesTable)
      .where(eq(rolesTable.key, role))
      .limit(1);

    if (!roleRecord) {
      throw new NotFoundException(`Role '${role}' not found`);
    }

    // Update the primary role in users table
    await db
      .update(usersTable)
      .set({ rolePrimary: role, updatedAt: new Date() })
      .where(eq(usersTable.id, userId));

    // Replace user_roles entry
    await db.delete(userRolesTable).where(eq(userRolesTable.userId, userId));
    await db.insert(userRolesTable).values({ userId, roleId: roleRecord.id });

    const actorRole = this.getPrivilegedActorRole(actor.roles);
    if (actorRole) {
      await this.auditService.createLog({
        orgId: Number(user.orgId),
        actorUserId: actor.id,
        actorRole,
        action: role === 'employee' ? 'role_revoked' : 'role_assigned',
        subjectType: 'user_role',
        targetUserId: userId,
        prev: {
          role: currentRole,
        },
        next: {
          role: roleRecord.key,
        },
      });
    }

    return {
      success: true,
      message: `User role updated successfully`,
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
      },
      role: {
        key: roleRecord.key,
        name: roleRecord.name,
      },
    };
  }

  async getManagersWithReportees(params: { email?: string }) {
    const db = this.database.connection;
    const todayStr = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Kolkata',
    }).format(new Date());

    const allUsersQuery = db
      .select({
        id: usersTable.id,
        name: usersTable.name,
        email: usersTable.email,
        managerId: usersTable.managerId,
        departmentName: employeeDepartmentsTable.name,
      })
      .from(usersTable)
      .leftJoin(
        employeeDepartmentsTable,
        eq(usersTable.employeeDepartmentId, employeeDepartmentsTable.id),
      )
      .where(
        or(
          isNull(usersTable.dateOfExit),
          gte(usersTable.dateOfExit, todayStr),
        ),
      );

    const allUsers = await allUsersQuery;

    const reporteeCountMap = new Map<number, number>();
    const managerIds = new Set<number>();

    for (const user of allUsers) {
      if (user.managerId !== null && user.managerId !== undefined) {
        managerIds.add(user.managerId);
        reporteeCountMap.set(
          user.managerId,
          (reporteeCountMap.get(user.managerId) || 0) + 1,
        );
      }
    }

    const searchEmail = params.email ? params.email.toLowerCase() : null;
    const managersMap = new Map<number, any>();

    for (const user of allUsers) {
      if (managerIds.has(user.id)) {
        if (searchEmail && !user.email.toLowerCase().includes(searchEmail)) {
          continue;
        }

        managersMap.set(user.id, {
          manager: user.name,
          email: user.email,
          department: user.departmentName || null,
          reporteesCount: reporteeCountMap.get(user.id) || 0,
          reportees: [],
        });
      }
    }

    for (const user of allUsers) {
      if (
        user.managerId !== null &&
        user.managerId !== undefined &&
        managersMap.has(user.managerId)
      ) {
        const manager = managersMap.get(user.managerId);
        manager.reportees.push({
          name: user.name,
          email: user.email,
          department: user.departmentName || null,
          reporteesCount: reporteeCountMap.get(user.id) || 0,
        });
      }
    }
    return Array.from(managersMap.values());
  }

  private getPrivilegedActorRole(roles: string[]): 'super_admin' | 'admin' | null {
    if (roles.includes('super_admin')) {
      return 'super_admin';
    }
    if (roles.includes('admin')) {
      return 'admin';
    }
    return null;
  }
}
