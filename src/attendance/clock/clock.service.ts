import { Injectable } from '@nestjs/common';
import { and, asc, count, desc, eq, gt, gte, inArray, lte } from 'drizzle-orm';
import { currentRequestContext, currentUserId } from '../../common/context/request-context';
import { ProblemException } from '../../common/problem/problem.exception';
import { conflictProblem, fieldProblem } from '../../common/problem/problems';
import { DbContext, type Transaction } from '../../db/db-context';
import {
  type AttendanceEventRow,
  attendanceConsents,
  attendanceCorrections,
  attendanceDays,
  attendanceEvents,
  attendanceEventsActive,
  attendanceEventVoids,
  type ClockEventKind,
  type EmployeeRow,
  type Timezone,
} from '../../db/schema';
import { parseUserAgent } from '../../iam/sessions/user-agent';
import { UsersService } from '../../iam/users/users.service';
import { WorkLocationsService } from '../../org/work-locations/work-locations.service';
import { EmployeeReader } from '../../people/employees/employee-reader';
import { AuditService } from '../../platform/audit/audit.service';
import { HolidayCalendar } from '../holidays/holiday-calendar';
import type { CalendarEntry } from '../holidays/holiday-rules';
import { AttendanceJobs } from '../jobs/attendance-jobs';
import { type DayLeave, LeaveDays, leaveOfDay } from '../leave/leave-days';
import { AttendancePolicyService } from '../policy/attendance-policy.service';
import type { AttendancePolicy } from '../policy/policy-rules';
import { type ResolvedSchedule, ScheduleResolver } from '../schedules/schedule-resolver';
import { dayOn, type ScheduleDay } from '../schedules/schedule-rules';
import { AttendanceTimezone } from '../time/attendance-timezone';
import { addDays, daysBetween, localDateOf } from '../time/local-time';
import {
  type ClockState,
  CONSENT_VERSION,
  clockState,
  DAILY_EVENT_LIMIT,
  earliestClockIn,
  employedOn,
  eventFlags,
  nearestLocation,
  offlineOccurredAt,
  offlineTimeProblem,
  offlineTransitionProblem,
  openClockIn,
  requestHash,
  roundCoordinate,
  transitionProblem,
} from './clock-rules';

/** A clock event as the employee sends it (ATT-04). */
export interface ClockEventInput {
  readonly kind: ClockEventKind;
  readonly location: {
    readonly latitude: number;
    readonly longitude: number;
    readonly accuracyM: number;
  } | null;
  readonly note?: string | null | undefined;
  readonly deviceTime: string;
  /** ATT-06: `offline` events were captured without a network and are sent later. */
  readonly source?: 'online' | 'offline' | undefined;
  /** ATT-06: the last known server minus device time; corrects offline events. */
  readonly clockOffsetMs?: number | undefined;
}

/** The longest range of `GET /me/attendance/events`. */
export const MAX_EVENT_RANGE_DAYS = 31;

/** A work location as shown next to an event. */
export interface LocationRef {
  readonly id: string;
  readonly code: string;
  readonly name: string;
}

/** An event with its nearest location for display. */
export interface EventView {
  readonly row: AttendanceEventRow;
  readonly nearestLocation: LocationRef | null;
  /** ATT-12: the correction that voided it ("Dibatalkan lewat koreksi"), if any. */
  readonly voidedByCorrectionId: string | null;
  /** ATT-12: who approved (or, as HR, applied) the correction that added it. */
  readonly correctionApprovedBy: { readonly userId: string; readonly fullName: string } | null;
}

/** Everything the Today card shows (`GET /me/attendance/today`). */
export interface TodayView {
  readonly serverTime: Date;
  readonly localDate: string;
  readonly timezone: Timezone;
  readonly schedule: { resolved: ResolvedSchedule; day: ScheduleDay } | null;
  readonly holiday: CalendarEntry | null;
  /** ATT-13: the approved leave of the day. */
  readonly leave: DayLeave | null;
  /** False on days off, holidays and full days of leave. */
  readonly expectedToWork: boolean;
  readonly state: ClockState;
  readonly openEvent: EventView | null;
  readonly events: EventView[];
  readonly policy: AttendancePolicy;
  readonly consent: { required: boolean; version: number };
  /** ATT-11: incomplete days from 7 days before today up to today, oldest first. */
  readonly incompleteDays: string[];
}

/** How far back the Today card looks for incomplete days (ATT-11). */
export const INCOMPLETE_NOTICE_DAYS = 7;

export interface ClockResult {
  /** False for a replay of the same key and payload (`200`, nothing stored). */
  readonly created: boolean;
  readonly event: EventView;
  readonly today: TodayView;
}

/**
 * Clock in and out (ATT-04): the Today state, the consent, the clock events and the own event list.
 * Every method runs in the company's tenant context, for the signed-in user's own active employment
 * there. Clock events of one employee are serialized by locking the employee row, so double taps
 * produce one event. The server time is authoritative; the attendance day of a clock-out is the day
 * of the clock-in it closes. Audit entries never hold coordinates or addresses.
 */
@Injectable()
export class ClockService {
  constructor(
    private readonly db: DbContext,
    private readonly audit: AuditService,
    private readonly employees: EmployeeReader,
    private readonly timezone: AttendanceTimezone,
    private readonly policies: AttendancePolicyService,
    private readonly resolver: ScheduleResolver,
    private readonly calendar: HolidayCalendar,
    private readonly locations: WorkLocationsService,
    private readonly jobs: AttendanceJobs,
    private readonly leaveDays: LeaveDays,
    private readonly users: UsersService,
  ) {}

  /** The Today card. `403 NOT_AN_EMPLOYEE` without an active employment in the company. */
  async today(companyId: string, now: Date = new Date()): Promise<TodayView> {
    return this.db.withTenant(companyId, async (tx) => {
      const employee = await this.subject(companyId, false, now);
      return this.todayOf(tx, companyId, employee, now);
    });
  }

  /** Records the consent of the current version (`204`); a repeat changes nothing. */
  async consent(companyId: string, version: number): Promise<void> {
    if (version !== CONSENT_VERSION) {
      throw fieldProblem(
        'CONSENT_VERSION_INVALID',
        'version',
        `The current consent version is ${CONSENT_VERSION}.`,
      );
    }
    await this.db.withTenant(companyId, async () => {
      const employee = await this.subject(companyId, true, new Date());
      await this.acceptConsent(companyId, employee.id, version);
    });
  }

  /**
   * Records an employee's consent (also used by the dev seed). Joins the caller's tenant
   * transaction; a repeat changes nothing.
   */
  async acceptConsent(companyId: string, employeeId: string, version: number): Promise<void> {
    await this.db.withTenant(companyId, async (tx) => {
      const [row] = await tx
        .insert(attendanceConsents)
        .values({ companyId, employeeId, version, createdBy: currentUserId() })
        .onConflictDoNothing()
        .returning({ id: attendanceConsents.id });
      if (row !== undefined) {
        await this.audit.record({
          entityType: 'attendance_consent',
          entityId: row.id,
          action: 'accept',
          companyId,
          metadata: { version, employeeId },
        });
      }
    });
  }

  /**
   * Records a clock event (ATT-04). The same key and payload again is a replay (`created: false`,
   * nothing stored); the same key with another payload answers `409 IDEMPOTENCY_KEY_REUSED`.
   */
  async record(
    companyId: string,
    idempotencyKey: string,
    input: ClockEventInput,
    at?: Date,
  ): Promise<ClockResult> {
    return this.db.withTenant(companyId, async () => {
      const employee = await this.subject(companyId, true, at ?? new Date());
      // The server time is read once the employee lock is held, so concurrent taps are ordered.
      const now = at ?? new Date();
      return this.recordFor(companyId, employee, idempotencyKey, input, now);
    });
  }

  /**
   * Records a clock event for an active employee whose row the caller has locked (`record`, and
   * the dev seed for past days). All the rules of `record` apply, at `now`.
   */
  async recordFor(
    companyId: string,
    employee: EmployeeRow,
    idempotencyKey: string,
    input: ClockEventInput,
    now: Date,
  ): Promise<ClockResult> {
    const location =
      input.location === null
        ? null
        : {
            latitude: roundCoordinate(input.location.latitude),
            longitude: roundCoordinate(input.location.longitude),
            accuracyM: Math.round(input.location.accuracyM),
          };
    const note = input.note?.trim() || null;
    const source = input.source ?? 'online';
    // Online events ignore the clock offset (ATT-06), so it is not part of their payload.
    const clockOffsetMs = source === 'offline' ? (input.clockOffsetMs ?? 0) : undefined;
    const hash = requestHash({
      kind: input.kind,
      location,
      note,
      deviceTime: input.deviceTime,
      ...(source === 'offline' ? { source, clockOffsetMs } : {}),
    });
    return this.db.withTenant(companyId, async (tx) => {
      const [previous] = await tx
        .select()
        .from(attendanceEvents)
        .where(
          and(
            eq(attendanceEvents.companyId, companyId),
            eq(attendanceEvents.employeeId, employee.id),
            eq(attendanceEvents.idempotencyKey, idempotencyKey),
          ),
        );
      if (previous !== undefined) {
        if (!previous.requestHash.equals(hash)) {
          throw conflictProblem(
            'IDEMPOTENCY_KEY_REUSED',
            'This Idempotency-Key was used for another clock event.',
          );
        }
        return {
          created: false,
          event: (await this.views(companyId, [previous]))[0] ?? {
            row: previous,
            nearestLocation: null,
            voidedByCorrectionId: null,
            correctionApprovedBy: null,
          },
          today: await this.todayOf(tx, companyId, employee, now),
        };
      }

      const policy = await this.policies.policyOf(companyId);
      // Online: the server time. Offline (ATT-06): the device time corrected by the clock offset.
      let occurredAt = now;
      if (source === 'offline') {
        if (!policy.allowOffline) {
          throw unprocessable(
            'OFFLINE_NOT_ALLOWED',
            'This company does not accept offline events.',
          );
        }
        occurredAt = offlineOccurredAt(input.deviceTime, clockOffsetMs ?? 0);
        const timeProblem = offlineTimeProblem(occurredAt, now, policy.offlineMaxAgeHours);
        if (timeProblem === 'DEVICE_TIME_INVALID') {
          throw unprocessable('DEVICE_TIME_INVALID', 'The event time is in the future.');
        }
        if (timeProblem === 'OFFLINE_EVENT_TOO_OLD') {
          throw unprocessable(
            'OFFLINE_EVENT_TOO_OLD',
            `Offline events older than ${policy.offlineMaxAgeHours} hours are not accepted.`,
            { offlineMaxAgeHours: policy.offlineMaxAgeHours },
          );
        }
      }
      const zone = await this.timezone.of(companyId, employee);
      const today = localDateOf(zone, occurredAt);
      if (employee.joinDate > today) {
        throw new ProblemException({
          status: 422,
          code: 'EMPLOYMENT_NOT_STARTED',
          detail: 'Your employment has not started yet.',
          extensions: { joinDate: employee.joinDate },
        });
      }
      if (!(await this.hasConsented(tx, companyId, employee.id))) {
        throw conflictProblem(
          'CONSENT_REQUIRED',
          'Accept the location notice before clocking in.',
          {
            version: CONSENT_VERSION,
          },
        );
      }
      if (location === null && policy.requireLocation) {
        throw fieldProblem('LOCATION_REQUIRED', 'location', 'A clock event needs your location.');
      }

      // The events around the event's time, inside the employee lock (ATT-04, ATT-06).
      // Online: the latest event (the server time is now). Offline: the latest at its own time.
      const before = await this.latestEvent(
        tx,
        companyId,
        employee.id,
        source === 'offline' ? occurredAt : undefined,
      );
      const open = openClockIn(before, occurredAt, policy.maxShiftHours);
      const problem =
        source === 'offline'
          ? offlineTransitionProblem(
              input.kind,
              open,
              await this.nextEvent(tx, companyId, employee.id, occurredAt),
            )
          : transitionProblem(input.kind, open);
      if (problem !== null) {
        throw conflictProblem(
          problem,
          problem === 'ALREADY_CLOCKED_IN'
            ? 'You are already clocked in.'
            : problem === 'NOT_CLOCKED_IN'
              ? 'You have no open clock-in to close.'
              : 'This offline event breaks the in/out order of the events around it.',
        );
      }
      const localDate = open?.localDate ?? today;
      const eventZone = open?.timezone ?? zone;
      if ((await this.countOn(tx, companyId, employee.id, localDate)) >= DAILY_EVENT_LIMIT) {
        throw conflictProblem(
          'DAILY_EVENT_LIMIT',
          `At most ${DAILY_EVENT_LIMIT} clock events per day.`,
        );
      }
      if (input.kind === 'in') {
        await this.requireOpen(companyId, employee, localDate, eventZone, policy, occurredAt);
      }

      const nearest =
        location === null
          ? null
          : nearestLocation(location, await this.locations.allActive(companyId));
      const flags = eventFlags({
        policy,
        arrangement: employee.workArrangement,
        location,
        nearest,
      });
      if (source === 'offline') {
        flags.push('offline');
      }
      // Offline events need no note: the app could not tell offline that the event is flagged.
      if (
        source === 'online' &&
        flags.length > 0 &&
        policy.noteRequiredWhenFlagged &&
        note === null
      ) {
        throw new ProblemException({
          status: 422,
          code: 'NOTE_REQUIRED',
          detail: 'Add a note to this clock event.',
          errors: [{ path: 'note', code: 'NOTE_REQUIRED', message: flags.join(', ') }],
          extensions: { flags },
        });
      }

      const device = parseUserAgent(currentRequestContext()?.userAgent);
      const [row] = await tx
        .insert(attendanceEvents)
        .values({
          companyId,
          employeeId: employee.id,
          kind: input.kind,
          occurredAt,
          deviceTime: new Date(input.deviceTime),
          localDate,
          timezone: eventZone,
          latitude: location?.latitude ?? null,
          longitude: location?.longitude ?? null,
          accuracyM: location?.accuracyM ?? null,
          nearestLocationId: nearest?.location.id ?? null,
          distanceM: nearest?.distanceM ?? null,
          withinLocation: nearest?.within ?? null,
          flags,
          source,
          note,
          device: { label: device.label, kind: device.kind },
          idempotencyKey,
          requestHash: hash,
          createdBy: currentUserId(),
        })
        .returning();
      if (row === undefined) {
        throw new Error('insert into attendance_events returned nothing');
      }
      // Never coordinates or addresses: the audit log is kept forever.
      await this.audit.record({
        entityType: 'attendance_event',
        entityId: row.id,
        action: 'create',
        companyId,
        metadata: {
          kind: row.kind,
          source: row.source,
          withinLocation: row.withinLocation,
          flags: row.flags,
          ...(source === 'offline'
            ? {
                delayMinutes: Math.max(
                  0,
                  Math.floor((now.getTime() - occurredAt.getTime()) / 60_000),
                ),
              }
            : {}),
        },
      });
      // ATT-07: the event's day is recomputed once this transaction commits.
      await this.jobs.computeDay({
        companyId,
        employeeId: employee.id,
        date: row.localDate,
        eventId: row.id,
      });
      // ATT-05: an address for events with coordinates outside every work location.
      if (row.latitude !== null && row.withinLocation !== true) {
        await this.jobs.geocode({ companyId, eventId: row.id });
      }
      return {
        created: true,
        event: {
          row,
          nearestLocation:
            nearest === null ? null : await this.locationRef(companyId, nearest.location.id),
          voidedByCorrectionId: null,
          correctionApprovedBy: null,
        },
        today: await this.todayOf(tx, companyId, employee, now),
      };
    });
  }

  /** The earliest attendance day with a clock event in the company, or `null` (the dev seed). */
  async earliestEventDate(companyId: string): Promise<string | null> {
    return this.db.withTenant(companyId, async (tx) => {
      const [row] = await tx
        .select({ date: attendanceEvents.localDate })
        .from(attendanceEvents)
        .where(eq(attendanceEvents.companyId, companyId))
        .orderBy(asc(attendanceEvents.localDate))
        .limit(1);
      return row?.date ?? null;
    });
  }

  /**
   * An employee's events of one attendance day, oldest first, with coordinates (ATT-08). Voided
   * events are included and marked (ATT-12).
   */
  async eventsOn(companyId: string, employeeId: string, date: string): Promise<EventView[]> {
    return this.db.withTenant(companyId, async (tx) => {
      const rows = await tx
        .select()
        .from(attendanceEvents)
        .where(
          and(
            eq(attendanceEvents.companyId, companyId),
            eq(attendanceEvents.employeeId, employeeId),
            eq(attendanceEvents.localDate, date),
          ),
        )
        .orderBy(asc(attendanceEvents.occurredAt), asc(attendanceEvents.id));
      return this.views(companyId, rows);
    });
  }

  /**
   * The attendance days of employees with active clock events between two dates (LEV-04 warns when
   * leave covers a day with clock events): `employeeId|date` keys.
   */
  async eventDays(
    companyId: string,
    employeeIds: readonly string[],
    from: string,
    to: string,
  ): Promise<Set<string>> {
    if (employeeIds.length === 0) {
      return new Set();
    }
    return this.db.withTenant(companyId, async (tx) => {
      const rows = await tx
        .selectDistinct({
          employeeId: attendanceEventsActive.employeeId,
          date: attendanceEventsActive.localDate,
        })
        .from(attendanceEventsActive)
        .where(
          and(
            eq(attendanceEventsActive.companyId, companyId),
            inArray(attendanceEventsActive.employeeId, [...employeeIds]),
            gte(attendanceEventsActive.localDate, from),
            lte(attendanceEventsActive.localDate, to),
          ),
        );
      return new Set(rows.map((row) => `${row.employeeId}|${row.date}`));
    });
  }

  /** Whether the employee has any clock event (the dev seed skips those who have). */
  async hasEvents(companyId: string, employeeId: string): Promise<boolean> {
    return this.db.withTenant(companyId, async (tx) => {
      const [row] = await tx
        .select({ id: attendanceEvents.id })
        .from(attendanceEvents)
        .where(
          and(
            eq(attendanceEvents.companyId, companyId),
            eq(attendanceEvents.employeeId, employeeId),
          ),
        )
        .limit(1);
      return row !== undefined;
    });
  }

  /**
   * The signed-in user's own events between two local dates (both included, at most 31 days),
   * oldest first, voided ones marked (ATT-12). Defaults: `to` today, `from` = `to`. Uses the active
   * employment, else the latest ended one in the company.
   */
  async ownEvents(
    companyId: string,
    range: { from?: string | undefined; to?: string | undefined },
    now: Date = new Date(),
  ): Promise<EventView[]> {
    return this.db.withTenant(companyId, async (tx) => {
      const employeeId = await this.employees.ownId(companyId);
      const [employee] =
        employeeId === undefined ? [] : await this.employees.rowsByIds(companyId, [employeeId]);
      if (employee === undefined) {
        throw notAnEmployee();
      }
      const to = range.to ?? localDateOf(await this.timezone.of(companyId, employee), now);
      const from = range.from ?? to;
      if (from > to) {
        throw fieldProblem('DATE_RANGE_INVALID', 'from', 'The range ends before it starts.');
      }
      if (daysBetween(from, to) + 1 > MAX_EVENT_RANGE_DAYS) {
        throw fieldProblem(
          'DATE_RANGE_TOO_LONG',
          'to',
          `A range covers at most ${MAX_EVENT_RANGE_DAYS} days.`,
        );
      }
      const rows = await tx
        .select()
        .from(attendanceEvents)
        .where(
          and(
            eq(attendanceEvents.companyId, companyId),
            eq(attendanceEvents.employeeId, employee.id),
            gte(attendanceEvents.localDate, from),
            lte(attendanceEvents.localDate, to),
          ),
        )
        .orderBy(asc(attendanceEvents.occurredAt), asc(attendanceEvents.id));
      return this.views(companyId, rows);
    });
  }

  /** `422 CLOCK_IN_TOO_EARLY` (with `opensAt`) before the earliest clock-in of the day. */
  private async requireOpen(
    companyId: string,
    employee: EmployeeRow,
    localDate: string,
    zone: Timezone,
    policy: AttendancePolicy,
    now: Date,
  ): Promise<void> {
    if (policy.clockInEarlyMinutes === null) {
      return;
    }
    const resolved = await this.resolver.scheduleFor(companyId, employee.id, localDate);
    if (resolved === null || resolved.schedule.type !== 'fixed') {
      return;
    }
    const day = dayOn(resolved.week, localDate);
    const holiday = day.working
      ? await this.calendar.isObservedHoliday(companyId, localDate)
      : null;
    // A full day of leave opens the clock as a holiday does (ATT-13).
    const leave = day.working ? await this.leaveOn(companyId, employee.id, localDate) : null;
    const opensAt = earliestClockIn({
      scheduleType: resolved.schedule.type,
      day,
      expectedToWork:
        day.working &&
        holiday === null &&
        leave?.portion !== 'full' &&
        employedOn(employee, localDate),
      date: localDate,
      timeZone: zone,
      clockInEarlyMinutes: policy.clockInEarlyMinutes,
    });
    if (opensAt !== null && now < opensAt) {
      throw new ProblemException({
        status: 422,
        code: 'CLOCK_IN_TOO_EARLY',
        detail: 'It is too early to clock in.',
        extensions: { opensAt: opensAt.toISOString() },
      });
    }
  }

  private async todayOf(
    tx: Transaction,
    companyId: string,
    employee: EmployeeRow,
    now: Date,
  ): Promise<TodayView> {
    const policy = await this.policies.policyOf(companyId);
    const zone = await this.timezone.of(companyId, employee);
    const latest = await this.latestEvent(tx, companyId, employee.id);
    const open = openClockIn(latest, now, policy.maxShiftHours);
    // While a clock-in is open, the card shows its attendance day (a shift past midnight).
    const localDate = open?.localDate ?? localDateOf(zone, now);
    const timezone = open?.timezone ?? zone;
    const resolved = await this.resolver.scheduleFor(companyId, employee.id, localDate);
    const day = resolved === null ? null : dayOn(resolved.week, localDate);
    const holiday = await this.calendar.isObservedHoliday(companyId, localDate);
    const leave = await this.leaveOn(companyId, employee.id, localDate);
    const rows = await tx
      .select()
      .from(attendanceEvents)
      .where(
        and(
          eq(attendanceEvents.companyId, companyId),
          eq(attendanceEvents.employeeId, employee.id),
          eq(attendanceEvents.localDate, localDate),
        ),
      )
      .orderBy(asc(attendanceEvents.occurredAt), asc(attendanceEvents.id));
    const events = await this.views(companyId, rows);
    // ATT-12: the state follows the active events; voided ones are listed, marked.
    const activeRows = events
      .filter((event) => event.voidedByCorrectionId === null)
      .map((event) => event.row);
    return {
      serverTime: now,
      localDate,
      timezone,
      schedule: resolved === null || day === null ? null : { resolved, day },
      holiday,
      leave,
      expectedToWork:
        day?.working === true &&
        holiday === null &&
        leave?.portion !== 'full' &&
        employedOn(employee, localDate),
      state: clockState(open, activeRows),
      openEvent:
        open === null
          ? null
          : (events.find((event) => event.row.id === open.id) ??
            (await this.views(companyId, [open]))[0] ??
            null),
      events,
      policy,
      consent: {
        required: !(await this.hasConsented(tx, companyId, employee.id)),
        version: CONSENT_VERSION,
      },
      incompleteDays: await this.incompleteDays(tx, companyId, employee.id, localDateOf(zone, now)),
    };
  }

  /** ATT-13: the employee's approved leave on a date. */
  private async leaveOn(
    companyId: string,
    employeeId: string,
    date: string,
  ): Promise<DayLeave | null> {
    return leaveOfDay(
      await this.leaveDays.approvedDays({
        companyId,
        employeeIds: [employeeId],
        from: date,
        to: date,
      }),
    );
  }

  /** ATT-11: the employee's incomplete days of the last week, for the Today notice. */
  private async incompleteDays(
    tx: Transaction,
    companyId: string,
    employeeId: string,
    today: string,
  ): Promise<string[]> {
    const rows = await tx
      .select({ date: attendanceDays.localDate })
      .from(attendanceDays)
      .where(
        and(
          eq(attendanceDays.companyId, companyId),
          eq(attendanceDays.employeeId, employeeId),
          eq(attendanceDays.status, 'incomplete'),
          gte(attendanceDays.localDate, addDays(today, -INCOMPLETE_NOTICE_DAYS)),
          lte(attendanceDays.localDate, today),
        ),
      )
      .orderBy(asc(attendanceDays.localDate));
    return rows.map((row) => row.date);
  }

  /**
   * The signed-in user's active employment in the company, locked for clock events.
   * `403 NOT_AN_EMPLOYEE` without one, or when its end date has passed.
   */
  private async subject(companyId: string, lock: boolean, now: Date): Promise<EmployeeRow> {
    const userId = currentUserId();
    const id = userId === null ? undefined : await this.employees.activeIdOfUser(companyId, userId);
    if (id === undefined) {
      throw notAnEmployee();
    }
    const [employee] = lock
      ? await this.employees.lockForUpdate(companyId, [id])
      : await this.employees.rowsByIds(companyId, [id]);
    if (employee === undefined || employee.status !== 'active') {
      throw notAnEmployee();
    }
    if (employee.endDate !== null) {
      const today = localDateOf(await this.timezone.of(companyId, employee), now);
      if (employee.endDate < today) {
        throw notAnEmployee();
      }
    }
    return employee;
  }

  private async hasConsented(tx: Transaction, companyId: string, employeeId: string) {
    const [row] = await tx
      .select({ id: attendanceConsents.id })
      .from(attendanceConsents)
      .where(
        and(
          eq(attendanceConsents.companyId, companyId),
          eq(attendanceConsents.employeeId, employeeId),
          eq(attendanceConsents.version, CONSENT_VERSION),
        ),
      );
    return row !== undefined;
  }

  /** The employee's latest active event, or the latest at or before `at` (ATT-12: not voided). */
  private async latestEvent(
    tx: Transaction,
    companyId: string,
    employeeId: string,
    at?: Date,
  ): Promise<AttendanceEventRow | undefined> {
    const [row] = await tx
      .select()
      .from(attendanceEventsActive)
      .where(
        and(
          eq(attendanceEventsActive.companyId, companyId),
          eq(attendanceEventsActive.employeeId, employeeId),
          at === undefined ? undefined : lte(attendanceEventsActive.occurredAt, at),
        ),
      )
      .orderBy(desc(attendanceEventsActive.occurredAt), desc(attendanceEventsActive.id))
      .limit(1);
    return row;
  }

  /** The employee's first active event after `at` (ATT-06: an offline event lands between events). */
  private async nextEvent(
    tx: Transaction,
    companyId: string,
    employeeId: string,
    at: Date,
  ): Promise<AttendanceEventRow | undefined> {
    const [row] = await tx
      .select()
      .from(attendanceEventsActive)
      .where(
        and(
          eq(attendanceEventsActive.companyId, companyId),
          eq(attendanceEventsActive.employeeId, employeeId),
          gt(attendanceEventsActive.occurredAt, at),
        ),
      )
      .orderBy(asc(attendanceEventsActive.occurredAt), asc(attendanceEventsActive.id))
      .limit(1);
    return row;
  }

  /** The active events of an attendance day (the daily limit, ATT-12: voided ones do not count). */
  private async countOn(
    tx: Transaction,
    companyId: string,
    employeeId: string,
    localDate: string,
  ): Promise<number> {
    const [row] = await tx
      .select({ value: count() })
      .from(attendanceEventsActive)
      .where(
        and(
          eq(attendanceEventsActive.companyId, companyId),
          eq(attendanceEventsActive.employeeId, employeeId),
          eq(attendanceEventsActive.localDate, localDate),
        ),
      );
    return row?.value ?? 0;
  }

  /**
   * Events for display: the nearest location, and (ATT-12) the correction that voided each event
   * and who approved the correction that added it.
   */
  async views(companyId: string, rows: readonly AttendanceEventRow[]): Promise<EventView[]> {
    if (rows.length === 0) {
      return [];
    }
    return this.db.withTenant(companyId, async (tx) => {
      const refs = new Map(
        (await this.locations.codes(companyId)).map((ref) => [
          ref.id,
          { id: ref.id, code: ref.code, name: ref.name },
        ]),
      );
      const voids = new Map(
        (
          await tx
            .select({
              eventId: attendanceEventVoids.eventId,
              correctionId: attendanceEventVoids.correctionId,
            })
            .from(attendanceEventVoids)
            .where(
              and(
                eq(attendanceEventVoids.companyId, companyId),
                inArray(
                  attendanceEventVoids.eventId,
                  rows.map((row) => row.id),
                ),
              ),
            )
        ).map((row) => [row.eventId, row.correctionId]),
      );
      const correctionIds = [
        ...new Set(rows.flatMap((row) => (row.correctionId === null ? [] : [row.correctionId]))),
      ];
      const deciders =
        correctionIds.length === 0
          ? new Map<string, string>()
          : new Map(
              (
                await tx
                  .select({
                    id: attendanceCorrections.id,
                    decidedBy: attendanceCorrections.decidedBy,
                  })
                  .from(attendanceCorrections)
                  .where(
                    and(
                      eq(attendanceCorrections.companyId, companyId),
                      inArray(attendanceCorrections.id, correctionIds),
                    ),
                  )
              ).flatMap((row) => (row.decidedBy === null ? [] : [[row.id, row.decidedBy]])),
            );
      const names = new Map(
        (await this.users.findMany([...new Set(deciders.values())])).map((user) => [
          user.id,
          user.fullName,
        ]),
      );
      return rows.map((row) => {
        const decidedBy = row.correctionId === null ? undefined : deciders.get(row.correctionId);
        return {
          row,
          nearestLocation:
            row.nearestLocationId === null ? null : (refs.get(row.nearestLocationId) ?? null),
          voidedByCorrectionId: voids.get(row.id) ?? null,
          correctionApprovedBy:
            decidedBy === undefined
              ? null
              : { userId: decidedBy, fullName: names.get(decidedBy) ?? '—' },
        };
      });
    });
  }

  private async locationRef(companyId: string, id: string): Promise<LocationRef | null> {
    const location = await this.locations.find(companyId, id);
    return location === undefined
      ? null
      : { id: location.id, code: location.code, name: location.name };
  }
}

/** A `422` problem with a stable code. */
function unprocessable(
  code: string,
  detail: string,
  extensions?: Readonly<Record<string, unknown>>,
): ProblemException {
  return new ProblemException({
    status: 422,
    code,
    detail,
    ...(extensions === undefined ? {} : { extensions }),
  });
}

function notAnEmployee(): ProblemException {
  return new ProblemException({
    status: 403,
    code: 'NOT_AN_EMPLOYEE',
    detail: 'You have no active employment in this company.',
  });
}
