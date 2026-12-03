import { Injectable } from '@nestjs/common';
import { and, asc, eq, gt, ilike, isNull, or } from 'drizzle-orm';
import { currentUserId } from '../../common/context/request-context';
import { decodeCursor, toPage } from '../../common/pagination/cursor';
import { conflictProblem, fieldProblem, notFoundProblem } from '../../common/problem/problems';
import { DbContext, type Transaction } from '../../db/db-context';
import { escapeLike, uniqueViolationConstraint } from '../../db/errors';
import { type Timezone, type WorkLocationRow, workLocations } from '../../db/schema';
import { AuditService } from '../../platform/audit/audit.service';
import { createdValues, diffChanges, hasChanges } from '../../platform/audit/audit-changes';
import { CompaniesService } from '../companies/companies.service';

export interface WorkLocationInput {
  readonly name: string;
  readonly code: string;
  readonly address?: string | null | undefined;
  readonly latitude: number;
  readonly longitude: number;
  readonly radiusM?: number | undefined;
  readonly timezone?: Timezone | undefined;
}

export type WorkLocationPatch = Partial<WorkLocationInput>;

export interface WorkLocationQuery {
  readonly query?: string | undefined;
  readonly includeArchived?: boolean | undefined;
  readonly limit: number;
  readonly cursor?: string | undefined;
}

const DEFAULT_RADIUS_M = 100;

/**
 * Work locations (ORG-04), a tenant table. Every method runs in the company's tenant context and
 * joins the request's tenant transaction. Archived locations stay referenced but leave pickers and
 * attendance matching.
 */
@Injectable()
export class WorkLocationsService {
  constructor(
    private readonly db: DbContext,
    private readonly audit: AuditService,
    private readonly companies: CompaniesService,
  ) {}

  /** Every active (not archived) work location of the company: attendance matching (ATT-04). */
  async allActive(companyId: string): Promise<WorkLocationRow[]> {
    return this.db.withTenant(companyId, (tx) =>
      tx
        .select()
        .from(workLocations)
        .where(and(eq(workLocations.companyId, companyId), isNull(workLocations.archivedAt)))
        .orderBy(asc(workLocations.name), asc(workLocations.id)),
    );
  }

  /** The timezone of every work location of the company, archived ones included (ATT-07). */
  async timezones(companyId: string): Promise<Map<string, Timezone>> {
    const rows = await this.db.withTenant(companyId, (tx) =>
      tx
        .select({ id: workLocations.id, timezone: workLocations.timezone })
        .from(workLocations)
        .where(eq(workLocations.companyId, companyId)),
    );
    return new Map(rows.map((row) => [row.id, row.timezone]));
  }

  /** Every work location of the company by code, archived ones flagged (PPL-04 import checks). */
  async codes(
    companyId: string,
  ): Promise<{ id: string; code: string; name: string; archived: boolean }[]> {
    const rows = await this.db.withTenant(companyId, (tx) =>
      tx
        .select({
          id: workLocations.id,
          code: workLocations.code,
          name: workLocations.name,
          archivedAt: workLocations.archivedAt,
        })
        .from(workLocations)
        .where(eq(workLocations.companyId, companyId))
        .orderBy(asc(workLocations.code)),
    );
    return rows.map(({ archivedAt, ...row }) => ({ ...row, archived: archivedAt !== null }));
  }

  /** Ordered by name, then ID. Active locations only, unless `includeArchived`. */
  async list(
    companyId: string,
    query: WorkLocationQuery,
  ): Promise<{ data: WorkLocationRow[]; nextCursor: string | null }> {
    const after = query.cursor === undefined ? undefined : decodeCursor(query.cursor, 2);
    const pattern =
      query.query === undefined || query.query === '' ? undefined : `%${escapeLike(query.query)}%`;
    return this.db.withTenant(companyId, async (tx) => {
      const rows = await tx
        .select()
        .from(workLocations)
        .where(
          and(
            eq(workLocations.companyId, companyId),
            query.includeArchived === true ? undefined : isNull(workLocations.archivedAt),
            pattern === undefined
              ? undefined
              : or(
                  ilike(workLocations.name, pattern),
                  ilike(workLocations.code, pattern),
                  ilike(workLocations.address, pattern),
                ),
            after === undefined
              ? undefined
              : or(
                  gt(workLocations.name, after[0] ?? ''),
                  and(eq(workLocations.name, after[0] ?? ''), gt(workLocations.id, after[1] ?? '')),
                ),
          ),
        )
        .orderBy(asc(workLocations.name), asc(workLocations.id))
        .limit(query.limit + 1);
      return toPage(rows, query.limit, (row) => [row.name, row.id]);
    });
  }

  /** The location (archived or not), or `undefined` when it is not in the company. */
  async find(companyId: string, id: string): Promise<WorkLocationRow | undefined> {
    return this.db.withTenant(companyId, async (tx) => {
      const [row] = await tx
        .select()
        .from(workLocations)
        .where(and(eq(workLocations.companyId, companyId), eq(workLocations.id, id)));
      return row;
    });
  }

  /**
   * An active location of the company for a new reference (an employee's default location), locked
   * against a concurrent archive. Field errors on `path`: `WORK_LOCATION_NOT_FOUND`,
   * `WORK_LOCATION_ARCHIVED`.
   */
  async requireActive(companyId: string, id: string, path: string): Promise<WorkLocationRow> {
    return this.db.withTenant(companyId, async (tx) => {
      const [row] = await tx
        .select()
        .from(workLocations)
        .where(and(eq(workLocations.companyId, companyId), eq(workLocations.id, id)))
        .for('share');
      if (row === undefined) {
        throw fieldProblem('WORK_LOCATION_NOT_FOUND', path, 'No such work location.');
      }
      if (row.archivedAt !== null) {
        throw fieldProblem('WORK_LOCATION_ARCHIVED', path, 'The work location is archived.');
      }
      return row;
    });
  }

  /** The location, or `404 NOT_FOUND`. */
  async get(companyId: string, id: string): Promise<WorkLocationRow> {
    const row = await this.find(companyId, id);
    if (row === undefined) {
      throw notFound();
    }
    return row;
  }

  /** Creates a location with the default radius and the company timezone unless given. */
  async create(companyId: string, input: WorkLocationInput): Promise<WorkLocationRow> {
    return this.db.withTenant(companyId, async (tx) => {
      await this.requireFreeCode(tx, companyId, input.code);
      const timezone = input.timezone ?? (await this.companies.require(companyId)).defaultTimezone;
      const actor = currentUserId();
      const row = await writeOrMapConflict(() =>
        tx
          .insert(workLocations)
          .values({
            companyId,
            name: input.name,
            code: input.code,
            address: input.address ?? null,
            latitude: input.latitude,
            longitude: input.longitude,
            radiusM: input.radiusM ?? DEFAULT_RADIUS_M,
            timezone,
            createdBy: actor,
            updatedBy: actor,
          })
          .returning(),
      );
      await this.audit.record({
        entityType: 'work_location',
        entityId: row.id,
        action: 'create',
        companyId,
        changes: createdValues(auditedFields(row)),
      });
      return row;
    });
  }

  /** Updates the given fields, audited with a diff. No-op saves write nothing. */
  async update(companyId: string, id: string, patch: WorkLocationPatch): Promise<WorkLocationRow> {
    return this.db.withTenant(companyId, async (tx) => {
      const before = await this.lock(tx, companyId, id);
      if (patch.code !== undefined && patch.code !== before.code) {
        await this.requireFreeCode(tx, companyId, patch.code);
      }
      const fields = defined(patch);
      const changes = diffChanges(auditedFields(before), fields);
      if (!hasChanges(changes)) {
        return before;
      }
      const after = await writeOrMapConflict(() =>
        tx
          .update(workLocations)
          .set({ ...fields, updatedAt: new Date(), updatedBy: currentUserId() })
          .where(and(eq(workLocations.companyId, companyId), eq(workLocations.id, id)))
          .returning(),
      );
      await this.audit.record({
        entityType: 'work_location',
        entityId: id,
        action: 'update',
        companyId,
        changes,
      });
      return after;
    });
  }

  /** Archives the location: it leaves pickers and matching, references keep it. */
  async archive(companyId: string, id: string): Promise<WorkLocationRow> {
    return this.setArchived(companyId, id, true);
  }

  /** Restores an archived location. */
  async restore(companyId: string, id: string): Promise<WorkLocationRow> {
    return this.setArchived(companyId, id, false);
  }

  private async setArchived(
    companyId: string,
    id: string,
    archive: boolean,
  ): Promise<WorkLocationRow> {
    return this.db.withTenant(companyId, async (tx) => {
      const before = await this.lock(tx, companyId, id);
      if (archive && before.archivedAt !== null) {
        throw conflictProblem('WORK_LOCATION_ALREADY_ARCHIVED', 'The location is archived.');
      }
      if (!archive && before.archivedAt === null) {
        throw conflictProblem('WORK_LOCATION_NOT_ARCHIVED', 'The location is not archived.');
      }
      const now = new Date();
      const [after] = await tx
        .update(workLocations)
        .set({ archivedAt: archive ? now : null, updatedAt: now, updatedBy: currentUserId() })
        .where(and(eq(workLocations.companyId, companyId), eq(workLocations.id, id)))
        .returning();
      if (after === undefined) {
        throw notFound();
      }
      await this.audit.record({
        entityType: 'work_location',
        entityId: id,
        action: archive ? 'archive' : 'restore',
        companyId,
        changes: diffChanges(before, { archivedAt: after.archivedAt }),
      });
      return after;
    });
  }

  private async lock(tx: Transaction, companyId: string, id: string): Promise<WorkLocationRow> {
    const [row] = await tx
      .select()
      .from(workLocations)
      .where(and(eq(workLocations.companyId, companyId), eq(workLocations.id, id)))
      .for('update');
    if (row === undefined) {
      throw notFound();
    }
    return row;
  }

  private async requireFreeCode(tx: Transaction, companyId: string, code: string): Promise<void> {
    const [taken] = await tx
      .select({ id: workLocations.id })
      .from(workLocations)
      .where(and(eq(workLocations.companyId, companyId), eq(workLocations.code, code)));
    if (taken !== undefined) {
      throw codeTaken();
    }
  }
}

/** The business fields of a location, as audited. */
function auditedFields(row: WorkLocationRow) {
  return {
    name: row.name,
    code: row.code,
    address: row.address,
    latitude: row.latitude,
    longitude: row.longitude,
    radiusM: row.radiusM,
    timezone: row.timezone,
  };
}

function defined<T extends object>(values: T): Partial<T> {
  return Object.fromEntries(
    Object.entries(values).filter(([, value]) => value !== undefined),
  ) as Partial<T>;
}

async function writeOrMapConflict(
  write: () => Promise<WorkLocationRow[]>,
): Promise<WorkLocationRow> {
  try {
    const [row] = await write();
    if (row === undefined) {
      throw notFound();
    }
    return row;
  } catch (error) {
    if (uniqueViolationConstraint(error) === 'work_locations_company_code_key') {
      throw codeTaken();
    }
    throw error;
  }
}

function codeTaken() {
  return fieldProblem(
    'WORK_LOCATION_CODE_TAKEN',
    'code',
    'Another location of this company already uses this code.',
  );
}

function notFound() {
  return notFoundProblem('The work location does not exist.');
}
