import type { INestApplicationContext } from '@nestjs/common';
import { addDays, isoWeekdayOf, localDateOf } from '../../attendance/time/local-time';
import { DbContext } from '../../db/db-context';
import type { CompanyRow } from '../../db/schema';
import { UsersService } from '../../iam/users/users.service';
import { NotificationService } from '../../platform/notifications/notification.service';
import type { CliIo } from '../cli-io';

/**
 * Sample notifications (PLT-04): a missing clock-out reminder for Rina Wijaya in DF (her seeded
 * incomplete day) and for Andi Pratama, so the bell has something to show. Deduplicated by key, so
 * a second seed adds nothing. The CLI has no queue: these are stored, never emailed or pushed.
 */
export const SEED_REMINDERS: readonly { company: string; email: string; clockIn: string }[] = [
  { company: 'DF', email: 'rina.wijaya@example.test', clockIn: '07:30' },
  { company: 'DF', email: 'andi.pratama@example.test', clockIn: '08:05' },
];

export async function seedNotifications(
  app: INestApplicationContext,
  companies: ReadonlyMap<string, CompanyRow>,
  io: Pick<CliIo, 'out'>,
): Promise<void> {
  let added = 0;
  for (const seed of SEED_REMINDERS) {
    const company = companies.get(seed.company);
    const user = await app.get(UsersService).findByEmail(seed.email);
    if (company === undefined || user === undefined) {
      continue;
    }
    let date = addDays(localDateOf(company.defaultTimezone, new Date()), -1);
    while (isoWeekdayOf(date) > 5) {
      date = addDays(date, -1);
    }
    const id = await app.get(DbContext).withTenant(company.id, () =>
      app.get(NotificationService).notify({
        userId: user.id,
        companyId: company.id,
        type: 'attendance.clock_out_reminder',
        dedupeKey: 'seed:clock-out-reminder',
        payload: {
          date,
          clockInTime: seed.clockIn,
          timezone: company.defaultTimezone,
          place: 'Kantor Pusat',
        },
      }),
    );
    added += id === null ? 0 : 1;
  }
  if (added > 0) {
    io.out(`Seeded ${added} sample notifications.`);
  }
}
