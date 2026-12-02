/**
 * The last-admin rules (IAM-05). Removing an assignment is refused when it is the only remaining
 * holder of the role in its scope: the last Group Super Admin always, the last Company Admin unless
 * a Group Super Admin removes it.
 */
export function removesLastHolder(
  holderAssignmentIds: readonly string[],
  removingId: string,
): boolean {
  return holderAssignmentIds.includes(removingId) && holderAssignmentIds.length <= 1;
}
