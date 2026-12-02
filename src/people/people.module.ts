import { Module } from '@nestjs/common';
import { DirectoryController, MyTeamController } from './directory/directory.controller';
import { EmployeesController, MyEmploymentController } from './employees/employees.controller';
import { MyCompaniesController } from './my-companies/my-companies.controller';
import { PeopleCoreModule } from './people-core.module';

/** People (PPL) for the API: employees, the own employment, "My companies", the directory and the team. */
@Module({
  imports: [PeopleCoreModule],
  controllers: [
    EmployeesController,
    MyEmploymentController,
    MyCompaniesController,
    DirectoryController,
    MyTeamController,
  ],
  exports: [PeopleCoreModule],
})
export class PeopleModule {}
