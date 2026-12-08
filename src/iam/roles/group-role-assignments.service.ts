import { Injectable } from '@nestjs/common';
import { and, asc, eq, gt, sql } from 'drizzle-orm';
import { currentUserId } from '../../common/context/request-context';
import { decodeCursor, toPage } from '../../common/pagination/cursor';
import { ProblemException } from '../../common/problem/problem.exception';
import { DbContext, type Transaction } from '../../db/db-context';
import { groupRoleAssignments, roles, type UserStatus, users } from '../../db/schema';
import { AuditService } from '../../platform/audit/audit.service';
import { createdValues } from '../../platform/audit/audit-changes';
import { GROUP_SUPER_ADMIN, type GroupRoleCode } from '../access/permission-catalog';
import { removesLastActiveSuperAdmin, type SuperAdminHolder } from './last-admin';
import { RolesService } from './roles.service';

export interface GroupRoleAssignmentView {
  readonly id: string;
  readonly roleCode: GroupRoleCode;
  readonly user: { id: string; email: string; fullName: string; status: UserStatus };
  readonly createdAt: string;
  readonly createdBy: string | null;
}

/** Arbitrary constant key of the advisory lock that serializes changes to the super admins. */
const SUPER_ADMIN_LOCK_KEY = 4_731_209_877;

/** Group roles and their holders (IAM-05). Group-scoped tables: no database context needed. */
@Injectable()
export class GroupRoleAssignmentsService {
  constructor(
    private readonly db: DbContext,
    private readonly roles: RolesService,
    private readonly audit: AuditService,
  ) {}

  async list(query: {
    roleCode?: GroupRoleCode | undefined;
    limit: number;
    cursor?: string | undefined;
  }): Promise<{ data: GroupRoleAssignmentView[]; nextCursor: string | null }> {
    const after = query.cursor === undefined ? undefined : decodeCursor(query.cursor, 1)[0];
    const rows = await this.selectViews()
      .where(
        and(
          eq(roles.scope, 'group'),
          query.roleCode === undefined ? undefined : eq(roles.code, query.roleCode),
          after === undefined ? undefined : gt(groupRoleAssignments.id, after),
        ),
      )
      .orderBy(asc(groupRoleAssignments.id))
      .limit(query.limit + 1);
    return toPage(rows.map(toView), query.limit, (row) => [row.id]);
  }

  /** Whether anybody holds the role (the CLI uses it to detect the first bootstrap). */
  async anyHolder(roleCode: GroupRoleCode): Promise<boolean> {
    const [row] = await this.db.executor
      .select({ id: groupRoleAssignments.id })
      .from(groupRoleAssignments)
      .innerJoin(roles, eq(roles.id, groupRoleAssignments.roleId))
      .where(eq(roles.code, roleCode))
      .limit(1);
    return row !== undefined;
  }

  /** Active users holding a group role (APR-01: `approval.unassigned` goes to the super admins). */
  async activeHolderIds(roleCode: GroupRoleCode): Promise<string[]> {
    const rows = await this.db.executor
      .selectDistinct({ userId: groupRoleAssignments.userId })
      .from(groupRoleAssignments)
      .innerJoin(roles, eq(roles.id, groupRoleAssignments.roleId))
      .innerJoin(users, eq(users.id, groupRoleAssignments.userId))
      .where(and(eq(roles.code, roleCode), eq(users.status, 'active')));
    return rows.map((row) => row.userId);
  }

  /** Assigns a group role and audits it. `422 USER_NOT_FOUND`, `409 ROLE_ALREADY_ASSIGNED`. */
  async assign(userId: string, roleCode: GroupRoleCode): Promise<GroupRoleAssignmentView> {
    const result = await this.ensureAssigned(userId, roleCode);
    if (!result.created) {
      throw new ProblemException({
        status: 409,
        code: 'ROLE_ALREADY_ASSIGNED',
        detail: 'The user already holds this role.',
      });
    }
    return result.assignment;
  }

  /**
   * Assigns the role unless the user already holds it (idempotent; the CLI uses it). Only a new
   * assignment is audited.
   */
  async ensureAssigned(
    userId: string,
    roleCode: GroupRoleCode,
  ): Promise<{ created: boolean; assignment: GroupRoleAssignmentView }> {
    return this.db.transaction(async (tx) => {
      const [user] = await tx.select({ id: users.id }).from(users).where(eq(users.id, userId));
      if (user === undefined) {
        throw new ProblemException({
          status: 422,
          code: 'USER_NOT_FOUND',
          detail: 'The user does not exist.',
          errors: [{ path: 'userId', code: 'USER_NOT_FOUND', message: 'Unknown user' }],
        });
      }
      const roleId = await this.roles.idOf(roleCode);
      const inserted = await tx
        .insert(groupRoleAssignments)
        .values({ userId, roleId, createdBy: currentUserId() })
        .onConflictDoNothing()
        .returning({ id: groupRoleAssignments.id });
      const created = inserted[0];
      if (created !== undefined) {
        await this.audit.record({
          entityType: 'role_assignment',
          entityId: created.id,
          action: 'create',
          companyId: null,
          changes: createdValues({ scope: 'group', userId, roleCode }),
        });
      }
      const [row] = await this.selectViews().where(
        and(eq(groupRoleAssignments.userId, userId), eq(groupRoleAssignments.roleId, roleId)),
      );
      if (row === undefined) {
        throw new Error('group role assignment vanished inside its transaction');
      }
      return { created: created !== undefined, assignment: toView(row) };
    });
  }

  /** Removes an assignment and audits it. `404`, or `409 LAST_SUPER_ADMIN` for the last one. */
  async remove(id: string): Promise<void> {
    await this.db.transaction(async (tx) => {
      const [target] = await tx
        .select({
          id: groupRoleAssignments.id,
          userId: groupRoleAssignments.userId,
          roleId: groupRoleAssignments.roleId,
          roleCode: roles.code,
        })
        .from(groupRoleAssignments)
        .innerJoin(roles, eq(roles.id, groupRoleAssignments.roleId))
        .where(eq(groupRoleAssignments.id, id));
      if (target === undefined) {
        throw new ProblemException({
          status: 404,
          code: 'NOT_FOUND',
          detail: 'The role assignment does not exist.',
        });
      }
      if (
        target.roleCode === GROUP_SUPER_ADMIN &&
        removesLastActiveSuperAdmin(await this.lockSuperAdmins(tx), id)
      ) {
        throw new ProblemException({
          status: 409,
          code: 'LAST_SUPER_ADMIN',
          detail: 'The last active Group Super Admin cannot be removed.',
        });
      }
      const deleted = await tx
        .delete(groupRoleAssignments)
        .where(eq(groupRoleAssignments.id, id))
        .returning({ id: groupRoleAssignments.id });
      if (deleted.length === 0) {
        throw new ProblemException({
          status: 404,
          code: 'NOT_FOUND',
          detail: 'The role assignment does not exist.',
        });
      }
      await this.audit.record({
        entityType: 'role_assignment',
        entityId: id,
        action: 'delete',
        companyId: null,
        metadata: { scope: 'group', userId: target.userId, roleCode: target.roleCode },
      });
    });
  }

  /** The users holding the Group Super Admin role with an active account (OPS-05's warning). */
  async activeSuperAdminIds(): Promise<string[]> {
    const rows = await this.db.executor
      .select({ userId: users.id })
      .from(groupRoleAssignments)
      .innerJoin(roles, eq(roles.id, groupRoleAssignments.roleId))
      .innerJoin(users, eq(users.id, groupRoleAssignments.userId))
      .where(and(eq(roles.code, GROUP_SUPER_ADMIN), eq(users.status, 'active')));
    return [...new Set(rows.map((row) => row.userId))];
  }

  /**
   * Serializes changes that could leave no active Group Super Admin (removing an assignment,
   * disabling an account, IAM-04) and returns the holders with their account status, read after
   * the lock so concurrent changes see each other.
   */
  async lockSuperAdmins(tx: Transaction): Promise<SuperAdminHolder[]> {
    await tx.execute(sql`select pg_advisory_xact_lock(${SUPER_ADMIN_LOCK_KEY})`);
    const rows = await tx
      .select({ assignmentId: groupRoleAssignments.id, userId: users.id, status: users.status })
      .from(groupRoleAssignments)
      .innerJoin(roles, eq(roles.id, groupRoleAssignments.roleId))
      .innerJoin(users, eq(users.id, groupRoleAssignments.userId))
      .where(eq(roles.code, GROUP_SUPER_ADMIN))
      .orderBy(asc(groupRoleAssignments.id));
    return rows.map((row) => ({
      assignmentId: row.assignmentId,
      userId: row.userId,
      active: row.status === 'active',
    }));
  }

  private selectViews() {
    return this.db.executor
      .select({
        id: groupRoleAssignments.id,
        roleCode: roles.code,
        createdAt: groupRoleAssignments.createdAt,
        createdBy: groupRoleAssignments.createdBy,
        userId: users.id,
        email: users.email,
        fullName: users.fullName,
        status: users.status,
      })
      .from(groupRoleAssignments)
      .innerJoin(roles, eq(roles.id, groupRoleAssignments.roleId))
      .innerJoin(users, eq(users.id, groupRoleAssignments.userId));
  }
}

function toView(row: {
  id: string;
  roleCode: string;
  createdAt: Date;
  createdBy: string | null;
  userId: string;
  email: string;
  fullName: string;
  status: UserStatus;
}): GroupRoleAssignmentView {
  return {
    id: row.id,
    roleCode: row.roleCode as GroupRoleCode,
    user: { id: row.userId, email: row.email, fullName: row.fullName, status: row.status },
    createdAt: row.createdAt.toISOString(),
    createdBy: row.createdBy,
  };
}
