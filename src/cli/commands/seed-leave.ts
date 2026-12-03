import type { INestApplicationContext } from '@nestjs/common';
import { DbContext } from '../../db/db-context';
import type { CompanyRow } from '../../db/schema';
import { UsersService } from '../../iam/users/users.service';
import { LeaveAccrualTick } from '../../leave/ledger/leave-accrual-tick';
import { LeaveLedgerService } from '../../leave/ledger/leave-ledger.service';
import { LeaveSettingsService } from '../../leave/policies/leave-settings.service';
import { leaveYearOf } from '../../leave/policies/policy-rules';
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
}
