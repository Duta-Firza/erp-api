import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';
import {
  calendarDateSchema,
  instantSchema,
  timezoneSchema,
} from '../../common/schemas/common.schemas';
import {
  ATTENDANCE_EVENT_FLAGS,
  ATTENDANCE_EVENT_SOURCES,
  CLOCK_EVENT_KINDS,
} from '../../db/schema';
import { DEVICE_KINDS } from '../../iam/sessions/user-agent';
import { holidayScopeSchema, holidayTypeSchema } from '../holidays/holiday.schemas';
import { attendanceDayLeaveSchema } from '../leave/leave-day.schemas';
import { locationModeSchema } from '../policy/policy.schemas';
import { scheduleDaySchema, scheduleTypeSchema } from '../schedules/schedule.schemas';
import { MAX_CLOCK_OFFSET_MS } from './clock-rules';

export const clockEventKindSchema = z
  .enum(CLOCK_EVENT_KINDS)
  .meta({ id: 'ClockEventKind', description: '`in` (Absen Masuk) or `out` (Absen Pulang).' });

export const attendanceEventFlagSchema = z.enum(ATTENDANCE_EVENT_FLAGS).meta({
  id: 'AttendanceEventFlag',
  description:
    '`outside_location` (flag mode, a flagged arrangement, outside every work location), ' +
    '`low_accuracy` (worse than the policy threshold), `no_location` (no coordinates), ' +
    '`offline` (sent later, ATT-06), `manual` (recorded by HR, ATT-11), `correction` (added by ' +
    'a correction, ATT-12: the "Koreksi" badge).',
});

export const attendanceEventSourceSchema = z.enum(ATTENDANCE_EVENT_SOURCES).meta({
  id: 'AttendanceEventSource',
  description:
    '`online`, `offline` (ATT-06), `hr` (a missing clock-out recorded by HR, with the reason as ' +
    'its note: "Dicatat oleh HR", ATT-11), `correction` (added by an approved or HR-applied ' +
    'correction, without a location: place "Koreksi", ATT-12); `native` later.',
});

export const clockStateSchema = z
  .enum(['not_clocked_in', 'clocked_in', 'clocked_out'])
  .meta({ id: 'ClockState' });

export const attendanceEventSchema = z
  .object({
    id: z.uuid(),
    kind: clockEventKindSchema,
    occurredAt: instantSchema.meta({ description: 'Server time (authoritative).' }),
    deviceTime: instantSchema.nullable().meta({ description: 'What the device reported.' }),
    localDate: calendarDateSchema.meta({
      description: 'The attendance day: a clock-out belongs to the day of its clock-in.',
    }),
    timezone: timezoneSchema,
    location: z
      .object({
        latitude: z.number(),
        longitude: z.number(),
        accuracyM: z.number().int().nullable(),
      })
      .nullable()
      .meta({ description: 'Null without coordinates, or after anonymization.' }),
    nearestLocation: z
      .object({ id: z.uuid(), code: z.string(), name: z.string() })
      .nullable()
      .meta({ description: 'The nearest active work location at the time.' }),
    distanceM: z.number().int().nullable(),
    withinLocation: z.boolean().nullable(),
    flags: z.array(attendanceEventFlagSchema),
    source: attendanceEventSourceSchema,
    note: z.string().nullable(),
    device: z
      .object({ label: z.string().nullable(), kind: z.enum(DEVICE_KINDS) })
      .nullable()
      .meta({ description: 'From the user agent (IAM-04 parser). Null after anonymization.' }),
    address: z.string().nullable().meta({ description: 'Filled by ATT-05.' }),
    anonymizedAt: instantSchema.nullable(),
    createdAt: instantSchema,
    correctionId: z.uuid().nullable().meta({
      description: 'ATT-12: the correction that added the event (source `correction`).',
    }),
    correctionApprovedBy: z
      .object({ userId: z.uuid(), fullName: z.string() })
      .nullable()
      .meta({
        description:
          'ATT-12: who approved the correction that added the event, or the HR user who applied ' +
          'it ("Disetujui oleh Andi Pratama").',
      }),
    voided: z.boolean().meta({
      description:
        'ATT-12: voided by a correction ("Dibatalkan lewat koreksi", struck through). Voided ' +
        'events count nowhere.',
    }),
    voidedByCorrectionId: z.uuid().nullable(),
  })
  .meta({ id: 'AttendanceEvent', description: 'A clock event (ATT-04).' });

export const attendanceTodaySchema = z
  .object({
    serverTime: instantSchema.meta({
      description: 'Now on the server: the card shows this time (offset from the device clock).',
    }),
    localDate: calendarDateSchema.meta({
      description: "Today in the attendance timezone, or the open clock-in's day while it is open.",
    }),
    timezone: timezoneSchema,
    schedule: z
      .object({
        id: z.uuid(),
        code: z.string(),
        name: z.string(),
        type: scheduleTypeSchema,
        source: z.enum(['assignment', 'default']),
        day: scheduleDaySchema,
      })
      .nullable()
      .meta({ description: 'The schedule in force and its day (working or not).' }),
    holiday: z
      .object({
        id: z.uuid(),
        name: z.string(),
        type: holidayTypeSchema,
        scope: holidayScopeSchema,
      })
      .nullable()
      .meta({ description: 'An observed holiday on that day ("Libur: <name>").' }),
    leave: attendanceDayLeaveSchema.nullable().meta({
      description:
        'ATT-13: the approved leave of that day ("Hari ini Anda cuti", "Cuti setengah hari"). ' +
        'The clock stays available. On a fixed schedule a half day moves the start (morning ' +
        'leave) or the end (afternoon leave) to the midpoint, start + (end − start) / 2 rounded ' +
        'down.',
    }),
    expectedToWork: z
      .boolean()
      .meta({ description: 'False on days off, holidays and full days of leave.' }),
    state: clockStateSchema,
    openEvent: attendanceEventSchema.nullable(),
    events: z.array(attendanceEventSchema).meta({
      description: "The day's events, oldest first; voided ones are marked (ATT-12).",
    }),
    policy: z
      .object({
        requireLocation: z.boolean(),
        accuracyThresholdM: z.number().int(),
        noteRequiredWhenFlagged: z.boolean(),
        locationMode: locationModeSchema,
        locationRetentionDays: z.number().int().meta({
          description: 'How long location data is kept, for the consent notice.',
        }),
        allowOffline: z.boolean().meta({ description: 'ATT-06: offline events are accepted.' }),
        offlineMaxAgeHours: z.number().int().meta({
          description: 'ATT-06: queued events older than this are dropped by the app.',
        }),
      })
      .meta({ id: 'AttendanceTodayPolicy' }),
    consent: z
      .object({ required: z.boolean(), version: z.number().int() })
      .meta({ id: 'AttendanceConsentState' }),
    incompleteDays: z.array(z.object({ date: calendarDateSchema })).meta({
      description:
        'ATT-11: incomplete days (a clock-in never closed) from 7 days before today up to ' +
        'today, oldest first, for the "no clock-out" notice.',
    }),
  })
  .meta({ id: 'AttendanceToday', description: 'The Home Today card (ATT-04).' });

export const clockEventRequestSchema = z
  .strictObject({
    kind: clockEventKindSchema,
    location: z
      .strictObject({
        latitude: z.number().min(-90).max(90),
        longitude: z.number().min(-180).max(180),
        accuracyM: z.number().min(0).max(100_000).meta({ description: 'Metres, rounded.' }),
      })
      .nullable()
      .meta({
        description:
          'Rounded to 6 decimals. Null when no position is available (refused with ' +
          'LOCATION_REQUIRED when the policy requires a location).',
      }),
    note: z.string().trim().max(500).nullable().optional().meta({
      description: 'At most 500 characters. Required for a flagged event when the policy says so.',
    }),
    deviceTime: z.iso.datetime({ offset: true }).meta({
      description:
        'The device clock when the event was captured: for reference online, the event time ' +
        'offline (corrected by clockOffsetMs).',
    }),
    source: z
      .enum(['online', 'offline'])
      .default('online')
      .meta({
        description:
          '`offline` for an event captured without a network and sent later (ATT-06): stored ' +
          'at deviceTime + clockOffsetMs with the `offline` flag. Default `online`.',
      }),
    clockOffsetMs: z
      .number()
      .int()
      .min(-MAX_CLOCK_OFFSET_MS)
      .max(MAX_CLOCK_OFFSET_MS)
      .optional()
      .meta({
        description:
          'The last known server time minus device time, in ms (at most 24 hours either way). ' +
          'Ignored for online events. Default 0.',
      }),
  })
  .meta({ id: 'CreateAttendanceEventRequest' });

export const clockEventResultSchema = z
  .object({ event: attendanceEventSchema, today: attendanceTodaySchema })
  .meta({ id: 'AttendanceEventResult' });

export const attendanceConsentRequestSchema = z
  .strictObject({
    version: z.number().int().min(1).meta({
      description: 'The consent text version shown (CONSENT_VERSION_INVALID otherwise).',
    }),
  })
  .meta({ id: 'AcceptAttendanceConsentRequest' });

export const myEventsQuerySchema = z
  .strictObject({
    from: calendarDateSchema.optional().meta({ description: 'Default: `to`.' }),
    to: calendarDateSchema.optional().meta({
      description: 'Default: today in the attendance timezone. At most 31 days from `from`.',
    }),
  })
  .meta({ id: 'ListMyAttendanceEventsQuery' });

export const attendanceEventListSchema = z
  .object({ data: z.array(attendanceEventSchema) })
  .meta({ id: 'AttendanceEventList', description: 'Oldest first.' });

export class AttendanceTodayDto extends createZodDto(attendanceTodaySchema) {}
export class ClockEventRequestDto extends createZodDto(clockEventRequestSchema) {}
export class ClockEventResultDto extends createZodDto(clockEventResultSchema) {}
export class AttendanceConsentRequestDto extends createZodDto(attendanceConsentRequestSchema) {}
export class MyEventsQueryDto extends createZodDto(myEventsQuerySchema) {}
export class AttendanceEventListDto extends createZodDto(attendanceEventListSchema) {}
