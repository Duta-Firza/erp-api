import type { INestApplicationContext } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import { ApprovalEngineService } from '../../approvals/engine/approval-engine.service';
import { addDays, isoWeekdayOf, localDateOf } from '../../attendance/time/local-time';
import { runWithContext } from '../../common/context/request-context';
import { DbContext } from '../../db/db-context';
import { type CompanyRow, leaveRequests } from '../../db/schema';
import { UsersService } from '../../iam/users/users.service';
import { LeaveAccrualTick } from '../../leave/ledger/leave-accrual-tick';
import { LeaveLedgerService } from '../../leave/ledger/leave-ledger.service';
import { LeaveSettingsService } from '../../leave/policies/leave-settings.service';
import { leaveYearOf } from '../../leave/policies/policy-rules';
import { LeaveRequestsService } from '../../leave/requests/leave-requests.service';
import { LeaveTypesService } from '../../leave/types/leave-types.service';
import { EmployeeReader } from '../../people/employees/employee-reader';
import type { CliIo } from '../cli-io';

/** Opening balances of annual leave in DF (LEV-03, LEV-08 "Saldo awal"). */
export const SEED_OPENING_BALANCES: readonly { email: string; days: number }[] = [
  { email: 'andi.pratama@example.test', days: 8 },
  { email: 'siti.rahayu@example.test', days: 6 },
  { email: 'budi.santoso@example.test', days: 4 },
  { email: 'dewi.lestari@example.test', days: 9 },
  { email: 'rina.wijaya@example.test', days: 10 },
];

/**
 * The leave demo data (LEV-03): DF's employees get an annual-leave opening balance in the leave
 * year of DF's start date, then the accrual tick writes whatever is due. Idempotent by key.
 */
export async function seedLeave(
  app: INestApplicationContext,
  companies: ReadonlyMap<string, CompanyRow>,
  io: Pick<CliIo, 'out'>,
): Promise<void> {
  const df = companies.get('DF');
  if (df === undefined) {
    return;
  }
  const settings = await app.get(LeaveSettingsService).of(df.id);
  const written = await app.get(DbContext).withTenant(df.id, async () => {
    const annual = (await app.get(LeaveTypesService).list(df.id, { includeArchived: true })).find(
      (type) => type.code === 'ANNUAL',
    );
    if (annual === undefined) {
      return 0;
    }
    let count = 0;
    for (const seed of SEED_OPENING_BALANCES) {
      const user = await app.get(UsersService).findByEmail(seed.email);
      const employeeId =
        user === undefined
          ? undefined
          : await app.get(EmployeeReader).activeIdOfUser(df.id, user.id);
      const [employee] =
        employeeId === undefined
          ? []
          : await app.get(EmployeeReader).lockForUpdate(df.id, [employeeId]);
      if (employee === undefined) {
        continue;
      }
      const rows = await app.get(LeaveLedgerService).append(df.id, [
        {
          employeeId: employee.id,
          leaveTypeId: annual.id,
          period: leaveYearOf(settings.leaveStartDate, settings.leaveYearBasis, employee.joinDate),
          entryType: 'adjustment',
          days: seed.days,
          effectiveDate: settings.leaveStartDate,
          reasonCode: 'opening_balance',
          note: 'Saldo awal (contoh)',
          key: `seed:opening:${employee.id}:${annual.id}`,
        },
      ]);
      count += rows.length;
    }
    return count;
  });
  await app.get(LeaveAccrualTick).runCompany(df.id);
  if (written > 0) {
    io.out(`Seeded ${written} annual-leave opening balances in DF.`);
  }
  const requests = await seedRequests(app, df);
  if (requests > 0) {
    io.out(`Seeded ${requests} leave requests in DF.`);
  }
}

/** The Monday at least `days` days after `date`. */
function mondayAfter(date: string, days: number): string {
  let value = addDays(date, days);
  while (isoWeekdayOf(value) !== 1) {
    value = addDays(value, 1);
  }
  return value;
}

/**
 * Leave requests in every state (LEV-04, LEV-05): Dewi's pending 2 days (she sees 7 of 9 days
 * available), Budi's approved day (Siti, then the HR Admin), Siti's rejected request, Rina's
 * withdrawn one and Andi's approved leave with a pending cancellation. Skipped for an employee
 * who already has a request.
 */
async function seedRequests(app: INestApplicationContext, df: CompanyRow): Promise<number> {
  const db = app.get(DbContext);
  const users = app.get(UsersService);
  const reader = app.get(EmployeeReader);
  const service = app.get(LeaveRequestsService);
  const engine = app.get(ApprovalEngineService);
  const today = localDateOf(df.defaultTimezone, new Date());
  const annual = await db.withTenant(df.id, async () =>
    (await app.get(LeaveTypesService).list(df.id, { includeArchived: false })).find(
      (type) => type.code === 'ANNUAL',
    ),
  );
  if (annual === undefined) {
    return 0;
  }
  const userOf = async (email: string) => users.findByEmail(email);
  const employeeOf = async (email: string) => {
    const user = await userOf(email);
    const id = user === undefined ? undefined : await reader.activeIdOfUser(df.id, user.id);
    const [row] = id === undefined ? [] : await reader.rowsByIds(df.id, [id]);
    return row;
  };
  const plans: {
    email: string;
    start: string;
    days: number;
    outcome: 'pending' | 'approve' | 'reject' | 'withdraw' | 'cancel';
  }[] = [
    {
      email: 'dewi.lestari@example.test',
      start: mondayAfter(today, 14),
      days: 2,
      outcome: 'pending',
    },
    {
      email: 'budi.santoso@example.test',
      start: mondayAfter(today, 21),
      days: 1,
      outcome: 'approve',
    },
    {
      email: 'siti.rahayu@example.test',
      start: mondayAfter(today, 14),
      days: 1,
      outcome: 'reject',
    },
    {
      email: 'rina.wijaya@example.test',
      start: mondayAfter(today, 28),
      days: 1,
      outcome: 'withdraw',
    },
    {
      email: 'andi.pratama@example.test',
      start: mondayAfter(today, 21),
      days: 2,
      outcome: 'cancel',
    },
  ];
  let count = 0;
  for (const plan of plans) {
    const employee = await employeeOf(plan.email);
    if (employee === undefined) {
      continue;
    }
    const seeded = await db.withTenant(df.id, async (tx) => {
      const [existing] = await tx
        .select({ id: leaveRequests.id })
        .from(leaveRequests)
        .where(and(eq(leaveRequests.companyId, df.id), eq(leaveRequests.employeeId, employee.id)))
        .limit(1);
      if (existing !== undefined) {
        return false;
      }
      const { request } = await service.submit(
        df.id,
        `seed:${plan.email}`,
        {
          leaveTypeId: annual.id,
          startDate: plan.start,
          endDate: addDays(plan.start, plan.days - 1),
          halfDayPart: null,
          reason: 'Keperluan keluarga (contoh)',
        },
        { employee },
      );
      const decideAll = async (decision: 'approve' | 'reject') => {
        for (let guard = 0; guard < 5; guard++) {
          const summary = (await engine.summaries([request.approvalInstanceId ?? ''])).get(
            request.approvalInstanceId ?? '',
          );
          const approver = summary?.pendingApprovers[0];
          if (
            summary?.status !== 'pending' ||
            approver === undefined ||
            summary.currentStep === null
          ) {
            return;
          }
          await engine.decide({
            instanceId: summary.id,
            step: summary.currentStep,
            userId: approver.userId,
            decision,
            text: decision === 'reject' ? 'Tanggal bentrok dengan tenggat proyek (contoh)' : null,
          });
          if (decision === 'reject') {
            return;
          }
        }
      };
      if (plan.outcome === 'approve' || plan.outcome === 'cancel') {
        await decideAll('approve');
      } else if (plan.outcome === 'reject') {
        await decideAll('reject');
      } else if (plan.outcome === 'withdraw' && request.approvalInstanceId !== null) {
        await engine.cancel({
          instanceId: request.approvalInstanceId,
          actor: { type: 'user', userId: employee.userId },
        });
      }
      if (plan.outcome === 'cancel') {
        await runWithContext(userContextOf(employee.userId), () =>
          service.requestCancellation(
            df.id,
            request.id,
            `seed:cancel:${plan.email}`,
            'Rencana berubah (contoh)',
          ),
        );
      }
      return true;
    });
    count += seeded ? 1 : 0;
  }
  return count;
}

function userContextOf(userId: string) {
  return {
    requestId: null,
    ip: null,
    userAgent: null,
    actor: { type: 'user' as const, userId, sessionId: null },
    tenant: null,
    groupScopeGranted: false,
  };
}
