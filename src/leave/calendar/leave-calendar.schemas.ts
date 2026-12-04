import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';
import { TEAM_SCOPES } from '../../attendance/team/team-rules';
import {
  booleanQuerySchema,
  calendarDateSchema,
  leaveColorSchema,
} from '../../common/schemas/common.schemas';
import { LEAVE_DAY_PORTIONS } from '../../db/schema';

export const leaveCalendarScopeSchema = z.enum(TEAM_SCOPES).meta({
  id: 'LeaveCalendarScope',
  description:
    '`direct` (direct reports), `all` (every level down to ten), `company` (needs ' +
    'leave.record.read).',
});

export const leaveCalendarQuerySchema = z
  .strictObject({
    from: calendarDateSchema,
    to: calendarDateSchema.meta({ description: 'At most 42 days after `from`, both included.' }),
    scope: leaveCalendarScopeSchema.optional().meta({
      description: 'Default: direct for managers, else company with leave.record.read.',
    }),
    departmentId: z.uuid().optional(),
    leaveTypeId: z.uuid().optional(),
    includePending: booleanQuerySchema.optional().meta({
      description: 'Show pending requests ("Tampilkan yang menunggu"). Default true.',
    }),
  })
  .meta({ id: 'LeaveCalendarQuery' });

export const leaveCalendarSchema = z
  .object({
    from: calendarDateSchema,
    to: calendarDateSchema,
    scope: leaveCalendarScopeSchema,
    holidays: z.array(z.object({ date: calendarDateSchema, name: z.string() })),
    days: z.array(
      z.object({
        date: calendarDateSchema,
        entries: z.array(
          z.object({
            employee: z.object({
              id: z.uuid(),
              fullName: z.string(),
              avatarUrl: z.string().nullable(),
              positionTitle: z.string().nullable(),
            }),
            leaveType: z.object({ id: z.uuid(), name: z.string(), color: leaveColorSchema }),
            portion: z.enum(LEAVE_DAY_PORTIONS),
            status: z.enum(['pending', 'approved']),
            requestId: z.uuid(),
            canOpen: z.boolean().meta({
              description:
                'Whether I may open the request’s detail (`GET /leave-requests/{id}`), by the ' +
                'same rule: I am its requester, I take part in its approval or in one of its ' +
                'cancellations’, or I hold leave.record.read. Otherwise the web shows a sheet ' +
                'with the name, type, dates and status only.',
            }),
          }),
        ),
      }),
    ),
  })
  .meta({
    id: 'LeaveCalendar',
    description:
      'The days with leave in the range (days without leave are left out), and the observed ' +
      'holidays.',
  });

export class LeaveCalendarQueryDto extends createZodDto(leaveCalendarQuerySchema) {}
export class LeaveCalendarDto extends createZodDto(leaveCalendarSchema) {}
