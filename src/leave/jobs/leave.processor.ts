import { InjectQueue, OnWorkerEvent, Processor } from '@nestjs/bullmq';
import {
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common';
import { type Job, type Queue, UnrecoverableError } from 'bullmq';
import { runWithContext, systemContext } from '../../common/context/request-context';
import { MonitoredWorkerHost } from '../../monitoring/monitored-worker-host';
import { LeaveAccrualTick } from '../ledger/leave-accrual-tick';
import { LeaveExpiryWarnings } from '../ledger/leave-expiry-warnings';
import { LeaveReconciliationService } from '../ledger/leave-reconciliation.service';
import { HOURLY, LEAVE_QUEUE, LeaveJob } from './leave-jobs';

/** Extra job handlers registered by later leave features (recounts, imports). */
export type LeaveJobHandler = (data: Record<string, unknown>) => Promise<unknown>;

@Injectable()
export class LeaveJobHandlers {
  readonly handlers = new Map<string, LeaveJobHandler>();
  /** Called once a job has failed its last attempt (LEV-08: the import is failed). */
  readonly exhausted = new Map<string, LeaveJobHandler>();

  register(name: string, handler: LeaveJobHandler, onExhausted?: LeaveJobHandler): void {
    this.handlers.set(name, handler);
    if (onExhausted !== undefined) {
      this.exhausted.set(name, onExhausted);
    }
  }
}

@Processor(LEAVE_QUEUE)
export class LeaveProcessor extends MonitoredWorkerHost {
  private readonly logger = new Logger(LeaveProcessor.name);

  constructor(
    private readonly tick: LeaveAccrualTick,
    private readonly warnings: LeaveExpiryWarnings,
    private readonly reconciliation: LeaveReconciliationService,
    private readonly extra: LeaveJobHandlers,
  ) {
    super();
  }

  async process(job: Job<Record<string, unknown>>): Promise<unknown> {
    const companyId = typeof job.data.companyId === 'string' ? job.data.companyId : undefined;
    return runWithContext(systemContext(job.name), async () => {
      const now = new Date();
      switch (job.name) {
        case LeaveJob.AccrualTick: {
          const ids = companyId === undefined ? await this.tick.dueCompanies(now) : [companyId];
          for (const id of ids) {
            await this.tick.runCompany(id, now);
          }
          return { companies: ids.length };
        }
        case LeaveJob.ExpiryWarn: {
          const ids = companyId === undefined ? await this.warnings.dueCompanies(now) : [companyId];
          let sent = 0;
          for (const id of ids) {
            sent += await this.warnings.runCompany(id, now);
          }
          return { sent };
        }
        case LeaveJob.Reconcile: {
          if (companyId !== undefined) {
            const runId = typeof job.data.runId === 'string' ? job.data.runId : undefined;
            await this.reconciliation.run(
              companyId,
              runId === undefined ? 'schedule' : 'manual',
              runId,
              now,
            );
            return { companies: 1 };
          }
          const ids = await this.reconciliation.dueCompanies(now);
          for (const id of ids) {
            await this.reconciliation.run(id, 'schedule', undefined, now);
          }
          return { companies: ids.length };
        }
        default: {
          const handler = this.extra.handlers.get(job.name);
          if (handler === undefined) {
            throw new UnrecoverableError(`Unknown job "${job.name}" on queue "${LEAVE_QUEUE}"`);
          }
          return handler(job.data);
        }
      }
    });
  }

  @OnWorkerEvent('failed')
  async onFailed(job: Job<Record<string, unknown>> | undefined, error: Error): Promise<void> {
    this.logger.warn(`Job ${job?.name ?? '?'} (${job?.id ?? '?'}) failed: ${error.message}`);
    const exhausted = job === undefined ? undefined : this.extra.exhausted.get(job.name);
    if (
      job !== undefined &&
      exhausted !== undefined &&
      job.attemptsMade >= (job.opts.attempts ?? 1)
    ) {
      await runWithContext(systemContext(job.name), () => exhausted(job.data)).catch(
        (failure: unknown) =>
          this.logger.warn(
            `After ${job.name} failed: ${failure instanceof Error ? failure.message : String(failure)}`,
          ),
      );
    }
  }
}

const RETRY_MS = 30_000;

/** Registers the hourly leave jobs. */
@Injectable()
export class LeaveJobScheduler implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(LeaveJobScheduler.name);
  private retry: NodeJS.Timeout | undefined;

  constructor(@InjectQueue(LEAVE_QUEUE) private readonly queue: Queue) {}

  async onApplicationBootstrap(): Promise<void> {
    await this.schedule();
  }

  onApplicationShutdown(): void {
    clearTimeout(this.retry);
  }

  async schedule(): Promise<void> {
    try {
      for (const name of [LeaveJob.AccrualTick, LeaveJob.ExpiryWarn, LeaveJob.Reconcile]) {
        await this.queue.upsertJobScheduler(name, HOURLY, { name, data: {} });
      }
    } catch (error) {
      this.logger.error(
        `Could not schedule the leave jobs, retrying in ${RETRY_MS / 1000} s: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      this.retry = setTimeout(() => void this.schedule(), RETRY_MS);
      this.retry.unref();
    }
  }
}
