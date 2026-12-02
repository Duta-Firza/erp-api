import { wouldCreateCycle } from '../common/graph/would-create-cycle';
import { CONTRACT_END_TYPES, type EmploymentType } from '../db/schema';

/** Today's calendar date (`YYYY-MM-DD`) in an IANA timezone. */
export function localDate(timeZone: string, now: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now);
  const part = (type: string) => parts.find((item) => item.type === type)?.value ?? '';
  return `${part('year')}-${part('month')}-${part('day')}`;
}

/**
 * Whether ending an employment with this last working day takes effect at once (PPL-01): an end
 * date today or earlier, in the company timezone. Later dates are closed by the daily job.
 */
export function endsImmediately(endDate: string, today: string): boolean {
  return endDate <= today;
}

/** Whether the daily job closes an employment: the day after its end date has started. */
export function isDueForClosing(endDate: string | null, today: string): boolean {
  return endDate !== null && endDate < today;
}

/** A held position is active while its end date is null or in the future (PPL-01). */
export function isPositionActive(endDate: string | null, today: string): boolean {
  return endDate === null || endDate > today;
}

/**
 * Why a contract end date is not allowed, or `null`: only contract, probation and intern
 * employments carry one, on or after the join date.
 */
export function contractEndDateProblem(
  employmentType: EmploymentType,
  joinDate: string,
  contractEndDate: string | null,
): string | null {
  if (contractEndDate === null) {
    return null;
  }
  if (!CONTRACT_END_TYPES.includes(employmentType)) {
    return 'Only contract, probation and intern employments have a contract end date.';
  }
  return contractEndDate < joinDate ? 'The contract cannot end before the join date.' : null;
}

/** The manager map of a company: employee ID → manager ID, for active employees. */
export type ManagerMap = ReadonlyMap<string, string | null>;

/**
 * Checks a new manager for an employee (PPL-01). `invalid`: not an active employee of the company,
 * or the employee themselves. `cycle`: the employee is above the manager in the reporting line.
 */
export function managerProblem(
  employeeId: string,
  managerId: string,
  managers: ManagerMap,
): 'invalid' | 'cycle' | null {
  if (managerId === employeeId || !managers.has(managerId)) {
    return 'invalid';
  }
  return wouldCreateCycle(employeeId, managerId, managers) ? 'cycle' : null;
}

/**
 * Checks moving every report of a leaving employee to a new manager. The leaving employee leaves
 * the map; the new manager must stay active and must not report (directly or not) to one of them.
 */
export function reassignmentProblem(
  leavingId: string,
  reportIds: readonly string[],
  newManagerId: string,
  managers: ManagerMap,
): 'invalid' | 'cycle' | null {
  if (newManagerId === leavingId || !managers.has(newManagerId)) {
    return 'invalid';
  }
  const after = new Map(managers);
  after.delete(leavingId);
  for (const report of reportIds) {
    after.set(report, newManagerId);
  }
  for (const [id, manager] of after) {
    if (manager === leavingId) {
      after.set(id, null);
    }
  }
  return reportIds.some((report) => wouldCreateCycle(report, newManagerId, after)) ? 'cycle' : null;
}

/**
 * The person-data edit rule (PPL-01): HR may change a person's name and phone only while the account
 * has never signed in and has no other active employment. A Group Super Admin always may.
 */
export function canEditPersonData(input: {
  readonly isGroupSuperAdmin: boolean;
  readonly lastLoginAt: Date | null;
  /** The user's active employments in every company. */
  readonly activeEmploymentCount: number;
  /** Whether the employment being edited is active (and so counted above). */
  readonly thisEmploymentActive: boolean;
}): boolean {
  if (input.isGroupSuperAdmin) {
    return true;
  }
  const others = input.activeEmploymentCount - (input.thisEmploymentActive ? 1 : 0);
  return input.lastLoginAt === null && others <= 0;
}

/**
 * Normalizes a phone number to E.164: spaces, dots, dashes and parentheses are dropped, and an
 * Indonesian national number (`08...`) becomes `+628...`. Returns `null` when the result is not
 * E.164.
 */
export function normalizePhone(input: string): string | null {
  const compact = input.replace(/[\s.\-()]/g, '');
  const international = compact.startsWith('0') ? `+62${compact.slice(1)}` : compact;
  return /^\+[1-9][0-9]{6,14}$/.test(international) ? international : null;
}
