import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';
import { problemSchema } from '../common/problem/problem.schema';
import { instantSchema } from '../common/schemas/common.schemas';

export const clientConfigSchema = z
  .object({
    environment: z.string().meta({ description: 'development, test, staging or production.' }),
    sentry: z
      .object({
        dsn: z.string().meta({ description: 'The browser project DSN (a public key).' }),
        tracesSampleRate: z.number().min(0).max(1),
      })
      .nullable()
      .meta({ description: 'Null without SENTRY_WEB_DSN: the web then loads no Sentry code.' }),
  })
  .meta({ id: 'ClientConfig', description: "The browser's runtime monitoring configuration." });

export const workerHealthSchema = z
  .object({
    status: z.literal('ok'),
    lastHeartbeatSeconds: z.int().min(0).meta({ description: 'Age of the newest heartbeat.' }),
  })
  .meta({ id: 'WorkerHealth', description: 'A worker wrote a heartbeat in the last 90 seconds.' });

export const workerDownProblemSchema = problemSchema
  .extend({
    lastHeartbeatSeconds: z
      .int()
      .min(0)
      .nullable()
      .meta({ description: 'Age of the newest heartbeat; null when there is none.' }),
  })
  .meta({ id: 'WorkerDownProblem', description: 'No worker heartbeat in the last 90 seconds.' });

const checkStatusSchema = z
  .enum(['up', 'down', 'not_configured'])
  .meta({ id: 'SystemCheckStatus' });

const checkShape = {
  status: checkStatusSchema,
  latencyMs: z.int().min(0).nullable(),
};

export const systemStatusSchema = z
  .object({
    checkedAt: instantSchema,
    overall: z.enum(['ok', 'degraded', 'down']).meta({ id: 'SystemOverallStatus' }),
    environment: z.string(),
    api: z.object({
      version: z.string(),
      release: z.string().nullable(),
      startedAt: instantSchema,
      node: z.string(),
    }),
    worker: z.object({
      status: z.enum(['up', 'late', 'down']).meta({ id: 'SystemWorkerStatus' }),
      instances: z.array(
        z.object({
          id: z.string(),
          version: z.string(),
          release: z.string().nullable(),
          startedAt: instantSchema,
          lastHeartbeatAt: instantSchema,
        }),
      ),
    }),
    dependencies: z.object({
      database: z.object({
        ...checkShape,
        serverVersion: z.string().nullable(),
        migration: z.string().nullable().meta({ description: 'The latest applied migration.' }),
      }),
      redis: z.object({
        ...checkShape,
        serverVersion: z.string().nullable(),
        usedMemoryMb: z.number().nullable(),
      }),
      storage: z.object(checkShape),
      smtp: z.object({
        ...checkShape,
        checkedAt: instantSchema.nullable().meta({ description: "The worker's last SMTP check." }),
      }),
    }),
    queues: z.array(
      z.object({
        name: z.string(),
        waiting: z.int(),
        active: z.int(),
        delayed: z.int(),
        failed: z.int(),
        oldestWaitingSeconds: z.int().nullable(),
        recentFailures: z
          .array(
            z.object({
              job: z.string(),
              failedAt: instantSchema,
              attempts: z.int(),
              reason: z.string().meta({ description: 'First line, 300 characters, scrubbed.' }),
            }),
          )
          .max(5),
      }),
    ),
    scheduledJobs: z.array(
      z.object({
        id: z.string().meta({ description: 'The scheduler ID, for example leave.accrual.tick.' }),
        queue: z.string(),
        job: z.string(),
        schedule: z.object({ pattern: z.string(), timezone: z.string() }),
        nextRunAt: instantSchema.nullable(),
        lastRun: z
          .object({
            startedAt: instantSchema,
            finishedAt: instantSchema.nullable(),
            status: z.enum(['running', 'ok', 'failed']),
            durationMs: z.int().nullable(),
          })
          .nullable(),
        overdue: z.boolean(),
      }),
    ),
    integrations: z.object({
      errorTracking: z.object({ api: z.boolean(), worker: z.boolean(), web: z.boolean() }),
      webPush: z.boolean(),
      geocoder: z.enum(['geoapify', 'nominatim', 'none']),
      mfaEnforced: z.boolean(),
    }),
  })
  .meta({ id: 'SystemStatus', description: 'The state of the platform for "Status sistem".' });

export type SystemStatus = z.infer<typeof systemStatusSchema>;
export type SystemQueueStatus = SystemStatus['queues'][number];
export type SystemScheduledJob = SystemStatus['scheduledJobs'][number];

export class ClientConfigDto extends createZodDto(clientConfigSchema) {}
export class WorkerHealthDto extends createZodDto(workerHealthSchema) {}
export class WorkerDownProblemDto extends createZodDto(workerDownProblemSchema) {}
export class SystemStatusDto extends createZodDto(systemStatusSchema) {}
