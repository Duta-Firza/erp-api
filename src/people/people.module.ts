import { Module } from '@nestjs/common';
import { EmployeesController, MyEmploymentController } from './employees/employees.controller';
import { PeopleCoreModule } from './people-core.module';

/** People (PPL) for the API: employee records and the own employment. */
@Module({
  imports: [PeopleCoreModule],
  controllers: [EmployeesController, MyEmploymentController],
  exports: [PeopleCoreModule],
})
export class PeopleModule {}
