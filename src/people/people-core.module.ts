import { Module } from '@nestjs/common';
import { IamCoreModule } from '../iam/iam-core.module';
import { OrgCoreModule } from '../org/org-core.module';
import { DirectoryReader } from './directory/directory-reader';
import { EmployeeReader } from './employees/employee-reader';
import { EmployeesService } from './employees/employees.service';
import { EmploymentChanges } from './employment-changes';
import { MyCompaniesService } from './my-companies/my-companies.service';
import { PeopleLookups } from './people-lookups';

/**
 * People services without HTTP (PPL-01): shared by the API (`PeopleModule`), the worker and the
 * CLI. Loading it registers employments with the identity and organization lookups.
 */
@Module({
  imports: [IamCoreModule, OrgCoreModule],
  providers: [
    EmployeeReader,
    EmployeesService,
    EmploymentChanges,
    PeopleLookups,
    MyCompaniesService,
    DirectoryReader,
  ],
  exports: [
    EmployeeReader,
    EmployeesService,
    EmploymentChanges,
    MyCompaniesService,
    DirectoryReader,
  ],
})
export class PeopleCoreModule {}
