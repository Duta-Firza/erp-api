import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';
import { localeSchema } from '../../common/schemas/common.schemas';

export const userSummarySchema = z
  .object({
    id: z.uuid(),
    email: z.string(),
    fullName: z.string(),
    locale: localeSchema,
    avatarUrl: z.string().nullable().meta({ description: 'Null until file storage exists.' }),
  })
  .meta({ id: 'UserSummary', description: 'The signed-in user.' });

export const loginRequestSchema = z
  .strictObject({
    email: z.string().trim().min(1).max(320).meta({
      description: 'Matched case-insensitively after trimming.',
      example: 'admin@example.test',
    }),
    password: z.string().min(1).max(1024),
  })
  .meta({ id: 'LoginRequest' });

export const loginResponseSchema = z.object({ user: userSummarySchema }).meta({
  id: 'LoginResponse',
  description: 'Signed in. The session is in the erp_session cookie.',
});

export class LoginRequestDto extends createZodDto(loginRequestSchema) {}
export class LoginResponseDto extends createZodDto(loginResponseSchema) {}
