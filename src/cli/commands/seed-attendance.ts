import type { INestApplicationContext } from '@nestjs/common';
import { HolidayCalendar } from '../../attendance/holidays/holiday-calendar';
import { HolidaysService } from '../../attendance/holidays/holidays.service';
import type { CompanyRow, GroupHolidayType } from '../../db/schema';
import type { CliIo } from '../cli-io';

/**
 * Sample group holidays (ATT-01), dated in the current year. They are clearly named as samples: no
 * official list ships with the code, the Group Super Admin enters each year's dates from the joint
 * decree (SKB).
 */
export const SEED_GROUP_HOLIDAYS: readonly {
  monthDay: string;
  name: string;
  type: GroupHolidayType;
}[] = [
  { monthDay: '01-01', name: 'Tahun Baru Masehi (contoh)', type: 'national' },
  { monthDay: '05-01', name: 'Hari Buruh (contoh)', type: 'national' },
  { monthDay: '08-17', name: 'Hari Kemerdekaan RI (contoh)', type: 'national' },
  { monthDay: '12-24', name: 'Cuti Bersama Natal (contoh)', type: 'collective_leave' },
  { monthDay: '12-25', name: 'Hari Natal (contoh)', type: 'national' },
];

/** One DF company holiday (ATT-01), in the current year. */
export const SEED_COMPANY_HOLIDAYS: readonly { company: string; monthDay: string; name: string }[] =
  [{ company: 'DF', monthDay: '12-11', name: 'Ulang Tahun DF (contoh)' }];

/**
 * Seeds the attendance demo data idempotently: sample holidays (ATT-01). Rows that exist (same
 * name and date) are left as they are.
 */
export async function seedAttendance(
  app: INestApplicationContext,
  companies: ReadonlyMap<string, CompanyRow>,
  io: Pick<CliIo, 'out'>,
): Promise<void> {
  const holidays = app.get(HolidaysService);
  const year = await holidays.currentGroupYear();
  const existing = new Set(
    (await holidays.listGroup(year, true)).map((row) => `${row.date}|${row.name}`),
  );
  let added = 0;
  for (const seed of SEED_GROUP_HOLIDAYS) {
    const date = `${year}-${seed.monthDay}`;
    if (!existing.has(`${date}|${seed.name}`)) {
      await holidays.createGroup({ name: seed.name, type: seed.type, startDate: date });
      added += 1;
    }
  }
  if (added > 0) {
    io.out(`Seeded ${added} sample group holidays for ${year}.`);
  }

  const calendar = app.get(HolidayCalendar);
  for (const seed of SEED_COMPANY_HOLIDAYS) {
    const company = companies.get(seed.company);
    if (company === undefined) {
      continue;
    }
    const date = `${year}-${seed.monthDay}`;
    const entries = await calendar.entriesBetween(company.id, date, date, {
      includeArchivedCompanyRows: true,
    });
    if (!entries.some((entry) => entry.scope === 'company' && entry.name === seed.name)) {
      await holidays.createCompany(company.id, { name: seed.name, startDate: date });
      io.out(`Seeded the sample company holiday "${seed.name}" of ${seed.company}.`);
    }
  }
}
