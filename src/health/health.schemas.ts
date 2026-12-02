import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';
import { problemSchema } from '../common/problem/problem.schema';

export const healthResponseSchema = z
  .object({ status: z.literal('ok') })
  .meta({ id: 'HealthResponse', description: 'The API process is running.' });

export const dependencyCheckSchema = z
  .object({
    status: z.enum(['up', 'down']),
    latencyMs: z.int().min(0).meta({ description: 'How long the check took, in milliseconds.' }),
  })
  .meta({ id: 'DependencyCheck', description: 'Result of one readiness check.' });

export const readinessChecksSchema = z
  .object({ database: dependencyCheckSchema, redis: dependencyCheckSchema })
  .meta({ id: 'ReadinessChecks' });

export const readinessResponseSchema = z
  .object({ status: z.literal('ok'), checks: readinessChecksSchema })
  .meta({ id: 'ReadinessResponse', description: 'Every dependency answered.' });

export const readinessProblemSchema = problemSchema
  .extend({ checks: readinessChecksSchema })
  .meta({ id: 'ReadinessProblem', description: 'Problem returned when a dependency is down.' });

export type DependencyCheck = z.output<typeof dependencyCheckSchema>;
export type ReadinessChecks = z.output<typeof readinessChecksSchema>;

export class HealthResponseDto extends createZodDto(healthResponseSchema) {}
export class ReadinessResponseDto extends createZodDto(readinessResponseSchema) {}
export class ReadinessProblemDto extends createZodDto(readinessProblemSchema) {}
