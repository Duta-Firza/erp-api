import type { EmployeeSummaryView } from './employee-reader';
import type { EmployeeView } from './employees.service';

export function toEmployeeSummary(view: EmployeeSummaryView) {
  const { employee } = view;
  return {
    id: employee.id,
    employeeNo: employee.employeeNo,
    status: employee.status,
    employmentType: employee.employmentType,
    workArrangement: employee.workArrangement,
    person: view.person,
    department: view.department,
    primaryPosition: view.primaryPosition,
    joinDate: employee.joinDate,
    endDate: employee.endDate,
  };
}

export function toEmployee(view: EmployeeView) {
  const { employee, person } = view;
  return {
    id: employee.id,
    employeeNo: employee.employeeNo,
    status: employee.status,
    employmentType: employee.employmentType,
    workArrangement: employee.workArrangement,
    person: {
      id: person.id,
      email: person.email,
      fullName: person.fullName,
      phone: person.phone,
      accountStatus: person.accountStatus,
    },
    personDataEditable: view.personDataEditable,
    departmentId: employee.departmentId,
    department: view.department,
    managerEmployeeId: employee.managerEmployeeId,
    manager: view.manager,
    workLocationId: employee.workLocationId,
    workLocation: view.workLocation,
    joinDate: employee.joinDate,
    contractEndDate: employee.contractEndDate,
    endDate: employee.endDate,
    endReason: employee.endReason,
    positions: view.positions.map((held) => ({
      id: held.row.id,
      positionId: held.row.positionId,
      position: held.position,
      isPrimary: held.row.isPrimary,
      startDate: held.row.startDate,
      endDate: held.row.endDate,
      active: held.active,
    })),
    createdAt: employee.createdAt.toISOString(),
    createdBy: employee.createdBy,
    updatedAt: employee.updatedAt.toISOString(),
    updatedBy: employee.updatedBy,
  };
}
