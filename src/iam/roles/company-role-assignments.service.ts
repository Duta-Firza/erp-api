import { Injectable } from '@nestjs/common';
import { and, asc, eq, gt, inArray, or } from 'drizzle-orm';
import { currentUserId } from '../../common/context/request-context';
import { decodeCursor, toPage } from '../../common/pagination/cursor';
import { ProblemException } from '../../common/problem/problem.exception';
import { DbContext } from '../../db/db-context';
import { companyRoleAssignments, roles, type UserStatus, users } from '../../db/schema';
import { AuditService } from '../../platform/audit/audit.service';
import { createdValues } from '../../platform/audit/audit-changes';
import {
  type AssignableCompanyRoleCode,
  COMPANY_ADMIN,
  isRoleCode,
  type RoleCode,
} from '../access/permission-catalog';
import { CompanyRoleChanges } from './company-role-changes';
import { removesLastHolder } from './last-admin';
import { RolesService } from './roles.service';

export interface CompanyRoleAssignmentView {
  readonly id: string;
  readonly companyId: string;
  readonly roleCode: AssignableCompanyRoleCode;
  readonly user: { id: string; email: string; fullName: string; status: UserStatus };
  readonly createdAt: string;
  readonly createdBy: string | null;
}

/** One user's company roles in one company, as listed by `GET /role-assignments`. */
export interface CompanyMemberRoles {
  readonly user: { id: string; email: string; fullName: string; status: UserStatus };
  readonly roles: { id: string; roleCode: AssignableCompanyRoleCode; createdAt: string }[];
}

/**
 * Company role assignments (IAM-05, ORG-02), a tenant table. Every method runs in the tenant
 * context of the company it is given: it joins the request's tenant transaction, or opens one (the
 * group endpoints call it after their group permission check).
 */
@Injectable()
export class CompanyRoleAssignmentsService {
  constructor(
    private readonly db: DbContext,
    private readonly roles: RolesService,
    private readonly audit: AuditService,
    private readonly roleChanges: CompanyRoleChanges,
  ) {}

  /** Role codes the user holds in the company. */
  async rolesOf(userId: string, companyId: string): Promise<{ roleId: string; code: string }[]> {
    return this.db.withTenant(companyId, (tx) =>
      tx
        .select({ roleId: roles.id, code: roles.code })
        .from(companyRoleAssignments)
        .innerJoin(roles, eq(roles.id, companyRoleAssignments.roleId))
        .where(
          and(
            eq(companyRoleAssignments.companyId, companyId),
            eq(companyRoleAssignments.userId, userId),
          ),
        ),
    );
  }

  /** Assignments of one role (for example the Company Admins), one page ordered by ID. */
  async listByRole(
    companyId: string,
    roleCode: AssignableCompanyRoleCode,
    page: { limit: number; cursor?: string | undefined },
  ): Promise<{ data: CompanyRoleAssignmentView[]; nextCursor: string | null }> {
    const after = page.cursor === undefined ? undefined : decodeCursor(page.cursor, 1)[0];
    return this.db.withTenant(companyId, async () => {
      const rows = await this.selectViews()
        .where(
          and(
            eq(companyRoleAssignments.companyId, companyId),
            eq(roles.code, roleCode),
            after === undefined ? undefined : gt(companyRoleAssignments.id, after),
          ),
        )
        .orderBy(asc(companyRoleAssignments.id))
        .limit(page.limit + 1);
      return toPage(rows.map(toView), page.limit, (row) => [row.id]);
    });
  }

  /** Users holding company roles, with all their roles, ordered by name (IAM-05). */
  async listMembers(
    companyId: string,
    query: {
      roleCode?: AssignableCompanyRoleCode | undefined;
      limit: number;
      cursor?: string | undefined;
    },
  ): Promise<{ data: CompanyMemberRoles[]; nextCursor: string | null }> {
    const after = query.cursor === undefined ? undefined : decodeCursor(query.cursor, 2);
    return this.db.withTenant(companyId, async (tx) => {
      const holders = tx
        .selectDistinct({ userId: companyRoleAssignments.userId })
        .from(companyRoleAssignments)
        .innerJoin(roles, eq(roles.id, companyRoleAssignments.roleId))
        .where(
          and(
            eq(companyRoleAssignments.companyId, companyId),
            query.roleCode === undefined ? undefined : eq(roles.code, query.roleCode),
          ),
        );
      const people = await tx
        .select({
          id: users.id,
          email: users.email,
          fullName: users.fullName,
          status: users.status,
        })
        .from(users)
        .where(
          and(
            inArray(users.id, holders),
            after === undefined
              ? undefined
              : or(
                  gt(users.fullName, after[0] ?? ''),
                  and(eq(users.fullName, after[0] ?? ''), gt(users.id, after[1] ?? '')),
                ),
          ),
        )
        .orderBy(asc(users.fullName), asc(users.id))
        .limit(query.limit + 1);
      const page = toPage(people, query.limit, (person) => [person.fullName, person.id]);
      if (page.data.length === 0) {
        return { data: [], nextCursor: page.nextCursor };
      }
      const assignments = await this.selectViews().where(
        and(
          eq(companyRoleAssignments.companyId, companyId),
          inArray(
            companyRoleAssignments.userId,
            page.data.map((person) => person.id),
          ),
        ),
      );
      return {
        data: page.data.map((person) => ({
          user: person,
          roles: assignments
            .filter((row) => row.userId === person.id)
            .sort((a, b) => a.roleCode.localeCompare(b.roleCode))
            .map((row) => ({
              id: row.id,
              roleCode: row.roleCode as AssignableCompanyRoleCode,
              createdAt: row.createdAt.toISOString(),
            })),
        })),
        nextCursor: page.nextCursor,
      };
    });
  }

  /**
   * Assigns a company role and audits it with the company. `422 USER_NOT_FOUND`,
   * `409 ROLE_ALREADY_ASSIGNED`. Membership rules are the caller's job (IAM-05 vs ORG-02).
   */
  async assign(
    companyId: string,
    userId: string,
    roleCode: AssignableCompanyRoleCode,
  ): Promise<CompanyRoleAssignmentView> {
    const result = await this.ensureAssigned(companyId, userId, roleCode);
    if (!result.created) {
      throw new ProblemException({
        status: 409,
        code: 'ROLE_ALREADY_ASSIGNED',
        detail: 'The user already holds this role in the company.',
      });
    }
    return result.assignment;
  }

  /** Assigns the role unless the user holds it already (idempotent; the seed uses it). */
  async ensureAssigned(
    companyId: string,
    userId: string,
    roleCode: AssignableCompanyRoleCode,
  ): Promise<{ created: boolean; assignment: CompanyRoleAssignmentView }> {
    return this.db.withTenant(companyId, async (tx) => {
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
        .insert(companyRoleAssignments)
        .values({ companyId, userId, roleId, createdBy: currentUserId() })
        .onConflictDoNothing()
        .returning({ id: companyRoleAssignments.id });
      const created = inserted[0];
      if (created !== undefined) {
        await this.audit.record({
          entityType: 'role_assignment',
          entityId: created.id,
          action: 'create',
          companyId,
          changes: createdValues({ scope: 'company', userId, roleCode }),
        });
        await this.roleChanges.rolesChanged(companyId, userId);
      }
      const [row] = await this.selectViews().where(
        and(
          eq(companyRoleAssignments.companyId, companyId),
          eq(companyRoleAssignments.userId, userId),
          eq(companyRoleAssignments.roleId, roleId),
        ),
      );
      if (row === undefined) {
        throw new Error('company role assignment vanished inside its transaction');
      }
      return { created: created !== undefined, assignment: toView(row) };
    });
  }

  /**
   * Removes an assignment of the company and audits it. Removing the last Company Admin answers
   * `409 LAST_COMPANY_ADMIN` unless `allowLastAdmin` (a Group Super Admin may do it). `404` when the
   * assignment is not in this company.
   */
  async remove(
    companyId: string,
    target: { assignmentId: string } | { userId: string; roleCode: AssignableCompanyRoleCode },
    options: { allowLastAdmin: boolean },
  ): Promise<void> {
    await this.db.withTenant(companyId, async (tx) => {
      const [row] = await tx
        .select({
          id: companyRoleAssignments.id,
          userId: companyRoleAssignments.userId,
          roleId: companyRoleAssignments.roleId,
          roleCode: roles.code,
        })
        .from(companyRoleAssignments)
        .innerJoin(roles, eq(roles.id, companyRoleAssignments.roleId))
        .where(
          and(
            eq(companyRoleAssignments.companyId, companyId),
            'assignmentId' in target
              ? eq(companyRoleAssignments.id, target.assignmentId)
              : and(
                  eq(companyRoleAssignments.userId, target.userId),
                  eq(roles.code, target.roleCode),
                ),
          ),
        );
      if (row === undefined) {
        throw new ProblemException({
          status: 404,
          code: 'NOT_FOUND',
          detail: 'The role assignment does not exist in this company.',
        });
      }
      if (row.roleCode === COMPANY_ADMIN && !options.allowLastAdmin) {
        const holders = await tx
          .select({ id: companyRoleAssignments.id })
          .from(companyRoleAssignments)
          .where(
            and(
              eq(companyRoleAssignments.companyId, companyId),
              eq(companyRoleAssignments.roleId, row.roleId),
            ),
          )
          .orderBy(asc(companyRoleAssignments.id))
          .for('update');
        if (
          removesLastHolder(
            holders.map((holder) => holder.id),
            row.id,
          )
        ) {
          throw new ProblemException({
            status: 409,
            code: 'LAST_COMPANY_ADMIN',
            detail: 'The last Company Admin of the company cannot be removed.',
          });
        }
      }
      const deleted = await tx
        .delete(companyRoleAssignments)
        .where(eq(companyRoleAssignments.id, row.id))
        .returning({ id: companyRoleAssignments.id });
      if (deleted.length === 0) {
        throw new ProblemException({
          status: 404,
          code: 'NOT_FOUND',
          detail: 'The role assignment does not exist in this company.',
        });
      }
      await this.audit.record({
        entityType: 'role_assignment',
        entityId: row.id,
        action: 'delete',
        companyId,
        metadata: { scope: 'company', userId: row.userId, roleCode: row.roleCode },
      });
      await this.roleChanges.rolesChanged(companyId, row.userId);
    });
  }

  /** Users holding a company role in the company (APR-01 role steps and the fallback). */
  async holderUserIds(companyId: string, roleCode: AssignableCompanyRoleCode): Promise<string[]> {
    return this.db.withTenant(companyId, async (tx) => {
      const rows = await tx
        .selectDistinct({ userId: companyRoleAssignments.userId })
        .from(companyRoleAssignments)
        .innerJoin(roles, eq(roles.id, companyRoleAssignments.roleId))
        .where(and(eq(companyRoleAssignments.companyId, companyId), eq(roles.code, roleCode)));
      return rows.map((row) => row.userId);
    });
  }

  /** Which of these users hold any company role in the company (membership, APR-01). */
  async usersWithAnyRole(companyId: string, userIds: readonly string[]): Promise<Set<string>> {
    if (userIds.length === 0) {
      return new Set();
    }
    return this.db.withTenant(companyId, async (tx) => {
      const rows = await tx
        .selectDistinct({ userId: companyRoleAssignments.userId })
        .from(companyRoleAssignments)
        .where(
          and(
            eq(companyRoleAssignments.companyId, companyId),
            inArray(companyRoleAssignments.userId, [...new Set(userIds)]),
          ),
        );
      return new Set(rows.map((row) => row.userId));
    });
  }

  /**
   * The signed-in user's company roles in every company, read through the self context (ADR 0009).
   * Unknown role codes are dropped.
   */
  async ownAssignments(): Promise<{ companyId: string; roleId: string; code: RoleCode }[]> {
    const rows = await this.db.withSelf((tx) =>
      tx
        .select({
          companyId: companyRoleAssignments.companyId,
          roleId: roles.id,
          code: roles.code,
        })
        .from(companyRoleAssignments)
        .innerJoin(roles, eq(roles.id, companyRoleAssignments.roleId)),
    );
    return rows.filter((row): row is { companyId: string; roleId: string; code: RoleCode } =>
      isRoleCode(row.code),
    );
  }

  private selectViews() {
    return this.db.executor
      .select({
        id: companyRoleAssignments.id,
        companyId: companyRoleAssignments.companyId,
        roleCode: roles.code,
        createdAt: companyRoleAssignments.createdAt,
        createdBy: companyRoleAssignments.createdBy,
        userId: users.id,
        email: users.email,
        fullName: users.fullName,
        status: users.status,
      })
      .from(companyRoleAssignments)
      .innerJoin(roles, eq(roles.id, companyRoleAssignments.roleId))
      .innerJoin(users, eq(users.id, companyRoleAssignments.userId));
  }
}

function toView(row: {
  id: string;
  companyId: string;
  roleCode: string;
  createdAt: Date;
  createdBy: string | null;
  userId: string;
  email: string;
  fullName: string;
  status: UserStatus;
}): CompanyRoleAssignmentView {
  return {
    id: row.id,
    companyId: row.companyId,
    roleCode: row.roleCode as AssignableCompanyRoleCode,
    user: { id: row.userId, email: row.email, fullName: row.fullName, status: row.status },
    createdAt: row.createdAt.toISOString(),
    createdBy: row.createdBy,
  };
}
