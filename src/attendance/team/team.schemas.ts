import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';
import {
  calendarDateSchema,
  instantSchema,
  searchQuerySchema,
  timezoneSchema,
} from '../../common/schemas/common.schemas';
import { directoryCardSchema } from '../../people/directory/directory.schemas';
import {
  attendanceEventFlagSchema,
  attendanceEventSourceSchema,
  clockEventKindSchema,
} from '../clock/clock.schemas';
import { attendanceDayFlagSchema, attendanceDayStatusSchema } from '../days/day-view.schemas';
import { attendanceDayLeaveSchema } from '../leave/leave-day.schemas';
import { TEAM_FILTERS, TEAM_SCOPES } from './team-rules';

export const teamScopeSchema = z.enum(TEAM_SCOPES).meta({
  id: 'TeamScope',
  description:
    '`direct` (direct reports), `all` (every level down to ten), `company` (needs ' +
    'attendance.record.read).',
});

export const teamFilterSchema = z.enum(TEAM_FILTERS).meta({
  id: 'TeamFilter',
  description:
    'The count tiles: present (Hadir: present, open, incomplete), late, pending, absent, ' +
    'incomplete, off (holiday and day off), onLeave (Cuti: a full day of approved leave, ATT-13; ' +
    'never counted as pending, absent or off).',
});

const locationRefSchema = z
  .object({ id: z.uuid(), code: z.string(), name: z.string() })
  .meta({ id: 'AttendanceLocationRef' });

export const teamQuerySchema = z
  .strictObject({
    date: calendarDateSchema.optional().meta({ description: 'Default: today (company date).' }),
    scope: teamScopeSchema.optional().meta({
      description: 'Default: direct for managers, else company with attendance.record.read.',
    }),
    departmentId: z.uuid().optional(),
    status: teamFilterSchema
      .optional()
      .meta({ description: 'Filters the people, not the counts.' }),
    q: searchQuerySchema.optional().meta({ description: 'Name or employee number.' }),
  })
  .meta({ id: 'TeamAttendanceQuery' });

export const teamMapQuerySchema = z
  .strictObject({
    date: calendarDateSchema.optional(),
    scope: teamScopeSchema.optional(),
    departmentId: z.uuid().optional(),
  })
  .meta({ id: 'TeamAttendanceMapQuery' });

export const teamPersonSchema = z
  .object({
    employee: directoryCardSchema,
    status: attendanceDayStatusSchema.nullable().meta({
      description: 'Null without a computed day (for example before the start date).',
    }),
    expected: z.boolean().nullable(),
    firstInAt: instantSchema.nullable(),
    lastOutAt: instantSchema.nullable(),
    lateMinutes: z.number().int(),
    earlyOutMinutes: z.number().int(),
    place: z
      .object({
        kind: clockEventKindSchema,
        occurredAt: instantSchema,
        source: attendanceEventSourceSchema.meta({
          description: 'ATT-12: `correction` events have no place: label them "Koreksi".',
        }),
        nearestLocation: locationRefSchema.nullable(),
        withinLocation: z.boolean().nullable(),
        distanceM: z.number().int().nullable(),
        address: z.string().nullable(),
      })
      .nullable()
      .meta({
        description:
          "The day's latest active clock event, for the place label. No coordinates. Voided " +
          'events never count (ATT-12).',
      }),
    flags: z.array(attendanceDayFlagSchema),
    leave: attendanceDayLeaveSchema.nullable().meta({
      description: 'ATT-13: "Cuti" with the type on a full day, "½ cuti" on a half day.',
    }),
  })
  .meta({ id: 'TeamAttendancePerson' });

export const teamAttendanceSchema = z
  .object({
    date: calendarDateSchema,
    timezone: timezoneSchema.meta({
      description:
        "The company's default timezone: it resolves the default date (today) and is the one to " +
        'show the times in. Each event and day also keeps its own attendance timezone.',
    }),
    scope: teamScopeSchema,
    counts: z
      .object(
        Object.fromEntries(TEAM_FILTERS.map((tile) => [tile, z.number().int()])) as Record<
          (typeof TEAM_FILTERS)[number],
          z.ZodNumber
        >,
      )
      .meta({ id: 'TeamAttendanceCounts' }),
    people: z.array(teamPersonSchema).meta({ description: 'By name.' }),
  })
  .meta({ id: 'TeamAttendance' });

const markerEventSchema = z.object({
  id: z.uuid(),
  kind: clockEventKindSchema,
  occurredAt: instantSchema,
  latitude: z.number(),
  longitude: z.number(),
  accuracyM: z.number().int().nullable(),
  withinLocation: z.boolean().nullable(),
  distanceM: z.number().int().nullable(),
  nearestLocation: locationRefSchema.nullable(),
  flags: z.array(attendanceEventFlagSchema),
});

export const teamMapSchema = z
  .object({
    date: calendarDateSchema,
    timezone: timezoneSchema.meta({
      description:
        "The company's default timezone: it resolves the default date (today) and is the one to " +
        'show the times in. Each event and day also keeps its own attendance timezone.',
    }),
    scope: teamScopeSchema,
    markers: z
      .array(z.object({ employee: directoryCardSchema, event: markerEventSchema }))
      .meta({ description: "Each person's latest event of the date, with coordinates." }),
    withoutLocation: z
      .array(
        z.object({
          employee: directoryCardSchema,
          event: z.object({
            id: z.uuid(),
            kind: clockEventKindSchema,
            occurredAt: instantSchema,
            flags: z.array(attendanceEventFlagSchema),
          }),
        }),
      )
      .meta({ description: 'Latest events without coordinates (none sent, or anonymized).' }),
    locations: z.array(
      z.object({
        id: z.uuid(),
        code: z.string(),
        name: z.string(),
        latitude: z.number(),
        longitude: z.number(),
        radiusM: z.number().int(),
      }),
    ),
  })
  .meta({ id: 'TeamAttendanceMap' });

export const memberParamSchema = z.strictObject({ id: z.uuid() });
export const memberDayParamSchema = z.strictObject({ id: z.uuid(), date: calendarDateSchema });

export class TeamQueryDto extends createZodDto(teamQuerySchema) {}
export class TeamMapQueryDto extends createZodDto(teamMapQuerySchema) {}
export class TeamAttendanceDto extends createZodDto(teamAttendanceSchema) {}
export class TeamMapDto extends createZodDto(teamMapSchema) {}
export class MemberParamDto extends createZodDto(memberParamSchema) {}
export class MemberDayParamDto extends createZodDto(memberDayParamSchema) {}
