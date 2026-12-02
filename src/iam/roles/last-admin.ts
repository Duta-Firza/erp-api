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

/** A Group Super Admin assignment and whether its account is active (IAM-04). */
export interface SuperAdminHolder {
  readonly assignmentId: string;
  readonly userId: string;
  readonly active: boolean;
}

/**
 * IAM-04: only Group Super Admins whose account is active count. Removing the assignment of the
 * last active one is refused (IAM-05 `LAST_SUPER_ADMIN`); removing a disabled holder's is not.
 */
export function removesLastActiveSuperAdmin(
  holders: readonly SuperAdminHolder[],
  removingAssignmentId: string,
): boolean {
  return removesLastHolder(
    holders.filter((holder) => holder.active).map((holder) => holder.assignmentId),
    removingAssignmentId,
  );
}

/** IAM-04: disabling the account of the last active Group Super Admin is refused. */
export function disablesLastActiveSuperAdmin(
  holders: readonly SuperAdminHolder[],
  userId: string,
): boolean {
  const active = new Set(holders.filter((holder) => holder.active).map((holder) => holder.userId));
  return active.has(userId) && active.size <= 1;
}
