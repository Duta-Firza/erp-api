import type { AssigneeSource, FlowStep, StepResolver } from '../../db/schema';

/** The deepest manager level a step may name, and the deepest walk of the chain (APR-01). */
export const MAX_MANAGER_LEVEL = 10;
export const MAX_FLOW_STEPS = 5;

/** The built-in default flow: one direct-manager step, repeated approvers skipped. */
export const DEFAULT_FLOW: { steps: FlowStep[]; skipRepeatedApprover: boolean } = {
  steps: [{ resolver: { type: 'direct_manager' } }],
  skipRepeatedApprover: true,
};

/** What a step's resolver and the company's admins give, as user IDs (active members only). */
export interface StepCandidates {
  readonly resolved: readonly string[];
  readonly hrAdmins: readonly string[];
  readonly companyAdmins: readonly string[];
}

export type StepOutcome =
  | {
      readonly outcome: 'approvers';
      readonly source: Exclude<AssigneeSource, 'reassigned'>;
      readonly approvers: string[];
    }
  | { readonly outcome: 'skip'; readonly reason: 'self' | 'already_approved' }
  | { readonly outcome: 'needs_assignment' };

/**
 * Resolves one step (APR-01, "Resolving a step"):
 * 1. the resolver's users; exactly {requester} skips the step (`self`);
 * 2. otherwise the requester is removed, and anyone left approves (`resolver`);
 * 3. nobody resolved: the HR Admins without the requester, else the Company Admins without them;
 * 4. a fallback that found only the requester skips (`self`); one that found nobody needs an
 *    assignment;
 * 5. with `skipRepeatedApprover`, a step whose approvers all approved an earlier step is skipped
 *    (`already_approved`).
 */
export function resolveStep(
  candidates: StepCandidates,
  requesterUserId: string,
  options: { skipRepeatedApprover: boolean; approvedEarlier: ReadonlySet<string> },
): StepOutcome {
  const resolved = unique(candidates.resolved);
  let outcome: StepOutcome;
  if (resolved.length === 1 && resolved[0] === requesterUserId) {
    return { outcome: 'skip', reason: 'self' };
  }
  const others = resolved.filter((id) => id !== requesterUserId);
  if (others.length > 0) {
    outcome = { outcome: 'approvers', source: 'resolver', approvers: others };
  } else {
    const hr = unique(candidates.hrAdmins).filter((id) => id !== requesterUserId);
    const admins = unique(candidates.companyAdmins).filter((id) => id !== requesterUserId);
    if (hr.length > 0) {
      outcome = { outcome: 'approvers', source: 'fallback_hr_admin', approvers: hr };
    } else if (admins.length > 0) {
      outcome = { outcome: 'approvers', source: 'fallback_company_admin', approvers: admins };
    } else if (
      candidates.hrAdmins.includes(requesterUserId) ||
      candidates.companyAdmins.includes(requesterUserId)
    ) {
      return { outcome: 'skip', reason: 'self' };
    } else {
      return { outcome: 'needs_assignment' };
    }
  }
  if (
    options.skipRepeatedApprover &&
    outcome.approvers.every((id) => options.approvedEarlier.has(id))
  ) {
    return { outcome: 'skip', reason: 'already_approved' };
  }
  return outcome;
}

/** The manager `level` steps up a chain given nearest first (level 1 is the direct manager). */
export function managerAt<T>(chain: readonly T[], level: number): T | undefined {
  if (level < 1 || level > MAX_MANAGER_LEVEL) {
    return undefined;
  }
  return chain[level - 1];
}

/** A stable key of a resolver, to find the same resolver twice in a flow. */
export function resolverKey(resolver: StepResolver): string {
  switch (resolver.type) {
    case 'direct_manager':
      return 'direct_manager';
    case 'manager_level_n':
      return `manager_level_n:${resolver.level}`;
    case 'role':
      return `role:${resolver.role}`;
    case 'position':
      return `position:${resolver.positionId}`;
    case 'user':
      return `user:${resolver.userId}`;
  }
}

/** One field error of a flow (`422 VALIDATION_FAILED`). */
export interface FlowFieldError {
  readonly path: string;
  readonly code: string;
  readonly message: string;
}

/**
 * The structural checks of a flow: 1 to 5 steps and no resolver twice. Positions and named users
 * are checked against the company by the service.
 */
export function flowStructureErrors(steps: readonly FlowStep[]): FlowFieldError[] {
  const errors: FlowFieldError[] = [];
  if (steps.length < 1 || steps.length > MAX_FLOW_STEPS) {
    errors.push({ path: 'steps', code: 'too_many_steps', message: 'A flow has 1 to 5 steps.' });
  }
  const seen = new Set<string>();
  steps.forEach((step, index) => {
    const key = resolverKey(step.resolver);
    if (seen.has(key)) {
      errors.push({
        path: `steps.${index}.resolver`,
        code: 'duplicate_step',
        message: 'The same approver rule appears twice.',
      });
    }
    seen.add(key);
  });
  return errors;
}

/** Whether a step's result can change when the manager tree, positions or roles change. */
export function dependsOnStructure(resolver: StepResolver): boolean {
  return resolver.type !== 'user';
}

function unique(ids: readonly string[]): string[] {
  return [...new Set(ids)].sort();
}
