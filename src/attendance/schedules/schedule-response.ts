import type { EmployeeScheduleView } from './employee-schedules.service';
import type { WorkScheduleView } from './work-schedules.service';

export function toWorkSchedule(view: WorkScheduleView) {
  const { row } = view;
  return {
    id: row.id,
    code: row.code,
    name: row.name,
    type: row.type,
    days: view.week,
    breakMinutes: row.breakMinutes,
    lateGraceMinutes: row.lateGraceMinutes,
    earlyOutGraceMinutes: row.earlyOutGraceMinutes,
    isDefault: row.isDefault,
    assignedEmployeeCount: view.assignedEmployeeCount,
    archivedAt: row.archivedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function toEmployeeSchedule(view: EmployeeScheduleView) {
  return {
    id: view.row.id,
    employee: view.employee,
    schedule: view.schedule,
    effectiveFrom: view.row.effectiveFrom,
    effectiveTo: view.row.effectiveTo,
    createdAt: view.row.createdAt.toISOString(),
  };
}
