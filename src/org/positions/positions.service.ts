import { Injectable } from '@nestjs/common';
import { and, asc, eq, gt, ilike, inArray, isNull, or } from 'drizzle-orm';
import { currentUserId } from '../../common/context/request-context';
import { decodeCursor, toPage } from '../../common/pagination/cursor';
import { conflictProblem, fieldProblem, notFoundProblem } from '../../common/problem/problems';
import { DbContext, type Transaction } from '../../db/db-context';
import { escapeLike, uniqueViolationConstraint } from '../../db/errors';
import { departments, jobLevels, type PositionRow, positions } from '../../db/schema';
import { AuditService } from '../../platform/audit/audit.service';
import { createdValues, diffChanges, hasChanges } from '../../platform/audit/audit-changes';
import { EmployeeLookup } from '../structure/employee-lookup';

export interface PositionInput {
  readonly title: string;
  readonly code: string;
  readonly departmentId?: string | null | undefined;
  readonly jobLevelId?: string | null | undefined;
}

export type PositionPatch = Partial<PositionInput>;

export interface PositionQuery {
  readonly departmentId?: string | undefined;
  readonly query?: string | undefined;
  readonly includeArchived?: boolean | undefined;
  readonly limit: number;
  readonly cursor?: string | undefined;
}

/** A position with summaries of its department and job level. */
export interface PositionView {
  readonly position: PositionRow;
  readonly department: { id: string; code: string; name: string; archived: boolean } | null;
  readonly jobLevel: { id: string; name: string; rank: number; archived: boolean } | null;
}

/**
 * Positions (ORG-06), a tenant table. Every method runs in the company's tenant context and joins
 * the request's tenant transaction. A new department or job level must be an active record of the
 * same company; existing links to records archived later are kept.
 */
@Injectable()
export class PositionsService {
  constructor(
    private readonly db: DbContext,
    private readonly audit: AuditService,
    private readonly employees: EmployeeLookup,
  ) {}

  /** Ordered by title, then ID. Active positions only, unless `includeArchived`. */
  /** Every position of the company by code, archived ones flagged (PPL-04 import checks). */
  async codes(
    companyId: string,
  ): Promise<{ id: string; code: string; title: string; archived: boolean }[]> {
    const rows = await this.db.withTenant(companyId, (tx) =>
      tx
        .select({
          id: positions.id,
          code: positions.code,
          title: positions.title,
          archivedAt: positions.archivedAt,
        })
        .from(positions)
        .where(eq(positions.companyId, companyId))
        .orderBy(asc(positions.code)),
    );
    return rows.map(({ archivedAt, ...row }) => ({ ...row, archived: archivedAt !== null }));
  }

  async list(
    companyId: string,
    query: PositionQuery,
  ): Promise<{ data: PositionView[]; nextCursor: string | null }> {
    const after = query.cursor === undefined ? undefined : decodeCursor(query.cursor, 2);
    const pattern =
      query.query === undefined || query.query === '' ? undefined : `%${escapeLike(query.query)}%`;
    return this.db.withTenant(companyId, async (tx) => {
      const rows = await this.selectViews(tx)
        .where(
          and(
            eq(positions.companyId, companyId),
            query.includeArchived === true ? undefined : isNull(positions.archivedAt),
            query.departmentId === undefined
              ? undefined
              : eq(positions.departmentId, query.departmentId),
            pattern === undefined
              ? undefined
              : or(ilike(positions.title, pattern), ilike(positions.code, pattern)),
            after === undefined
              ? undefined
              : or(
                  gt(positions.title, after[0] ?? ''),
                  and(eq(positions.title, after[0] ?? ''), gt(positions.id, after[1] ?? '')),
                ),
          ),
        )
        .orderBy(asc(positions.title), asc(positions.id))
        .limit(query.limit + 1);
      return toPage(rows.map(toView), query.limit, (row) => [row.position.title, row.position.id]);
    });
  }

  /** The position (archived or not), or `undefined` when it is not in the company. */
  async find(companyId: string, id: string): Promise<PositionRow | undefined> {
    return this.db.withTenant(companyId, async (tx) => {
      const [row] = await tx
        .select()
        .from(positions)
        .where(and(eq(positions.companyId, companyId), eq(positions.id, id)));
      return row;
    });
  }

  /**
   * An active position of the company for a new reference (a position an employee takes), locked
   * against a concurrent archive. Field errors on `path`: `POSITION_NOT_FOUND`, `POSITION_ARCHIVED`.
   */
  async requireActive(companyId: string, id: string, path: string): Promise<PositionRow> {
    return this.db.withTenant(companyId, async (tx) => {
      const [row] = await tx
        .select()
        .from(positions)
        .where(and(eq(positions.companyId, companyId), eq(positions.id, id)))
        .for('share');
      if (row === undefined) {
        throw fieldProblem('POSITION_NOT_FOUND', path, 'No such position in this company.');
      }
      if (row.archivedAt !== null) {
        throw fieldProblem('POSITION_ARCHIVED', path, 'The position is archived.');
      }
      return row;
    });
  }

  /** IDs of the company's positions at the job level (archived ones included). */
  async idsByJobLevel(companyId: string, jobLevelId: string): Promise<string[]> {
    return this.db.withTenant(companyId, async (tx) => {
      const rows = await tx
        .select({ id: positions.id })
        .from(positions)
        .where(and(eq(positions.companyId, companyId), eq(positions.jobLevelId, jobLevelId)));
      return rows.map((row) => row.id);
    });
  }

  /** Summaries of the given positions of the company. */
  async refs(
    companyId: string,
    ids: readonly string[],
  ): Promise<Map<string, { id: string; code: string; title: string; archived: boolean }>> {
    if (ids.length === 0) {
      return new Map();
    }
    return this.db.withTenant(companyId, async (tx) => {
      const rows = await tx
        .select()
        .from(positions)
        .where(and(eq(positions.companyId, companyId), inArray(positions.id, [...ids])));
      return new Map(
        rows.map((row) => [
          row.id,
          { id: row.id, code: row.code, title: row.title, archived: row.archivedAt !== null },
        ]),
      );
    });
  }

  /** The position with its summaries, or `404 NOT_FOUND`. */
  async get(companyId: string, id: string): Promise<PositionView> {
    return this.db.withTenant(companyId, async (tx) => {
      const [row] = await this.selectViews(tx).where(
        and(eq(positions.companyId, companyId), eq(positions.id, id)),
      );
      if (row === undefined) {
        throw notFound();
      }
      return toView(row);
    });
  }

  async create(companyId: string, input: PositionInput): Promise<PositionView> {
    return this.db.withTenant(companyId, async (tx) => {
      await this.requireFreeCode(tx, companyId, input.code);
      await this.requireLinks(tx, companyId, input);
      const actor = currentUserId();
      const row = await writeOrMapConflict(() =>
        tx
          .insert(positions)
          .values({
            companyId,
            title: input.title,
            code: input.code,
            departmentId: input.departmentId ?? null,
            jobLevelId: input.jobLevelId ?? null,
            createdBy: actor,
            updatedBy: actor,
          })
          .returning(),
      );
      await this.audit.record({
        entityType: 'position',
        entityId: row.id,
        action: 'create',
        companyId,
        changes: createdValues(auditedFields(row)),
      });
      return this.get(companyId, row.id);
    });
  }

  async update(companyId: string, id: string, patch: PositionPatch): Promise<PositionView> {
    return this.db.withTenant(companyId, async (tx) => {
      const before = await this.lock(tx, companyId, id);
      if (patch.code !== undefined && patch.code !== before.code) {
        await this.requireFreeCode(tx, companyId, patch.code);
      }
      await this.requireLinks(tx, companyId, {
        departmentId: patch.departmentId === before.departmentId ? undefined : patch.departmentId,
        jobLevelId: patch.jobLevelId === before.jobLevelId ? undefined : patch.jobLevelId,
      });
      const fields = defined(patch);
      const changes = diffChanges(auditedFields(before), fields);
      if (hasChanges(changes)) {
        await writeOrMapConflict(() =>
          tx
            .update(positions)
            .set({ ...fields, updatedAt: new Date(), updatedBy: currentUserId() })
            .where(and(eq(positions.companyId, companyId), eq(positions.id, id)))
            .returning(),
        );
        await this.audit.record({
          entityType: 'position',
          entityId: id,
          action: 'update',
          companyId,
          changes,
        });
      }
      return this.get(companyId, id);
    });
  }

  /** Archives the position. `409 POSITION_IN_USE` while active employees hold it. */
  async archive(companyId: string, id: string): Promise<PositionView> {
    return this.db.withTenant(companyId, async (tx) => {
      const before = await this.lock(tx, companyId, id);
      if (before.archivedAt !== null) {
        throw conflictProblem('POSITION_ALREADY_ARCHIVED', 'The position is archived.');
      }
      const activeEmployees = await this.employees.countActiveEmployees('position', companyId, id);
      if (activeEmployees > 0) {
        throw conflictProblem('POSITION_IN_USE', 'Active employees hold this position.', {
          activeEmployees,
        });
      }
      await this.setArchivedAt(tx, companyId, before, new Date());
      return this.get(companyId, id);
    });
  }

  async restore(companyId: string, id: string): Promise<PositionView> {
    return this.db.withTenant(companyId, async (tx) => {
      const before = await this.lock(tx, companyId, id);
      if (before.archivedAt === null) {
        throw conflictProblem('POSITION_NOT_ARCHIVED', 'The position is not archived.');
      }
      await this.setArchivedAt(tx, companyId, before, null);
      return this.get(companyId, id);
    });
  }

  private async setArchivedAt(
    tx: Transaction,
    companyId: string,
    before: PositionRow,
    archivedAt: Date | null,
  ): Promise<void> {
    const [after] = await tx
      .update(positions)
      .set({ archivedAt, updatedAt: new Date(), updatedBy: currentUserId() })
      .where(and(eq(positions.companyId, companyId), eq(positions.id, before.id)))
      .returning();
    if (after === undefined) {
      throw notFound();
    }
    await this.audit.record({
      entityType: 'position',
      entityId: before.id,
      action: archivedAt === null ? 'restore' : 'archive',
      companyId,
      changes: diffChanges(before, { archivedAt: after.archivedAt }),
    });
  }

  private selectViews(tx: Transaction) {
    return tx
      .select({
        position: positions,
        departmentId: departments.id,
        departmentCode: departments.code,
        departmentName: departments.name,
        departmentArchivedAt: departments.archivedAt,
        jobLevelId: jobLevels.id,
        jobLevelName: jobLevels.name,
        jobLevelRank: jobLevels.rank,
        jobLevelArchivedAt: jobLevels.archivedAt,
      })
      .from(positions)
      .leftJoin(
        departments,
        and(
          eq(departments.companyId, positions.companyId),
          eq(departments.id, positions.departmentId),
        ),
      )
      .leftJoin(
        jobLevels,
        and(eq(jobLevels.companyId, positions.companyId), eq(jobLevels.id, positions.jobLevelId)),
      );
  }

  private async lock(tx: Transaction, companyId: string, id: string): Promise<PositionRow> {
    const [row] = await tx
      .select()
      .from(positions)
      .where(and(eq(positions.companyId, companyId), eq(positions.id, id)))
      .for('update');
    if (row === undefined) {
      throw notFound();
    }
    return row;
  }

  /** New links must be active records of the company (locked against archiving meanwhile). */
  private async requireLinks(
    tx: Transaction,
    companyId: string,
    links: { departmentId?: string | null | undefined; jobLevelId?: string | null | undefined },
  ): Promise<void> {
    if (links.departmentId != null) {
      const [department] = await tx
        .select({ archivedAt: departments.archivedAt })
        .from(departments)
        .where(and(eq(departments.companyId, companyId), eq(departments.id, links.departmentId)))
        .for('share');
      if (department === undefined) {
        throw fieldProblem('DEPARTMENT_NOT_FOUND', 'departmentId', 'No such department.');
      }
      if (department.archivedAt !== null) {
        throw fieldProblem('DEPARTMENT_ARCHIVED', 'departmentId', 'The department is archived.');
      }
    }
    if (links.jobLevelId != null) {
      const [level] = await tx
        .select({ archivedAt: jobLevels.archivedAt })
        .from(jobLevels)
        .where(and(eq(jobLevels.companyId, companyId), eq(jobLevels.id, links.jobLevelId)))
        .for('share');
      if (level === undefined) {
        throw fieldProblem('JOB_LEVEL_NOT_FOUND', 'jobLevelId', 'No such job level.');
      }
      if (level.archivedAt !== null) {
        throw fieldProblem('JOB_LEVEL_ARCHIVED', 'jobLevelId', 'The job level is archived.');
      }
    }
  }

  private async requireFreeCode(tx: Transaction, companyId: string, code: string): Promise<void> {
    const [taken] = await tx
      .select({ id: positions.id })
      .from(positions)
      .where(and(eq(positions.companyId, companyId), eq(positions.code, code)));
    if (taken !== undefined) {
      throw codeTaken();
    }
  }
}

function toView(row: {
  position: PositionRow;
  departmentId: string | null;
  departmentCode: string | null;
  departmentName: string | null;
  departmentArchivedAt: Date | null;
  jobLevelId: string | null;
  jobLevelName: string | null;
  jobLevelRank: number | null;
  jobLevelArchivedAt: Date | null;
}): PositionView {
  return {
    position: row.position,
    department:
      row.departmentId === null || row.departmentCode === null || row.departmentName === null
        ? null
        : {
            id: row.departmentId,
            code: row.departmentCode,
            name: row.departmentName,
            archived: row.departmentArchivedAt !== null,
          },
    jobLevel:
      row.jobLevelId === null || row.jobLevelName === null || row.jobLevelRank === null
        ? null
        : {
            id: row.jobLevelId,
            name: row.jobLevelName,
            rank: row.jobLevelRank,
            archived: row.jobLevelArchivedAt !== null,
          },
  };
}

function auditedFields(row: PositionRow) {
  return {
    title: row.title,
    code: row.code,
    departmentId: row.departmentId,
    jobLevelId: row.jobLevelId,
  };
}

function defined<T extends object>(values: T): Partial<T> {
  return Object.fromEntries(
    Object.entries(values).filter(([, value]) => value !== undefined),
  ) as Partial<T>;
}

async function writeOrMapConflict(write: () => Promise<PositionRow[]>): Promise<PositionRow> {
  try {
    const [row] = await write();
    if (row === undefined) {
      throw notFound();
    }
    return row;
  } catch (error) {
    if (uniqueViolationConstraint(error) === 'positions_company_code_key') {
      throw codeTaken();
    }
    throw error;
  }
}

function codeTaken() {
  return fieldProblem(
    'POSITION_CODE_TAKEN',
    'code',
    'Another position of this company already uses this code.',
  );
}

function notFound() {
  return notFoundProblem('The position does not exist.');
}
