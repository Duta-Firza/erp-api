import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { IamProcessor } from './jobs/iam.processor';
import { IAM_QUEUE } from './jobs/iam.queue';
import { IamJobScheduler } from './jobs/iam-job-scheduler';
import { SessionsService } from './sessions/sessions.service';

/** The IAM part of the worker: the `iam` queue, its processor and its schedules. */
@Module({
  imports: [BullModule.registerQueue({ name: IAM_QUEUE })],
  providers: [SessionsService, IamProcessor, IamJobScheduler],
})
export class IamWorkerModule {}
