import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { IamCoreModule } from '../iam/iam-core.module';
import { OrgCoreModule } from '../org/org-core.module';
import { DirectoryController, MyTeamController } from './directory/directory.controller';
import { EmployeesController, MyEmploymentController } from './employees/employees.controller';
import { EmployeeImportsController } from './imports/employee-imports.controller';
import { EmployeeImportsService } from './imports/employee-imports.service';
import { IMPORTS_QUEUE } from './imports/imports.queue';
import { MyCompaniesController } from './my-companies/my-companies.controller';
import { PeopleCoreModule } from './people-core.module';

/** People (PPL) for the API: employees, the own employment, "My companies", the directory and the team. */
@Module({
  imports: [
    PeopleCoreModule,
    IamCoreModule,
    OrgCoreModule,
    BullModule.registerQueue({ name: IMPORTS_QUEUE }),
  ],
  controllers: [
    EmployeesController,
    MyEmploymentController,
    MyCompaniesController,
    DirectoryController,
    MyTeamController,
    EmployeeImportsController,
  ],
  providers: [EmployeeImportsService],
  exports: [PeopleCoreModule],
})
export class PeopleModule {}
