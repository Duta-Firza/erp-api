import { OnWorkerEvent, WorkerHost } from '@nestjs/bullmq';
import { Inject, Optional } from '@nestjs/common';
import type { Job } from 'bullmq';
import { JobMonitor } from './job-monitor';

/**
 * The base class of every BullMQ processor (OPS-04). It hands the worker's `active`, `completed`,
 * `failed` and `error` events to the {@link JobMonitor}, which records scheduled runs, sends their
 * Sentry check-ins and reports jobs that fail for good. The monitor is
 * injected as an optional property, so subclasses keep their constructors, and a processor built
 * with `new` in a test simply has no monitor. The handler names are distinct from the `onFailed`
 * handlers the processors declare themselves.
 */
export abstract class MonitoredWorkerHost extends WorkerHost {
  @Optional()
  @Inject(JobMonitor)
  private readonly jobMonitor: JobMonitor | undefined;

  @OnWorkerEvent('active')
  onMonitoredActive(job: Job): void {
    this.jobMonitor?.active(job);
  }

  @OnWorkerEvent('completed')
  onMonitoredCompleted(job: Job): void {
    this.jobMonitor?.completed(job);
  }

  @OnWorkerEvent('failed')
  onMonitoredFailed(job: Job | undefined, error: Error): void {
    this.jobMonitor?.failed(job, error);
  }

  @OnWorkerEvent('error')
  onMonitoredError(error: Error): void {
    this.jobMonitor?.workerError(this.worker.name, error);
  }
}
