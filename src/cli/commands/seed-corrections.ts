import type { INestApplicationContext } from '@nestjs/common';
import { and, desc, eq } from 'drizzle-orm';
import { AttendanceCorrectionsService } from '../../attendance/corrections/attendance-corrections.service';
import { CorrectionEvaluator } from '../../attendance/corrections/correction-evaluator';
import { inWindow } from '../../attendance/corrections/correction-rules';
import { runWithContext } from '../../common/context/request-context';
import { DbContext } from '../../db/db-context';
import { attendanceCorrections, attendanceDays, type CompanyRow } from '../../db/schema';
import { UsersService } from '../../iam/users/users.service';
import { EmployeeReader } from '../../people/employees/employee-reader';
import type { CliIo } from '../cli-io';
import { SEED_INCOMPLETE_DAY } from './seed-attendance';

/** The clock-out Rina asks to add to her seeded incomplete day (ATT-12). */
export const SEED_CORRECTION = {
  company: SEED_INCOMPLETE_DAY.company,
  email: SEED_INCOMPLETE_DAY.email,
  clockOut: '16:30',
  reason: 'Lupa absen pulang karena rapat di luar kantor (contoh)',
} as const;

/**
 * A pending attendance correction (ATT-12): Rina Wijaya of DF asks, through the service and the
 * approval engine, to add the missing clock-out of her latest incomplete day inside the correction
 * window. Skipped once she has any correction, or without such a day.
 */
export async function seedCorrections(
  app: INestApplicationContext,
  companies: ReadonlyMap<string, CompanyRow>,
  io: Pick<CliIo, 'out'>,
): Promise<void> {
  const company = companies.get(SEED_CORRECTION.company);
  const user = await app.get(UsersService).findByEmail(SEED_CORRECTION.email);
  if (company === undefined || user === undefined) {
    return;
  }
  const reader = app.get(EmployeeReader);
  const employeeId = await reader.activeIdOfUser(company.id, user.id);
  if (employeeId === undefined) {
    return;
  }
  const context = {
    requestId: null,
    ip: null,
    userAgent: null,
    actor: { type: 'user' as const, userId: user.id, sessionId: null },
    tenant: null,
    groupScopeGranted: false,
  };
  const seeded = await runWithContext(context, () =>
    app.get(DbContext).withTenant(company.id, async (tx) => {
      const [existing] = await tx
        .select({ id: attendanceCorrections.id })
        .from(attendanceCorrections)
        .where(
          and(
            eq(attendanceCorrections.companyId, company.id),
            eq(attendanceCorrections.employeeId, employeeId),
          ),
        )
        .limit(1);
      const [employee] = await reader.rowsByIds(company.id, [employeeId]);
      if (existing !== undefined || employee === undefined) {
        return false;
      }
      const [day] = await tx
        .select({ date: attendanceDays.localDate })
        .from(attendanceDays)
        .where(
          and(
            eq(attendanceDays.companyId, company.id),
            eq(attendanceDays.employeeId, employeeId),
            eq(attendanceDays.status, 'incomplete'),
          ),
        )
        .orderBy(desc(attendanceDays.localDate))
        .limit(1);
      const window = await app.get(CorrectionEvaluator).windowOf(company.id, employee, new Date());
      if (day === undefined || !inWindow(day.date, window)) {
        return false;
      }
      await app
        .get(AttendanceCorrectionsService)
        .submit(company.id, `seed:correction:${day.date}`, {
          date: day.date,
          changes: [{ action: 'add', kind: 'out', time: SEED_CORRECTION.clockOut, nextDay: false }],
          reason: SEED_CORRECTION.reason,
        });
      return true;
    }),
  );
  if (seeded) {
    io.out(`Seeded a pending attendance correction for ${SEED_CORRECTION.email}.`);
  }
}
