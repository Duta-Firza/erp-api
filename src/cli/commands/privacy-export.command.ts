import { writeFile } from 'node:fs/promises';
import type { INestApplicationContext } from '@nestjs/common';
import { and, asc, eq, getTableColumns, inArray, isNull, or } from 'drizzle-orm';
import { cliContext, runWithContext } from '../../common/context/request-context';
import { DbContext } from '../../db/db-context';
import {
  approvalActions,
  attendanceConsents,
  attendanceDays,
  attendanceEvents,
  auditLogs,
  companies,
  companyRoleAssignments,
  employeePositions,
  employees,
  leaveLedger,
  leaveRequests,
  notifications,
  roles,
  userMfa,
  userRecoveryCodes,
} from '../../db/schema';
import { SessionsService } from '../../iam/sessions/sessions.service';
import { UsersService } from '../../iam/users/users.service';
import { AuditService } from '../../platform/audit/audit.service';
import { CliError, type CliIo } from '../cli-io';

/** The export's format, for whoever reads the file later. */
export const PRIVACY_EXPORT_FORMAT = 'bilo-privacy-export/1';

/** Leaves out columns that are internal bookkeeping (request hashes and idempotency keys). */
function withoutInternals<T extends Record<string, unknown>>(
  columns: T,
): Omit<T, 'requestHash' | 'idempotencyKey'> {
  const { requestHash: _hash, idempotencyKey: _key, ...rest } = columns;
  return rest;
}

/**
 * `pnpm cli privacy:export --email <email> --out <file>` (OPS-05, UU PDP access and copy): writes a
 * JSON file of one person's data across companies — the profile, the 2FA state (never a secret),
 * active sessions, notifications, and per company the roles, employments with positions,
 * attendance consents, events and days, leave requests and ledger, and the approval actions they
 * took — plus the audit entries where they are the actor or the entity. The companies come from
 * the person's own rows in the self context; each is read in its own tenant context. The export
 * is audited as `user · privacy_export` (`actor_type = 'cli'`); the file contents are never logged.
 * The file is created with mode 0600 and never overwrites an existing one.
 */
export async function runPrivacyExport(
  app: INestApplicationContext,
  options: { readonly email: string; readonly out: string },
  io: Pick<CliIo, 'out'>,
  now: Date = new Date(),
): Promise<{ companies: number }> {
  return runWithContext(cliContext('privacy:export'), async () => {
    const db = app.get(DbContext);
    const user = await app.get(UsersService).findByEmail(options.email);
    if (user === undefined) {
      throw new CliError('No user has that email address.');
    }
    const { passwordHash: _passwordHash, ...profile } = user;

    const [mfa] = await db.executor
      .select({ status: userMfa.status, enabledAt: userMfa.enabledAt })
      .from(userMfa)
      .where(eq(userMfa.userId, user.id));
    const unusedCodes = await db.executor
      .select({ id: userRecoveryCodes.id })
      .from(userRecoveryCodes)
      .where(and(eq(userRecoveryCodes.userId, user.id), isNull(userRecoveryCodes.usedAt)));
    const activeSessions = (await app.get(SessionsService).activeOf(user.id, now)).map(
      (session) => ({
        id: session.id,
        createdAt: session.createdAt,
        lastSeenAt: session.lastSeenAt,
        expiresAt: session.expiresAt,
        ip: session.ip,
        userAgent: session.userAgent,
        mfaMethod: session.mfaMethod,
      }),
    );

    // The person's own rows across companies (self context), then one tenant context each.
    const own = await db.withSelf(
      async (tx) => ({
        employments: await tx
          .select({ companyId: employees.companyId })
          .from(employees)
          .where(eq(employees.userId, user.id)),
        roles: await tx
          .select({ companyId: companyRoleAssignments.companyId })
          .from(companyRoleAssignments)
          .where(eq(companyRoleAssignments.userId, user.id)),
        notifications: await tx
          .select()
          .from(notifications)
          .where(eq(notifications.userId, user.id))
          .orderBy(asc(notifications.createdAt)),
      }),
      { userId: user.id },
    );
    const companyIds = [
      ...new Set([...own.employments, ...own.roles].map((row) => row.companyId)),
    ].sort();
    const companyRows =
      companyIds.length === 0
        ? []
        : await db.executor
            .select({ id: companies.id, code: companies.code, displayName: companies.displayName })
            .from(companies)
            .where(inArray(companies.id, companyIds))
            .orderBy(asc(companies.code));

    const perCompany = [];
    const employeeIds: string[] = [];
    for (const company of companyRows) {
      perCompany.push(
        await db.withTenant(company.id, async (tx) => {
          const employments = await tx
            .select()
            .from(employees)
            .where(and(eq(employees.companyId, company.id), eq(employees.userId, user.id)))
            .orderBy(asc(employees.joinDate));
          const ids = employments.map((row) => row.id);
          employeeIds.push(...ids);
          const byEmployee = <T>(fn: (ids: string[]) => Promise<T[]>) =>
            ids.length === 0 ? Promise.resolve([]) : fn(ids);
          return {
            company,
            roles: (
              await tx
                .select({ code: roles.code, since: companyRoleAssignments.createdAt })
                .from(companyRoleAssignments)
                .innerJoin(roles, eq(roles.id, companyRoleAssignments.roleId))
                .where(
                  and(
                    eq(companyRoleAssignments.companyId, company.id),
                    eq(companyRoleAssignments.userId, user.id),
                  ),
                )
            ).sort((a, b) => a.code.localeCompare(b.code)),
            employments: await Promise.all(
              employments.map(async (employment) => ({
                ...employment,
                positions: await tx
                  .select()
                  .from(employeePositions)
                  .where(
                    and(
                      eq(employeePositions.companyId, company.id),
                      eq(employeePositions.employeeId, employment.id),
                    ),
                  )
                  .orderBy(asc(employeePositions.startDate)),
              })),
            ),
            attendance: {
              consents: await byEmployee((list) =>
                tx
                  .select()
                  .from(attendanceConsents)
                  .where(
                    and(
                      eq(attendanceConsents.companyId, company.id),
                      inArray(attendanceConsents.employeeId, list),
                    ),
                  )
                  .orderBy(asc(attendanceConsents.acceptedAt)),
              ),
              events: await byEmployee((list) =>
                tx
                  .select(withoutInternals(getTableColumns(attendanceEvents)))
                  .from(attendanceEvents)
                  .where(
                    and(
                      eq(attendanceEvents.companyId, company.id),
                      inArray(attendanceEvents.employeeId, list),
                    ),
                  )
                  .orderBy(asc(attendanceEvents.occurredAt)),
              ),
              days: await byEmployee((list) =>
                tx
                  .select()
                  .from(attendanceDays)
                  .where(
                    and(
                      eq(attendanceDays.companyId, company.id),
                      inArray(attendanceDays.employeeId, list),
                    ),
                  )
                  .orderBy(asc(attendanceDays.localDate)),
              ),
            },
            leave: {
              requests: await byEmployee((list) =>
                tx
                  .select(withoutInternals(getTableColumns(leaveRequests)))
                  .from(leaveRequests)
                  .where(
                    and(
                      eq(leaveRequests.companyId, company.id),
                      inArray(leaveRequests.employeeId, list),
                    ),
                  )
                  .orderBy(asc(leaveRequests.startDate)),
              ),
              ledger: await byEmployee((list) =>
                tx
                  .select(withoutInternals(getTableColumns(leaveLedger)))
                  .from(leaveLedger)
                  .where(
                    and(
                      eq(leaveLedger.companyId, company.id),
                      inArray(leaveLedger.employeeId, list),
                    ),
                  )
                  .orderBy(asc(leaveLedger.effectiveDate), asc(leaveLedger.id)),
              ),
            },
            approvalActions: await tx
              .select()
              .from(approvalActions)
              .where(
                and(
                  eq(approvalActions.companyId, company.id),
                  eq(approvalActions.actorUserId, user.id),
                ),
              )
              .orderBy(asc(approvalActions.actedAt)),
          };
        }),
      );
    }

    const auditEntries = await db.withGroupScope((tx) =>
      tx
        .select()
        .from(auditLogs)
        .where(
          or(
            eq(auditLogs.actorUserId, user.id),
            inArray(auditLogs.entityId, [user.id, ...employeeIds]),
          ),
        )
        .orderBy(asc(auditLogs.occurredAt), asc(auditLogs.id)),
    );

    const exported = {
      format: PRIVACY_EXPORT_FORMAT,
      exportedAt: now,
      user: profile,
      twoFactor: {
        enabled: mfa?.status === 'active',
        enabledAt: mfa?.status === 'active' ? mfa.enabledAt : null,
        recoveryCodesRemaining: mfa?.status === 'active' ? unusedCodes.length : null,
      },
      sessions: activeSessions,
      notifications: own.notifications,
      companies: perCompany,
      auditEntries,
    };
    try {
      await writeFile(options.out, `${JSON.stringify(exported, null, 2)}\n`, {
        mode: 0o600,
        flag: 'wx',
      });
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'EEXIST') {
        throw new CliError('The output file already exists. Choose another --out.');
      }
      throw error;
    }

    await db.transaction(() =>
      app.get(AuditService).record({
        entityType: 'user',
        entityId: user.id,
        action: 'privacy_export',
        companyId: null,
        metadata: {
          companies: perCompany.length,
          auditEntries: auditEntries.length,
          notifications: own.notifications.length,
        },
      }),
    );
    io.out(
      `Exported the data of ${user.email} (${perCompany.length} company(ies)). The file holds ` +
        'personal data: send it only to the person, and delete it afterwards.',
    );
    return { companies: perCompany.length };
  });
}
