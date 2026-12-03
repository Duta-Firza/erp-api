import { Injectable } from '@nestjs/common';
import { and, eq, gt, isNull, lt, ne, or, sql } from 'drizzle-orm';
import { currentUserId } from '../../common/context/request-context';
import { conflictProblem, fieldProblem, notFoundProblem } from '../../common/problem/problems';
import { DbContext, type Transaction } from '../../db/db-context';
import { uniqueViolationConstraint } from '../../db/errors';
import {
  type EmployeeRow,
  type EmploymentEndReason,
  type EmploymentType,
  employeePositions,
  employees,
  type WorkArrangement,
} from '../../db/schema';
import { AccessService } from '../../iam/access/access.service';
import { UsersService } from '../../iam/users/users.service';
import { CompanySettingsService } from '../../org/company-settings/company-settings.service';
import { DepartmentsService } from '../../org/departments/departments.service';
import { PositionsService } from '../../org/positions/positions.service';
import { WorkLocationsService } from '../../org/work-locations/work-locations.service';
import { AuditService } from '../../platform/audit/audit.service';
import { createdValues, diffChanges, hasChanges } from '../../platform/audit/audit-changes';
import { EmploymentChanges } from '../employment-changes';
import {
  canEditPersonData,
  contractEndDateProblem,
  endsImmediately,
  isPositionActive,
  type ManagerMap,
  managerProblem,
  reassignmentProblem,
} from '../employment-rules';
import { type EmployeeDetailView, EmployeeReader } from './employee-reader';

export interface NewEmployee {
  readonly email: string;
  readonly fullName: string;
  readonly phone?: string | null | undefined;
  readonly employeeNo: string;
  readonly employmentType: EmploymentType;
  readonly workArrangement: WorkArrangement;
  readonly departmentId?: string | null | undefined;
  readonly managerEmployeeId?: string | null | undefined;
  readonly workLocationId?: string | null | undefined;
  readonly joinDate: string;
  readonly contractEndDate?: string | null | undefined;
  readonly positions?:
    | readonly { positionId: string; isPrimary: boolean; startDate?: string | undefined }[]
    | undefined;
}

export interface EmployeePatch {
  readonly fullName?: string | undefined;
  readonly phone?: string | null | undefined;
  readonly employeeNo?: string | undefined;
  readonly employmentType?: EmploymentType | undefined;
  readonly workArrangement?: WorkArrangement | undefined;
  readonly departmentId?: string | null | undefined;
  readonly managerEmployeeId?: string | null | undefined;
  readonly workLocationId?: string | null | undefined;
  readonly joinDate?: string | undefined;
  readonly contractEndDate?: string | null | undefined;
}

export interface EmploymentEnd {
  readonly endDate: string;
  readonly endReason: EmploymentEndReason;
  readonly reassignReportsTo?: string | undefined;
}

/** What adding an email would do (PPL-01 follow-up): see {@link EmployeesService.lookupEmail}. */
export type EmailLookupStatus = 'new' | 'existing_account' | 'already_active';

/** An employee as the API returns it. */
export interface EmployeeView extends EmployeeDetailView {
  /** Whether the caller may change the person's name and phone here. */
  readonly personDataEditable: boolean;
}

/** Arbitrary constant: with the company's hash, the advisory lock that serializes manager changes. */
const MANAGER_LOCK_CLASS = 47_312_011;

/**
 * Employee records (PPL-01). Every method runs in the company's tenant context and joins the
 * request's tenant transaction, so a write and its audit entries commit together. Accounts are
 * created or linked through the users service; departments, positions and work locations are
 * checked through the organization services.
 */
@Injectable()
export class EmployeesService {
  constructor(
    private readonly db: DbContext,
    private readonly audit: AuditService,
    private readonly reader: EmployeeReader,
    private readonly users: UsersService,
    private readonly access: AccessService,
    private readonly settings: CompanySettingsService,
    private readonly departments: DepartmentsService,
    private readonly positions: PositionsService,
    private readonly locations: WorkLocationsService,
    private readonly changes: EmploymentChanges,
  ) {}

  /** The employee for the caller, or `404 NOT_FOUND`. */
  async get(companyId: string, id: string): Promise<EmployeeView> {
    const detail = await this.reader.detail(companyId, id);
    if (detail === undefined) {
      throw notFound();
    }
    return { ...detail, personDataEditable: await this.personDataEditable(detail) };
  }

  /** The signed-in user's own record in the company (read-only), or `404 NOT_FOUND`. */
  async own(companyId: string): Promise<EmployeeView> {
    const id = await this.reader.ownId(companyId);
    const detail = id === undefined ? undefined : await this.reader.detail(companyId, id);
    if (detail === undefined) {
      throw notFoundProblem('You have no employee record in this company.');
    }
    return { ...detail, personDataEditable: false };
  }

  /**
   * The email lookup of the employee form, before saving (PPL-01 follow-up): `new` (no account),
   * `existing_account` (an account will be linked) or `already_active` (an active employment exists
   * in this company). The name is returned only for an existing account. Nothing else about the
   * person, and never their other companies.
   */
  async lookupEmail(
    companyId: string,
    email: string,
  ): Promise<{ status: EmailLookupStatus; fullName?: string }> {
    return this.db.withTenant(companyId, async (tx) => {
      const user = await this.users.findByEmail(email);
      if (user === undefined) {
        return { status: 'new' };
      }
      const active = await this.activeIdOfUser(tx, companyId, user.id);
      return {
        status: active === undefined ? 'existing_account' : 'already_active',
        fullName: user.fullName,
      };
    });
  }

  /**
   * Adds an employee. An email without an account creates one (no password, the company's default
   * locale); an existing account is linked and its person data left as it is.
   */
  async create(
    companyId: string,
    input: NewEmployee,
    options: { auditMetadata?: Readonly<Record<string, unknown>> } = {},
  ): Promise<{ employee: EmployeeView; linkedExistingAccount: boolean }> {
    return this.db.withTenant(companyId, async (tx) => {
      requireValidContractEnd(input.employmentType, input.joinDate, input.contractEndDate ?? null);
      const existing = await this.users.findByEmail(input.email);
      if (existing !== undefined && (await this.activeIdOfUser(tx, companyId, existing.id))) {
        throw conflictProblem(
          'EMPLOYEE_ALREADY_ACTIVE',
          'This person already has an active employment in this company.',
        );
      }
      await this.requireFreeEmployeeNo(tx, companyId, input.employeeNo);
      if (input.departmentId != null) {
        await this.departments.requireActive(companyId, input.departmentId, 'departmentId');
      }
      if (input.workLocationId != null) {
        await this.locations.requireActive(companyId, input.workLocationId, 'workLocationId');
      }
      if (input.managerEmployeeId != null) {
        await this.lockManagers(tx, companyId);
        if ((await this.managerMap(tx, companyId)).has(input.managerEmployeeId) === false) {
          throw managerFieldProblem('invalid', 'managerEmployeeId');
        }
      }
      for (const [index, item] of (input.positions ?? []).entries()) {
        await this.positions.requireActive(
          companyId,
          item.positionId,
          `positions.${index}.positionId`,
        );
      }

      const user =
        existing ??
        (await this.users.create(
          {
            email: input.email,
            fullName: input.fullName,
            phone: input.phone ?? null,
            locale: await this.settings.defaultLocale(companyId),
            passwordHash: null,
          },
          {
            auditCompanyId: companyId,
            ...(options.auditMetadata === undefined
              ? {}
              : { auditMetadata: options.auditMetadata }),
          },
        ));
      const actor = currentUserId();
      const employee = await writeOrMapConflict(() =>
        tx
          .insert(employees)
          .values({
            companyId,
            userId: user.id,
            employeeNo: input.employeeNo,
            employmentType: input.employmentType,
            workArrangement: input.workArrangement,
            departmentId: input.departmentId ?? null,
            managerEmployeeId: input.managerEmployeeId ?? null,
            workLocationId: input.workLocationId ?? null,
            joinDate: input.joinDate,
            contractEndDate: input.contractEndDate ?? null,
            createdBy: actor,
            updatedBy: actor,
          })
          .returning(),
      );
      await this.audit.record({
        entityType: 'employee',
        entityId: employee.id,
        action: 'create',
        companyId,
        changes: createdValues({ userId: user.id, ...auditedFields(employee) }),
        metadata: { linkedExistingAccount: existing !== undefined, ...options.auditMetadata },
      });
      await this.changes.datesChanged(companyId, employee.id, employee.joinDate, null);
      for (const item of input.positions ?? []) {
        await this.insertPosition(
          tx,
          companyId,
          employee.id,
          {
            positionId: item.positionId,
            isPrimary: item.isPrimary,
            startDate: item.startDate ?? input.joinDate,
          },
          options.auditMetadata,
        );
      }
      return {
        employee: await this.get(companyId, employee.id),
        linkedExistingAccount: existing !== undefined,
      };
    });
  }

  /** Updates employment fields, and person data when the edit rule allows it. */
  async update(companyId: string, id: string, patch: EmployeePatch): Promise<EmployeeView> {
    return this.db.withTenant(companyId, async (tx) => {
      const changingManager =
        patch.managerEmployeeId !== undefined && patch.managerEmployeeId !== null;
      if (changingManager) {
        await this.lockManagers(tx, companyId);
      }
      const before = await this.lockActive(tx, companyId, id);
      await this.updatePersonData(companyId, before, patch);

      const fields = definedEmploymentFields(patch);
      const merged = { ...before, ...fields };
      if (
        fields.employmentType !== undefined ||
        fields.joinDate !== undefined ||
        fields.contractEndDate !== undefined
      ) {
        requireValidContractEnd(merged.employmentType, merged.joinDate, merged.contractEndDate);
      }
      if (merged.endDate !== null && merged.joinDate > merged.endDate) {
        throw fieldProblem(
          'JOIN_DATE_INVALID',
          'joinDate',
          'The join date cannot be after the end date.',
        );
      }
      if (fields.employeeNo !== undefined && fields.employeeNo !== before.employeeNo) {
        await this.requireFreeEmployeeNo(tx, companyId, fields.employeeNo, id);
      }
      if (fields.departmentId != null && fields.departmentId !== before.departmentId) {
        await this.departments.requireActive(companyId, fields.departmentId, 'departmentId');
      }
      if (fields.workLocationId != null && fields.workLocationId !== before.workLocationId) {
        await this.locations.requireActive(companyId, fields.workLocationId, 'workLocationId');
      }
      if (
        fields.managerEmployeeId != null &&
        fields.managerEmployeeId !== before.managerEmployeeId
      ) {
        const problem = managerProblem(
          id,
          fields.managerEmployeeId,
          await this.managerMap(tx, companyId),
        );
        if (problem !== null) {
          throw managerFieldProblem(problem, 'managerEmployeeId');
        }
      }
      const changes = diffChanges(auditedFields(before), fields);
      if (hasChanges(changes)) {
        await writeOrMapConflict(() =>
          tx
            .update(employees)
            .set({ ...fields, updatedAt: new Date(), updatedBy: currentUserId() })
            .where(and(eq(employees.companyId, companyId), eq(employees.id, id)))
            .returning(),
        );
        await this.audit.record({
          entityType: 'employee',
          entityId: id,
          action: 'update',
          companyId,
          changes,
        });
        if (fields.joinDate !== undefined && fields.joinDate !== before.joinDate) {
          const [from, to] = [before.joinDate, fields.joinDate].sort() as [string, string];
          await this.changes.datesChanged(companyId, id, from, to);
        }
        if (
          fields.managerEmployeeId !== undefined &&
          fields.managerEmployeeId !== before.managerEmployeeId
        ) {
          // APR-01: pending manager steps follow the new manager.
          await this.changes.reportingChanged(companyId, 'manager_changed');
        }
      }
      return this.get(companyId, id);
    });
  }

  /** Adds a position: at most one active primary, and each position held once at a time. */
  async addPosition(
    companyId: string,
    id: string,
    input: { positionId: string; isPrimary: boolean; startDate: string },
  ): Promise<EmployeeView> {
    return this.db.withTenant(companyId, async (tx) => {
      await this.lockActive(tx, companyId, id);
      await this.positions.requireActive(companyId, input.positionId, 'positionId');
      await this.insertPosition(tx, companyId, id, input);
      return this.get(companyId, id);
    });
  }

  /** Ends a held position on `endDate`, keeping it as history. */
  async endPosition(
    companyId: string,
    id: string,
    employeePositionId: string,
    endDate: string,
  ): Promise<EmployeeView> {
    return this.db.withTenant(companyId, async (tx) => {
      await this.lock(tx, companyId, id);
      const [held] = await tx
        .select()
        .from(employeePositions)
        .where(
          and(
            eq(employeePositions.companyId, companyId),
            eq(employeePositions.employeeId, id),
            eq(employeePositions.id, employeePositionId),
          ),
        )
        .for('update');
      if (held === undefined) {
        throw notFoundProblem('The employee does not hold this position record.');
      }
      if (held.endDate !== null) {
        throw conflictProblem(
          'EMPLOYEE_POSITION_ALREADY_ENDED',
          'This position already has an end date.',
        );
      }
      if (endDate < held.startDate) {
        throw fieldProblem(
          'POSITION_END_DATE_INVALID',
          'endDate',
          'A position cannot end before it starts.',
        );
      }
      await this.setPositionEnd(tx, companyId, held.id, endDate, { reason: 'ended_by_hr' });
      return this.get(companyId, id);
    });
  }

  /**
   * Ends the employment (PPL-01). Active direct reports need a new manager first
   * (`409 EMPLOYEE_HAS_REPORTS` without `reassignReportsTo`). An end date today or earlier, in the
   * company timezone, ends it at once; a later one is closed by the daily job.
   */
  async end(companyId: string, id: string, input: EmploymentEnd): Promise<EmployeeView> {
    return this.db.withTenant(companyId, async (tx) => {
      await this.lockManagers(tx, companyId);
      const before = await this.lockActive(tx, companyId, id);
      if (input.endDate < before.joinDate) {
        throw fieldProblem(
          'EMPLOYEE_END_DATE_INVALID',
          'endDate',
          'The employment cannot end before the join date.',
        );
      }
      const managers = await this.managerMap(tx, companyId);
      const reports = [...managers]
        .filter(([, manager]) => manager === id)
        .map(([report]) => report);
      if (reports.length > 0) {
        if (input.reassignReportsTo === undefined) {
          throw conflictProblem(
            'EMPLOYEE_HAS_REPORTS',
            'Choose a new manager for the active direct reports first.',
            { activeReports: reports.length },
          );
        }
        const problem = reassignmentProblem(id, reports, input.reassignReportsTo, managers);
        if (problem !== null) {
          throw managerFieldProblem(problem, 'reassignReportsTo');
        }
        for (const report of reports) {
          await this.setManager(tx, companyId, report, id, input.reassignReportsTo, 'manager_left');
        }
      }

      const today = await this.reader.today(companyId);
      const immediate = endsImmediately(input.endDate, today);
      const [after] = await tx
        .update(employees)
        .set({
          endDate: input.endDate,
          endReason: input.endReason,
          status: immediate ? 'ended' : 'active',
          updatedAt: new Date(),
          updatedBy: currentUserId(),
        })
        .where(and(eq(employees.companyId, companyId), eq(employees.id, id)))
        .returning();
      if (after === undefined) {
        throw notFound();
      }
      await this.audit.record({
        entityType: 'employee',
        entityId: id,
        action: 'end',
        companyId,
        changes: diffChanges(before, {
          endDate: after.endDate,
          endReason: after.endReason,
          status: after.status,
        }),
      });
      if (immediate) {
        await this.afterEnded(tx, companyId, after);
      }
      if (before.endDate !== input.endDate) {
        // Days after the new last day leave the employment (or, when it moved later, come back).
        const [from = input.endDate, to = null] =
          before.endDate === null ? [input.endDate] : [before.endDate, input.endDate].sort();
        await this.changes.datesChanged(companyId, id, from, to);
      }
      return this.get(companyId, id);
    });
  }

  /**
   * The daily job (`people.employments.close`): ends every active employment of the company whose
   * end date has passed in the company timezone, with their open positions. Returns the count.
   */
  async closeDue(companyId: string, now: Date = new Date()): Promise<number> {
    const today = await this.reader.today(companyId, now);
    return this.db.withTenant(companyId, async (tx) => {
      await this.lockManagers(tx, companyId);
      const due = await tx
        .select()
        .from(employees)
        .where(
          and(
            eq(employees.companyId, companyId),
            eq(employees.status, 'active'),
            lt(employees.endDate, today),
          ),
        )
        .for('update');
      for (const before of due) {
        const [after] = await tx
          .update(employees)
          .set({ status: 'ended', updatedAt: new Date(), updatedBy: currentUserId() })
          .where(and(eq(employees.companyId, companyId), eq(employees.id, before.id)))
          .returning();
        if (after === undefined) {
          continue;
        }
        await this.audit.record({
          entityType: 'employee',
          entityId: before.id,
          action: 'close',
          companyId,
          changes: diffChanges(before, { status: after.status }),
          metadata: { endDate: after.endDate, today },
        });
        await this.afterEnded(tx, companyId, after);
      }
      return due.length;
    });
  }

  /**
   * Housekeeping when an employment becomes ended: its open positions end on its end date, it is
   * no longer head of any department, and reports still assigned to it lose their manager.
   */
  private async afterEnded(tx: Transaction, companyId: string, employee: EmployeeRow) {
    const endDate = employee.endDate ?? (await this.reader.today(companyId));
    const open = await tx
      .select()
      .from(employeePositions)
      .where(
        and(
          eq(employeePositions.companyId, companyId),
          eq(employeePositions.employeeId, employee.id),
          or(isNull(employeePositions.endDate), gt(employeePositions.endDate, endDate)),
        ),
      )
      .for('update');
    for (const held of open) {
      // A position that would have started after the last day ends on its start date.
      const end = held.startDate.localeCompare(endDate) > 0 ? held.startDate : endDate;
      await this.setPositionEnd(
        tx,
        companyId,
        held.id,
        end,
        { reason: 'employment_ended' },
        held.endDate,
      );
    }
    await this.departments.clearHead(companyId, employee.id);
    // APR-01: the person's pending requests are cancelled, and steps they would approve move on.
    await this.changes.ended(companyId, employee.id);
    const reports = await tx
      .select({ id: employees.id })
      .from(employees)
      .where(
        and(
          eq(employees.companyId, companyId),
          eq(employees.managerEmployeeId, employee.id),
          eq(employees.status, 'active'),
        ),
      );
    for (const report of reports) {
      await this.setManager(
        tx,
        companyId,
        report.id,
        employee.id,
        null,
        'manager_employment_ended',
      );
    }
    await this.changes.reportingChanged(companyId, 'approver_left');
  }

  private async setManager(
    tx: Transaction,
    companyId: string,
    employeeId: string,
    from: string,
    to: string | null,
    reason: string,
  ) {
    await tx
      .update(employees)
      .set({ managerEmployeeId: to, updatedAt: new Date(), updatedBy: currentUserId() })
      .where(and(eq(employees.companyId, companyId), eq(employees.id, employeeId)));
    await this.audit.record({
      entityType: 'employee',
      entityId: employeeId,
      action: 'update',
      companyId,
      changes: { managerEmployeeId: { from, to } },
      metadata: { reason },
    });
    await this.changes.reportingChanged(companyId, 'manager_changed');
  }

  private async setPositionEnd(
    tx: Transaction,
    companyId: string,
    employeePositionId: string,
    endDate: string,
    metadata: Record<string, string>,
    previous: string | null = null,
  ) {
    const [row] = await tx
      .update(employeePositions)
      .set({ endDate, updatedAt: new Date(), updatedBy: currentUserId() })
      .where(
        and(
          eq(employeePositions.companyId, companyId),
          eq(employeePositions.id, employeePositionId),
        ),
      )
      .returning();
    await this.audit.record({
      entityType: 'employee_position',
      entityId: employeePositionId,
      action: 'end',
      companyId,
      changes: { endDate: { from: previous, to: endDate } },
      metadata: { ...metadata, employeeId: row?.employeeId ?? null },
    });
    await this.changes.reportingChanged(companyId, 'position_changed');
  }

  private async insertPosition(
    tx: Transaction,
    companyId: string,
    employeeId: string,
    input: { positionId: string; isPrimary: boolean; startDate: string },
    auditMetadata?: Readonly<Record<string, unknown>>,
  ) {
    const today = await this.reader.today(companyId);
    const held = await tx
      .select()
      .from(employeePositions)
      .where(
        and(
          eq(employeePositions.companyId, companyId),
          eq(employeePositions.employeeId, employeeId),
        ),
      )
      .for('update');
    const active = held.filter((row) => isPositionActive(row.endDate, today));
    if (active.some((row) => row.positionId === input.positionId)) {
      throw conflictProblem('POSITION_ALREADY_HELD', 'The employee already holds this position.');
    }
    if (input.isPrimary && active.some((row) => row.isPrimary)) {
      throw primaryExists();
    }
    let row: { id: string } | undefined;
    try {
      [row] = await tx
        .insert(employeePositions)
        .values({
          companyId,
          employeeId,
          positionId: input.positionId,
          isPrimary: input.isPrimary,
          startDate: input.startDate,
          createdBy: currentUserId(),
          updatedBy: currentUserId(),
        })
        .returning({ id: employeePositions.id });
    } catch (error) {
      if (uniqueViolationConstraint(error) === 'employee_positions_open_primary_key') {
        throw primaryExists();
      }
      throw error;
    }
    await this.audit.record({
      entityType: 'employee_position',
      entityId: row?.id ?? null,
      action: 'create',
      companyId,
      changes: createdValues({ employeeId, ...input }),
      ...(auditMetadata === undefined ? {} : { metadata: auditMetadata }),
    });
    await this.changes.reportingChanged(companyId, 'position_changed');
  }

  private async updatePersonData(companyId: string, before: EmployeeRow, patch: EmployeePatch) {
    if (patch.fullName === undefined && patch.phone === undefined) {
      return;
    }
    const user = await this.users.findById(before.userId);
    if (user === undefined) {
      throw new Error('employee without a user');
    }
    const changes =
      (patch.fullName !== undefined && patch.fullName !== user.fullName) ||
      (patch.phone !== undefined && patch.phone !== user.phone);
    if (!changes) {
      return;
    }
    const allowed = canEditPersonData({
      isGroupSuperAdmin: await this.callerIsSuperAdmin(),
      lastLoginAt: user.lastLoginAt,
      activeEmploymentCount: user.activeEmploymentCount,
      thisEmploymentActive: before.status === 'active',
    });
    if (!allowed) {
      throw conflictProblem(
        'PERSON_DATA_LOCKED',
        'This person manages their own name and phone now; only a Group Super Admin can change them.',
      );
    }
    await this.users.updatePersonData(
      before.userId,
      { fullName: patch.fullName, phone: patch.phone },
      { auditCompanyId: companyId },
    );
  }

  private async personDataEditable(detail: EmployeeDetailView): Promise<boolean> {
    return canEditPersonData({
      isGroupSuperAdmin: await this.callerIsSuperAdmin(),
      lastLoginAt: detail.person.lastLoginAt,
      activeEmploymentCount: detail.person.activeEmploymentCount,
      thisEmploymentActive: detail.employee.status === 'active',
    });
  }

  private async callerIsSuperAdmin(): Promise<boolean> {
    const userId = currentUserId();
    return userId !== null && (await this.access.isGroupSuperAdmin(userId));
  }

  /** Active employees of the company and their managers. */
  private async managerMap(tx: Transaction, companyId: string): Promise<ManagerMap> {
    const rows = await tx
      .select({ id: employees.id, managerId: employees.managerEmployeeId })
      .from(employees)
      .where(and(eq(employees.companyId, companyId), eq(employees.status, 'active')));
    return new Map(rows.map((row) => [row.id, row.managerId]));
  }

  private async lockManagers(tx: Transaction, companyId: string) {
    await tx.execute(
      sql`select pg_advisory_xact_lock(${MANAGER_LOCK_CLASS}, hashtext(${companyId}))`,
    );
  }

  private async lock(tx: Transaction, companyId: string, id: string): Promise<EmployeeRow> {
    const [row] = await tx
      .select()
      .from(employees)
      .where(and(eq(employees.companyId, companyId), eq(employees.id, id)))
      .for('update');
    if (row === undefined) {
      throw notFound();
    }
    return row;
  }

  /** The employee, locked; `409 EMPLOYEE_ENDED` when the employment has ended. */
  private async lockActive(tx: Transaction, companyId: string, id: string): Promise<EmployeeRow> {
    const row = await this.lock(tx, companyId, id);
    if (row.status !== 'active') {
      throw conflictProblem('EMPLOYEE_ENDED', 'This employment has ended; it is kept as history.');
    }
    return row;
  }

  private async activeIdOfUser(
    tx: Transaction,
    companyId: string,
    userId: string,
  ): Promise<string | undefined> {
    const [row] = await tx
      .select({ id: employees.id })
      .from(employees)
      .where(
        and(
          eq(employees.companyId, companyId),
          eq(employees.userId, userId),
          eq(employees.status, 'active'),
        ),
      );
    return row?.id;
  }

  private async requireFreeEmployeeNo(
    tx: Transaction,
    companyId: string,
    employeeNo: string,
    exceptId?: string,
  ) {
    const [taken] = await tx
      .select({ id: employees.id })
      .from(employees)
      .where(
        and(
          eq(employees.companyId, companyId),
          eq(employees.employeeNo, employeeNo),
          eq(employees.status, 'active'),
          exceptId === undefined ? undefined : ne(employees.id, exceptId),
        ),
      );
    if (taken !== undefined) {
      throw employeeNoTaken();
    }
  }
}

/** The employment fields of a patch that were sent. */
function definedEmploymentFields(patch: EmployeePatch) {
  const { fullName: _fullName, phone: _phone, ...employment } = patch;
  return Object.fromEntries(
    Object.entries(employment).filter(([, value]) => value !== undefined),
  ) as Partial<
    Pick<
      EmployeeRow,
      | 'employeeNo'
      | 'employmentType'
      | 'workArrangement'
      | 'departmentId'
      | 'managerEmployeeId'
      | 'workLocationId'
      | 'joinDate'
      | 'contractEndDate'
    >
  >;
}

function auditedFields(row: EmployeeRow) {
  return {
    employeeNo: row.employeeNo,
    employmentType: row.employmentType,
    workArrangement: row.workArrangement,
    departmentId: row.departmentId,
    managerEmployeeId: row.managerEmployeeId,
    workLocationId: row.workLocationId,
    joinDate: row.joinDate,
    contractEndDate: row.contractEndDate,
    status: row.status,
  };
}

function requireValidContractEnd(
  employmentType: EmploymentType,
  joinDate: string,
  contractEndDate: string | null,
) {
  const problem = contractEndDateProblem(employmentType, joinDate, contractEndDate);
  if (problem !== null) {
    throw fieldProblem('CONTRACT_END_DATE_INVALID', 'contractEndDate', problem);
  }
}

function managerFieldProblem(problem: 'invalid' | 'cycle', path: string) {
  return problem === 'invalid'
    ? fieldProblem(
        'MANAGER_INVALID',
        path,
        'The manager must be another active employee of this company.',
      )
    : fieldProblem(
        'MANAGER_CYCLE',
        path,
        'This manager reports to the employee, directly or indirectly.',
      );
}

async function writeOrMapConflict(write: () => Promise<EmployeeRow[]>): Promise<EmployeeRow> {
  try {
    const [row] = await write();
    if (row === undefined) {
      throw notFound();
    }
    return row;
  } catch (error) {
    const constraint = uniqueViolationConstraint(error);
    if (constraint === 'employees_company_employee_no_active_key') {
      throw employeeNoTaken();
    }
    if (constraint === 'employees_company_user_active_key') {
      throw conflictProblem(
        'EMPLOYEE_ALREADY_ACTIVE',
        'This person already has an active employment in this company.',
      );
    }
    throw error;
  }
}

function employeeNoTaken() {
  return fieldProblem(
    'EMPLOYEE_NO_TAKEN',
    'employeeNo',
    'An active employee of this company already has this number.',
  );
}

function primaryExists() {
  return conflictProblem(
    'PRIMARY_POSITION_EXISTS',
    'The employee already has an active primary position. End it first.',
  );
}

function notFound() {
  return notFoundProblem('The employee does not exist.');
}
