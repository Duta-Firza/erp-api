import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';
import { instantSchema } from '../../common/schemas/common.schemas';
import { BROWSERS, DEVICE_KINDS, OPERATING_SYSTEMS, parseUserAgent } from './user-agent';

export const sessionDeviceSchema = z
  .object({
    label: z.string().nullable().meta({
      description: 'Browser and system, for example "Chrome · Windows". Null: unknown device.',
    }),
    browser: z.enum(BROWSERS).nullable(),
    os: z.enum(OPERATING_SYSTEMS).nullable(),
    kind: z.enum(DEVICE_KINDS).meta({
      id: 'DeviceKind',
      description: 'For the icon: desktop, mobile, tablet or unknown.',
    }),
  })
  .meta({ id: 'SessionDevice', description: 'Parsed from the stored user agent at read time.' });

const sessionFields = {
  id: z.uuid(),
  device: sessionDeviceSchema,
  ip: z.string().nullable().meta({ description: 'The sign-in IP address (no geolocation).' }),
  createdAt: instantSchema.meta({ description: 'Signed in at.' }),
  lastSeenAt: instantSchema.meta({
    description: 'Last activity (updated at most every 5 minutes).',
  }),
};

export const mySessionSchema = z
  .object({
    ...sessionFields,
    current: z.boolean().meta({ description: 'The session of this request ("Perangkat ini").' }),
  })
  .meta({ id: 'MySession', description: 'One of the signed-in user’s active sessions.' });

export const mySessionListSchema = z
  .object({
    data: z.array(mySessionSchema).meta({
      description: 'Active sessions: the current one first, then by last activity, newest first.',
    }),
  })
  .meta({ id: 'MySessionList' });

export const userSessionSchema = z
  .object(sessionFields)
  .meta({ id: 'UserSession', description: 'An active session of a user.' });

export const revokedSessionsSchema = z
  .object({ revoked: z.int().meta({ description: 'How many sessions were signed out.' }) })
  .meta({ id: 'RevokedSessions' });

export const sessionIdParamSchema = z.strictObject({ id: z.uuid() });

export class MySessionListDto extends createZodDto(mySessionListSchema) {}
export class RevokedSessionsDto extends createZodDto(revokedSessionsSchema) {}
export class SessionIdParamDto extends createZodDto(sessionIdParamSchema) {}

/** A session row as the API returns it. */
export function toSessionView(row: {
  id: string;
  userAgent: string | null;
  ip: string | null;
  createdAt: Date;
  lastSeenAt: Date;
}) {
  return {
    id: row.id,
    device: parseUserAgent(row.userAgent),
    ip: row.ip,
    createdAt: row.createdAt.toISOString(),
    lastSeenAt: row.lastSeenAt.toISOString(),
  };
}
