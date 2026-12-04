import { Injectable } from '@nestjs/common';
import type { ApprovalCancelReason, ApprovalRequestType, ApprovalStatus } from '../../db/schema';

/**
 * The approval engine contract shared with the request modules (APR-01, approvals.md "Engine
 * contract"). Request modules depend on approvals: they call the `ApprovalEngine` port and register
 * an `ApprovalRequestHandler` with the `ApprovalHandlerRegistry`; approvals never imports them.
 */
export type { ApprovalCancelReason, ApprovalRequestType };

export type ApprovalActor = { type: 'user'; userId: string } | { type: 'system' };

export interface ApprovalEngine {
  /**
   * Starts the flow. Call it inside the request module's tenant transaction, after the request row
   * exists with its pending status. Resolves step 1 (and skips steps, see APR-01). When every step is
   * skipped, the instance is approved at once and the handler's onApproved has already run when
   * submit returns.
   */
  submit(input: {
    requestType: ApprovalRequestType;
    requestId: string;
    requesterEmployeeId: string;
  }): Promise<ApprovalInstanceSummary>;

  /**
   * Ends a pending instance. The caller has already checked that the actor may do it (the requester,
   * or the module's own admin rule). Calls the handler's onCancelled in the same transaction.
   * The default reason is `withdrawn` for a user actor and `expired` for the system.
   */
  cancel(input: {
    instanceId: string;
    actor: ApprovalActor;
    reason?: ApprovalCancelReason;
  }): Promise<ApprovalInstanceSummary>;

  /** Read-only summaries for module lists and detail pages, in the current tenant transaction. */
  summaries(instanceIds: readonly string[]): Promise<ReadonlyMap<string, ApprovalInstanceSummary>>;

  /**
   * Whether the user takes part in an instance: a current, past or removed approver of any step.
   * Request modules use it to let approvers open their detail pages (LEV-04, ATT-12).
   */
  isParticipant(instanceId: string, userId: string): Promise<boolean>;

  /**
   * The given instances in which the user takes part, with the meaning of `isParticipant`, in one
   * query. Request modules use it for lists that show whether each row's detail page opens for the
   * viewer (LEV-07 `canOpen`).
   */
  participantIn(instanceIds: readonly string[], userId: string): Promise<ReadonlySet<string>>;
}

export interface ApprovalInstanceSummary {
  id: string;
  requestType: ApprovalRequestType;
  requestId: string;
  status: ApprovalStatus;
  currentStep: number | null; // null once finished
  totalSteps: number;
  pendingApprovers: { userId: string; fullName: string }[];
  needsAssignment: boolean;
}

export interface ApprovalCallbackContext {
  companyId: string;
  instanceId: string;
  actor: ApprovalActor; // who made the final decision or ended the instance
  occurredAt: Date;
  cancelReason?: ApprovalCancelReason; // onCancelled only
}

export interface ApprovalDescribeContext {
  companyId: string;
  locale: 'id' | 'en'; // the viewer's language
  viewer: { userId: string; relation: 'requester' | 'approver' | 'admin' };
}

/** What an inbox card, a list row and a notification show. Strings are already translated. */
export interface ApprovalCard {
  title: string; // "Cuti tahunan"
  subtitle: string | null; // "3 hari kerja"
  period: { from: string; to: string } | null; // local dates; one day: from = to
  link: string; // company-relative web path of the module's detail page, e.g. "leave/requests/<id>"
  facts: { label: string; value: string }[]; // at most 6
  requestStatus: string | null; // the module's own status code when it differs from the outcome
}

export interface ApprovalRequestHandler {
  readonly type: ApprovalRequestType;
  onApproved(ctx: ApprovalCallbackContext, requestId: string): Promise<void>;
  onRejected(ctx: ApprovalCallbackContext, requestId: string, reason: string): Promise<void>;
  onCancelled(ctx: ApprovalCallbackContext, requestId: string): Promise<void>;
  describe(
    ctx: ApprovalDescribeContext,
    requestIds: readonly string[],
  ): Promise<ReadonlyMap<string, ApprovalCard>>;
}

/** The module that owns each request type, for `GET /approval-request-types`. */
export const REQUEST_TYPE_MODULES: Readonly<Record<ApprovalRequestType, string>> = {
  leave_request: 'leave',
  leave_cancellation: 'leave',
  attendance_correction: 'attendance',
  test_request: 'approvals',
};

/** The token request modules inject to call the engine. */
export const APPROVAL_ENGINE = Symbol('APPROVAL_ENGINE');

/** At module init: `approvalHandlers.register(handler)`. */
@Injectable()
export class ApprovalHandlerRegistry {
  private readonly handlers = new Map<ApprovalRequestType, ApprovalRequestHandler>();

  register(handler: ApprovalRequestHandler): void {
    const existing = this.handlers.get(handler.type);
    if (existing !== undefined && existing !== handler) {
      throw new Error(`An approval handler for ${handler.type} is already registered`);
    }
    this.handlers.set(handler.type, handler);
  }

  get(type: ApprovalRequestType): ApprovalRequestHandler | undefined {
    return this.handlers.get(type);
  }

  require(type: ApprovalRequestType): ApprovalRequestHandler {
    const handler = this.handlers.get(type);
    if (handler === undefined) {
      throw new Error(`No approval handler is registered for ${type}`);
    }
    return handler;
  }

  /** The registered types, in a stable order. */
  types(): ApprovalRequestType[] {
    const order = Object.keys(REQUEST_TYPE_MODULES);
    return [...this.handlers.keys()].sort((a, b) => order.indexOf(a) - order.indexOf(b));
  }

  has(type: string): type is ApprovalRequestType {
    return this.handlers.has(type as ApprovalRequestType);
  }
}
