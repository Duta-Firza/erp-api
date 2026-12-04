import { Inject, Injectable } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import { APPROVAL_ENGINE, type ApprovalEngine } from '../../approvals/engine/contract';
import { currentUserId } from '../../common/context/request-context';
import { ProblemException } from '../../common/problem/problem.exception';
import { conflictProblem, fieldProblem, notFoundProblem } from '../../common/problem/problems';
import { DbContext } from '../../db/db-context';
import { uniqueViolationConstraint } from '../../db/errors';
import {
  type AttendanceCorrectionRow,
  attendanceCorrections,
  attendanceEvents,
  attendanceEventVoids,
  type CorrectionDaySummary,
  type EmployeeRow,
  type StoredCorrectionChange,
} from '../../db/schema';
import { EmployeeReader } from '../../people/employees/employee-reader';
import { AuditService } from '../../platform/audit/audit.service';
import { createdValues } from '../../platform/audit/audit-changes';
import { NotificationService } from '../../platform/notifications/notification.service';
import { FilesService } from '../../platform/storage/files.service';
import { requestHash } from '../clock/clock-rules';
import { AttendanceDaysService } from '../days/attendance-days.service';
import { AttendanceJobs } from '../jobs/attendance-jobs';
import { type CorrectionEvaluation, CorrectionEvaluator } from './correction-evaluator';
import type { CorrectionRuleError } from './correction-rules';

/** A correction as the employee sends it (ATT-12). */
export interface CorrectionInput {
  readonly date: string;
  readonly changes: readonly StoredCorrectionChange[];
}

export interface SubmitCorrectionInput extends CorrectionInput {
  readonly reason: string;
  readonly attachmentFileId?: string | null | undefined;
}

const RULE_DETAILS: Readonly<Record<CorrectionRuleError['code'], string>> = {
  CORRECTION_DATE_OUT_OF_WINDOW: 'This date can no longer be corrected.',
  CORRECTION_PENDING_EXISTS: 'A correction of this day is already waiting for approval.',
  CORRECTION_LIMIT_REACHED: 'You reached the number of corrections allowed this month.',
  CORRECTION_NO_CHANGES: 'The correction changes nothing.',
  CORRECTION_EVENT_INVALID: 'The correction names an event that is not an active event of the day.',
  CORRECTION_SEQUENCE_INVALID: 'The corrected day breaks the clock-in and clock-out order.',
};

const SEQUENCE_MESSAGES: Readonly<Record<string, string>> = {
  alternation: 'Clock-ins and clock-outs must alternate, from a clock-in to a clock-out.',
  shift_too_long: 'A clock-in and its clock-out are further apart than the longest shift.',
  in_future: 'A time is in the future.',
  overlaps_adjacent_day: 'A time overlaps the previous or the next attendance day.',
  daily_limit: 'A day holds at most 20 clock events.',
};

const STATUS: Readonly<Record<CorrectionRuleError['code'], number>> = {
  CORRECTION_DATE_OUT_OF_WINDOW: 422,
  CORRECTION_PENDING_EXISTS: 409,
  CORRECTION_LIMIT_REACHED: 422,
  CORRECTION_NO_CHANGES: 422,
  CORRECTION_EVENT_INVALID: 422,
  CORRECTION_SEQUENCE_INVALID: 422,
};

/**
 * The problem of an evaluation's first broken rule, or `undefined` when none is broken. Every
 * sequence problem becomes one `errors[]` entry of `CORRECTION_SEQUENCE_INVALID`.
 */
export function ruleProblem(errors: readonly CorrectionRuleError[]): ProblemException | undefined {
  const first = errors[0];
  if (first === undefined) {
    return undefined;
  }
  if (first.code === 'CORRECTION_SEQUENCE_INVALID') {
    const problems = errors.flatMap((error) =>
      error.code === 'CORRECTION_SEQUENCE_INVALID' ? [error.problem] : [],
    );
    return new ProblemException({
      status: 422,
      code: first.code,
      detail: RULE_DETAILS[first.code],
      errors: problems.map((problem) => ({
        path: 'changes',
        code: problem,
        message: SEQUENCE_MESSAGES[problem] ?? problem,
      })),
      extensions: { problems },
    });
  }
  const { code, ...members } = first;
  return new ProblemException({
    status: STATUS[code],
    code,
    detail: RULE_DETAILS[code],
    extensions: members,
  });
}

/** Changes in a stable shape (`nextDay` always present), for the hash and the row. */
export function normalizeChanges(
  changes: readonly StoredCorrectionChange[],
): StoredCorrectionChange[] {
  return changes.map((change) =>
    change.action === 'add'
      ? { action: 'add', kind: change.kind, time: change.time, nextDay: change.nextDay }
      : { action: 'void', eventId: change.eventId },
  );
}

function notAnEmployee(): ProblemException {
  return new ProblemException({
    status: 403,
    code: 'NOT_AN_EMPLOYEE',
    detail: 'You have no active employment in this company.',
  });
}

/**
 * Attendance corrections (ATT-12): the previews, the submission through the approval engine, the
 * withdrawal, HR corrections applied at once, and the application itself (shared with the approval
 * handler). Corrections never edit a clock event: a wrong one is voided (`attendance_event_voids`)
 * and a right one added (`source = correction`). Runs in the request's tenant transaction;
 * submissions and applications hold the employee lock.
 */
@Injectable()
export class AttendanceCorrectionsService {
  constructor(
    private readonly db: DbContext,
    private readonly evaluator: CorrectionEvaluator,
    private readonly employees: EmployeeReader,
    private readonly days: AttendanceDaysService,
    private readonly jobs: AttendanceJobs,
    private readonly audit: AuditService,
    private readonly files: FilesService,
    private readonly notifications: NotificationService,
    @Inject(APPROVAL_ENGINE) private readonly engine: ApprovalEngine,
  ) {}

  /** The signed-in user's active employee row here, or `403 NOT_AN_EMPLOYEE`. */
  async ownActiveEmployee(companyId: string, lock = false): Promise<EmployeeRow> {
    const userId = currentUserId();
    const id = userId === null ? undefined : await this.employees.activeIdOfUser(companyId, userId);
    if (id === undefined) {
      throw notAnEmployee();
    }
    const [employee] = lock
      ? await this.employees.lockForUpdate(companyId, [id])
      : await this.employees.rowsByIds(companyId, [id]);
    if (employee === undefined || employee.status !== 'active') {
      throw notAnEmployee();
    }
    return employee;
  }

  async preview(
    companyId: string,
    input: CorrectionInput,
    now: Date = new Date(),
  ): Promise<CorrectionEvaluation> {
    const employee = await this.ownActiveEmployee(companyId);
    return this.evaluator.evaluate(
      companyId,
      employee,
      input.date,
      normalizeChanges(input.changes),
      {
        mode: 'self',
        now,
      },
    );
  }

  /**
   * The preview of an HR correction of an employee's day: HR's rules, exactly as
   * {@link applyAsHr} checks them (any date of the employment up to today, no window, no monthly
   * limit, allowed while a self correction is pending, and the resulting day). `404` outside the
   * company. Reads only.
   */
  async previewAsHr(
    companyId: string,
    employeeId: string,
    date: string,
    changes: readonly StoredCorrectionChange[],
    now: Date = new Date(),
  ): Promise<CorrectionEvaluation> {
    const [employee] = await this.employees.rowsByIds(companyId, [employeeId]);
    if (employee === undefined) {
      throw notFoundProblem('No such employee in this company.');
    }
    return this.evaluator.evaluate(companyId, employee, date, normalizeChanges(changes), {
      mode: 'hr',
      now,
    });
  }

  /**
   * Submits under the employee lock: every rule, the pending correction, then
   * `ApprovalEngine.submit`. When every step is skipped the correction comes back approved and
   * applied. A replay answers the original (`replayed`).
   */
  async submit(
    companyId: string,
    idempotencyKey: string,
    input: SubmitCorrectionInput,
    now: Date = new Date(),
  ): Promise<{ correction: AttendanceCorrectionRow; replayed: boolean }> {
    const employee = await this.ownActiveEmployee(companyId, true);
    const changes = normalizeChanges(input.changes);
    const attachmentFileId = input.attachmentFileId ?? null;
    const hash = requestHash({
      date: input.date,
      changes,
      reason: input.reason,
      attachmentFileId,
    });
    const previous = await this.byKey(companyId, employee.id, idempotencyKey);
    if (previous !== undefined) {
      return { correction: this.replayOf(previous, hash), replayed: true };
    }
    const evaluation = await this.evaluator.evaluate(companyId, employee, input.date, changes, {
      mode: 'self',
      now,
    });
    const problem = ruleProblem(evaluation.errors);
    if (problem !== undefined) {
      throw problem;
    }
    if (attachmentFileId !== null) {
      await this.requireAttachment(companyId, attachmentFileId, employee.userId);
    }
    const actor = currentUserId();
    const tx = this.db.requireTransaction();
    let correction: AttendanceCorrectionRow | undefined;
    try {
      [correction] = await tx
        .insert(attendanceCorrections)
        .values({
          companyId,
          employeeId: employee.id,
          localDate: input.date,
          timezone: evaluation.timezone,
          changes,
          reason: input.reason,
          attachmentFileId,
          status: 'pending',
          origin: 'self',
          daySummary: { before: evaluation.before, after: evaluation.after },
          idempotencyKey,
          requestHash: hash,
          createdBy: actor,
          updatedBy: actor,
        })
        .returning();
    } catch (error) {
      if (uniqueViolationConstraint(error) === 'attendance_corrections_pending_key') {
        throw conflictProblem(
          'CORRECTION_PENDING_EXISTS',
          RULE_DETAILS.CORRECTION_PENDING_EXISTS,
          {},
        );
      }
      throw error;
    }
    if (correction === undefined) {
      throw new Error('insert into attendance_corrections returned nothing');
    }
    await this.audit.record({
      entityType: 'attendance_correction',
      entityId: correction.id,
      action: 'create',
      changes: createdValues({
        employeeId: employee.id,
        localDate: input.date,
        origin: 'self',
        attachmentFileId,
      }),
      metadata: { changes, reason: input.reason },
    });
    const summary = await this.engine.submit({
      requestType: 'attendance_correction',
      requestId: correction.id,
      requesterEmployeeId: employee.id,
    });
    await tx
      .update(attendanceCorrections)
      .set({ approvalInstanceId: summary.id })
      .where(
        and(
          eq(attendanceCorrections.companyId, companyId),
          eq(attendanceCorrections.id, correction.id),
        ),
      );
    return { correction: await this.requireRow(companyId, correction.id), replayed: false };
  }

  /**
   * Applies a correction for an employee at once (HR, `attendance.event.manage`): `origin = hr`,
   * approved, no approval instance, the HR note as its reason. The day is recomputed in the same
   * transaction, and the employee is told (`attendance.correction.applied`).
   */
  async applyAsHr(
    companyId: string,
    employeeId: string,
    date: string,
    idempotencyKey: string,
    input: { readonly changes: readonly StoredCorrectionChange[]; readonly hrNote: string },
    now: Date = new Date(),
  ): Promise<{ correction: AttendanceCorrectionRow; replayed: boolean }> {
    const [employee] = await this.employees.lockForUpdate(companyId, [employeeId]);
    if (employee === undefined) {
      throw notFoundProblem('No such employee in this company.');
    }
    const changes = normalizeChanges(input.changes);
    const hash = requestHash({ employeeId, date, changes, hrNote: input.hrNote });
    const previous = await this.byKey(companyId, employee.id, idempotencyKey);
    if (previous !== undefined) {
      return { correction: this.replayOf(previous, hash), replayed: true };
    }
    const evaluation = await this.evaluator.evaluate(companyId, employee, date, changes, {
      mode: 'hr',
      now,
    });
    const problem = ruleProblem(evaluation.errors);
    if (problem !== undefined) {
      throw problem;
    }
    const actor = currentUserId();
    const [correction] = await this.db
      .requireTransaction()
      .insert(attendanceCorrections)
      .values({
        companyId,
        employeeId: employee.id,
        localDate: date,
        timezone: evaluation.timezone,
        changes,
        reason: input.hrNote,
        status: 'approved',
        origin: 'hr',
        daySummary: { before: evaluation.before, after: evaluation.after },
        decidedAt: now,
        decidedBy: actor,
        decisionNote: input.hrNote,
        idempotencyKey,
        requestHash: hash,
        createdBy: actor,
        updatedBy: actor,
      })
      .returning();
    if (correction === undefined) {
      throw new Error('insert into attendance_corrections returned nothing');
    }
    await this.writeRecords(companyId, correction, evaluation, { createdBy: actor, now });
    await this.audit.record({
      entityType: 'attendance_correction',
      entityId: correction.id,
      action: 'apply',
      changes: createdValues({
        employeeId: employee.id,
        localDate: date,
        origin: 'hr',
      }),
      metadata: { changes, hrNote: input.hrNote },
    });
    await this.days.compute(companyId, employee.id, date, { now });
    if (employee.userId !== actor) {
      await this.notifications.notify({
        userId: employee.userId,
        companyId,
        type: 'attendance.correction.applied',
        payload: { correctionId: correction.id, date },
      });
    }
    return { correction: await this.requireRow(companyId, correction.id), replayed: false };
  }

  /**
   * Writes an evaluated correction: one void per voided event and one `source = correction` event
   * per addition (no location, the `correction` flag, the idempotency key
   * `correction:{id}:{n}`), then marks it applied with the real day before and after. Audited
   * without coordinates. The caller holds the employee lock and has checked the evaluation.
   */
  async writeRecords(
    companyId: string,
    correction: AttendanceCorrectionRow,
    evaluation: CorrectionEvaluation,
    options: { createdBy: string | null; now: Date },
  ): Promise<void> {
    const tx = this.db.requireTransaction();
    const voided = evaluation.result.before.filter((event) => event.change === 'void');
    for (const event of voided) {
      const [row] = await tx
        .insert(attendanceEventVoids)
        .values({
          companyId,
          employeeId: correction.employeeId,
          eventId: event.id,
          correctionId: correction.id,
          reason: correction.reason,
          createdBy: options.createdBy,
        })
        .returning({ id: attendanceEventVoids.id });
      await this.audit.record({
        entityType: 'attendance_event_void',
        entityId: row?.id ?? event.id,
        action: 'create',
        metadata: {
          eventId: event.id,
          kind: event.kind,
          correctionId: correction.id,
          employeeId: correction.employeeId,
        },
      });
    }
    const added = new Map<number, string>();
    for (const event of evaluation.result.after) {
      if (event.change !== 'add' || event.addition === undefined) {
        continue;
      }
      const [row] = await tx
        .insert(attendanceEvents)
        .values({
          companyId,
          employeeId: correction.employeeId,
          kind: event.kind,
          occurredAt: event.occurredAt,
          deviceTime: null,
          localDate: correction.localDate,
          timezone: correction.timezone,
          flags: ['correction'],
          source: 'correction',
          device: null,
          correctionId: correction.id,
          idempotencyKey: `correction:${correction.id}:${event.addition}`,
          requestHash: requestHash({
            correctionId: correction.id,
            addition: event.addition,
            kind: event.kind,
            occurredAt: event.occurredAt.toISOString(),
          }),
          createdBy: options.createdBy,
        })
        .returning({ id: attendanceEvents.id });
      if (row === undefined) {
        throw new Error('insert into attendance_events returned nothing');
      }
      added.set(event.addition, row.id);
      await this.audit.record({
        entityType: 'attendance_event',
        entityId: row.id,
        action: 'create',
        metadata: {
          kind: event.kind,
          source: 'correction',
          flags: ['correction'],
          correctionId: correction.id,
          employeeId: correction.employeeId,
          date: correction.localDate,
        },
      });
    }
    const after: CorrectionDaySummary = {
      ...evaluation.after,
      events: evaluation.after.events.map((event, index) => {
        const addition = evaluation.result.after[index]?.addition;
        return addition === undefined ? event : { ...event, id: added.get(addition) ?? null };
      }),
    };
    await tx
      .update(attendanceCorrections)
      .set({
        status: 'approved',
        appliedAt: options.now,
        daySummary: { before: evaluation.before, after },
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(attendanceCorrections.companyId, companyId),
          eq(attendanceCorrections.id, correction.id),
        ),
      );
  }

  /** Queues the recomputation of a corrected day after the commit (approvals, ATT-07). */
  async recomputeLater(companyId: string, correction: AttendanceCorrectionRow): Promise<void> {
    await this.jobs.computeRange({
      companyId,
      employeeIds: [correction.employeeId],
      from: correction.localDate,
      to: correction.localDate,
      refreshSchedule: false,
      reason: 'correction',
    });
  }

  /** Withdraws a pending correction (the requester): the engine cancels, the handler marks it. */
  async withdraw(companyId: string, id: string): Promise<AttendanceCorrectionRow> {
    const correction = await this.requireRow(companyId, id);
    const userId = currentUserId() ?? '';
    const [employee] = await this.employees.rowsByIds(companyId, [correction.employeeId]);
    if (employee === undefined || employee.userId !== userId) {
      throw new ProblemException({
        status: 403,
        code: 'FORBIDDEN',
        detail: 'Only the requester may do this.',
      });
    }
    if (correction.status !== 'pending' || correction.approvalInstanceId === null) {
      throw conflictProblem('CORRECTION_NOT_PENDING', 'This correction is no longer pending.');
    }
    await this.engine.cancel({
      instanceId: correction.approvalInstanceId,
      actor: { type: 'user', userId },
    });
    return this.requireRow(companyId, id);
  }

  /** A presigned download URL of a correction's attachment (visibility checked by the caller). */
  async attachmentUrl(companyId: string, correction: AttendanceCorrectionRow) {
    if (correction.attachmentFileId === null) {
      throw notFoundProblem('This correction has no attachment.');
    }
    const file = await this.files.findInCompany(companyId, correction.attachmentFileId);
    if (file === undefined) {
      throw notFoundProblem('This correction has no attachment.');
    }
    const { url, expiresAt } = await this.files.downloadUrl(file);
    return { url, expiresAt, fileName: file.originalName, mimeType: file.mimeType };
  }

  async requireRow(companyId: string, id: string): Promise<AttendanceCorrectionRow> {
    const [row] = await this.db
      .requireTransaction()
      .select()
      .from(attendanceCorrections)
      .where(and(eq(attendanceCorrections.companyId, companyId), eq(attendanceCorrections.id, id)));
    if (row === undefined) {
      throw notFoundProblem('No such attendance correction.');
    }
    return row;
  }

  private async byKey(
    companyId: string,
    employeeId: string,
    idempotencyKey: string,
  ): Promise<AttendanceCorrectionRow | undefined> {
    const [row] = await this.db
      .requireTransaction()
      .select()
      .from(attendanceCorrections)
      .where(
        and(
          eq(attendanceCorrections.companyId, companyId),
          eq(attendanceCorrections.employeeId, employeeId),
          eq(attendanceCorrections.idempotencyKey, idempotencyKey),
        ),
      );
    return row;
  }

  private replayOf(previous: AttendanceCorrectionRow, hash: Buffer): AttendanceCorrectionRow {
    if (!previous.requestHash.equals(hash)) {
      throw conflictProblem(
        'IDEMPOTENCY_KEY_REUSED',
        'This Idempotency-Key was used for another request.',
      );
    }
    return previous;
  }

  /** `422 ATTACHMENT_INVALID` unless the file is the user's own unused request attachment. */
  private async requireAttachment(
    companyId: string,
    fileId: string,
    ownerUserId: string,
  ): Promise<void> {
    const file = await this.files.findInCompany(companyId, fileId);
    const [used] = await this.db
      .requireTransaction()
      .select({ id: attendanceCorrections.id })
      .from(attendanceCorrections)
      .where(
        and(
          eq(attendanceCorrections.companyId, companyId),
          eq(attendanceCorrections.attachmentFileId, fileId),
        ),
      )
      .limit(1);
    if (
      file === undefined ||
      file.purpose !== 'request_attachment' ||
      file.deletedAt !== null ||
      (file.ownerUserId !== ownerUserId && file.createdBy !== ownerUserId) ||
      used !== undefined
    ) {
      throw fieldProblem(
        'ATTACHMENT_INVALID',
        'attachmentFileId',
        'Not your request attachment, or already used.',
      );
    }
  }
}
