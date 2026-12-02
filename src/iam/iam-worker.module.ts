import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { IamCoreModule } from './iam-core.module';
import { IamProcessor } from './jobs/iam.processor';
import { IAM_QUEUE } from './jobs/iam.queue';
import { IamJobScheduler } from './jobs/iam-job-scheduler';

/** The IAM part of the worker: the `iam` queue, its processor and its schedules. */
@Module({
  imports: [IamCoreModule, BullModule.registerQueue({ name: IAM_QUEUE })],
  providers: [IamProcessor, IamJobScheduler],
})
export class IamWorkerModule {}
