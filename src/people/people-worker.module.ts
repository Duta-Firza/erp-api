import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { IamCoreModule } from '../iam/iam-core.module';
import { InvitationsCoreModule } from '../iam/invitations/invitations-core.module';
import { OrgCoreModule } from '../org/org-core.module';
import { EmployeeImportRunner } from './imports/employee-import-runner';
import { ImportsProcessor } from './imports/imports.processor';
import { IMPORTS_QUEUE } from './imports/imports.queue';
import { ImportsJobScheduler } from './imports/imports-job-scheduler';
import { PeopleProcessor } from './jobs/people.processor';
import { PEOPLE_QUEUE } from './jobs/people.queue';
import { PeopleJobScheduler } from './jobs/people-job-scheduler';
import { PeopleCoreModule } from './people-core.module';

/**
 * The people part of the worker: the `people` queue (closing employments) and the
 * `people-imports` queue (PPL-04 validation, commit and cleanup), their processors and schedules.
 */
@Module({
  imports: [
    PeopleCoreModule,
    IamCoreModule,
    OrgCoreModule,
    InvitationsCoreModule,
    BullModule.registerQueue({ name: PEOPLE_QUEUE }, { name: IMPORTS_QUEUE }),
  ],
  providers: [
    PeopleProcessor,
    PeopleJobScheduler,
    EmployeeImportRunner,
    ImportsProcessor,
    ImportsJobScheduler,
  ],
  exports: [EmployeeImportRunner],
})
export class PeopleWorkerModule {}
