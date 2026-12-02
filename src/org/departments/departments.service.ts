import { Injectable } from '@nestjs/common';
import { and, asc, count, eq, isNull, sql } from 'drizzle-orm';
import { currentUserId } from '../../common/context/request-context';
import { wouldCreateCycle } from '../../common/graph/would-create-cycle';
import { conflictProblem, fieldProblem, notFoundProblem } from '../../common/problem/problems';
import { DbContext, type Transaction } from '../../db/db-context';
import { uniqueViolationConstraint } from '../../db/errors';
import { type DepartmentRow, departments } from '../../db/schema';
import { AuditService } from '../../platform/audit/audit.service';
import { createdValues, diffChanges, hasChanges } from '../../platform/audit/audit-changes';
import { EmployeeLookup, type EmployeeRef } from '../structure/employee-lookup';

export interface DepartmentInput {
  readonly name: string;
  readonly code: string;
  readonly parentId?: string | null | undefined;
}

export interface DepartmentPatch {
  readonly name?: string | undefined;
  readonly code?: string | undefined;
  readonly parentId?: string | null | undefined;
  /** An active employee of the company, or null (PPL-01). */
  readonly headEmployeeId?: string | null | undefined;
}

/** A department with a summary of its head. */
export interface DepartmentView {
  readonly department: DepartmentRow;
  readonly head: EmployeeRef | null;
}

/** Arbitrary constant: with the company's hash, the advisory lock that serializes tree changes. */
const TREE_LOCK_CLASS = 47_312_005;

/**
 * Departments (ORG-05), a tenant table. Every method runs in the company's tenant context and joins
 * the request's tenant transaction. Changes to the tree (parents, archive, restore) take a
 * per-company advisory lock, so concurrent moves cannot create a cycle.
 */
@Injectable()
export class DepartmentsService {
  constructor(
    private readonly db: DbContext,
    private readonly audit: AuditService,
    private readonly employees: EmployeeLookup,
  ) {}

  /** Every department of the company (active only unless `includeArchived`), ordered by name. */
  async list(companyId: string, options: { includeArchived?: boolean | undefined } = {}) {
    return this.db.withTenant(companyId, (tx) =>
      tx
        .select()
        .from(departments)
        .where(
          and(
            eq(departments.companyId, companyId),
            options.includeArchived === true ? undefined : isNull(departments.archivedAt),
          ),
        )
        .orderBy(asc(departments.name), asc(departments.id)),
    );
  }

  /** Adds the head summaries to departments of the company. */
  async withHeads(companyId: string, rows: readonly DepartmentRow[]): Promise<DepartmentView[]> {
    const headIds = [
      ...new Set(rows.flatMap((row) => (row.headEmployeeId === null ? [] : [row.headEmployeeId]))),
    ];
    const heads = await this.db.withTenant(companyId, () =>
      this.employees.refs(companyId, headIds),
    );
    return rows.map((department) => ({
      department,
      head:
        department.headEmployeeId === null ? null : (heads.get(department.headEmployeeId) ?? null),
    }));
  }

  /**
   * An active department of the company for a new reference (an employee's department), locked
   * against a concurrent archive. Field errors on `path`: `DEPARTMENT_NOT_FOUND`,
   * `DEPARTMENT_ARCHIVED`.
   */
  async requireActive(companyId: string, id: string, path: string): Promise<DepartmentRow> {
    return this.db.withTenant(companyId, async (tx) => {
      const [row] = await tx
        .select()
        .from(departments)
        .where(and(eq(departments.companyId, companyId), eq(departments.id, id)))
        .for('share');
      if (row === undefined) {
        throw fieldProblem('DEPARTMENT_NOT_FOUND', path, 'No such department in this company.');
      }
      if (row.archivedAt !== null) {
        throw fieldProblem('DEPARTMENT_ARCHIVED', path, 'The department is archived.');
      }
      return row;
    });
  }

  /**
   * Clears the employee as head of every department (their employment ended, PPL-01), audited as
   * `department · update` per department.
   */
  async clearHead(companyId: string, employeeId: string): Promise<void> {
    await this.db.withTenant(companyId, async (tx) => {
      const held = await tx
        .select()
        .from(departments)
        .where(
          and(eq(departments.companyId, companyId), eq(departments.headEmployeeId, employeeId)),
        )
        .for('update');
      for (const before of held) {
        await tx
          .update(departments)
          .set({ headEmployeeId: null, updatedAt: new Date(), updatedBy: currentUserId() })
          .where(and(eq(departments.companyId, companyId), eq(departments.id, before.id)));
        await this.audit.record({
          entityType: 'department',
          entityId: before.id,
          action: 'update',
          companyId,
          changes: diffChanges(auditedFields(before), { headEmployeeId: null }),
          metadata: { reason: 'head_employment_ended' },
        });
      }
    });
  }

  /** The department (archived or not), or `undefined` when it is not in the company. */
  async find(companyId: string, id: string): Promise<DepartmentRow | undefined> {
    return this.db.withTenant(companyId, async (tx) => {
      const [row] = await tx
        .select()
        .from(departments)
        .where(and(eq(departments.companyId, companyId), eq(departments.id, id)));
      return row;
    });
  }

  async create(companyId: string, input: DepartmentInput): Promise<DepartmentRow> {
    return this.db.withTenant(companyId, async (tx) => {
      await this.requireFreeCode(tx, companyId, input.code);
      if (input.parentId != null) {
        await this.lockTree(tx, companyId);
        await this.requireActiveParent(tx, companyId, input.parentId);
      }
      const actor = currentUserId();
      const row = await writeOrMapConflict(() =>
        tx
          .insert(departments)
          .values({
            companyId,
            name: input.name,
            code: input.code,
            parentId: input.parentId ?? null,
            createdBy: actor,
            updatedBy: actor,
          })
          .returning(),
      );
      await this.audit.record({
        entityType: 'department',
        entityId: row.id,
        action: 'create',
        companyId,
        changes: createdValues(auditedFields(row)),
      });
      return row;
    });
  }

  /** Updates the name, code or parent (a move), audited with a diff. */
  async update(companyId: string, id: string, patch: DepartmentPatch): Promise<DepartmentRow> {
    return this.db.withTenant(companyId, async (tx) => {
      const moving = patch.parentId !== undefined;
      if (moving) {
        await this.lockTree(tx, companyId);
      }
      const before = await this.lock(tx, companyId, id);
      if (patch.code !== undefined && patch.code !== before.code) {
        await this.requireFreeCode(tx, companyId, patch.code);
      }
      if (moving && patch.parentId !== null && patch.parentId !== before.parentId) {
        await this.requireParentWithoutCycle(tx, companyId, id, patch.parentId);
      }
      if (
        patch.headEmployeeId != null &&
        patch.headEmployeeId !== before.headEmployeeId &&
        !(await this.employees.lockActiveEmployee(companyId, patch.headEmployeeId))
      ) {
        throw fieldProblem(
          'DEPARTMENT_HEAD_INVALID',
          'headEmployeeId',
          'The head must be an active employee of this company.',
        );
      }
      const fields = defined(patch);
      const changes = diffChanges(auditedFields(before), fields);
      if (!hasChanges(changes)) {
        return before;
      }
      const after = await writeOrMapConflict(() =>
        tx
          .update(departments)
          .set({ ...fields, updatedAt: new Date(), updatedBy: currentUserId() })
          .where(and(eq(departments.companyId, companyId), eq(departments.id, id)))
          .returning(),
      );
      await this.audit.record({
        entityType: 'department',
        entityId: id,
        action: 'update',
        companyId,
        changes,
      });
      return after;
    });
  }

  /**
   * Archives the department. `409 DEPARTMENT_IN_USE` with `activeChildren` and `activeEmployees`
   * while active child departments or active employees remain, so the admin moves them first.
   */
  async archive(companyId: string, id: string): Promise<DepartmentRow> {
    return this.db.withTenant(companyId, async (tx) => {
      await this.lockTree(tx, companyId);
      const before = await this.lock(tx, companyId, id);
      if (before.archivedAt !== null) {
        throw conflictProblem('DEPARTMENT_ALREADY_ARCHIVED', 'The department is archived.');
      }
      const [children] = await tx
        .select({ value: count() })
        .from(departments)
        .where(
          and(
            eq(departments.companyId, companyId),
            eq(departments.parentId, id),
            isNull(departments.archivedAt),
          ),
        );
      const activeChildren = children?.value ?? 0;
      const activeEmployees = await this.employees.countActiveEmployees(
        'department',
        companyId,
        id,
      );
      if (activeChildren > 0 || activeEmployees > 0) {
        throw conflictProblem(
          'DEPARTMENT_IN_USE',
          'Move the active child departments and employees out of this department first.',
          { activeChildren, activeEmployees },
        );
      }
      return this.setArchivedAt(tx, companyId, before, new Date());
    });
  }

  /** Restores an archived department. `409 DEPARTMENT_PARENT_ARCHIVED` under an archived parent. */
  async restore(companyId: string, id: string): Promise<DepartmentRow> {
    return this.db.withTenant(companyId, async (tx) => {
      await this.lockTree(tx, companyId);
      const before = await this.lock(tx, companyId, id);
      if (before.archivedAt === null) {
        throw conflictProblem('DEPARTMENT_NOT_ARCHIVED', 'The department is not archived.');
      }
      if (before.parentId !== null) {
        const parent = await this.select(tx, companyId, before.parentId);
        if (parent?.archivedAt != null) {
          throw conflictProblem(
            'DEPARTMENT_PARENT_ARCHIVED',
            'Restore the parent department first, or move this one.',
          );
        }
      }
      return this.setArchivedAt(tx, companyId, before, null);
    });
  }

  private async setArchivedAt(
    tx: Transaction,
    companyId: string,
    before: DepartmentRow,
    archivedAt: Date | null,
  ): Promise<DepartmentRow> {
    const [after] = await tx
      .update(departments)
      .set({ archivedAt, updatedAt: new Date(), updatedBy: currentUserId() })
      .where(and(eq(departments.companyId, companyId), eq(departments.id, before.id)))
      .returning();
    if (after === undefined) {
      throw notFound();
    }
    await this.audit.record({
      entityType: 'department',
      entityId: before.id,
      action: archivedAt === null ? 'restore' : 'archive',
      companyId,
      changes: diffChanges(before, { archivedAt: after.archivedAt }),
    });
    return after;
  }

  private async lockTree(tx: Transaction, companyId: string): Promise<void> {
    await tx.execute(sql`select pg_advisory_xact_lock(${TREE_LOCK_CLASS}, hashtext(${companyId}))`);
  }

  private async select(
    tx: Transaction,
    companyId: string,
    id: string,
  ): Promise<DepartmentRow | undefined> {
    const [row] = await tx
      .select()
      .from(departments)
      .where(and(eq(departments.companyId, companyId), eq(departments.id, id)));
    return row;
  }

  private async lock(tx: Transaction, companyId: string, id: string): Promise<DepartmentRow> {
    const [row] = await tx
      .select()
      .from(departments)
      .where(and(eq(departments.companyId, companyId), eq(departments.id, id)))
      .for('update');
    if (row === undefined) {
      throw notFound();
    }
    return row;
  }

  private async requireActiveParent(
    tx: Transaction,
    companyId: string,
    parentId: string,
  ): Promise<void> {
    const parent = await this.select(tx, companyId, parentId);
    if (parent === undefined) {
      throw fieldProblem(
        'DEPARTMENT_PARENT_NOT_FOUND',
        'parentId',
        'No such department in this company.',
      );
    }
    if (parent.archivedAt !== null) {
      throw fieldProblem(
        'DEPARTMENT_PARENT_ARCHIVED',
        'parentId',
        'The parent department is archived.',
      );
    }
  }

  private async requireParentWithoutCycle(
    tx: Transaction,
    companyId: string,
    id: string,
    parentId: string,
  ): Promise<void> {
    if (parentId === id) {
      throw cycle();
    }
    await this.requireActiveParent(tx, companyId, parentId);
    const all = await tx
      .select({ id: departments.id, parentId: departments.parentId })
      .from(departments)
      .where(eq(departments.companyId, companyId));
    const parentOf = new Map(all.map((row) => [row.id, row.parentId]));
    if (wouldCreateCycle(id, parentId, parentOf)) {
      throw cycle();
    }
  }

  private async requireFreeCode(tx: Transaction, companyId: string, code: string): Promise<void> {
    const [taken] = await tx
      .select({ id: departments.id })
      .from(departments)
      .where(and(eq(departments.companyId, companyId), eq(departments.code, code)));
    if (taken !== undefined) {
      throw codeTaken();
    }
  }
}

function auditedFields(row: DepartmentRow) {
  return {
    name: row.name,
    code: row.code,
    parentId: row.parentId,
    headEmployeeId: row.headEmployeeId,
  };
}

function defined<T extends object>(values: T): Partial<T> {
  return Object.fromEntries(
    Object.entries(values).filter(([, value]) => value !== undefined),
  ) as Partial<T>;
}

async function writeOrMapConflict(write: () => Promise<DepartmentRow[]>): Promise<DepartmentRow> {
  try {
    const [row] = await write();
    if (row === undefined) {
      throw notFound();
    }
    return row;
  } catch (error) {
    if (uniqueViolationConstraint(error) === 'departments_company_code_key') {
      throw codeTaken();
    }
    throw error;
  }
}

function codeTaken() {
  return fieldProblem(
    'DEPARTMENT_CODE_TAKEN',
    'code',
    'Another department of this company already uses this code.',
  );
}

function cycle() {
  return fieldProblem(
    'DEPARTMENT_PARENT_CYCLE',
    'parentId',
    'A department cannot be its own parent or the parent of one of its ancestors.',
  );
}

function notFound() {
  return notFoundProblem('The department does not exist.');
}
