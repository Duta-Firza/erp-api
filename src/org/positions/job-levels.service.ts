import { Injectable } from '@nestjs/common';
import { and, asc, eq, isNull, ne, sql } from 'drizzle-orm';
import { currentUserId } from '../../common/context/request-context';
import { conflictProblem, fieldProblem, notFoundProblem } from '../../common/problem/problems';
import { DbContext, type Transaction } from '../../db/db-context';
import { uniqueViolationConstraint } from '../../db/errors';
import { type JobLevelRow, jobLevels } from '../../db/schema';
import { AuditService } from '../../platform/audit/audit.service';
import { createdValues, diffChanges, hasChanges } from '../../platform/audit/audit-changes';
import { EmployeeLookup } from '../structure/employee-lookup';

export interface JobLevelInput {
  readonly name: string;
  readonly rank: number;
}

/**
 * Job levels (ORG-06), a tenant table. Every method runs in the company's tenant context and joins
 * the request's tenant transaction.
 */
@Injectable()
export class JobLevelsService {
  constructor(
    private readonly db: DbContext,
    private readonly audit: AuditService,
    private readonly employees: EmployeeLookup,
  ) {}

  /** Every job level (active only unless `includeArchived`), by rank, then name. */
  async list(companyId: string, options: { includeArchived?: boolean | undefined } = {}) {
    return this.db.withTenant(companyId, (tx) =>
      tx
        .select()
        .from(jobLevels)
        .where(
          and(
            eq(jobLevels.companyId, companyId),
            options.includeArchived === true ? undefined : isNull(jobLevels.archivedAt),
          ),
        )
        .orderBy(asc(jobLevels.rank), asc(jobLevels.name), asc(jobLevels.id)),
    );
  }

  /** The job level (archived or not), or `undefined` when it is not in the company. */
  async find(companyId: string, id: string): Promise<JobLevelRow | undefined> {
    return this.db.withTenant(companyId, async (tx) => {
      const [row] = await tx
        .select()
        .from(jobLevels)
        .where(and(eq(jobLevels.companyId, companyId), eq(jobLevels.id, id)));
      return row;
    });
  }

  async create(companyId: string, input: JobLevelInput): Promise<JobLevelRow> {
    return this.db.withTenant(companyId, async (tx) => {
      await this.requireFreeName(tx, companyId, input.name);
      const actor = currentUserId();
      const row = await writeOrMapConflict(() =>
        tx
          .insert(jobLevels)
          .values({
            companyId,
            name: input.name,
            rank: input.rank,
            createdBy: actor,
            updatedBy: actor,
          })
          .returning(),
      );
      await this.audit.record({
        entityType: 'job_level',
        entityId: row.id,
        action: 'create',
        companyId,
        changes: createdValues({ name: row.name, rank: row.rank }),
      });
      return row;
    });
  }

  async update(companyId: string, id: string, patch: Partial<JobLevelInput>): Promise<JobLevelRow> {
    return this.db.withTenant(companyId, async (tx) => {
      const before = await this.lock(tx, companyId, id);
      if (patch.name !== undefined) {
        await this.requireFreeName(tx, companyId, patch.name, id);
      }
      const fields = defined(patch);
      const changes = diffChanges({ name: before.name, rank: before.rank }, fields);
      if (!hasChanges(changes)) {
        return before;
      }
      const after = await writeOrMapConflict(() =>
        tx
          .update(jobLevels)
          .set({ ...fields, updatedAt: new Date(), updatedBy: currentUserId() })
          .where(and(eq(jobLevels.companyId, companyId), eq(jobLevels.id, id)))
          .returning(),
      );
      await this.audit.record({
        entityType: 'job_level',
        entityId: id,
        action: 'update',
        companyId,
        changes,
      });
      return after;
    });
  }

  /** Archives the level. `409 JOB_LEVEL_IN_USE` while active employees hold a position of it. */
  async archive(companyId: string, id: string): Promise<JobLevelRow> {
    return this.db.withTenant(companyId, async (tx) => {
      const before = await this.lock(tx, companyId, id);
      if (before.archivedAt !== null) {
        throw conflictProblem('JOB_LEVEL_ALREADY_ARCHIVED', 'The job level is archived.');
      }
      const activeEmployees = await this.employees.countActiveEmployees('job_level', companyId, id);
      if (activeEmployees > 0) {
        throw conflictProblem(
          'JOB_LEVEL_IN_USE',
          'Active employees hold a position of this job level.',
          { activeEmployees },
        );
      }
      return this.setArchivedAt(tx, companyId, before, new Date());
    });
  }

  async restore(companyId: string, id: string): Promise<JobLevelRow> {
    return this.db.withTenant(companyId, async (tx) => {
      const before = await this.lock(tx, companyId, id);
      if (before.archivedAt === null) {
        throw conflictProblem('JOB_LEVEL_NOT_ARCHIVED', 'The job level is not archived.');
      }
      return this.setArchivedAt(tx, companyId, before, null);
    });
  }

  private async setArchivedAt(
    tx: Transaction,
    companyId: string,
    before: JobLevelRow,
    archivedAt: Date | null,
  ): Promise<JobLevelRow> {
    const [after] = await tx
      .update(jobLevels)
      .set({ archivedAt, updatedAt: new Date(), updatedBy: currentUserId() })
      .where(and(eq(jobLevels.companyId, companyId), eq(jobLevels.id, before.id)))
      .returning();
    if (after === undefined) {
      throw notFound();
    }
    await this.audit.record({
      entityType: 'job_level',
      entityId: before.id,
      action: archivedAt === null ? 'restore' : 'archive',
      companyId,
      changes: diffChanges(before, { archivedAt: after.archivedAt }),
    });
    return after;
  }

  private async lock(tx: Transaction, companyId: string, id: string): Promise<JobLevelRow> {
    const [row] = await tx
      .select()
      .from(jobLevels)
      .where(and(eq(jobLevels.companyId, companyId), eq(jobLevels.id, id)))
      .for('update');
    if (row === undefined) {
      throw notFound();
    }
    return row;
  }

  private async requireFreeName(
    tx: Transaction,
    companyId: string,
    name: string,
    exceptId?: string,
  ): Promise<void> {
    const [taken] = await tx
      .select({ id: jobLevels.id })
      .from(jobLevels)
      .where(
        and(
          eq(jobLevels.companyId, companyId),
          sql`lower(${jobLevels.name}) = lower(${name})`,
          exceptId === undefined ? undefined : ne(jobLevels.id, exceptId),
        ),
      );
    if (taken !== undefined) {
      throw nameTaken();
    }
  }
}

function defined<T extends object>(values: T): Partial<T> {
  return Object.fromEntries(
    Object.entries(values).filter(([, value]) => value !== undefined),
  ) as Partial<T>;
}

async function writeOrMapConflict(write: () => Promise<JobLevelRow[]>): Promise<JobLevelRow> {
  try {
    const [row] = await write();
    if (row === undefined) {
      throw notFound();
    }
    return row;
  } catch (error) {
    if (uniqueViolationConstraint(error) === 'job_levels_company_name_key') {
      throw nameTaken();
    }
    throw error;
  }
}

function nameTaken() {
  return fieldProblem(
    'JOB_LEVEL_NAME_TAKEN',
    'name',
    'Another job level of this company already has this name.',
  );
}

function notFound() {
  return notFoundProblem('The job level does not exist.');
}
