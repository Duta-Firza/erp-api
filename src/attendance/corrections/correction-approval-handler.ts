import { Injectable, type OnModuleInit } from '@nestjs/common';
import { and, eq, inArray } from 'drizzle-orm';
import {
  type ApprovalCallbackContext,
  type ApprovalCard,
  type ApprovalDescribeContext,
  ApprovalHandlerRegistry,
  type ApprovalRequestHandler,
} from '../../approvals/engine/contract';
import { conflictProblem } from '../../common/problem/problems';
import { DbContext } from '../../db/db-context';
import { type AttendanceCorrectionRow, attendanceCorrections, type Locale } from '../../db/schema';
import { UsersService } from '../../iam/users/users.service';
import { EmployeeReader } from '../../people/employees/employee-reader';
import { AuditService } from '../../platform/audit/audit.service';
import { AttendanceCorrectionsService } from './attendance-corrections.service';
import { CorrectionEvaluator } from './correction-evaluator';
import { changeSummary, dayLabel } from './correction-rules';
import { AttendanceCorrectionViews } from './correction-views';

const T = {
  id: {
    title: 'Koreksi absensi',
    current: 'Saat ini',
    before: 'Sebelum koreksi',
    after: 'Setelah koreksi',
    reason: 'Alasan',
    attachment: 'Lampiran',
    yes: 'Ada',
    no: 'Tidak ada',
    month: 'Koreksi bulan ini',
    unavailable: 'Pengajuan tidak tersedia',
    conflict:
      'Absensi pada hari itu sudah berubah sejak koreksi diajukan. Tolak koreksi ini, lalu minta ' +
      'pegawai tersebut mengajukan ulang.',
  },
  en: {
    title: 'Attendance correction',
    current: 'Now',
    before: 'Before the correction',
    after: 'After the correction',
    reason: 'Reason',
    attachment: 'Attachment',
    yes: 'Yes',
    no: 'None',
    month: 'Corrections this month',
    unavailable: 'Request not available',
    conflict:
      'The attendance of that day has changed since the correction was submitted. Reject this ' +
      'correction, then ask the employee to submit it again.',
  },
} as const;

/**
 * The approval handler of `attendance_correction` (ATT-12). It runs in the decision's transaction,
 * after the engine's instance lock, and takes the employee lock itself. Approving checks the
 * resulting day again against the current active events (`409 CORRECTION_CONFLICT` otherwise, so
 * the decision rolls back), writes the voids and the events, and queues the day's recomputation
 * after the commit. Every callback reads its own row first, so a repeated call changes nothing.
 */
@Injectable()
export class AttendanceCorrectionApprovals implements OnModuleInit {
  constructor(
    private readonly db: DbContext,
    private readonly registry: ApprovalHandlerRegistry,
    private readonly corrections: AttendanceCorrectionsService,
    private readonly evaluator: CorrectionEvaluator,
    private readonly views: AttendanceCorrectionViews,
    private readonly employees: EmployeeReader,
    private readonly users: UsersService,
    private readonly audit: AuditService,
  ) {}

  onModuleInit(): void {
    const handler: ApprovalRequestHandler = {
      type: 'attendance_correction',
      onApproved: (ctx, id) => this.approve(ctx, id),
      onRejected: (ctx, id, reason) => this.reject(ctx, id, reason),
      onCancelled: (ctx, id) => this.cancel(ctx, id),
      describe: (ctx, ids) => this.describe(ctx, ids),
    };
    this.registry.register(handler);
  }

  async approve(ctx: ApprovalCallbackContext, id: string): Promise<void> {
    const correction = await this.lock(ctx.companyId, id);
    if (correction.status === 'approved') {
      return;
    }
    if (correction.status !== 'pending') {
      throw notPending();
    }
    const [employee] = await this.employees.rowsByIds(ctx.companyId, [correction.employeeId]);
    if (employee === undefined) {
      throw notPending();
    }
    const evaluation = await this.evaluator.evaluate(
      ctx.companyId,
      employee,
      correction.localDate,
      correction.changes,
      { mode: 'apply', now: ctx.occurredAt, excludeCorrectionId: correction.id },
    );
    if (evaluation.errors.length > 0) {
      throw conflictProblem('CORRECTION_CONFLICT', T[await this.actorLocale(ctx)].conflict);
    }
    await this.db
      .requireTransaction()
      .update(attendanceCorrections)
      .set({
        decidedAt: ctx.occurredAt,
        decidedBy: ctx.actor.type === 'user' ? ctx.actor.userId : null,
      })
      .where(
        and(eq(attendanceCorrections.companyId, ctx.companyId), eq(attendanceCorrections.id, id)),
      );
    await this.corrections.writeRecords(ctx.companyId, correction, evaluation, {
      createdBy: employee.userId,
      now: ctx.occurredAt,
    });
    await this.audit.record({
      entityType: 'attendance_correction',
      entityId: id,
      action: 'approve',
      ...(ctx.actor.type === 'system' ? { asSystem: true } : {}),
      metadata: { approvalInstanceId: ctx.instanceId, changes: correction.changes },
    });
    await this.corrections.recomputeLater(ctx.companyId, correction);
  }

  async reject(ctx: ApprovalCallbackContext, id: string, reason: string): Promise<void> {
    const correction = await this.lock(ctx.companyId, id);
    if (correction.status === 'rejected') {
      return;
    }
    if (correction.status !== 'pending') {
      throw notPending();
    }
    await this.setStatus(ctx.companyId, id, {
      status: 'rejected',
      decidedAt: ctx.occurredAt,
      decidedBy: ctx.actor.type === 'user' ? ctx.actor.userId : null,
      decisionNote: reason,
    });
    await this.audit.record({
      entityType: 'attendance_correction',
      entityId: id,
      action: 'reject',
      metadata: { approvalInstanceId: ctx.instanceId, reason, changes: correction.changes },
    });
  }

  async cancel(ctx: ApprovalCallbackContext, id: string): Promise<void> {
    const correction = await this.lock(ctx.companyId, id);
    if (correction.status === 'cancelled') {
      return;
    }
    if (correction.status !== 'pending') {
      throw notPending();
    }
    const reason = ctx.cancelReason ?? 'withdrawn';
    await this.setStatus(ctx.companyId, id, { status: 'cancelled', cancelledAt: ctx.occurredAt });
    await this.audit.record({
      entityType: 'attendance_correction',
      entityId: id,
      action: reason === 'withdrawn' ? 'withdraw' : 'cancel',
      ...(ctx.actor.type === 'system' ? { asSystem: true } : {}),
      metadata: { approvalInstanceId: ctx.instanceId, cancelReason: reason },
    });
  }

  /**
   * Cards (ATT-12): "Koreksi absensi", the change summary, the corrected date, the day now (or
   * before, once applied) and after, the reason, the attachment and the month's corrections.
   */
  async describe(
    ctx: ApprovalDescribeContext,
    ids: readonly string[],
  ): Promise<ReadonlyMap<string, ApprovalCard>> {
    const t = T[ctx.locale];
    const rows =
      ids.length === 0
        ? []
        : await this.db
            .requireTransaction()
            .select()
            .from(attendanceCorrections)
            .where(
              and(
                eq(attendanceCorrections.companyId, ctx.companyId),
                inArray(attendanceCorrections.id, [...new Set(ids)]),
              ),
            );
    const voided = await this.views.voidedEvents(ctx.companyId, rows);
    const cards = new Map<string, ApprovalCard>();
    for (const row of rows) {
      const before = row.daySummary?.before;
      const after = row.daySummary?.after;
      const facts: { label: string; value: string }[] = [];
      if (before !== undefined) {
        facts.push({
          label: row.appliedAt === null ? t.current : t.before,
          value: dayLabel(before, ctx.locale),
        });
      }
      if (after !== undefined) {
        facts.push({ label: t.after, value: dayLabel(after, ctx.locale) });
      }
      facts.push({ label: t.reason, value: row.reason });
      facts.push({ label: t.attachment, value: row.attachmentFileId === null ? t.no : t.yes });
      facts.push({
        label: t.month,
        value: String(
          await this.evaluator.monthCount(ctx.companyId, row.employeeId, row.localDate),
        ),
      });
      cards.set(row.id, {
        title: t.title,
        subtitle: changeSummary(row.changes, voided, ctx.locale),
        period: { from: row.localDate, to: row.localDate },
        link: `attendance/corrections/${row.id}`,
        facts: facts.slice(0, 6),
        requestStatus: null,
      });
    }
    for (const id of ids) {
      if (!cards.has(id)) {
        cards.set(id, {
          title: t.unavailable,
          subtitle: null,
          period: null,
          link: '',
          facts: [],
          requestStatus: null,
        });
      }
    }
    return cards;
  }

  /** The correction behind its employee row (lock order: instance, then employee). */
  private async lock(companyId: string, id: string): Promise<AttendanceCorrectionRow> {
    const before = await this.corrections.requireRow(companyId, id);
    await this.employees.lockForUpdate(companyId, [before.employeeId]);
    return this.corrections.requireRow(companyId, id);
  }

  private async setStatus(
    companyId: string,
    id: string,
    fields: Partial<typeof attendanceCorrections.$inferInsert>,
  ): Promise<void> {
    await this.db
      .requireTransaction()
      .update(attendanceCorrections)
      .set({ ...fields, updatedAt: new Date() })
      .where(and(eq(attendanceCorrections.companyId, companyId), eq(attendanceCorrections.id, id)));
  }

  private async actorLocale(ctx: ApprovalCallbackContext): Promise<Locale> {
    if (ctx.actor.type !== 'user') {
      return 'id';
    }
    return (await this.users.findById(ctx.actor.userId))?.locale ?? 'id';
  }
}

function notPending() {
  return conflictProblem('CORRECTION_NOT_PENDING', 'This correction is no longer pending.');
}
