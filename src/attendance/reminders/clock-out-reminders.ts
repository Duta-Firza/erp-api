import { Injectable, Logger } from '@nestjs/common';
import { and, desc, eq, isNotNull, isNull } from 'drizzle-orm';
import { DbContext } from '../../db/db-context';
import { type AttendanceDayRow, attendanceDays, attendanceEventsActive } from '../../db/schema';
import { UsersService } from '../../iam/users/users.service';
import { CompaniesService } from '../../org/companies/companies.service';
import { WorkLocationsService } from '../../org/work-locations/work-locations.service';
import { EmployeeReader } from '../../people/employees/employee-reader';
import { NotificationService } from '../../platform/notifications/notification.service';
import { AttendancePolicyService } from '../policy/attendance-policy.service';
import { localMinutesOf, timeOfMinutes } from '../time/local-time';
import { reminderDue } from './clock-out-rules';

export interface ReminderRunResult {
  /** Companies with reminders turned on. */
  readonly companies: number;
  readonly sent: number;
  /** Due, but not sent: a disabled account. */
  readonly skipped: number;
}

/**
 * The clock-out reminder (ATT-11), run every 15 minutes by `attendance.clockout.remind`: for each
 * company with `clockOutReminderMinutes` set, the days still `open` (ATT-07) whose expected end
 * plus the delay has passed get one `attendance.clock_out_reminder` notification (PLT-04: in the app,
 * by push and by email, with the ATT-11 email template) and `attendance_days.clock_out_reminded_at`,
 * so a person gets at most one reminder a day. The day is marked and the notification stored in one
 * tenant transaction; delivery is queued after the commit. Disabled accounts get none. Days whose clock-in has expired (`incomplete`) are never
 * reminded.
 */
@Injectable()
export class ClockOutReminders {
  private readonly logger = new Logger(ClockOutReminders.name);

  constructor(
    private readonly db: DbContext,
    private readonly companies: CompaniesService,
    private readonly policies: AttendancePolicyService,
    private readonly employees: EmployeeReader,
    private readonly users: UsersService,
    private readonly locations: WorkLocationsService,
    private readonly notifications: NotificationService,
  ) {}

  async run(now: Date = new Date(), companyId?: string): Promise<ReminderRunResult> {
    const companies =
      companyId === undefined
        ? await this.companies.all({ activeOnly: true })
        : [await this.companies.require(companyId)];
    let enabled = 0;
    let sent = 0;
    let skipped = 0;
    for (const company of companies) {
      const policy = await this.policies.policyOf(company.id);
      if (policy.clockOutReminderMinutes === null) {
        continue;
      }
      enabled += 1;
      const days = await this.db.withTenant(company.id, (tx) =>
        tx
          .select()
          .from(attendanceDays)
          .where(
            and(
              eq(attendanceDays.companyId, company.id),
              eq(attendanceDays.status, 'open'),
              isNull(attendanceDays.clockOutRemindedAt),
              isNotNull(attendanceDays.firstInAt),
            ),
          ),
      );
      for (const day of days) {
        try {
          const outcome = await this.remind(
            company,
            day,
            policy.clockOutReminderMinutes,
            policy.maxShiftHours,
            now,
          );
          sent += outcome === 'sent' ? 1 : 0;
          skipped += outcome === 'skipped' ? 1 : 0;
        } catch (error) {
          this.logger.warn(
            `Clock-out reminder for day ${day.id} failed: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }
      }
    }
    if (sent + skipped > 0) {
      this.logger.log(`Sent ${sent} clock-out reminders (${skipped} skipped)`);
    }
    return { companies: enabled, sent, skipped };
  }

  private async remind(
    company: { readonly id: string; readonly code: string },
    day: AttendanceDayRow,
    reminderMinutes: number,
    maxShiftHours: number,
    now: Date,
  ): Promise<'sent' | 'skipped' | 'not_due'> {
    return this.db.withTenant(company.id, async (tx) => {
      // ATT-12: the latest active (not voided) event of the day.
      const [latest] = await tx
        .select()
        .from(attendanceEventsActive)
        .where(
          and(
            eq(attendanceEventsActive.companyId, company.id),
            eq(attendanceEventsActive.employeeId, day.employeeId),
            eq(attendanceEventsActive.localDate, day.localDate),
          ),
        )
        .orderBy(desc(attendanceEventsActive.occurredAt), desc(attendanceEventsActive.id))
        .limit(1);
      if (latest === undefined || latest.kind !== 'in' || day.firstInAt === null) {
        return 'not_due';
      }
      const due = reminderDue(
        {
          date: day.localDate,
          timeZone: day.timezone,
          expected: day.expected,
          schedule: day.scheduleSnapshot,
          firstInAt: day.firstInAt,
          leavePortion: day.leavePortion,
          openInAt: latest.occurredAt,
        },
        reminderMinutes,
        maxShiftHours,
        now,
      );
      if (!due) {
        return 'not_due';
      }
      const [employee] = await this.employees.rowsByIds(company.id, [day.employeeId]);
      const user = employee === undefined ? undefined : await this.users.findById(employee.userId);
      if (user === undefined || user.status !== 'active') {
        return 'skipped';
      }
      const [claimed] = await tx
        .update(attendanceDays)
        .set({ clockOutRemindedAt: now })
        .where(
          and(
            eq(attendanceDays.companyId, company.id),
            eq(attendanceDays.id, day.id),
            isNull(attendanceDays.clockOutRemindedAt),
          ),
        )
        .returning({ id: attendanceDays.id });
      if (claimed === undefined) {
        return 'not_due';
      }
      const location =
        latest.withinLocation === true && latest.nearestLocationId !== null
          ? await this.locations.find(company.id, latest.nearestLocationId)
          : undefined;
      await this.notifications.notify({
        userId: user.id,
        companyId: company.id,
        type: 'attendance.clock_out_reminder',
        dedupeKey: `${day.employeeId}:${day.localDate}`,
        payload: {
          date: day.localDate,
          clockInTime: timeOfMinutes(localMinutesOf(latest.timezone, latest.occurredAt)),
          timezone: latest.timezone,
          place: location?.name ?? latest.address ?? null,
        },
      });
      return 'sent';
    });
  }
}
