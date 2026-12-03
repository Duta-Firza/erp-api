import { Injectable } from '@nestjs/common';
import { and, asc, eq, gt, ilike, inArray, isNull, or, type SQL, sql } from 'drizzle-orm';
import { decodeCursor, toPage } from '../../common/pagination/cursor';
import { DbContext, type Transaction } from '../../db/db-context';
import { escapeLike } from '../../db/errors';
import {
  departments,
  type EmployeeRow,
  employeePositions,
  employees,
  positions,
  users,
  workLocations,
} from '../../db/schema';
import { UsersService } from '../../iam/users/users.service';
import { DepartmentsService } from '../../org/departments/departments.service';
import { EmployeeReader, type PositionRef, type Ref } from '../employees/employee-reader';
import { MANAGER_CHAIN_DEPTH } from './visibility';

/** One person in the directory (PPL-03): public fields only. */
export interface DirectoryCardView {
  readonly employeeId: string;
  readonly fullName: string;
  readonly avatarUrl: string | null;
  readonly department: Ref | null;
  readonly primaryPosition: PositionRef | null;
}

export interface DirectoryQuery {
  readonly query?: string | undefined;
  readonly departmentId?: string | undefined;
  readonly workLocationId?: string | undefined;
  readonly limit: number;
  readonly cursor?: string | undefined;
}

/** The person behind a profile, with the person fields the profile may show. */
export interface DirectoryProfileView {
  readonly employee: EmployeeRow;
  readonly card: DirectoryCardView;
  readonly email: string;
  /** Only when the person shows it in the directory (PPL-05). */
  readonly phone: string | null;
  readonly positions: { position: PositionRef; isPrimary: boolean }[];
  /** The department's ancestors, root first, ending with the department itself. */
  readonly departmentPath: { id: string; name: string }[];
  readonly workLocation: Ref | null;
  readonly manager: DirectoryCardView | null;
  readonly directReports: DirectoryCardView[];
  /** The target's managers, nearest first, at most ten levels. */
  readonly managerChain: string[];
}

/**
 * Reads the employee directory (PPL-03) in the request's tenant transaction. Person fields come
 * from a read-only display join on `users` (ADR 0010); the reporting line is walked with
 * recursive queries limited to ten levels.
 */
@Injectable()
export class DirectoryReader {
  constructor(
    private readonly db: DbContext,
    private readonly reader: EmployeeReader,
    private readonly users: UsersService,
    private readonly departmentsService: DepartmentsService,
  ) {}

  /**
   * Active employees, ordered by name then ID, searchable (case-insensitive) on the name, the
   * primary position title and the department name.
   */
  async list(
    companyId: string,
    query: DirectoryQuery,
  ): Promise<{ data: DirectoryCardView[]; nextCursor: string | null }> {
    const after = query.cursor === undefined ? undefined : decodeCursor(query.cursor, 2);
    const pattern =
      query.query === undefined || query.query === '' ? undefined : `%${escapeLike(query.query)}%`;
    return this.db.withTenant(companyId, async (tx) => {
      const today = await this.reader.today(companyId);
      const rows = await tx
        .select({ id: employees.id, fullName: users.fullName })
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
            eq(employees.status, 'active'),
            query.departmentId === undefined
              ? undefined
              : eq(employees.departmentId, query.departmentId),
            query.workLocationId === undefined
              ? undefined
              : eq(employees.workLocationId, query.workLocationId),
            pattern === undefined
              ? undefined
              : or(
                  ilike(users.fullName, pattern),
                  ilike(departments.name, pattern),
                  primaryTitleMatches(companyId, today, pattern),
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
      const page = toPage(rows, query.limit, (row) => [row.fullName, row.id]);
      const cards = await this.cards(
        tx,
        companyId,
        page.data.map((row) => row.id),
      );
      return {
        data: page.data.flatMap((row) => cards.get(row.id) ?? []),
        nextCursor: page.nextCursor,
      };
    });
  }

  /** The profile of an employee of the company (active or ended), or `undefined`. */
  async profile(companyId: string, employeeId: string): Promise<DirectoryProfileView | undefined> {
    return this.db.withTenant(companyId, async (tx) => {
      const [row] = await tx
        .select({
          employee: employees,
          email: users.email,
          phone: users.phone,
          showPhone: users.showPhoneInDirectory,
          locationCode: workLocations.code,
          locationName: workLocations.name,
          locationArchivedAt: workLocations.archivedAt,
        })
        .from(employees)
        .innerJoin(users, eq(users.id, employees.userId))
        .leftJoin(
          workLocations,
          and(
            eq(workLocations.companyId, employees.companyId),
            eq(workLocations.id, employees.workLocationId),
          ),
        )
        .where(and(eq(employees.companyId, companyId), eq(employees.id, employeeId)));
      if (row === undefined) {
        return undefined;
      }
      const { employee } = row;
      const today = await this.reader.today(companyId);
      const reports = await tx
        .select({ id: employees.id })
        .from(employees)
        .innerJoin(users, eq(users.id, employees.userId))
        .where(
          and(
            eq(employees.companyId, companyId),
            eq(employees.managerEmployeeId, employee.id),
            eq(employees.status, 'active'),
          ),
        )
        .orderBy(asc(users.fullName), asc(employees.id));
      const cards = await this.cards(tx, companyId, [
        employee.id,
        ...(employee.managerEmployeeId === null ? [] : [employee.managerEmployeeId]),
        ...reports.map((report) => report.id),
      ]);
      const card = cards.get(employee.id);
      if (card === undefined) {
        return undefined;
      }
      return {
        employee,
        card,
        email: row.email,
        phone: row.showPhone ? row.phone : null,
        positions: await this.activePositions(tx, companyId, employee.id, today),
        departmentPath: await this.departmentPath(companyId, employee.departmentId),
        workLocation:
          employee.workLocationId === null || row.locationCode === null || row.locationName === null
            ? null
            : {
                id: employee.workLocationId,
                code: row.locationCode,
                name: row.locationName,
                archived: row.locationArchivedAt !== null,
              },
        manager:
          employee.managerEmployeeId === null
            ? null
            : (cards.get(employee.managerEmployeeId) ?? null),
        directReports: reports.flatMap((report) => cards.get(report.id) ?? []),
        managerChain: await this.managerChain(tx, companyId, employee.id),
      };
    });
  }

  /** The active employment of a user in the company, if any. */
  async activeEmployeeIdOf(companyId: string, userId: string): Promise<string | undefined> {
    return this.reader.activeIdOfUser(companyId, userId);
  }

  /**
   * The active reports of a manager (PPL-03 "Tim saya"): direct only, or down to ten levels.
   * Ordered by name. Each comes with its depth (1 for a direct report).
   */
  async team(
    companyId: string,
    managerId: string,
    include: 'direct' | 'all',
  ): Promise<{ card: DirectoryCardView; employee: EmployeeRow; isDirect: boolean }[]> {
    return this.db.withTenant(companyId, async (tx) => {
      const maxDepth = include === 'direct' ? 1 : MANAGER_CHAIN_DEPTH;
      const result = await tx.execute<{ id: string; depth: number }>(sql`
        with recursive team (id, depth) as (
          select ${employees.id}, 1
            from ${employees}
           where ${employees.companyId} = ${companyId}
             and ${employees.managerEmployeeId} = ${managerId}
             and ${employees.status} = 'active'
          union all
          select e.id, team.depth + 1
            from ${employees} e
            join team on e.manager_employee_id = team.id
           where e.company_id = ${companyId}
             and e.status = 'active'
             and team.depth < ${maxDepth}
        )
        select id, min(depth)::int as depth from team group by id`);
      const depthOf = new Map(result.rows.map((row) => [row.id, Number(row.depth)]));
      if (depthOf.size === 0) {
        return [];
      }
      const rows = await tx
        .select({ employee: employees, fullName: users.fullName })
        .from(employees)
        .innerJoin(users, eq(users.id, employees.userId))
        .where(and(eq(employees.companyId, companyId), inArray(employees.id, [...depthOf.keys()])))
        .orderBy(asc(users.fullName), asc(employees.id));
      const cards = await this.cards(
        tx,
        companyId,
        rows.map((row) => row.employee.id),
      );
      return rows.flatMap((row) => {
        const card = cards.get(row.employee.id);
        return card === undefined
          ? []
          : [{ card, employee: row.employee, isDirect: depthOf.get(row.employee.id) === 1 }];
      });
    });
  }

  /** Directory cards of employees of the company, by employee ID (any status). */
  async cardsFor(
    companyId: string,
    ids: readonly string[],
  ): Promise<Map<string, DirectoryCardView>> {
    return this.db.withTenant(companyId, (tx) => this.cards(tx, companyId, ids));
  }

  /** The managers above an employee, nearest first, at most ten levels (no cycles can exist). */
  private async managerChain(
    tx: Transaction,
    companyId: string,
    employeeId: string,
  ): Promise<string[]> {
    const result = await tx.execute<{ id: string; depth: number }>(sql`
      with recursive chain (id, manager_id, depth) as (
        select ${employees.id}, ${employees.managerEmployeeId}, 0
          from ${employees}
         where ${employees.companyId} = ${companyId} and ${employees.id} = ${employeeId}
        union all
        select e.id, e.manager_employee_id, chain.depth + 1
          from ${employees} e
          join chain on e.id = chain.manager_id
         where e.company_id = ${companyId}
           and chain.depth < ${MANAGER_CHAIN_DEPTH}
      )
      select id, depth from chain where depth > 0 order by depth`);
    return result.rows.map((row) => row.id);
  }

  /** Directory cards of employees of the company, by employee ID. */
  private async cards(
    tx: Transaction,
    companyId: string,
    ids: readonly string[],
  ): Promise<Map<string, DirectoryCardView>> {
    if (ids.length === 0) {
      return new Map();
    }
    const rows = await tx
      .select({
        id: employees.id,
        fullName: users.fullName,
        avatarFileId: users.avatarFileId,
        departmentId: employees.departmentId,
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
      .where(and(eq(employees.companyId, companyId), inArray(employees.id, [...new Set(ids)])));
    const today = await this.reader.today(companyId);
    const primaries = await this.primaryPositions(
      tx,
      companyId,
      rows.map((row) => row.id),
      today,
    );
    const cards = await Promise.all(
      rows.map(
        async (row): Promise<[string, DirectoryCardView]> => [
          row.id,
          {
            employeeId: row.id,
            fullName: row.fullName,
            avatarUrl: await this.users.avatarUrl(row.avatarFileId),
            department:
              row.departmentId === null ||
              row.departmentCode === null ||
              row.departmentName === null
                ? null
                : {
                    id: row.departmentId,
                    code: row.departmentCode,
                    name: row.departmentName,
                    archived: row.departmentArchivedAt !== null,
                  },
            primaryPosition: primaries.get(row.id) ?? null,
          },
        ],
      ),
    );
    return new Map(cards);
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

  /** Active positions, the primary first, then by title. */
  private async activePositions(
    tx: Transaction,
    companyId: string,
    employeeId: string,
    today: string,
  ): Promise<{ position: PositionRef; isPrimary: boolean }[]> {
    const rows = await tx
      .select({
        isPrimary: employeePositions.isPrimary,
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
          eq(employeePositions.employeeId, employeeId),
          or(isNull(employeePositions.endDate), gt(employeePositions.endDate, today)),
        ),
      );
    return rows
      .map((row) => ({
        position: {
          id: row.id,
          code: row.code,
          title: row.title,
          archived: row.archivedAt !== null,
        },
        isPrimary: row.isPrimary,
      }))
      .sort(
        (a, b) =>
          Number(b.isPrimary) - Number(a.isPrimary) ||
          a.position.title.localeCompare(b.position.title),
      );
  }

  private async departmentPath(
    companyId: string,
    departmentId: string | null,
  ): Promise<{ id: string; name: string }[]> {
    if (departmentId === null) {
      return [];
    }
    const all = await this.departmentsService.list(companyId, { includeArchived: true });
    const byId = new Map(all.map((row) => [row.id, row]));
    const path: { id: string; name: string }[] = [];
    let current = byId.get(departmentId);
    while (current !== undefined && path.length <= MANAGER_CHAIN_DEPTH * 2) {
      path.unshift({ id: current.id, name: current.name });
      current = current.parentId === null ? undefined : byId.get(current.parentId);
    }
    return path;
  }
}

/** The employee's active primary position title matches (a correlated `exists`). */
function primaryTitleMatches(companyId: string, today: string, pattern: string): SQL {
  return sql`exists (
    select 1
      from ${employeePositions} ep
      join ${positions} p on p.company_id = ep.company_id and p.id = ep.position_id
     where ep.company_id = ${companyId}
       and ep.employee_id = ${employees.id}
       and ep.is_primary
       and (ep.end_date is null or ep.end_date > ${today})
       and p.title ilike ${pattern}
  )`;
}
