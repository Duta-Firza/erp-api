import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { OrgCoreModule } from '../org/org-core.module';
import { PeopleProcessor } from './jobs/people.processor';
import { PEOPLE_QUEUE } from './jobs/people.queue';
import { PeopleJobScheduler } from './jobs/people-job-scheduler';
import { PeopleCoreModule } from './people-core.module';

/** The people part of the worker: the `people` queue, its processor and its schedules. */
@Module({
  imports: [PeopleCoreModule, OrgCoreModule, BullModule.registerQueue({ name: PEOPLE_QUEUE })],
  providers: [PeopleProcessor, PeopleJobScheduler],
})
export class PeopleWorkerModule {}
