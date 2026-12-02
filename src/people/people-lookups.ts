import { Injectable, type OnModuleInit } from '@nestjs/common';
import { EmploymentDirectory } from '../iam/access/employment-directory';
import { EmployeeLookup } from '../org/structure/employee-lookup';
import { EmployeeReader } from './employees/employee-reader';

/**
 * Registers the people module with the identity (membership through employment) and organization
 * (in-use checks, department heads) lookups when the module starts (PPL-01).
 */
@Injectable()
export class PeopleLookups implements OnModuleInit {
  constructor(
    private readonly reader: EmployeeReader,
    private readonly employments: EmploymentDirectory,
    private readonly employees: EmployeeLookup,
  ) {}

  onModuleInit(): void {
    this.employments.register({
      activeEmploymentCount: (userId, companyId) =>
        this.reader.activeEmploymentCount(userId, companyId),
      ownActiveEmploymentCompanyIds: () => this.reader.ownActiveEmploymentCompanyIds(),
      activeEmploymentSummary: async (userId, companyId) => {
        const active = (await this.reader.employmentsOfUser(companyId, userId)).find(
          (item) => item.employee.status === 'active',
        );
        return active === undefined
          ? null
          : {
              id: active.employee.id,
              employeeNo: active.employee.employeeNo,
              joinDate: active.employee.joinDate,
              endDate: active.employee.endDate,
              departmentName: active.department?.name ?? null,
              primaryPositionTitle: active.primaryPosition?.title ?? null,
            };
      },
    });
    this.employees.register({
      countActiveEmployees: (use, companyId, id) =>
        this.reader.countActiveEmployees(use, companyId, id),
      lockActiveEmployee: (companyId, employeeId) =>
        this.reader.lockActiveEmployee(companyId, employeeId),
      refs: (companyId, ids) => this.reader.refs(companyId, ids),
    });
  }
}
