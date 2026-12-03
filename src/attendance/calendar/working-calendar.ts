import { Injectable } from '@nestjs/common';
import { EmployeeReader } from '../../people/employees/employee-reader';
import { HolidayCalendar } from '../holidays/holiday-calendar';
import { firstObserved } from '../holidays/holiday-rules';
import { ScheduleResolver } from '../schedules/schedule-resolver';
import { WEEKDAY_KEYS } from '../schedules/schedule-rules';
import { addDays, isoWeekdayOf } from '../time/local-time';

export interface WorkingCalendarDay {
  readonly date: string;
  readonly inEmployment: boolean;
  readonly scheduleWorking: boolean;
  readonly holiday: { readonly id: string; readonly name: string } | null;
  /** Expected to work: in the employment, a working day of the schedule, not an observed holiday. */
  readonly expected: boolean;
}

/**
 * The working calendar of an employee (ATT-13): ATT-07's "expected to work" without leave, from the
 * schedule in force on each date (ATT-02), the observed holidays (ATT-01) and the employment dates.
 * Leave counts its days with it (LEV-04). Reads join the caller's tenant transaction.
 */
@Injectable()
export class WorkingCalendar {
  constructor(
    private readonly schedules: ScheduleResolver,
    private readonly holidays: HolidayCalendar,
    private readonly employees: EmployeeReader,
  ) {}

  async days(
    companyId: string,
    employeeId: string,
    from: string,
    to: string,
  ): Promise<WorkingCalendarDay[]> {
    const [employee] = await this.employees.rowsByIds(companyId, [employeeId]);
    if (employee === undefined || from > to) {
      return [];
    }
    const scheduleOn = await this.schedules.timeline(companyId, employeeId, from, to);
    const entries = await this.holidays.entriesBetween(companyId, from, to);
    const days: WorkingCalendarDay[] = [];
    for (let date = from; date <= to; date = addDays(date, 1)) {
      const inEmployment =
        employee.joinDate <= date && (employee.endDate === null || date <= employee.endDate);
      const resolved = scheduleOn(date);
      const key = WEEKDAY_KEYS[isoWeekdayOf(date) - 1];
      const scheduleWorking = resolved !== null && key !== undefined && resolved.week[key].working;
      const observed = firstObserved(entries, date);
      days.push({
        date,
        inEmployment,
        scheduleWorking,
        holiday: observed === null ? null : { id: observed.id, name: observed.name },
        expected: inEmployment && scheduleWorking && observed === null,
      });
    }
    return days;
  }
}
