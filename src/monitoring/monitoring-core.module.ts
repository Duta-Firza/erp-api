import { Module } from '@nestjs/common';
import { JobRuns } from './job-runs';
import { WorkerHeartbeats } from './worker-heartbeats';

/** The Redis records of OPS-04 monitoring, shared by the API (readers) and the worker (writers). */
@Module({
  providers: [JobRuns, WorkerHeartbeats],
  exports: [JobRuns, WorkerHeartbeats],
})
export class MonitoringCoreModule {}
