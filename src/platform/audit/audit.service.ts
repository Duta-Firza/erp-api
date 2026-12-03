import { Injectable } from '@nestjs/common';
import { type Actor, currentRequestContext } from '../../common/context/request-context';
import { DbContext } from '../../db/db-context';
import { type AuditActorType, auditLogs } from '../../db/schema';
import type { AuditChanges, AuditCreatedValues } from './audit-changes';

/** `snake_case` names for entity types and actions. */
const NAME_PATTERN = /^[a-z][a-z0-9_]*$/;

export interface AuditEntry {
  /** `snake_case` noun: `company`, `user`, `group_settings`, `role_assignment`, `tenant`, ... */
  readonly entityType: string;
  /** Usually a UUID. */
  readonly entityId?: string | null;
  /** `create`, `update`, `archive`, `unarchive`, `delete`, `login`, `logout`, `access`, ... */
  readonly action: string;
  /** From `diffChanges()` for updates or `createdValues()` for creates. */
  readonly changes?: AuditChanges | AuditCreatedValues | null;
  /** Extra context, for example a reason or the session ID. Never secrets. */
  readonly metadata?: Readonly<Record<string, unknown>> | null;
  /**
   * The company the entry belongs to. Defaults to the company of the active tenant transaction, or
   * `null` (a group-level entry) in any other context. Pass `null` to record a group-level entry
   * from a tenant transaction.
   */
  readonly companyId?: string | null;
  /**
   * Records the entry for this user when the request has no signed-in actor yet, for example a
   * login or a failed login for an existing account.
   */
  readonly actorUserId?: string;
  /**
   * Records the entry as the system's even inside a user's request, for what the system does on
   * its own as a consequence (an approval step re-resolved after an HR change, a push subscription
   * removed over the limit, PLT-04 and APR-01).
   */
  readonly asSystem?: boolean;
}

/**
 * Writes audit log entries (PLT-01). `record()` joins the caller's transaction, so an entry commits
 * or rolls back with the change it describes. It takes the actor, request ID, IP and user agent
 * from the current request context; jobs record `actor_type = 'system'` and the CLI `cli`.
 */
@Injectable()
export class AuditService {
  constructor(private readonly db: DbContext) {}

  async record(entry: AuditEntry): Promise<void> {
    if (!NAME_PATTERN.test(entry.entityType) || !NAME_PATTERN.test(entry.action)) {
      throw new Error(`Audit entity type and action must be snake_case: ${entry.entityType}`);
    }
    const tx = this.db.requireTransaction();
    const context = currentRequestContext();
    if (context === undefined) {
      throw new Error('AuditService.record() needs a request, job or CLI context');
    }
    const actor =
      entry.asSystem === true
        ? { actorType: 'system' as const, actorUserId: null }
        : actorColumns(context.actor, entry.actorUserId);
    const active = this.db.current;
    const companyId =
      entry.companyId !== undefined
        ? entry.companyId
        : active?.kind === 'tenant'
          ? active.companyId
          : null;

    // No RETURNING: in a context that cannot read the new row (for example a group-level entry
    // written without the group context), RETURNING would trip the SELECT policies.
    await tx.insert(auditLogs).values({
      ...actor,
      companyId,
      entityType: entry.entityType,
      entityId: entry.entityId ?? null,
      action: entry.action,
      changes: entry.changes ?? null,
      metadata: entry.metadata ? { ...entry.metadata } : null,
      requestId: context.requestId,
      ip: context.ip,
      userAgent: context.userAgent,
    });
  }
}

function actorColumns(
  actor: Actor,
  actorUserId: string | undefined,
): { actorType: AuditActorType; actorUserId: string | null } {
  if (actorUserId !== undefined) {
    return { actorType: 'user', actorUserId };
  }
  switch (actor.type) {
    case 'user':
      return { actorType: 'user', actorUserId: actor.userId };
    case 'system':
      return { actorType: 'system', actorUserId: null };
    case 'cli':
      return { actorType: 'cli', actorUserId: null };
    case 'anonymous':
      throw new Error('An audit entry needs an actor: sign the user in or pass actorUserId');
  }
}
