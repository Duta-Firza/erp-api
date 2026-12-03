import type { INestApplicationContext } from '@nestjs/common';
import { ClockService } from '../../attendance/clock/clock.service';
import { CONSENT_VERSION } from '../../attendance/clock/clock-rules';
import { AttendanceDaysService } from '../../attendance/days/attendance-days.service';
import { HolidayCalendar } from '../../attendance/holidays/holiday-calendar';
import { HolidaysService } from '../../attendance/holidays/holidays.service';
import { AttendancePolicyService } from '../../attendance/policy/attendance-policy.service';
import { EmployeeSchedulesService } from '../../attendance/schedules/employee-schedules.service';
import { WEEKDAY_KEYS } from '../../attendance/schedules/schedule-rules';
import { WorkSchedulesService } from '../../attendance/schedules/work-schedules.service';
import { AttendanceTimezone } from '../../attendance/time/attendance-timezone';
import {
  addDays,
  isoWeekdayOf,
  localDateOf,
  minutesOfTime,
  zonedInstant,
} from '../../attendance/time/local-time';
import { DbContext } from '../../db/db-context';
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
 * Past clock events (ATT-04) for some DF employees: a consent and one in/out pair on each of the
 * last five working days before today (weekends and observed holidays skipped). Budi Santoso clocks
 * in once outside every location (a field worker: recorded, not flagged). Siti Rahayu gets nothing,
 * no consent and no event, so the consent sheet and the first clock-in can be tried with her.
 * Employees who already have events are skipped, so a re-run adds nothing.
 */
export const SEED_CLOCK_EVENTS: {
  readonly company: string;
  readonly employees: readonly {
    readonly email: string;
    readonly near: { readonly latitude: number; readonly longitude: number };
    readonly outsideOnFirstDay?: { readonly latitude: number; readonly longitude: number };
    /** Local clock-in and clock-out times, oldest day first. */
    readonly times: readonly (readonly [string, string])[];
  }[];
} = {
  company: 'DF',
  employees: [
    {
      email: 'andi.pratama@example.test',
      near: { latitude: -6.20865, longitude: 106.84575 },
      times: [
        ['07:52', '17:06'],
        ['07:58', '17:15'],
        ['08:25', '17:30'],
        ['07:49', '17:02'],
        ['08:03', '17:11'],
      ],
    },
    {
      email: 'budi.santoso@example.test',
      near: { latitude: -6.2391, longitude: 106.9749 },
      outsideOnFirstDay: { latitude: -6.2615, longitude: 107.0012 },
      times: [
        ['07:45', '16:58'],
        ['07:55', '17:20'],
        ['07:40', '17:05'],
        ['07:58', '17:01'],
        ['07:50', '17:10'],
      ],
    },
    {
      email: 'dewi.lestari@example.test',
      near: { latitude: -6.20872, longitude: 106.84551 },
      times: [
        ['09:12', '18:20'],
        ['09:40', '18:45'],
        ['08:55', '18:02'],
        ['10:05', '19:10'],
        ['09:30', '18:35'],
      ],
    },
  ],
};

/**
 * An incomplete day (ATT-11) for the missing clock-out flow: Rina Wijaya of DF accepts the notice
 * and clocks in once on the last working day before today, without a clock-out, so the Today card
 * shows the notice and an HR Admin can record the clock-out. Skipped once she has any event.
 */
export const SEED_INCOMPLETE_DAY = {
  company: 'DF',
  email: 'rina.wijaya@example.test',
  near: { latitude: -6.20878, longitude: 106.84562 },
  clockIn: '07:30',
} as const;

/**
 * Seeds the attendance demo data idempotently: sample holidays (ATT-01), a flexible DF schedule
 * with two assignments (ATT-02), past clock events (ATT-04), an incomplete day (ATT-11), DF's
 * attendance start date on its earliest event and the daily rows of every company (ATT-07). Rows
 * that exist are left as they are; the daily rows are recomputed.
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
  const clockCompany = companies.get(SEED_CLOCK_EVENTS.company);
  if (clockCompany !== undefined) {
    const seeded = await seedClockEvents(app, clockCompany);
    if (seeded > 0) {
      io.out(`Seeded ${seeded} past clock events of ${SEED_CLOCK_EVENTS.company}.`);
    }
    if (await seedIncompleteDay(app, clockCompany)) {
      io.out(`Seeded an incomplete day for ${SEED_INCOMPLETE_DAY.email}.`);
    }
    // ATT-07: DF's attendance starts on its earliest seeded clock event.
    const earliest = await app.get(ClockService).earliestEventDate(clockCompany.id);
    const policies = app.get(AttendancePolicyService);
    if (
      earliest !== null &&
      (await policies.policyOf(clockCompany.id)).attendanceStartDate !== earliest
    ) {
      await policies.update(clockCompany.id, { attendanceStartDate: earliest });
    }
  }

  // ATT-07: the daily rows from each company's start date to today (the CLI has no worker).
  const days = app.get(AttendanceDaysService);
  for (const company of companies.values()) {
    const { attendanceStartDate } = await app.get(AttendancePolicyService).policyOf(company.id);
    await days.computeRange(company.id, null, attendanceStartDate, null);
  }
}

async function seedClockEvents(app: INestApplicationContext, company: CompanyRow): Promise<number> {
  const clock = app.get(ClockService);
  const users = app.get(UsersService);
  const reader = app.get(EmployeeReader);
  const calendar = app.get(HolidayCalendar);
  const timezones = app.get(AttendanceTimezone);
  let seeded = 0;
  for (const seed of SEED_CLOCK_EVENTS.employees) {
    const user = await users.findByEmail(seed.email);
    const employeeId =
      user === undefined ? undefined : await reader.activeIdOfUser(company.id, user.id);
    if (employeeId === undefined || (await clock.hasEvents(company.id, employeeId))) {
      continue;
    }
    seeded += await app.get(DbContext).withTenant(company.id, async () => {
      const [employee] = await reader.lockForUpdate(company.id, [employeeId]);
      if (employee === undefined) {
        return 0;
      }
      const zone = await timezones.of(company.id, employee);
      const days: string[] = [];
      for (
        let date = addDays(localDateOf(zone, new Date()), -1);
        days.length < seed.times.length;
        date = addDays(date, -1)
      ) {
        if (
          isoWeekdayOf(date) <= 5 &&
          (await calendar.isObservedHoliday(company.id, date)) === null
        ) {
          days.unshift(date);
        }
      }
      await clock.acceptConsent(company.id, employee.id, CONSENT_VERSION);
      let count = 0;
      for (const [index, date] of days.entries()) {
        const [inAt, outAt] = seed.times[index] ?? ['08:00', '17:00'];
        for (const [kind, time] of [
          ['in', inAt],
          ['out', outAt],
        ] as const) {
          const now = zonedInstant(date, minutesOfTime(time), zone);
          const point =
            kind === 'in' && index === 0 && seed.outsideOnFirstDay !== undefined
              ? seed.outsideOnFirstDay
              : seed.near;
          await clock.recordFor(
            company.id,
            employee,
            `seed:${employee.employeeNo}:${date}:${kind}`,
            {
              kind,
              location: { ...point, accuracyM: 12 + index },
              deviceTime: now.toISOString(),
            },
            now,
          );
          count += 1;
        }
      }
      return count;
    });
  }
  return seeded;
}

async function seedIncompleteDay(
  app: INestApplicationContext,
  company: CompanyRow,
): Promise<boolean> {
  const clock = app.get(ClockService);
  const user = await app.get(UsersService).findByEmail(SEED_INCOMPLETE_DAY.email);
  const reader = app.get(EmployeeReader);
  const employeeId =
    user === undefined ? undefined : await reader.activeIdOfUser(company.id, user.id);
  if (employeeId === undefined || (await clock.hasEvents(company.id, employeeId))) {
    return false;
  }
  return app.get(DbContext).withTenant(company.id, async () => {
    const [employee] = await reader.lockForUpdate(company.id, [employeeId]);
    if (employee === undefined) {
      return false;
    }
    const zone = await app.get(AttendanceTimezone).of(company.id, employee);
    const calendar = app.get(HolidayCalendar);
    let date = addDays(localDateOf(zone, new Date()), -1);
    while (
      isoWeekdayOf(date) > 5 ||
      (await calendar.isObservedHoliday(company.id, date)) !== null
    ) {
      date = addDays(date, -1);
    }
    const at = zonedInstant(date, minutesOfTime(SEED_INCOMPLETE_DAY.clockIn), zone);
    await clock.acceptConsent(company.id, employee.id, CONSENT_VERSION);
    await clock.recordFor(
      company.id,
      employee,
      `seed:${employee.employeeNo}:${date}:in`,
      {
        kind: 'in',
        location: { ...SEED_INCOMPLETE_DAY.near, accuracyM: 15 },
        deviceTime: at.toISOString(),
      },
      at,
    );
    return true;
  });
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
