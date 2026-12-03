import type { INestApplicationContext } from '@nestjs/common';
import { HolidayCalendar } from '../../attendance/holidays/holiday-calendar';
import { HolidaysService } from '../../attendance/holidays/holidays.service';
import { EmployeeSchedulesService } from '../../attendance/schedules/employee-schedules.service';
import { WEEKDAY_KEYS } from '../../attendance/schedules/schedule-rules';
import { WorkSchedulesService } from '../../attendance/schedules/work-schedules.service';
import { localDateOf } from '../../attendance/time/local-time';
import type { CompanyRow, GroupHolidayType } from '../../db/schema';
import { UsersService } from '../../iam/users/users.service';
import { EmployeeReader } from '../../people/employees/employee-reader';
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
 * A second DF schedule (ATT-02): flexible, Monday to Friday, 8 hours, latest start 10:00. It is
 * assigned from the first day of the current month to these employees; everyone else in DF (Siti
 * Rahayu included) keeps the default "Reguler" (08:00 to 17:00).
 */
export const SEED_FLEXIBLE_SCHEDULE = {
  company: 'DF',
  code: 'FLEKSIBEL',
  name: 'Fleksibel',
  employees: ['dewi.lestari@example.test', 'rina.wijaya@example.test'],
} as const;

/**
 * Seeds the attendance demo data idempotently: sample holidays (ATT-01) and a flexible DF schedule
 * with two assignments (ATT-02). Rows that exist are left as they are.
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

  const df = companies.get(SEED_FLEXIBLE_SCHEDULE.company);
  if (df !== undefined) {
    await seedFlexibleSchedule(app, df);
  }
}

async function seedFlexibleSchedule(app: INestApplicationContext, company: CompanyRow) {
  const schedules = app.get(WorkSchedulesService);
  const existing = (await schedules.list(company.id, true)).find(
    (view) => view.row.code === SEED_FLEXIBLE_SCHEDULE.code,
  );
  const schedule =
    existing ??
    (await schedules.create(company.id, {
      code: SEED_FLEXIBLE_SCHEDULE.code,
      name: SEED_FLEXIBLE_SCHEDULE.name,
      type: 'flexible',
      days: Object.fromEntries(
        WEEKDAY_KEYS.map((key) => [
          key,
          Number(key) <= 5
            ? { working: true, requiredMinutes: 480, latestStart: '10:00' }
            : { working: false },
        ]),
      ) as Parameters<WorkSchedulesService['create']>[1]['days'],
      breakMinutes: 60,
      lateGraceMinutes: 15,
      earlyOutGraceMinutes: 0,
    }));
  const assignments = app.get(EmployeeSchedulesService);
  const users = app.get(UsersService);
  const reader = app.get(EmployeeReader);
  const employeeIds: string[] = [];
  for (const email of SEED_FLEXIBLE_SCHEDULE.employees) {
    const user = await users.findByEmail(email);
    const employeeId =
      user === undefined ? undefined : await reader.activeIdOfUser(company.id, user.id);
    if (
      employeeId !== undefined &&
      (await assignments.history(company.id, employeeId)).length === 0
    ) {
      employeeIds.push(employeeId);
    }
  }
  if (employeeIds.length > 0) {
    const firstOfMonth = `${localDateOf(company.defaultTimezone, new Date()).slice(0, 7)}-01`;
    await assignments.assign(company.id, schedule.row.id, employeeIds, firstOfMonth);
  }
}
