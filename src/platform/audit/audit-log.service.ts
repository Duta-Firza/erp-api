import { Injectable } from '@nestjs/common';
import { and, desc, eq, gte, isNull, lt, type SQL, sql } from 'drizzle-orm';
import { decodeCursor, encodeCursor } from '../../common/pagination/cursor';
import { ProblemException } from '../../common/problem/problem.exception';
import { DbContext, type DbExecutor } from '../../db/db-context';
import { auditLogs, companies, users } from '../../db/schema';
import { auditRange } from './audit-log-range';

export interface AuditLogFilters {
  readonly from?: string | undefined;
  readonly to?: string | undefined;
  readonly actorUserId?: string | undefined;
  readonly entityType?: string | undefined;
  readonly action?: string | undefined;
  readonly limit: number;
  readonly cursor?: string | undefined;
}

/** Which entries a query may return: one company's (tenant viewer) or the whole group's. */
export type AuditLogScope =
  | { readonly kind: 'company'; readonly companyId: string }
  | { readonly kind: 'group'; readonly companyId?: string | 'none' | undefined };

/** `occurred_at` with microseconds, as text: the cursor keeps full precision. */
const occurredAtText = sql<string>`to_char(${auditLogs.occurredAt} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

/**
 * Reads the audit log (PLT-01). The company viewer runs inside the request's tenant transaction
 * (RLS shows only that company's rows, and the query filters by it too). The group viewer runs in
 * the group context, after the group permission check. Newest first, cursor-paginated on
 * `(occurred_at, id)`, so new entries never shift later pages. Actor and company names come from
 * joins, so a renamed user shows the current name.
 */
@Injectable()
export class AuditLogService {
  constructor(private readonly db: DbContext) {}

  async list(scope: AuditLogScope, filters: AuditLogFilters, now: Date = new Date()) {
    const run = async (executor: DbExecutor) => {
      const rows = await this.listQuery(executor, scope, filters, now);
      const data = rows.slice(0, filters.limit);
      const last = data.at(-1);
      return {
        data: data.map(toEntry),
        nextCursor:
          rows.length > filters.limit && last !== undefined
            ? encodeCursor([last.occurredAtText, last.id])
            : null,
      };
    };
    return scope.kind === 'group'
      ? this.db.withGroupScope((tx) => run(tx))
      : this.db.withTenant(scope.companyId, (tx) => run(tx));
  }

  /** The list query, also used by the index tests (EXPLAIN). */
  listQuery(
    executor: DbExecutor,
    scope: AuditLogScope,
    filters: AuditLogFilters,
    now: Date = new Date(),
  ) {
    const { from, to } = auditRange(filters, now);
    const after = filters.cursor === undefined ? undefined : decodeCursor(filters.cursor, 2);
    const conditions: (SQL | undefined)[] = [
      gte(auditLogs.occurredAt, from),
      lt(auditLogs.occurredAt, to),
      filters.actorUserId === undefined
        ? undefined
        : eq(auditLogs.actorUserId, filters.actorUserId),
      filters.entityType === undefined ? undefined : eq(auditLogs.entityType, filters.entityType),
      filters.action === undefined ? undefined : eq(auditLogs.action, filters.action),
      after === undefined
        ? undefined
        : sql`(${auditLogs.occurredAt}, ${auditLogs.id}) < (${after[0]}::timestamptz, ${after[1]}::uuid)`,
    ];
    if (scope.kind === 'company') {
      conditions.push(eq(auditLogs.companyId, scope.companyId));
    } else if (scope.companyId === 'none') {
      conditions.push(isNull(auditLogs.companyId));
    } else if (scope.companyId !== undefined) {
      conditions.push(eq(auditLogs.companyId, scope.companyId));
    }
    return this.selectEntries(executor)
      .where(and(...conditions))
      .orderBy(desc(auditLogs.occurredAt), desc(auditLogs.id))
      .limit(filters.limit + 1);
  }

  /** One entry, or `404` when it does not exist or is not visible in this scope. */
  async get(scope: AuditLogScope, id: string) {
    const run = async (executor: DbExecutor) => {
      const [row] = await this.selectEntries(executor).where(
        and(
          eq(auditLogs.id, id),
          scope.kind === 'company' ? eq(auditLogs.companyId, scope.companyId) : undefined,
        ),
      );
      if (row === undefined) {
        throw new ProblemException({
          status: 404,
          code: 'NOT_FOUND',
          detail: 'The audit entry does not exist.',
        });
      }
      return toEntry(row);
    };
    return scope.kind === 'group'
      ? this.db.withGroupScope((tx) => run(tx))
      : this.db.withTenant(scope.companyId, (tx) => run(tx));
  }

  private selectEntries(executor: DbExecutor) {
    return executor
      .select({
        id: auditLogs.id,
        occurredAt: auditLogs.occurredAt,
        occurredAtText,
        actorType: auditLogs.actorType,
        actorId: users.id,
        actorName: users.fullName,
        actorEmail: users.email,
        companyId: companies.id,
        companyCode: companies.code,
        companyName: companies.displayName,
        companyStatus: companies.status,
        entityType: auditLogs.entityType,
        entityId: auditLogs.entityId,
        action: auditLogs.action,
        changes: auditLogs.changes,
        metadata: auditLogs.metadata,
        requestId: auditLogs.requestId,
        ip: auditLogs.ip,
        userAgent: auditLogs.userAgent,
      })
      .from(auditLogs)
      .leftJoin(users, eq(users.id, auditLogs.actorUserId))
      .leftJoin(companies, eq(companies.id, auditLogs.companyId));
  }
}

type EntryRow = Awaited<ReturnType<ReturnType<AuditLogService['listQuery']>['execute']>>[number];

function toEntry(row: EntryRow) {
  return {
    id: row.id,
    occurredAt: row.occurredAt.toISOString(),
    actorType: row.actorType,
    actor:
      row.actorId === null || row.actorName === null || row.actorEmail === null
        ? null
        : { id: row.actorId, fullName: row.actorName, email: row.actorEmail },
    company:
      row.companyId === null ||
      row.companyCode === null ||
      row.companyName === null ||
      row.companyStatus === null
        ? null
        : {
            id: row.companyId,
            code: row.companyCode,
            displayName: row.companyName,
            status: row.companyStatus,
          },
    entityType: row.entityType,
    entityId: row.entityId,
    action: row.action,
    changes: row.changes,
    metadata: row.metadata,
    requestId: row.requestId,
    ip: row.ip,
    userAgent: row.userAgent,
  };
}
