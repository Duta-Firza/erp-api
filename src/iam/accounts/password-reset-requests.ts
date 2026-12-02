import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import type { Queue } from 'bullmq';
import { currentRequestContext } from '../../common/context/request-context';
import { ProblemException } from '../../common/problem/problem.exception';
import { withTimeout } from '../../jobs/with-timeout';
import { hashEmail } from '../auth/auth.service';
import { RateLimiterUnavailableError } from '../auth/login-rate-limiter';
import {
  IAM_QUEUE,
  IamJob,
  PASSWORD_RESET_REQUEST_JOB_OPTIONS,
  type PasswordResetRequestData,
} from '../jobs/iam.queue';
import { AccountRateLimiter } from './account-rate-limiter';

/** IAM-02 rate limits: per normalized email and per IP, in a one-hour window. */
export const PASSWORD_RESET_LIMITS = {
  perEmail: 3,
  perIp: 20,
  windowSeconds: 3600,
} as const;

const ENQUEUE_TIMEOUT_MS = 5_000;

class QueueTimeoutError extends Error {
  override readonly name = 'QueueTimeoutError';
}

/**
 * Accepts password reset requests (IAM-02). The API only counts the request and queues a job; the
 * worker looks the email up. So the answer (`202`) and its timing never depend on whether the
 * account exists. Over a limit, nothing is queued and the event is logged with the email hash.
 */
@Injectable()
export class PasswordResetRequests implements OnModuleInit {
  private readonly logger = new Logger(PasswordResetRequests.name);
  private healthy = true;

  constructor(
    @InjectQueue(IAM_QUEUE) private readonly queue: Queue<PasswordResetRequestData>,
    private readonly limiter: AccountRateLimiter,
  ) {}

  onModuleInit(): void {
    this.queue.on('error', (error: Error) => {
      if (this.healthy) {
        this.logger.warn(`IAM queue connection error: ${error.message}`);
      }
      this.healthy = false;
    });
  }

  async request(email: string): Promise<void> {
    const context = currentRequestContext();
    const ip = context?.ip ?? 'unknown';
    const emailHash = hashEmail(email);
    try {
      const [emailOver, ipOver] = await this.limiter.hit([
        {
          key: `erp:password-reset:email:${emailHash}`,
          limit: PASSWORD_RESET_LIMITS.perEmail,
          windowSeconds: PASSWORD_RESET_LIMITS.windowSeconds,
        },
        {
          key: `erp:password-reset:ip:${ip}`,
          limit: PASSWORD_RESET_LIMITS.perIp,
          windowSeconds: PASSWORD_RESET_LIMITS.windowSeconds,
        },
      ]);
      if (emailOver?.over === true || ipOver?.over === true) {
        this.logger.warn(
          `Password reset request over the ${emailOver?.over ? 'per-email' : 'per-IP'} limit ` +
            `(email hash ${emailHash}, IP ${ip}): nothing sent`,
        );
        return;
      }
      await withTimeout(
        this.queue.add(
          IamJob.RequestPasswordReset,
          {
            email: email.trim(),
            ip: context?.ip ?? null,
            requestId: context?.requestId ?? null,
            userAgent: context?.userAgent ?? null,
          },
          PASSWORD_RESET_REQUEST_JOB_OPTIONS,
        ),
        ENQUEUE_TIMEOUT_MS,
        () => new QueueTimeoutError('The IAM queue did not answer in time'),
      );
      this.healthy = true;
    } catch (error) {
      if (error instanceof RateLimiterUnavailableError || error instanceof QueueTimeoutError) {
        throw new ProblemException({
          status: 503,
          code: 'SERVICE_UNAVAILABLE',
          detail: 'Password reset is temporarily unavailable. Try again later.',
          cause: error,
        });
      }
      throw error;
    }
  }
}
