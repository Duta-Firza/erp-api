import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  date,
  foreignKey,
  index,
  type PgTableExtraConfigValue,
  pgTable,
  text,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { timestamptz } from './columns';
import { users } from './iam';
import { companies, departments, positions, workLocations } from './org';

export const EMPLOYMENT_TYPES = [
  'permanent',
  'contract',
  'probation',
  'intern',
  'freelance',
] as const;
export type EmploymentType = (typeof EMPLOYMENT_TYPES)[number];

/** Employment types that may carry a contract end date. */
export const CONTRACT_END_TYPES: readonly EmploymentType[] = ['contract', 'probation', 'intern'];

export const WORK_ARRANGEMENTS = ['office', 'remote', 'hybrid', 'field'] as const;
export type WorkArrangement = (typeof WORK_ARRANGEMENTS)[number];

export const EMPLOYMENT_END_REASONS = [
  'resigned',
  'terminated',
  'contract_ended',
  'retired',
  'other',
] as const;
export type EmploymentEndReason = (typeof EMPLOYMENT_END_REASONS)[number];

export const EMPLOYMENT_STATUSES = ['active', 'ended'] as const;
export type EmploymentStatus = (typeof EMPLOYMENT_STATUSES)[number];

/**
 * Employments (PPL-01): a user's employee record in one company. A tenant table: forced RLS with
 * the tenant policy and the read-only self policy (ADR 0009), so a user can list their own
 * employments across companies. One active employment per user and company; ended ones stay as
 * history. References inside the company are composite `(company_id, id)` keys.
 */
export const employees = pgTable(
  'employees',
  {
    id: uuid().primaryKey().default(sql`uuidv7()`),
    companyId: uuid()
      .notNull()
      .references(() => companies.id),
    userId: uuid()
      .notNull()
      .references(() => users.id),
    /** Entered by HR. Unique per company among active employments. */
    employeeNo: text().notNull(),
    employmentType: text().$type<EmploymentType>().notNull(),
    workArrangement: text().$type<WorkArrangement>().notNull(),
    departmentId: uuid(),
    managerEmployeeId: uuid(),
    /** The default location for attendance. */
    workLocationId: uuid(),
    joinDate: date({ mode: 'string' }).notNull(),
    contractEndDate: date({ mode: 'string' }),
    /** The last working day, set when the employment ends (now or in the future). */
    endDate: date({ mode: 'string' }),
    endReason: text().$type<EmploymentEndReason>(),
    status: text().$type<EmploymentStatus>().notNull().default('active'),
    createdAt: timestamptz().notNull().defaultNow(),
    createdBy: uuid().references(() => users.id),
    updatedAt: timestamptz().notNull().defaultNow(),
    updatedBy: uuid().references(() => users.id),
  },
  (t): PgTableExtraConfigValue[] => [
    unique('employees_company_id_id_key').on(t.companyId, t.id),
    uniqueIndex('employees_company_user_active_key')
      .on(t.companyId, t.userId)
      .where(sql`${t.status} = 'active'`),
    uniqueIndex('employees_company_employee_no_active_key')
      .on(t.companyId, t.employeeNo)
      .where(sql`${t.status} = 'active'`),
    index('employees_user_id_idx').on(t.userId),
    index('employees_company_status_idx').on(t.companyId, t.status),
    index('employees_company_department_idx').on(t.companyId, t.departmentId),
    index('employees_company_manager_idx').on(t.companyId, t.managerEmployeeId),
    index('employees_company_work_location_idx').on(t.companyId, t.workLocationId),
    foreignKey({
      name: 'employees_department_fk',
      columns: [t.companyId, t.departmentId],
      foreignColumns: [departments.companyId, departments.id],
    }),
    foreignKey({
      name: 'employees_manager_fk',
      columns: [t.companyId, t.managerEmployeeId],
      foreignColumns: [t.companyId, t.id],
    }),
    foreignKey({
      name: 'employees_work_location_fk',
      columns: [t.companyId, t.workLocationId],
      foreignColumns: [workLocations.companyId, workLocations.id],
    }),
    check('employees_employee_no_length', sql`char_length(${t.employeeNo}) between 1 and 30`),
    check(
      'employees_employment_type',
      sql`${t.employmentType} in ('permanent', 'contract', 'probation', 'intern', 'freelance')`,
    ),
    check(
      'employees_work_arrangement',
      sql`${t.workArrangement} in ('office', 'remote', 'hybrid', 'field')`,
    ),
    check(
      'employees_end_reason',
      sql`${t.endReason} in ('resigned', 'terminated', 'contract_ended', 'retired', 'other')`,
    ),
    check('employees_status', sql`${t.status} in ('active', 'ended')`),
    check('employees_not_own_manager', sql`${t.managerEmployeeId} <> ${t.id}`),
    check(
      'employees_contract_end_date',
      sql`${t.contractEndDate} is null or (${t.employmentType} in ('contract', 'probation', 'intern') and ${t.contractEndDate} >= ${t.joinDate})`,
    ),
    check('employees_end_date', sql`${t.endDate} is null or ${t.endDate} >= ${t.joinDate}`),
    check('employees_end_consistency', sql`(${t.endDate} is null) = (${t.endReason} is null)`),
    check('employees_ended_has_end_date', sql`${t.status} <> 'ended' or ${t.endDate} is not null`),
  ],
);

export type EmployeeRow = typeof employees.$inferSelect;

/**
 * Positions an employee holds (PPL-01): at most one active primary plus any number of concurrent
 * ones. A position is active while its end date is null or in the future. Ending one keeps it as
 * history. A tenant table: forced RLS with the tenant policy.
 */
export const employeePositions = pgTable(
  'employee_positions',
  {
    id: uuid().primaryKey().default(sql`uuidv7()`),
    companyId: uuid()
      .notNull()
      .references(() => companies.id),
    employeeId: uuid().notNull(),
    positionId: uuid().notNull(),
    isPrimary: boolean().notNull().default(false),
    startDate: date({ mode: 'string' }).notNull(),
    endDate: date({ mode: 'string' }),
    createdAt: timestamptz().notNull().defaultNow(),
    createdBy: uuid().references(() => users.id),
    updatedAt: timestamptz().notNull().defaultNow(),
    updatedBy: uuid().references(() => users.id),
  },
  (t) => [
    unique('employee_positions_company_id_id_key').on(t.companyId, t.id),
    foreignKey({
      name: 'employee_positions_employee_fk',
      columns: [t.companyId, t.employeeId],
      foreignColumns: [employees.companyId, employees.id],
    }),
    foreignKey({
      name: 'employee_positions_position_fk',
      columns: [t.companyId, t.positionId],
      foreignColumns: [positions.companyId, positions.id],
    }),
    uniqueIndex('employee_positions_open_primary_key')
      .on(t.employeeId)
      .where(sql`${t.isPrimary} and ${t.endDate} is null`),
    index('employee_positions_company_employee_idx').on(t.companyId, t.employeeId),
    index('employee_positions_company_position_idx').on(t.companyId, t.positionId),
    check('employee_positions_dates', sql`${t.endDate} is null or ${t.endDate} >= ${t.startDate}`),
  ],
);

export type EmployeePositionRow = typeof employeePositions.$inferSelect;
