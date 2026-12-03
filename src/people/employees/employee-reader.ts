import { Injectable } from '@nestjs/common';
import {
  and,
  asc,
  count,
  countDistinct,
  desc,
  eq,
  gt,
  gte,
  ilike,
  inArray,
  isNull,
  lte,
  or,
  sql,
} from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { currentUserId } from '../../common/context/request-context';
import { decodeCursor, toPage } from '../../common/pagination/cursor';
import { DbContext, type Transaction } from '../../db/db-context';
import { escapeLike } from '../../db/errors';
import {
  departments,
  type EmployeePositionRow,
  type EmployeeRow,
  type EmploymentStatus,
  type EmploymentType,
  employeePositions,
  employees,
  type InvitationStatus,
  invitations,
  positions,
  type UserStatus,
  users,
  workLocations,
} from '../../db/schema';
import { accountStatusSql } from '../../iam/invitations/account-status.sql';
import {
  type AccountStatus,
  effectiveInvitationStatus,
} from '../../iam/invitations/invitation-rules';
import { UsersService } from '../../iam/users/users.service';
import { CompaniesService } from '../../org/companies/companies.service';
import { PositionsService } from '../../org/positions/positions.service';
import type { EmployeeRef, StructureUse } from '../../org/structure/employee-lookup';
import { isPositionActive, localDate } from '../employment-rules';

export interface Ref {
  readonly id: string;
  readonly code: string;
  readonly name: string;
  readonly archived: boolean;
}

export interface PositionRef {
  readonly id: string;
  readonly code: string;
  readonly title: string;
  readonly archived: boolean;
}

/** The latest invitation of the person in this company (IAM-03), with its effective status. */
export interface InvitationRef {
  readonly id: string;
  readonly status: InvitationStatus;
  readonly sentAt: Date;
  readonly expiresAt: Date | null;
}

export interface EmployeeSummaryView {
  readonly employee: EmployeeRow;
  readonly person: { id: string; email: string; fullName: string; avatarUrl: string | null };
  readonly department: Ref | null;
  readonly primaryPosition: PositionRef | null;
  readonly accountStatus: AccountStatus;
  readonly invitation: InvitationRef | null;
}

/** One employment of a person, as "My companies" shows it (PPL-02). */
export interface EmploymentSummaryView {
  readonly employee: EmployeeRow;
  readonly department: Ref | null;
  readonly primaryPosition: PositionRef | null;
}

export interface HeldPositionView {
  readonly row: EmployeePositionRow;
  readonly position: PositionRef;
  readonly active: boolean;
}

export interface EmployeeDetailView {
  readonly employee: EmployeeRow;
  readonly person: {
    id: string;
    email: string;
    fullName: string;
    phone: string | null;
    /** The presigned profile photo URL (PPL-05), or `null`. */
    avatarUrl: string | null;
    accountStatus: UserStatus;
    lastLoginAt: Date | null;
    activeEmploymentCount: number;
  };
  readonly department: Ref | null;
  readonly manager: EmployeeRef | null;
  readonly workLocation: Ref | null;
  readonly positions: HeldPositionView[];
  readonly accountStatus: AccountStatus;
  readonly invitation: InvitationRef | null;
}

export interface EmployeeListQuery {
  readonly query?: string | undefined;
  readonly status?: EmploymentStatus | undefined;
  readonly departmentId?: string | undefined;
  readonly employmentType?: EmploymentType | undefined;
  /** Direct reports of this employee. */
  readonly managerEmployeeId?: string | undefined;
  readonly accountStatus?: AccountStatus | undefined;
  readonly limit: number;
  readonly cursor?: string | undefined;
}

const managers = alias(employees, 'manager');
const managerUsers = alias(users, 'manager_user');

/** IAM-03 account status of the employee's person, a display read of `invitations` (ADR 0010). */
const accountStatus = accountStatusSql({
  companyId: employees.companyId,
  userId: employees.userId,
  passwordHash: users.passwordHash,
  userStatus: users.status,
});

/**
 * Reads employees (PPL-01) in the company's tenant context, joining the request's tenant
 * transaction. Display joins read `users` and the company structure tables; every rule-bearing
 * read of another module goes through its service.
 */
@Injectable()
export class EmployeeReader {
  constructor(
    private readonly db: DbContext,
    private readonly companies: CompaniesService,
    private readonly positionsService: PositionsService,
    private readonly users: UsersService,
  ) {}

  /** Today's date in the company timezone. */
  async today(companyId: string, now: Date = new Date()): Promise<string> {
    return localDate((await this.companies.require(companyId)).defaultTimezone, now);
  }

  /** One page ordered by name, then ID, with the department and the active primary position. */
  async list(
    companyId: string,
    query: EmployeeListQuery,
  ): Promise<{ data: EmployeeSummaryView[]; nextCursor: string | null }> {
    const after = query.cursor === undefined ? undefined : decodeCursor(query.cursor, 2);
    const pattern =
      query.query === undefined || query.query === '' ? undefined : `%${escapeLike(query.query)}%`;
    return this.db.withTenant(companyId, async (tx) => {
      const rows = await tx
        .select({
          employee: employees,
          email: users.email,
          fullName: users.fullName,
          avatarFileId: users.avatarFileId,
          accountStatus,
          departmentCode: departments.code,
          departmentName: departments.name,
          departmentArchivedAt: departments.archivedAt,
        })
        .from(employees)
        .innerJoin(users, eq(users.id, employees.userId))
        .leftJoin(
          departments,
          and(
            eq(departments.companyId, employees.companyId),
            eq(departments.id, employees.departmentId),
          ),
        )
        .where(
          and(
            eq(employees.companyId, companyId),
            query.status === undefined ? undefined : eq(employees.status, query.status),
            query.departmentId === undefined
              ? undefined
              : eq(employees.departmentId, query.departmentId),
            query.employmentType === undefined
              ? undefined
              : eq(employees.employmentType, query.employmentType),
            query.managerEmployeeId === undefined
              ? undefined
              : eq(employees.managerEmployeeId, query.managerEmployeeId),
            query.accountStatus === undefined ? undefined : eq(accountStatus, query.accountStatus),
            pattern === undefined
              ? undefined
              : or(
                  ilike(users.fullName, pattern),
                  ilike(users.email, pattern),
                  ilike(employees.employeeNo, pattern),
                ),
            after === undefined
              ? undefined
              : or(
                  gt(users.fullName, after[0] ?? ''),
                  and(eq(users.fullName, after[0] ?? ''), gt(employees.id, after[1] ?? '')),
                ),
          ),
        )
        .orderBy(asc(users.fullName), asc(employees.id))
        .limit(query.limit + 1);
      const page = toPage(rows, query.limit, (row) => [row.fullName, row.employee.id]);
      const primaries = await this.primaryPositions(
        tx,
        companyId,
        page.data.map((row) => row.employee.id),
        await this.today(companyId),
      );
      const latest = await this.latestInvitations(
        tx,
        companyId,
        page.data.map((row) => row.employee.userId),
      );
      const avatarUrls = await Promise.all(
        page.data.map((row) => this.users.avatarUrl(row.avatarFileId)),
      );
      return {
        data: page.data.map((row, index) => ({
          employee: row.employee,
          person: {
            id: row.employee.userId,
            email: row.email,
            fullName: row.fullName,
            avatarUrl: avatarUrls[index] ?? null,
          },
          accountStatus: row.accountStatus,
          invitation: latest.get(row.employee.userId) ?? null,
          department:
            row.employee.departmentId === null ||
            row.departmentCode === null ||
            row.departmentName === null
              ? null
              : {
                  id: row.employee.departmentId,
                  code: row.departmentCode,
                  name: row.departmentName,
                  archived: row.departmentArchivedAt !== null,
                },
          primaryPosition: primaries.get(row.employee.id) ?? null,
        })),
        nextCursor: page.nextCursor,
      };
    });
  }

  /** The employee with person data, references and positions, or `undefined`. */
  async detail(companyId: string, id: string): Promise<EmployeeDetailView | undefined> {
    return this.db.withTenant(companyId, async (tx) => {
      const [row] = await tx
        .select({
          employee: employees,
          person: {
            id: users.id,
            email: users.email,
            fullName: users.fullName,
            phone: users.phone,
            avatarFileId: users.avatarFileId,
            accountStatus: users.status,
            lastLoginAt: users.lastLoginAt,
            activeEmploymentCount: users.activeEmploymentCount,
          },
          accountStatus,
          departmentCode: departments.code,
          departmentName: departments.name,
          departmentArchivedAt: departments.archivedAt,
          managerNo: managers.employeeNo,
          managerStatus: managers.status,
          managerName: managerUsers.fullName,
          locationCode: workLocations.code,
          locationName: workLocations.name,
          locationArchivedAt: workLocations.archivedAt,
        })
        .from(employees)
        .innerJoin(users, eq(users.id, employees.userId))
        .leftJoin(
          departments,
          and(
            eq(departments.companyId, employees.companyId),
            eq(departments.id, employees.departmentId),
          ),
        )
        .leftJoin(
          managers,
          and(
            eq(managers.companyId, employees.companyId),
            eq(managers.id, employees.managerEmployeeId),
          ),
        )
        .leftJoin(managerUsers, eq(managerUsers.id, managers.userId))
        .leftJoin(
          workLocations,
          and(
            eq(workLocations.companyId, employees.companyId),
            eq(workLocations.id, employees.workLocationId),
          ),
        )
        .where(and(eq(employees.companyId, companyId), eq(employees.id, id)));
      if (row === undefined) {
        return undefined;
      }
      const { employee } = row;
      const { avatarFileId, ...person } = row.person;
      return {
        employee,
        person: { ...person, avatarUrl: await this.users.avatarUrl(avatarFileId) },
        department:
          employee.departmentId === null ||
          row.departmentCode === null ||
          row.departmentName === null
            ? null
            : {
                id: employee.departmentId,
                code: row.departmentCode,
                name: row.departmentName,
                archived: row.departmentArchivedAt !== null,
              },
        manager:
          employee.managerEmployeeId === null ||
          row.managerNo === null ||
          row.managerName === null ||
          row.managerStatus === null
            ? null
            : {
                id: employee.managerEmployeeId,
                employeeNo: row.managerNo,
                fullName: row.managerName,
                status: row.managerStatus,
              },
        workLocation:
          employee.workLocationId === null || row.locationCode === null || row.locationName === null
            ? null
            : {
                id: employee.workLocationId,
                code: row.locationCode,
                name: row.locationName,
                archived: row.locationArchivedAt !== null,
              },
        positions: await this.heldPositions(tx, companyId, id, await this.today(companyId)),
        accountStatus: row.accountStatus,
        invitation:
          (await this.latestInvitations(tx, companyId, [employee.userId])).get(employee.userId) ??
          null,
      };
    });
  }

  /** The signed-in user's record in the company: the active one, else the latest ended one. */
  async ownId(companyId: string): Promise<string | undefined> {
    const userId = currentUserId();
    if (userId === null) {
      return undefined;
    }
    return this.db.withTenant(companyId, async (tx) => {
      const rows = await tx
        .select({ id: employees.id, status: employees.status, joinDate: employees.joinDate })
        .from(employees)
        .where(and(eq(employees.companyId, companyId), eq(employees.userId, userId)));
      const [own] = rows.sort(
        (a, b) =>
          Number(b.status === 'active') - Number(a.status === 'active') ||
          b.joinDate.localeCompare(a.joinDate) ||
          b.id.localeCompare(a.id),
      );
      return own?.id;
    });
  }

  /** The ID of the user's active employment in the company, if any. */
  async activeIdOfUser(companyId: string, userId: string): Promise<string | undefined> {
    return this.db.withTenant(companyId, async (tx) => {
      const [row] = await tx
        .select({ id: employees.id })
        .from(employees)
        .where(
          and(
            eq(employees.companyId, companyId),
            eq(employees.userId, userId),
            eq(employees.status, 'active'),
          ),
        );
      return row?.id;
    });
  }

  /** The user's active employments in the company (membership, ORG-03). */
  async activeEmploymentCount(userId: string, companyId: string): Promise<number> {
    return this.db.withTenant(companyId, async (tx) => {
      const [row] = await tx
        .select({ value: count() })
        .from(employees)
        .where(
          and(
            eq(employees.companyId, companyId),
            eq(employees.userId, userId),
            eq(employees.status, 'active'),
          ),
        );
      return row?.value ?? 0;
    });
  }

  /** Companies where the signed-in user is actively employed, read in the self context. */
  async ownActiveEmploymentCompanyIds(): Promise<string[]> {
    const userId = currentUserId();
    if (userId === null) {
      return [];
    }
    const rows = await this.db.withSelf((tx) =>
      tx
        .selectDistinct({ companyId: employees.companyId })
        .from(employees)
        .where(and(eq(employees.userId, userId), eq(employees.status, 'active'))),
    );
    return rows.map((row) => row.companyId);
  }

  /**
   * Companies where the signed-in user has an employment, active or ended, read in the self
   * context (PPL-02). Only which companies: the summaries are read in each company's tenant context.
   */
  async ownEmploymentCompanyIds(): Promise<string[]> {
    const userId = currentUserId();
    if (userId === null) {
      return [];
    }
    const rows = await this.db.withSelf((tx) =>
      tx
        .selectDistinct({ companyId: employees.companyId })
        .from(employees)
        .where(eq(employees.userId, userId)),
    );
    return rows.map((row) => row.companyId);
  }

  /**
   * A user's employments in one company, newest first, with the department and the primary
   * position (the active one, else the latest), in the company's tenant context (PPL-02).
   */
  async employmentsOfUser(companyId: string, userId: string): Promise<EmploymentSummaryView[]> {
    return this.db.withTenant(companyId, async (tx) => {
      const rows = await tx
        .select({
          employee: employees,
          departmentCode: departments.code,
          departmentName: departments.name,
          departmentArchivedAt: departments.archivedAt,
        })
        .from(employees)
        .leftJoin(
          departments,
          and(
            eq(departments.companyId, employees.companyId),
            eq(departments.id, employees.departmentId),
          ),
        )
        .where(and(eq(employees.companyId, companyId), eq(employees.userId, userId)))
        .orderBy(desc(employees.joinDate), desc(employees.id));
      if (rows.length === 0) {
        return [];
      }
      const today = await this.today(companyId);
      const primaries = await tx
        .select({
          employeeId: employeePositions.employeeId,
          startDate: employeePositions.startDate,
          endDate: employeePositions.endDate,
          id: positions.id,
          code: positions.code,
          title: positions.title,
          archivedAt: positions.archivedAt,
        })
        .from(employeePositions)
        .innerJoin(
          positions,
          and(
            eq(positions.companyId, employeePositions.companyId),
            eq(positions.id, employeePositions.positionId),
          ),
        )
        .where(
          and(
            eq(employeePositions.companyId, companyId),
            inArray(
              employeePositions.employeeId,
              rows.map((row) => row.employee.id),
            ),
            eq(employeePositions.isPrimary, true),
          ),
        );
      return rows.map((row) => {
        const [primary] = primaries
          .filter((item) => item.employeeId === row.employee.id)
          .sort(
            (a, b) =>
              Number(isPositionActive(b.endDate, today)) -
                Number(isPositionActive(a.endDate, today)) ||
              b.startDate.localeCompare(a.startDate),
          );
        return {
          employee: row.employee,
          department:
            row.employee.departmentId === null ||
            row.departmentCode === null ||
            row.departmentName === null
              ? null
              : {
                  id: row.employee.departmentId,
                  code: row.departmentCode,
                  name: row.departmentName,
                  archived: row.departmentArchivedAt !== null,
                },
          primaryPosition:
            primary === undefined
              ? null
              : {
                  id: primary.id,
                  code: primary.code,
                  title: primary.title,
                  archived: primary.archivedAt !== null,
                },
        };
      });
    });
  }

  /** Active employees using a structure record (ORG-05, ORG-06 in-use checks). */
  async countActiveEmployees(use: StructureUse, companyId: string, id: string): Promise<number> {
    if (use === 'department') {
      return this.db.withTenant(companyId, async (tx) => {
        const [row] = await tx
          .select({ value: count() })
          .from(employees)
          .where(
            and(
              eq(employees.companyId, companyId),
              eq(employees.departmentId, id),
              eq(employees.status, 'active'),
            ),
          );
        return row?.value ?? 0;
      });
    }
    const positionIds =
      use === 'position' ? [id] : await this.positionsService.idsByJobLevel(companyId, id);
    if (positionIds.length === 0) {
      return 0;
    }
    const today = await this.today(companyId);
    return this.db.withTenant(companyId, async (tx) => {
      const [row] = await tx
        .select({ value: countDistinct(employees.id) })
        .from(employeePositions)
        .innerJoin(
          employees,
          and(
            eq(employees.companyId, employeePositions.companyId),
            eq(employees.id, employeePositions.employeeId),
          ),
        )
        .where(
          and(
            eq(employeePositions.companyId, companyId),
            inArray(employeePositions.positionId, positionIds),
            or(isNull(employeePositions.endDate), gt(employeePositions.endDate, today)),
            eq(employees.status, 'active'),
          ),
        );
      return row?.value ?? 0;
    });
  }

  /** Whether the employee is active in the company, locking the row against a concurrent end. */
  async lockActiveEmployee(companyId: string, employeeId: string): Promise<boolean> {
    return this.db.withTenant(companyId, async (tx) => {
      const [row] = await tx
        .select({ id: employees.id })
        .from(employees)
        .where(
          and(
            eq(employees.companyId, companyId),
            eq(employees.id, employeeId),
            eq(employees.status, 'active'),
          ),
        )
        .for('share');
      return row !== undefined;
    });
  }

  /**
   * Employments of the company that overlap a date range (joined on or before its end, not ended
   * before its start), any status, in ID order (ATT-07 day computation).
   */
  async employmentsOverlapping(
    companyId: string,
    from: string,
    to: string,
  ): Promise<EmployeeRow[]> {
    return this.db.withTenant(companyId, (tx) =>
      tx
        .select()
        .from(employees)
        .where(
          and(
            eq(employees.companyId, companyId),
            lte(employees.joinDate, to),
            or(isNull(employees.endDate), gte(employees.endDate, from)),
          ),
        )
        .orderBy(asc(employees.id)),
    );
  }

  /** Employees of the company by ID (any status), without a lock. */
  async rowsByIds(companyId: string, ids: readonly string[]): Promise<EmployeeRow[]> {
    if (ids.length === 0) {
      return [];
    }
    return this.db.withTenant(companyId, (tx) =>
      tx
        .select()
        .from(employees)
        .where(and(eq(employees.companyId, companyId), inArray(employees.id, [...ids])))
        .orderBy(asc(employees.id)),
    );
  }

  /**
   * Employees of the company by ID (any status), locked `FOR UPDATE` for the caller's transaction,
   * in ID order so concurrent callers cannot deadlock. Attendance serializes an employee's schedule
   * assignments (ATT-02) and clock events (ATT-04) on this lock.
   */
  async lockForUpdate(companyId: string, ids: readonly string[]): Promise<EmployeeRow[]> {
    if (ids.length === 0) {
      return [];
    }
    return this.db.withTenant(companyId, (tx) =>
      tx
        .select()
        .from(employees)
        .where(and(eq(employees.companyId, companyId), inArray(employees.id, [...ids])))
        .orderBy(asc(employees.id))
        .for('update'),
    );
  }

  /**
   * The managers above an employee in the company, nearest first, at most ten levels (APR-01
   * manager steps), each with their user and status.
   */
  async managerChain(
    companyId: string,
    employeeId: string,
  ): Promise<{ employeeId: string; userId: string; status: EmploymentStatus }[]> {
    return this.db.withTenant(companyId, async (tx) => {
      const result = await tx.execute<{
        id: string;
        user_id: string;
        status: EmploymentStatus;
      }>(sql`
        with recursive chain (id, manager_id, depth) as (
          select ${employees.id}, ${employees.managerEmployeeId}, 0
            from ${employees}
           where ${employees.companyId} = ${companyId} and ${employees.id} = ${employeeId}
          union all
          select e.id, e.manager_employee_id, chain.depth + 1
            from ${employees} e
            join chain on e.id = chain.manager_id
           where e.company_id = ${companyId}
             and chain.depth < 10
        )
        select c.id, e.user_id, e.status
          from chain c
          join ${employees} e on e.company_id = ${companyId} and e.id = c.id
         where c.depth > 0
         order by c.depth`);
      return result.rows.map((row) => ({
        employeeId: row.id,
        userId: row.user_id,
        status: row.status,
      }));
    });
  }

  /**
   * Users with an active employment in the company who hold the position on `date`, as a primary
   * or concurrent position (APR-01 position steps).
   */
  async positionHolderUserIds(
    companyId: string,
    positionId: string,
    date: string,
  ): Promise<string[]> {
    return this.db.withTenant(companyId, async (tx) => {
      const rows = await tx
        .selectDistinct({ userId: employees.userId })
        .from(employeePositions)
        .innerJoin(
          employees,
          and(
            eq(employees.companyId, employeePositions.companyId),
            eq(employees.id, employeePositions.employeeId),
          ),
        )
        .where(
          and(
            eq(employeePositions.companyId, companyId),
            eq(employeePositions.positionId, positionId),
            eq(employees.status, 'active'),
            lte(employeePositions.startDate, date),
            or(isNull(employeePositions.endDate), gt(employeePositions.endDate, date)),
          ),
        );
      return rows.map((row) => row.userId);
    });
  }

  /** Whether the employee has active direct reports (APR-02 `canApprove`). */
  async hasActiveReports(companyId: string, employeeId: string): Promise<boolean> {
    return this.db.withTenant(companyId, async (tx) => {
      const [row] = await tx
        .select({ id: employees.id })
        .from(employees)
        .where(
          and(
            eq(employees.companyId, companyId),
            eq(employees.managerEmployeeId, employeeId),
            eq(employees.status, 'active'),
          ),
        )
        .limit(1);
      return row !== undefined;
    });
  }

  /** The active employee record of each user that has one in the company, by user ID. */
  async activeEmployeeIdsByUser(
    companyId: string,
    userIds: readonly string[],
  ): Promise<Map<string, string>> {
    if (userIds.length === 0) {
      return new Map();
    }
    return this.db.withTenant(companyId, async (tx) => {
      const rows = await tx
        .select({ id: employees.id, userId: employees.userId })
        .from(employees)
        .where(
          and(
            eq(employees.companyId, companyId),
            inArray(employees.userId, [...new Set(userIds)]),
            eq(employees.status, 'active'),
          ),
        );
      return new Map(rows.map((row) => [row.userId, row.id]));
    });
  }

  /** Summaries of employees of the company. */
  async refs(companyId: string, ids: readonly string[]): Promise<Map<string, EmployeeRef>> {
    if (ids.length === 0) {
      return new Map();
    }
    return this.db.withTenant(companyId, async (tx) => {
      const rows = await tx
        .select({
          id: employees.id,
          employeeNo: employees.employeeNo,
          status: employees.status,
          fullName: users.fullName,
        })
        .from(employees)
        .innerJoin(users, eq(users.id, employees.userId))
        .where(and(eq(employees.companyId, companyId), inArray(employees.id, [...ids])));
      return new Map(rows.map((row) => [row.id, row]));
    });
  }

  /** The latest invitation per user in the company, with the effective status. */
  private async latestInvitations(
    tx: Transaction,
    companyId: string,
    userIds: readonly string[],
  ): Promise<Map<string, InvitationRef>> {
    if (userIds.length === 0) {
      return new Map();
    }
    const rows = await tx
      .selectDistinctOn([invitations.userId], {
        userId: invitations.userId,
        id: invitations.id,
        status: invitations.status,
        expiresAt: invitations.expiresAt,
        sentAt: invitations.sentAt,
      })
      .from(invitations)
      .where(and(eq(invitations.companyId, companyId), inArray(invitations.userId, [...userIds])))
      .orderBy(invitations.userId, desc(invitations.sentAt), desc(invitations.id));
    const now = new Date();
    return new Map(
      rows.map((row) => [
        row.userId,
        {
          id: row.id,
          status: effectiveInvitationStatus(row, now),
          sentAt: row.sentAt,
          expiresAt: row.expiresAt,
        },
      ]),
    );
  }

  private async heldPositions(
    tx: Transaction,
    companyId: string,
    employeeId: string,
    today: string,
  ): Promise<HeldPositionView[]> {
    const rows = await tx
      .select({
        row: employeePositions,
        code: positions.code,
        title: positions.title,
        archivedAt: positions.archivedAt,
      })
      .from(employeePositions)
      .innerJoin(
        positions,
        and(
          eq(positions.companyId, employeePositions.companyId),
          eq(positions.id, employeePositions.positionId),
        ),
      )
      .where(
        and(
          eq(employeePositions.companyId, companyId),
          eq(employeePositions.employeeId, employeeId),
        ),
      );
    return rows
      .map((item) => ({
        row: item.row,
        position: {
          id: item.row.positionId,
          code: item.code,
          title: item.title,
          archived: item.archivedAt !== null,
        },
        active: isPositionActive(item.row.endDate, today),
      }))
      .sort(
        (a, b) =>
          Number(b.active) - Number(a.active) ||
          Number(b.row.isPrimary) - Number(a.row.isPrimary) ||
          b.row.startDate.localeCompare(a.row.startDate) ||
          b.row.id.localeCompare(a.row.id),
      );
  }

  private async primaryPositions(
    tx: Transaction,
    companyId: string,
    employeeIds: readonly string[],
    today: string,
  ): Promise<Map<string, PositionRef>> {
    if (employeeIds.length === 0) {
      return new Map();
    }
    const rows = await tx
      .select({
        employeeId: employeePositions.employeeId,
        startDate: employeePositions.startDate,
        id: positions.id,
        code: positions.code,
        title: positions.title,
        archivedAt: positions.archivedAt,
      })
      .from(employeePositions)
      .innerJoin(
        positions,
        and(
          eq(positions.companyId, employeePositions.companyId),
          eq(positions.id, employeePositions.positionId),
        ),
      )
      .where(
        and(
          eq(employeePositions.companyId, companyId),
          inArray(employeePositions.employeeId, [...employeeIds]),
          eq(employeePositions.isPrimary, true),
          or(isNull(employeePositions.endDate), gt(employeePositions.endDate, today)),
        ),
      )
      .orderBy(asc(employeePositions.startDate));
    const byEmployee = new Map<string, PositionRef>();
    for (const row of rows) {
      byEmployee.set(row.employeeId, {
        id: row.id,
        code: row.code,
        title: row.title,
        archived: row.archivedAt !== null,
      });
    }
    return byEmployee;
  }
}
