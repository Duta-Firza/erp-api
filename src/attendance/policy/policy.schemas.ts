import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';
import { calendarDateSchema, instantSchema } from '../../common/schemas/common.schemas';
import { LOCATION_MODES } from '../../db/schema';
import { workArrangementSchema } from '../../people/employees/employee.schemas';
import { POLICY_RANGES } from './policy-rules';

export const locationModeSchema = z.enum(LOCATION_MODES).meta({
  id: 'LocationMode',
  description:
    '`record`: store and show the distance only. `flag`: flag events outside every location.',
});

const range = (field: keyof typeof POLICY_RANGES) =>
  z.number().int().min(POLICY_RANGES[field].min).max(POLICY_RANGES[field].max);

export const attendancePolicySchema = z
  .object({
    requireLocation: z.boolean(),
    locationMode: locationModeSchema,
    flaggedArrangements: z.array(workArrangementSchema),
    noteRequiredWhenFlagged: z.boolean(),
    accuracyThresholdM: z.number().int(),
    clockInEarlyMinutes: z.number().int().nullable().meta({ description: 'Null: no limit.' }),
    maxShiftHours: z.number().int(),
    allowOffline: z.boolean(),
    offlineMaxAgeHours: z.number().int(),
    locationRetentionDays: z.number().int(),
    clockOutReminderMinutes: z.number().int().nullable().meta({
      description: 'ATT-11: minutes after the expected end before the reminder. Null: off.',
    }),
    attendanceStartDate: calendarDateSchema.meta({
      description:
        'ATT-07: from this date on every employee has a day row; earlier days only with clock events.',
    }),
    correctionWindowDays: z.number().int().meta({
      description:
        'ATT-12: how many days back an employee may ask for a correction ("Batas hari koreksi").',
    }),
    correctionMonthlyLimit: z
      .number()
      .int()
      .nullable()
      .meta({
        description:
          'ATT-12: pending and approved corrections per employee and month ("Batas koreksi per ' +
          'bulan"). Null: no limit ("Tanpa batas").',
      }),
    updatedAt: instantSchema.nullable().meta({
      description: 'Null when the company has no policy row yet (the defaults apply).',
    }),
  })
  .meta({ id: 'AttendancePolicy', description: "The company's attendance policy (ATT-03)." });

export const updateAttendancePolicySchema = z
  .strictObject({
    requireLocation: z.boolean().optional(),
    locationMode: z
      .enum([...LOCATION_MODES, 'enforce'])
      .optional()
      .meta({
        description: '`enforce` answers 422 LOCATION_MODE_NOT_AVAILABLE (it needs the native app).',
      }),
    flaggedArrangements: z.array(workArrangementSchema).max(4).optional().meta({
      description: 'Duplicates are dropped. Empty: nobody is flagged outside a location.',
    }),
    noteRequiredWhenFlagged: z.boolean().optional(),
    accuracyThresholdM: range('accuracyThresholdM').optional().meta({ description: '10 to 1000.' }),
    clockInEarlyMinutes: range('clockInEarlyMinutes')
      .nullable()
      .optional()
      .meta({ description: '0 to 720, or null for no limit ("Tanpa batas").' }),
    maxShiftHours: range('maxShiftHours').optional().meta({ description: '4 to 24.' }),
    allowOffline: z.boolean().optional(),
    offlineMaxAgeHours: range('offlineMaxAgeHours').optional().meta({ description: '1 to 168.' }),
    locationRetentionDays: range('locationRetentionDays')
      .optional()
      .meta({ description: '90 to 1825. Shortening it applies at the next anonymization run.' }),
    clockOutReminderMinutes: range('clockOutReminderMinutes')
      .nullable()
      .optional()
      .meta({ description: '15 to 480, or null to send no clock-out reminders.' }),
    attendanceStartDate: calendarDateSchema.optional().meta({
      description:
        'Not in the future (ATTENDANCE_START_DATE_INVALID). Moving it recomputes the days in ' +
        'between, at most 93 days back.',
    }),
    correctionWindowDays: range('correctionWindowDays')
      .optional()
      .meta({ description: '1 to 60. Checked when a correction is submitted.' }),
    correctionMonthlyLimit: range('correctionMonthlyLimit')
      .nullable()
      .optional()
      .meta({ description: '1 to 31, or null for no limit ("Tanpa batas").' }),
  })
  .meta({ id: 'UpdateAttendancePolicyRequest', description: 'Only the fields to change.' });

export class AttendancePolicyDto extends createZodDto(attendancePolicySchema) {}
export class UpdateAttendancePolicyDto extends createZodDto(updateAttendancePolicySchema) {}
