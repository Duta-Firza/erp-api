import { Global, Module } from '@nestjs/common';
import { DiscoveryModule } from '@nestjs/core';
import { EmailWorkerModule } from '../platform/email/email-worker.module';
import { JobMonitor } from './job-monitor';
import { MonitoringCoreModule } from './monitoring-core.module';
import { QueueInspector } from './queue-inspector';
import { WorkerHeartbeatService } from './worker-heartbeat.service';

/**
 * OPS-04 monitoring in the worker: the heartbeat and the job monitor. Global, so every processor
 * ({@link MonitoredWorkerHost}) can receive the {@link JobMonitor} whatever module it lives in.
 */
@Global()
@Module({
  imports: [DiscoveryModule, MonitoringCoreModule, EmailWorkerModule],
  providers: [JobMonitor, WorkerHeartbeatService, QueueInspector],
  exports: [JobMonitor],
})
export class MonitoringWorkerModule {}
