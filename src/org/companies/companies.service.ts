import { Injectable } from '@nestjs/common';
import { and, asc, eq, gt, ilike, inArray, ne, or, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { currentUserId } from '../../common/context/request-context';
import { wouldCreateCycle } from '../../common/graph/would-create-cycle';
import { uuidv7 } from '../../common/ids/uuidv7';
import { decodeCursor, toPage } from '../../common/pagination/cursor';
import { ProblemException } from '../../common/problem/problem.exception';
import { DbContext, type Transaction } from '../../db/db-context';
import { escapeLike, uniqueViolationConstraint } from '../../db/errors';
import {
  type CompanyRow,
  type CompanyStatus,
  companies,
  DEFAULT_WORK_WEEK,
  type Timezone,
} from '../../db/schema';
import { AuditService } from '../../platform/audit/audit.service';
import { createdValues, diffChanges, hasChanges } from '../../platform/audit/audit-changes';
import { FilesService } from '../../platform/storage/files.service';
import { createDefaultCompanySettings } from '../company-settings/default-settings';
import { GroupSettingsService } from '../group-settings/group-settings.service';
import { CompanyLifecycle } from './company-lifecycle';
import { companyCodeProblem } from './company-rules';

/** Arbitrary constant key of the advisory lock that serializes parent changes (cycle checks). */
const HIERARCHY_LOCK_KEY = 4_731_209_876;

export interface CompanyRef {
  readonly id: string;
  readonly code: string;
  readonly displayName: string;
  readonly status: CompanyStatus;
}

export interface CompanyInput {
  readonly code: string;
  readonly legalName: string;
  readonly displayName: string;
  readonly parentCompanyId?: string | null | undefined;
  readonly brandColor?: string | null | undefined;
  readonly defaultTimezone?: Timezone | undefined;
  readonly address?: string | null | undefined;
  readonly taxId?: string | null | undefined;
}

export interface CompanyPatch extends Partial<Omit<CompanyInput, 'code'>> {
  /** Never allowed: any value answers COMPANY_CODE_IMMUTABLE. */
  readonly code?: unknown;
  /** A `company_logo` file of this company, or `null` to remove the logo (PLT-02). */
  readonly logoFileId?: string | null | undefined;
}

export interface CompanyWithRelations {
  readonly company: CompanyRow;
  readonly parent: CompanyRef | null;
  readonly children: CompanyRef[];
}

const parentCompanies = alias(companies, 'parent_company');

/**
 * Companies (ORG-02). The table is group-scoped, so reads need no database context. Profile changes
 * (`create`, `update`, `archive`, `unarchive`) run in the company's own tenant context, so their
 * audit entries carry its `company_id` and its Company Admins see them (PLT-01 owner decision,
 * ADR 0009 amendment). A caller already in that company's tenant transaction joins it.
 */
@Injectable()
export class CompaniesService {
  constructor(
    private readonly db: DbContext,
    private readonly audit: AuditService,
    private readonly groupSettings: GroupSettingsService,
    private readonly files: FilesService,
    private readonly lifecycle: CompanyLifecycle,
  ) {}

  async find(id: string): Promise<CompanyRow | undefined> {
    const [row] = await this.db.executor.select().from(companies).where(eq(companies.id, id));
    return row;
  }

  /** The company, or `404 NOT_FOUND`. */
  async require(id: string): Promise<CompanyRow> {
    const row = await this.find(id);
    if (row === undefined) {
      throw notFound();
    }
    return row;
  }

  async findMany(ids: readonly string[]): Promise<CompanyRow[]> {
    if (ids.length === 0) {
      return [];
    }
    return this.db.executor
      .select()
      .from(companies)
      .where(inArray(companies.id, [...ids]))
      .orderBy(asc(companies.code));
  }

  /** Every company, or only active ones, ordered by code (for `/me`). */
  async all(options: { activeOnly: boolean }): Promise<CompanyRow[]> {
    return this.db.executor
      .select()
      .from(companies)
      .where(options.activeOnly ? eq(companies.status, 'active') : undefined)
      .orderBy(asc(companies.code));
  }

  async list(query: {
    query?: string | undefined;
    status?: CompanyStatus | undefined;
    limit: number;
    cursor?: string | undefined;
  }): Promise<{
    data: { company: CompanyRow; parent: CompanyRef | null }[];
    nextCursor: string | null;
  }> {
    const after = query.cursor === undefined ? undefined : decodeCursor(query.cursor, 1)[0];
    const pattern =
      query.query === undefined || query.query === '' ? undefined : `%${escapeLike(query.query)}%`;
    const rows = await this.db.executor
      .select({
        company: companies,
        parentId: parentCompanies.id,
        parentCode: parentCompanies.code,
        parentDisplayName: parentCompanies.displayName,
        parentStatus: parentCompanies.status,
      })
      .from(companies)
      .leftJoin(parentCompanies, eq(parentCompanies.id, companies.parentCompanyId))
      .where(
        and(
          query.status === undefined ? undefined : eq(companies.status, query.status),
          pattern === undefined
            ? undefined
            : or(
                ilike(companies.code, pattern),
                ilike(companies.legalName, pattern),
                ilike(companies.displayName, pattern),
              ),
          after === undefined ? undefined : gt(companies.code, after),
        ),
      )
      .orderBy(asc(companies.code))
      .limit(query.limit + 1);
    const page = toPage(rows, query.limit, (row) => [row.company.code]);
    return {
      data: page.data.map((row) => ({
        company: row.company,
        parent:
          row.parentId === null || row.parentCode === null || row.parentDisplayName === null
            ? null
            : {
                id: row.parentId,
                code: row.parentCode,
                displayName: row.parentDisplayName,
                status: row.parentStatus ?? 'active',
              },
      })),
      nextCursor: page.nextCursor,
    };
  }

  /** The company with its parent and child summaries, or `404`. */
  async detail(id: string): Promise<CompanyWithRelations> {
    const company = await this.require(id);
    const parent =
      company.parentCompanyId === null
        ? null
        : ((await this.find(company.parentCompanyId)) ?? null);
    const children = await this.db.executor
      .select({
        id: companies.id,
        code: companies.code,
        displayName: companies.displayName,
        status: companies.status,
      })
      .from(companies)
      .where(eq(companies.parentCompanyId, id))
      .orderBy(asc(companies.code));
    return { company, parent: parent === null ? null : toRef(parent), children };
  }

  /**
   * Creates an active company (ORG-02) with its settings row (ORG-07) and whatever the registered
   * company hooks add (`CompanyLifecycle`). The timezone and locale default to the group's.
   */
  async create(input: CompanyInput): Promise<CompanyRow> {
    const code = input.code.trim();
    const codeProblem = companyCodeProblem(code);
    if (codeProblem !== null) {
      throw fieldProblem(
        codeProblem,
        'code',
        codeProblem === 'COMPANY_CODE_RESERVED'
          ? 'This code is reserved.'
          : 'Use 2 to 10 upper-case letters or digits, starting with a letter.',
      );
    }
    // The ID is chosen first, so the whole creation runs in the new company's tenant context.
    const id = uuidv7();
    return this.db.withTenant(id, async (tx) => {
      const [taken] = await tx
        .select({ id: companies.id })
        .from(companies)
        .where(eq(companies.code, code));
      if (taken !== undefined) {
        throw codeTaken();
      }
      if (input.parentCompanyId != null) {
        await this.requireParent(tx, input.parentCompanyId);
      }
      if (input.taxId != null) {
        await this.requireFreeTaxId(tx, input.taxId);
      }
      const group = await this.groupSettings.get();
      const defaultTimezone = input.defaultTimezone ?? group.defaultTimezone;
      const actor = currentUserId();
      const row = await insertOrMapConflict(() =>
        tx
          .insert(companies)
          .values({
            id,
            code,
            legalName: input.legalName,
            displayName: input.displayName,
            parentCompanyId: input.parentCompanyId ?? null,
            brandColor: input.brandColor ?? null,
            defaultTimezone,
            address: input.address ?? null,
            taxId: input.taxId ?? null,
            createdBy: actor,
            updatedBy: actor,
          })
          .returning(),
      );
      await this.audit.record({
        entityType: 'company',
        entityId: row.id,
        action: 'create',
        companyId: row.id,
        changes: createdValues(auditedFields(row)),
      });
      // ORG-07: every company has its settings row from the start.
      await createDefaultCompanySettings(tx, this.audit, row.id, group.defaultLocale);
      // ATT-02, ATT-03: the default schedule and the attendance policy, in the same transaction.
      await this.lifecycle.companyCreated(row.id, { workWeek: [...DEFAULT_WORK_WEEK] });
      return row;
    });
  }

  /** Updates any field except the code, which is immutable. Audited with a field diff. */
  async update(id: string, patch: CompanyPatch): Promise<CompanyRow> {
    if (patch.code !== undefined) {
      throw fieldProblem(
        'COMPANY_CODE_IMMUTABLE',
        'code',
        'The company code cannot be changed after creation.',
      );
    }
    const { code: _code, ...fields } = patch;
    return this.db.withTenant(id, async (tx) => {
      const [before] = await tx.select().from(companies).where(eq(companies.id, id)).for('update');
      if (before === undefined) {
        throw notFound();
      }
      if (fields.parentCompanyId != null && fields.parentCompanyId !== before.parentCompanyId) {
        await tx.execute(sql`select pg_advisory_xact_lock(${HIERARCHY_LOCK_KEY})`);
        await this.requireParent(tx, fields.parentCompanyId);
        const all = await tx
          .select({ id: companies.id, parentCompanyId: companies.parentCompanyId })
          .from(companies);
        const parentOf = new Map(all.map((row) => [row.id, row.parentCompanyId]));
        if (wouldCreateCycle(id, fields.parentCompanyId, parentOf)) {
          throw fieldProblem(
            'COMPANY_PARENT_CYCLE',
            'parentCompanyId',
            'A company cannot be its own parent or the parent of one of its parents.',
          );
        }
      }
      if (fields.taxId != null && fields.taxId !== before.taxId) {
        await this.requireFreeTaxId(tx, fields.taxId, id);
      }
      if (fields.logoFileId !== undefined && fields.logoFileId !== before.logoFileId) {
        // In this company's tenant transaction, only its own files are visible.
        if (
          fields.logoFileId !== null &&
          (await this.files.findUsable(fields.logoFileId, 'company_logo'))?.companyId !== id
        ) {
          throw fieldProblem(
            'FILE_NOT_FOUND',
            'logoFileId',
            'No such logo upload for this company.',
          );
        }
        if (before.logoFileId !== null) {
          await this.files.softDelete(before.logoFileId, 'company_logo_replaced');
        }
      }
      const changes = diffChanges(auditedFields(before), defined(fields));
      if (!hasChanges(changes)) {
        return before;
      }
      const after = await insertOrMapConflict(() =>
        tx
          .update(companies)
          .set({ ...defined(fields), updatedAt: new Date(), updatedBy: currentUserId() })
          .where(eq(companies.id, id))
          .returning(),
      );
      await this.audit.record({
        entityType: 'company',
        entityId: id,
        action: 'update',
        companyId: id,
        changes,
      });
      return after;
    });
  }

  /** Archives after the code is confirmed. Data is kept; members lose access (ORG-03). */
  async archive(id: string, confirmCode: string): Promise<CompanyRow> {
    return this.db.withTenant(id, async (tx) => {
      const before = await this.lock(tx, id);
      if (confirmCode.trim().toUpperCase() !== before.code) {
        throw fieldProblem(
          'COMPANY_CONFIRM_CODE_MISMATCH',
          'confirmCode',
          'Type the company code to confirm.',
        );
      }
      if (before.status === 'archived') {
        throw new ProblemException({
          status: 409,
          code: 'COMPANY_ALREADY_ARCHIVED',
          detail: 'The company is already archived.',
        });
      }
      const now = new Date();
      const actor = currentUserId();
      const after = await this.setStatus(tx, id, {
        status: 'archived',
        archivedAt: now,
        archivedBy: actor,
        updatedAt: now,
        updatedBy: actor,
      });
      await this.audit.record({
        entityType: 'company',
        entityId: id,
        action: 'archive',
        companyId: id,
        changes: diffChanges(before, { status: after.status, archivedAt: after.archivedAt }),
      });
      return after;
    });
  }

  /** Restores an archived company. */
  async unarchive(id: string): Promise<CompanyRow> {
    return this.db.withTenant(id, async (tx) => {
      const before = await this.lock(tx, id);
      if (before.status !== 'archived') {
        throw new ProblemException({
          status: 409,
          code: 'COMPANY_NOT_ARCHIVED',
          detail: 'The company is not archived.',
        });
      }
      const after = await this.setStatus(tx, id, {
        status: 'active',
        archivedAt: null,
        archivedBy: null,
        updatedAt: new Date(),
        updatedBy: currentUserId(),
      });
      await this.audit.record({
        entityType: 'company',
        entityId: id,
        action: 'unarchive',
        companyId: id,
        changes: diffChanges(before, { status: after.status, archivedAt: after.archivedAt }),
      });
      return after;
    });
  }

  private async lock(tx: Transaction, id: string): Promise<CompanyRow> {
    const [row] = await tx.select().from(companies).where(eq(companies.id, id)).for('update');
    if (row === undefined) {
      throw notFound();
    }
    return row;
  }

  private async setStatus(
    tx: Transaction,
    id: string,
    values: Partial<typeof companies.$inferInsert>,
  ): Promise<CompanyRow> {
    const [row] = await tx.update(companies).set(values).where(eq(companies.id, id)).returning();
    if (row === undefined) {
      throw notFound();
    }
    return row;
  }

  private async requireParent(tx: Transaction, parentId: string): Promise<void> {
    const [parent] = await tx
      .select({ id: companies.id })
      .from(companies)
      .where(eq(companies.id, parentId));
    if (parent === undefined) {
      throw fieldProblem('COMPANY_PARENT_NOT_FOUND', 'parentCompanyId', 'No such company.');
    }
  }

  private async requireFreeTaxId(tx: Transaction, taxId: string, exceptId?: string): Promise<void> {
    const [other] = await tx
      .select({ id: companies.id })
      .from(companies)
      .where(
        and(
          eq(companies.taxId, taxId),
          exceptId === undefined ? undefined : ne(companies.id, exceptId),
        ),
      );
    if (other !== undefined) {
      throw taxIdTaken();
    }
  }
}

export function toRef(row: CompanyRow): CompanyRef {
  return { id: row.id, code: row.code, displayName: row.displayName, status: row.status };
}

/** The business fields of a company, as audited (no bookkeeping columns). */
function auditedFields(row: CompanyRow) {
  return {
    code: row.code,
    legalName: row.legalName,
    displayName: row.displayName,
    parentCompanyId: row.parentCompanyId,
    brandColor: row.brandColor,
    defaultTimezone: row.defaultTimezone,
    address: row.address,
    taxId: row.taxId,
    status: row.status,
    logoFileId: row.logoFileId,
  };
}

function defined<T extends object>(values: T): Partial<T> {
  return Object.fromEntries(
    Object.entries(values).filter(([, value]) => value !== undefined),
  ) as Partial<T>;
}

async function insertOrMapConflict(write: () => Promise<CompanyRow[]>): Promise<CompanyRow> {
  try {
    const [row] = await write();
    if (row === undefined) {
      throw notFound();
    }
    return row;
  } catch (error) {
    const constraint = uniqueViolationConstraint(error);
    if (constraint === 'companies_code_unique') {
      throw codeTaken();
    }
    if (constraint === 'companies_tax_id_key') {
      throw taxIdTaken();
    }
    throw error;
  }
}

function fieldProblem(code: string, path: string, message: string): ProblemException {
  return new ProblemException({
    status: 422,
    code,
    detail: message,
    errors: [{ path, code, message }],
  });
}

function codeTaken(): ProblemException {
  return fieldProblem('COMPANY_CODE_TAKEN', 'code', 'Another company already uses this code.');
}

function taxIdTaken(): ProblemException {
  return fieldProblem('COMPANY_TAX_ID_TAKEN', 'taxId', 'Another company already uses this NPWP.');
}

function notFound(): ProblemException {
  return new ProblemException({
    status: 404,
    code: 'NOT_FOUND',
    detail: 'The company does not exist.',
  });
}
