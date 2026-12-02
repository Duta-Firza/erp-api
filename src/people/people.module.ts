import { Module } from '@nestjs/common';
import { EmployeesController, MyEmploymentController } from './employees/employees.controller';
import { MyCompaniesController } from './my-companies/my-companies.controller';
import { PeopleCoreModule } from './people-core.module';

/** People (PPL) for the API: employee records, the own employment and "My companies". */
@Module({
  imports: [PeopleCoreModule],
  controllers: [EmployeesController, MyEmploymentController, MyCompaniesController],
  exports: [PeopleCoreModule],
})
export class PeopleModule {}
