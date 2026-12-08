import { Injectable, type OnModuleInit } from '@nestjs/common';
import { and, eq, inArray } from 'drizzle-orm';
import {
  type ApprovalCallbackContext,
  type ApprovalCard,
  type ApprovalDescribeContext,
  ApprovalHandlerRegistry,
  type ApprovalRequestHandler,
} from '../../approvals/engine/contract';
import { ClockService } from '../../attendance/clock/clock.service';
import { localDateOf } from '../../attendance/time/local-time';
import { conflictProblem } from '../../common/problem/problems';
import { DbContext } from '../../db/db-context';
import {
  type LeaveCancelKind,
  type LeaveRequestRow,
  leaveCancellations,
  leaveRequestDays,
  leaveRequests,
  leaveTypes,
} from '../../db/schema';
import { UsersService } from '../../iam/users/users.service';
import { CompaniesService } from '../../org/companies/companies.service';
import { EmployeeReader } from '../../people/employees/employee-reader';
import { AuditService } from '../../platform/audit/audit.service';
import { NotificationService } from '../../platform/notifications/notification.service';
import { NotificationTypes } from '../../platform/notifications/notification-types';
import { LeaveFacts } from '../leave-facts';
import { LeaveLedgerService } from '../ledger/leave-ledger.service';
import { round2 } from '../ledger/ledger-rules';
import { LeaveSettingsService } from '../policies/leave-settings.service';
import { leaveYearOf } from '../policies/policy-rules';
import { LEAVE_REQUEST_NOTIFICATION_TYPES } from './leave-notifications';
import { LeaveRequestEvaluator } from './leave-request-evaluator';
import { LeaveRequestsService } from './leave-requests.service';

/** Categories whose reason admins never see on cards (LEV-05, health information). */
const PRIVATE_CATEGORIES = new Set(['sick', 'menstrual', 'maternity', 'miscarriage']);

const CANCEL_KINDS: Readonly<Record<string, LeaveCancelKind>> = {
  withdrawn: 'withdrawn',
  expired: 'no_days_left',
  admin: 'hr',
  requester_left: 'employment_ended',
};

const T = {
  id: {
    workingDays: (n: string) => `${n} hari kerja`,
    calendarDays: (n: string) => `${n} hari kalender`,
    half: (part: string) => `½ hari (${part === 'first_half' ? 'pagi' : 'siang'})`,
    balanceAfter: 'Sisa saldo setelah cuti',
    handover: 'Pengganti',
    attachment: 'Lampiran',
    yes: 'Ada',
    no: 'Tidak ada',
    reason: 'Alasan',
    recorded: 'Absen tercatat',
    recordedValue: (n: number) => `pada ${n} hari`,
    team: 'Anggota tim yang juga cuti',
    cancelTitle: (name: string) => `Pembatalan ${name}`,
    refund: (n: string) => `Mengembalikan ${n} hari`,
    cancelReason: 'Alasan pembatalan',
    elapsed: 'Sudah berjalan',
    elapsedValue: (a: string, b: string) => `${a} dari ${b} hari`,
    unavailable: 'Pengajuan tidak tersedia',
    days: (n: string) => `${n} hari`,
    insufficient:
      'Saldo cuti sudah tidak cukup untuk cuti ini. Tolak pengajuan ini, atau minta HR menyesuaikan saldonya.',
  },
  en: {
    workingDays: (n: string) => `${n} working days`,
    calendarDays: (n: string) => `${n} calendar days`,
    half: (part: string) => `½ day (${part === 'first_half' ? 'morning' : 'afternoon'})`,
    balanceAfter: 'Balance after the leave',
    handover: 'Covering',
    attachment: 'Attachment',
    yes: 'Yes',
    no: 'None',
    reason: 'Reason',
    recorded: 'Clock events',
    recordedValue: (n: number) => `on ${n} days`,
    team: 'Team members also on leave',
    cancelTitle: (name: string) => `Cancel ${name}`,
    refund: (n: string) => `Returns ${n} days`,
    cancelReason: 'Cancellation reason',
    elapsed: 'Already taken',
    elapsedValue: (a: string, b: string) => `${a} of ${b} days`,
    unavailable: 'Request not available',
    days: (n: string) => `${n} days`,
    insufficient:
      'The balance no longer covers this leave. Reject the request, or ask HR to adjust the balance.',
  },
} as const;

const num = (value: number, locale: 'id' | 'en') =>
  locale === 'id' ? String(value).replace('.', ',') : String(value);

/**
 * The leave module's handlers for the approval engine (LEV-05): `leave_request` and
 * `leave_cancellation`. They run in the decision's transaction, after the engine's instance lock,
 * and take the employee lock themselves. Every handler first reads its own row, so a repeated call
 * changes nothing.
 */
@Injectable()
export class LeaveApprovalHandlers implements OnModuleInit {
  constructor(
    private readonly db: DbContext,
    private readonly registry: ApprovalHandlerRegistry,
    private readonly types: NotificationTypes,
    private readonly requests: LeaveRequestsService,
    private readonly evaluator: LeaveRequestEvaluator,
    private readonly ledger: LeaveLedgerService,
    private readonly facts: LeaveFacts,
    private readonly settings: LeaveSettingsService,
    private readonly employees: EmployeeReader,
    private readonly users: UsersService,
    private readonly companies: CompaniesService,
    private readonly clock: ClockService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationService,
  ) {}

  onModuleInit(): void {
    this.types.register(...LEAVE_REQUEST_NOTIFICATION_TYPES);
    const request: ApprovalRequestHandler = {
      type: 'leave_request',
      onApproved: (ctx, id) => this.approveRequest(ctx, id),
      onRejected: (ctx, id, reason) => this.rejectRequest(ctx, id, reason),
      onCancelled: (ctx, id) => this.cancelRequest(ctx, id),
      describe: (ctx, ids) => this.describeRequests(ctx, ids),
    };
    const cancellation: ApprovalRequestHandler = {
      type: 'leave_cancellation',
      onApproved: (ctx, id) => this.approveCancellation(ctx, id),
      onRejected: (ctx, id, reason) => this.endCancellation(ctx, id, 'rejected', reason),
      onCancelled: (ctx, id) => this.endCancellation(ctx, id, 'cancelled', null),
      describe: (ctx, ids) => this.describeCancellations(ctx, ids),
    };
    this.registry.register(request);
    this.registry.register(cancellation);
  }

  /** Approves a pending request: balance re-check, usage per leave year, attendance recompute. */
  async approveRequest(ctx: ApprovalCallbackContext, id: string): Promise<void> {
    const request = await this.lockRequest(ctx.companyId, id);
    if (request.status === 'approved') {
      return;
    }
    if (request.status !== 'pending') {
      throw conflictProblem(
        'LEAVE_REQUEST_NOT_PENDING',
        'This leave request is no longer pending.',
      );
    }
    const ledgerEntryIds = await this.applyApproval(ctx.companyId, request, {
      reasonCode: 'approval',
      locale: await this.actorLocale(ctx),
    });
    await this.setStatus(ctx.companyId, id, { status: 'approved', decidedAt: ctx.occurredAt });
    await this.audit.record({
      entityType: 'leave_request',
      entityId: id,
      action: 'approve',
      ...(ctx.actor.type === 'system' ? { asSystem: true } : {}),
      metadata: { approvalInstanceId: ctx.instanceId, ledgerEntryIds },
    });
  }

  /**
   * Writes an approved request's usage (tracked types), queues the attendance recompute and tells
   * the handover person. Shared with HR-recorded leave (LEV-08). Refuses with
   * `409 LEAVE_BALANCE_INSUFFICIENT` when the balance no longer covers it.
   */
  async applyApproval(
    companyId: string,
    request: LeaveRequestRow,
    options: { reasonCode: 'approval' | 'hr'; locale: 'id' | 'en'; skipBalanceCheck?: boolean },
  ): Promise<string[]> {
    const [employee] = await this.employees.rowsByIds(companyId, [request.employeeId]);
    const type = await this.requests.evaluatedType(companyId, request.leaveTypeId);
    const days = await this.activeDays(companyId, request.id);
    let ledgerEntryIds: string[] = [];
    if (type.policy.tracksBalance && employee !== undefined) {
      const settings = await this.settings.of(companyId);
      if (options.skipBalanceCheck !== true) {
        const effects = await this.evaluator.periodEffects(
          companyId,
          employee,
          type,
          settings,
          days.map((day) => ({
            ...day,
            counted: true,
            periodEnd: leaveYearOf(day.periodStart, settings.leaveYearBasis, employee.joinDate).end,
          })),
          await this.evaluator.today(companyId),
          request.id,
        );
        const short = effects.find((effect) => effect.after < -type.policy.negativeLimitDays);
        if (short !== undefined) {
          throw conflictProblem('LEAVE_BALANCE_INSUFFICIENT', T[options.locale].insufficient, {
            periodStart: short.periodStart,
            available: short.available,
            requested: short.requested,
          });
        }
      }
      const byPeriod = new Map<string, { amount: number; first: string }>();
      for (const day of days) {
        const item = byPeriod.get(day.periodStart) ?? { amount: 0, first: day.date };
        item.amount = round2(item.amount + day.amount);
        byPeriod.set(day.periodStart, item);
      }
      const rows = await this.ledger.append(
        companyId,
        [...byPeriod].map(([periodStart, item]) => {
          const year = leaveYearOf(periodStart, settings.leaveYearBasis, employee.joinDate);
          return {
            employeeId: request.employeeId,
            leaveTypeId: request.leaveTypeId,
            period: year,
            entryType: 'usage' as const,
            days: -item.amount,
            effectiveDate: item.first,
            reasonCode: options.reasonCode,
            leaveRequestId: request.id,
            key: `usage:${request.id}:${periodStart}`,
          };
        }),
      );
      ledgerEntryIds = rows.map((row) => row.id);
    }
    await this.requests.recomputeAttendance(companyId, request);
    if (request.handoverEmployeeId !== null && employee !== undefined) {
      const [handover] = await this.employees.rowsByIds(companyId, [request.handoverEmployeeId]);
      const requester = await this.users.findById(employee.userId);
      if (handover !== undefined && handover.status === 'active') {
        await this.notifications.notify({
          userId: handover.userId,
          companyId,
          type: 'leave.handover.assigned',
          payload: {
            requestId: request.id,
            startDate: request.startDate,
            endDate: request.endDate,
            requesterName: requester?.fullName ?? '—',
          },
        });
      }
    }
    return ledgerEntryIds;
  }

  async rejectRequest(ctx: ApprovalCallbackContext, id: string, reason: string): Promise<void> {
    const request = await this.lockRequest(ctx.companyId, id);
    if (request.status === 'rejected') {
      return;
    }
    if (request.status !== 'pending') {
      throw conflictProblem(
        'LEAVE_REQUEST_NOT_PENDING',
        'This leave request is no longer pending.',
      );
    }
    await this.deactivate(ctx.companyId, id, null);
    await this.setStatus(ctx.companyId, id, {
      status: 'rejected',
      decidedAt: ctx.occurredAt,
      decisionNote: reason,
    });
    await this.audit.record({
      entityType: 'leave_request',
      entityId: id,
      action: 'reject',
      metadata: { approvalInstanceId: ctx.instanceId, reason },
    });
  }

  async cancelRequest(ctx: ApprovalCallbackContext, id: string): Promise<void> {
    const request = await this.lockRequest(ctx.companyId, id);
    if (request.status === 'cancelled') {
      return;
    }
    const kind = CANCEL_KINDS[ctx.cancelReason ?? 'withdrawn'] ?? 'withdrawn';
    await this.deactivate(ctx.companyId, id, null);
    await this.setStatus(ctx.companyId, id, {
      status: 'cancelled',
      cancelledAt: ctx.occurredAt,
      cancelKind: kind,
    });
    await this.audit.record({
      entityType: 'leave_request',
      entityId: id,
      action: kind === 'withdrawn' ? 'withdraw' : 'cancel',
      ...(ctx.actor.type === 'system' ? { asSystem: true } : {}),
      metadata: {
        approvalInstanceId: ctx.instanceId,
        cancelReason: ctx.cancelReason ?? 'withdrawn',
      },
    });
  }

  /** An approved cancellation returns the leave's net usage and cancels the leave. */
  async approveCancellation(ctx: ApprovalCallbackContext, id: string): Promise<void> {
    const cancellation = await this.requests.requireCancellation(ctx.companyId, id);
    const request = await this.lockRequest(ctx.companyId, cancellation.leaveRequestId);
    if (cancellation.status === 'approved') {
      return;
    }
    if (cancellation.status !== 'pending') {
      throw conflictProblem(
        'LEAVE_CANCELLATION_NOT_PENDING',
        'This cancellation is no longer pending.',
      );
    }
    const ledgerEntryIds =
      request.status === 'approved'
        ? await this.reverseAll(ctx.companyId, request, `reversal:${id}`, 'cancellation', {
            leaveCancellationId: id,
          })
        : [];
    await this.deactivate(ctx.companyId, request.id, null);
    if (request.status === 'approved') {
      await this.setStatus(ctx.companyId, request.id, {
        status: 'cancelled',
        cancelledAt: ctx.occurredAt,
        cancelKind: 'cancellation_approved',
      });
      await this.requests.recomputeAttendance(ctx.companyId, request);
    }
    await this.db
      .requireTransaction()
      .update(leaveCancellations)
      .set({ status: 'approved', decidedAt: ctx.occurredAt, updatedAt: new Date() })
      .where(and(eq(leaveCancellations.companyId, ctx.companyId), eq(leaveCancellations.id, id)));
    await this.audit.record({
      entityType: 'leave_cancellation',
      entityId: id,
      action: 'approve',
      metadata: { approvalInstanceId: ctx.instanceId },
    });
    await this.audit.record({
      entityType: 'leave_request',
      entityId: request.id,
      action: 'cancel',
      metadata: { cancelReason: 'cancellation_approved', leaveCancellationId: id, ledgerEntryIds },
    });
  }

  async endCancellation(
    ctx: ApprovalCallbackContext,
    id: string,
    status: 'rejected' | 'cancelled',
    reason: string | null,
  ): Promise<void> {
    const cancellation = await this.requests.requireCancellation(ctx.companyId, id);
    if (cancellation.status === status) {
      return;
    }
    await this.db
      .requireTransaction()
      .update(leaveCancellations)
      .set({ status, decidedAt: ctx.occurredAt, decisionNote: reason, updatedAt: new Date() })
      .where(and(eq(leaveCancellations.companyId, ctx.companyId), eq(leaveCancellations.id, id)));
    await this.audit.record({
      entityType: 'leave_cancellation',
      entityId: id,
      action: status === 'rejected' ? 'reject' : 'withdraw',
      ...(ctx.actor.type === 'system' ? { asSystem: true } : {}),
      metadata: { approvalInstanceId: ctx.instanceId, ...(reason === null ? {} : { reason }) },
    });
  }

  /** Reverses a request's net usage per leave year (cancellation, HR cancel). */
  async reverseAll(
    companyId: string,
    request: LeaveRequestRow,
    keyPrefix: string,
    reasonCode: 'cancellation' | 'hr' | 'employment_ended' | 'recount',
    links: { leaveCancellationId?: string } = {},
  ): Promise<string[]> {
    const rows = await this.ledger.rowsOfRequest(companyId, request.id);
    const net = new Map<string, { days: number; periodEnd: string; first: string }>();
    for (const row of rows) {
      const item = net.get(row.periodStart) ?? {
        days: 0,
        periodEnd: row.periodEnd,
        first: row.effectiveDate,
      };
      item.days = round2(item.days + row.days);
      net.set(row.periodStart, item);
    }
    const written = await this.ledger.append(
      companyId,
      [...net]
        .filter(([, item]) => item.days < 0)
        .map(([periodStart, item]) => ({
          employeeId: request.employeeId,
          leaveTypeId: request.leaveTypeId,
          period: { start: periodStart, end: item.periodEnd },
          entryType: 'reversal' as const,
          days: -item.days,
          effectiveDate: item.first,
          reasonCode,
          leaveRequestId: request.id,
          leaveCancellationId: links.leaveCancellationId ?? null,
          key: `${keyPrefix}:${periodStart}`,
        })),
    );
    return written.map((row) => row.id);
  }

  async describeRequests(
    ctx: ApprovalDescribeContext,
    ids: readonly string[],
  ): Promise<ReadonlyMap<string, ApprovalCard>> {
    const t = T[ctx.locale];
    const rows = await this.requestRows(ctx.companyId, ids);
    const today = await this.today(ctx.companyId);
    const recorded = await this.clock.eventDays(
      ctx.companyId,
      rows.map((row) => row.request.employeeId),
      rows.map((row) => row.request.startDate).sort()[0] ?? today,
      rows
        .map((row) => row.request.endDate)
        .sort()
        .at(-1) ?? today,
    );
    const cards = new Map<string, ApprovalCard>();
    for (const { request, typeName, category, counting, tracks } of rows) {
      const facts: { label: string; value: string }[] = [];
      const days = await this.activeDays(ctx.companyId, request.id);
      if (tracks && days.length > 0) {
        const first = days[0]?.periodStart ?? '';
        const balance = await this.ledger.balance(
          ctx.companyId,
          request.employeeId,
          request.leaveTypeId,
          first,
        );
        const pending =
          (
            await this.facts.pendingDays(ctx.companyId, request.employeeId, request.leaveTypeId)
          ).get(first) ?? 0;
        facts.push({
          label: t.balanceAfter,
          value: t.days(num(round2(balance - pending), ctx.locale)),
        });
      }
      if (request.handoverEmployeeId !== null) {
        const [handover] = await this.employees.rowsByIds(ctx.companyId, [
          request.handoverEmployeeId,
        ]);
        const person =
          handover === undefined ? undefined : await this.users.findById(handover.userId);
        facts.push({ label: t.handover, value: person?.fullName ?? '—' });
      }
      facts.push({ label: t.attachment, value: request.attachmentFileId === null ? t.no : t.yes });
      if (!(ctx.viewer.relation === 'admin' && PRIVATE_CATEGORIES.has(category))) {
        facts.push({ label: t.reason, value: request.reason });
      }
      const recordedDays = days.filter((day) =>
        recorded.has(`${request.employeeId}|${day.date}`),
      ).length;
      if (recordedDays > 0) {
        facts.push({ label: t.recorded, value: t.recordedValue(recordedDays) });
      }
      if (ctx.viewer.relation === 'approver') {
        const others = await this.teammatesOnLeave(ctx.companyId, request);
        if (others > 0) {
          facts.push({ label: t.team, value: String(others) });
        }
      }
      const pendingCancellation = await this.requests.pendingCancellation(
        ctx.companyId,
        request.id,
      );
      cards.set(request.id, {
        title: typeName,
        subtitle:
          request.halfDayPart !== null
            ? t.half(request.halfDayPart)
            : counting === 'calendar_days'
              ? t.calendarDays(num(request.daysCount, ctx.locale))
              : t.workingDays(num(request.daysCount, ctx.locale)),
        period: { from: request.startDate, to: request.endDate },
        link: `leave/requests/${request.id}`,
        facts: facts.slice(0, 6),
        requestStatus:
          request.status === 'approved' && pendingCancellation !== undefined
            ? 'cancellation_pending'
            : request.status === 'cancelled'
              ? 'cancelled'
              : null,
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

  async describeCancellations(
    ctx: ApprovalDescribeContext,
    ids: readonly string[],
  ): Promise<ReadonlyMap<string, ApprovalCard>> {
    const t = T[ctx.locale];
    const cards = new Map<string, ApprovalCard>();
    const cancellations =
      ids.length === 0
        ? []
        : await this.db
            .requireTransaction()
            .select()
            .from(leaveCancellations)
            .where(
              and(
                eq(leaveCancellations.companyId, ctx.companyId),
                inArray(leaveCancellations.id, [...ids]),
              ),
            );
    const requests = await this.requestRows(
      ctx.companyId,
      cancellations.map((row) => row.leaveRequestId),
    );
    const today = await this.today(ctx.companyId);
    for (const cancellation of cancellations) {
      const found = requests.find((row) => row.request.id === cancellation.leaveRequestId);
      if (found === undefined) {
        continue;
      }
      const { request, typeName, tracks } = found;
      const rows = tracks ? await this.ledger.rowsOfRequest(ctx.companyId, request.id) : [];
      const refund = tracks
        ? -round2(rows.reduce((sum, row) => sum + row.days, 0))
        : request.daysCount;
      const days = await this.activeDays(ctx.companyId, request.id);
      const elapsed = round2(
        days.filter((day) => day.date <= today).reduce((sum, day) => sum + day.amount, 0),
      );
      const recorded = await this.clock.eventDays(
        ctx.companyId,
        [request.employeeId],
        request.startDate,
        request.endDate,
      );
      const facts: { label: string; value: string }[] = [
        { label: t.cancelReason, value: cancellation.reason },
        {
          label: t.elapsed,
          value: t.elapsedValue(num(elapsed, ctx.locale), num(request.daysCount, ctx.locale)),
        },
      ];
      if (recorded.size > 0) {
        facts.push({ label: t.recorded, value: t.recordedValue(recorded.size) });
      }
      cards.set(cancellation.id, {
        title: t.cancelTitle(typeName),
        subtitle: t.refund(num(refund, ctx.locale)),
        period: { from: request.startDate, to: request.endDate },
        link: `leave/requests/${request.id}`,
        facts,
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

  /** The request locked behind its employee row (lock order: instance, then employee). */
  private async lockRequest(companyId: string, id: string): Promise<LeaveRequestRow> {
    const before = await this.requests.requireRow(companyId, id);
    await this.employees.lockForUpdate(companyId, [before.employeeId]);
    return this.requests.requireRow(companyId, id);
  }

  async activeDays(companyId: string, requestId: string) {
    return this.db
      .requireTransaction()
      .select({
        date: leaveRequestDays.date,
        amount: leaveRequestDays.amount,
        periodStart: leaveRequestDays.periodStart,
        portion: leaveRequestDays.portion,
      })
      .from(leaveRequestDays)
      .where(
        and(
          eq(leaveRequestDays.companyId, companyId),
          eq(leaveRequestDays.leaveRequestId, requestId),
          eq(leaveRequestDays.active, true),
        ),
      )
      .orderBy(leaveRequestDays.date);
  }

  async deactivate(
    companyId: string,
    requestId: string,
    freedReason: 'recount' | 'employment_ended' | null,
  ) {
    await this.db
      .requireTransaction()
      .update(leaveRequestDays)
      .set({ active: false, freedReason })
      .where(
        and(
          eq(leaveRequestDays.companyId, companyId),
          eq(leaveRequestDays.leaveRequestId, requestId),
          eq(leaveRequestDays.active, true),
        ),
      );
  }

  async setStatus(
    companyId: string,
    id: string,
    fields: Partial<typeof leaveRequests.$inferInsert>,
  ) {
    await this.db
      .requireTransaction()
      .update(leaveRequests)
      .set({ ...fields, updatedAt: new Date() })
      .where(and(eq(leaveRequests.companyId, companyId), eq(leaveRequests.id, id)));
  }

  private async requestRows(companyId: string, ids: readonly string[]) {
    if (ids.length === 0) {
      return [];
    }
    const rows = await this.db
      .requireTransaction()
      .select({
        request: leaveRequests,
        typeName: leaveTypes.name,
        category: leaveTypes.category,
        typeId: leaveTypes.id,
      })
      .from(leaveRequests)
      .innerJoin(
        leaveTypes,
        and(
          eq(leaveTypes.companyId, leaveRequests.companyId),
          eq(leaveTypes.id, leaveRequests.leaveTypeId),
        ),
      )
      .where(
        and(eq(leaveRequests.companyId, companyId), inArray(leaveRequests.id, [...new Set(ids)])),
      );
    const result = [];
    for (const row of rows) {
      const type = await this.requests.evaluatedType(companyId, row.typeId);
      result.push({
        request: row.request,
        typeName: row.typeName,
        category: row.category,
        counting: type.policy.counting,
        tracks: type.policy.tracksBalance,
      });
    }
    return result;
  }

  private async teammatesOnLeave(companyId: string, request: LeaveRequestRow): Promise<number> {
    const [employee] = await this.employees.rowsByIds(companyId, [request.employeeId]);
    if (employee?.managerEmployeeId === null || employee === undefined) {
      return 0;
    }
    const days = await this.evaluator.activeDaysBetween(
      companyId,
      'all',
      request.startDate,
      request.endDate,
    );
    const others = new Set(
      days
        .filter((row) => row.day.employeeId !== request.employeeId)
        .map((row) => row.day.employeeId),
    );
    if (others.size === 0) {
      return 0;
    }
    const rows = await this.employees.rowsByIds(companyId, [...others]);
    return rows.filter((row) => row.managerEmployeeId === employee.managerEmployeeId).length;
  }

  private async actorLocale(ctx: ApprovalCallbackContext): Promise<'id' | 'en'> {
    if (ctx.actor.type !== 'user') {
      return 'id';
    }
    return (await this.users.findById(ctx.actor.userId))?.locale ?? 'id';
  }

  private async today(companyId: string): Promise<string> {
    return localDateOf((await this.companies.require(companyId)).defaultTimezone, new Date());
  }
}
