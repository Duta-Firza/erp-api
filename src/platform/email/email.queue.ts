import type { JobsOptions } from 'bullmq';
import { z } from 'zod';
import { LOCALES, type Locale } from '../../db/schema';
import { EMAIL_TEMPLATE_NAMES, type EmailTemplateName } from './templates';

/** Queue of outgoing transactional emails (PLT-03), processed by the worker. */
export const EMAIL_QUEUE = 'email';

export const EmailJob = {
  /** Renders one template and sends it over SMTP. */
  Send: 'email.send',
} as const;

/** Attempts per email: the first send and four retries. */
export const EMAIL_ATTEMPTS = 5;
/** Exponential backoff base: retries after 2, 4, 8 and 16 minutes, 30 minutes in all. */
export const EMAIL_BACKOFF_DELAY_MS = 2 * 60_000;
/** Failed jobs (template, recipient and error only) are kept this long for debugging. */
export const EMAIL_FAILED_RETENTION_SECONDS = 7 * 24 * 3600;

export const EMAIL_JOB_OPTIONS = {
  attempts: EMAIL_ATTEMPTS,
  backoff: { type: 'exponential', delay: EMAIL_BACKOFF_DELAY_MS },
  // Job data may hold a secret token until the email is sent: no history of completed jobs.
  removeOnComplete: true,
  removeOnFail: { age: EMAIL_FAILED_RETENTION_SECONDS },
} as const satisfies JobsOptions;

/** The total wait between the first attempt and the last one (BullMQ's exponential backoff). */
export function totalBackoffMs(attempts: number, delayMs: number): number {
  let total = 0;
  for (let retry = 1; retry < attempts; retry++) {
    total += 2 ** (retry - 1) * delayMs;
  }
  return total;
}

/** Job data: only what rendering needs. */
export interface EmailJobData {
  readonly template: EmailTemplateName;
  readonly to: string;
  readonly locale: Locale;
  readonly data: Readonly<Record<string, unknown>>;
  /** The company the email is about, if any (for logs). */
  readonly companyId: string | null;
}

/** What a job keeps once it failed for good: no template data, so no token. */
export interface FailedEmailJobData {
  readonly template: string;
  readonly to: string;
}

export const emailJobDataSchema = z.object({
  template: z.enum(EMAIL_TEMPLATE_NAMES),
  to: z.email(),
  locale: z.enum(LOCALES),
  data: z.record(z.string(), z.unknown()),
  companyId: z.uuid().nullable(),
});

export interface EmailJobResult {
  readonly messageId: string;
}
