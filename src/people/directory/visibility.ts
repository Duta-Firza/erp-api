/** How far up the reporting line a manager still counts (PPL-03), and how deep "Tim saya" goes. */
export const MANAGER_CHAIN_DEPTH = 10;

export interface EmploymentFieldsViewer {
  /** The viewer's active employment in the company, if any. */
  readonly employeeId: string | null;
  /** Whether the viewer holds `people.employee.read` in the company. */
  readonly canReadEmployees: boolean;
}

/**
 * The field-visibility rule of the directory profile (PPL-03): the employment fields (employee
 * number, type, arrangement, join and contract end dates) are shown to the person themselves, to a
 * manager above them (walked up to {@link MANAGER_CHAIN_DEPTH} levels) and to holders of
 * `people.employee.read`. Everybody else sees the public fields only.
 *
 * `managerChain` is the target's managers, nearest first, as far as the walk went.
 */
export function canSeeEmploymentFields(
  viewer: EmploymentFieldsViewer,
  targetEmployeeId: string,
  managerChain: readonly string[],
): boolean {
  if (viewer.canReadEmployees) {
    return true;
  }
  if (viewer.employeeId === null) {
    return false;
  }
  return (
    viewer.employeeId === targetEmployeeId ||
    managerChain.slice(0, MANAGER_CHAIN_DEPTH).includes(viewer.employeeId)
  );
}

/**
 * Whether a profile is visible at all (PPL-03 clarification): active employees to every member;
 * ended ones only to holders of `people.employee.read` (others get `404`).
 */
export function canSeeProfile(
  status: 'active' | 'ended',
  viewer: Pick<EmploymentFieldsViewer, 'canReadEmployees'>,
): boolean {
  return status === 'active' || viewer.canReadEmployees;
}
