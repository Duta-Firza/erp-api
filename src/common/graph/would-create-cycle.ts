/**
 * True when making `parentId` the parent of `id` would create a cycle (including pointing a node
 * at itself). `parentOf` maps every node to its current parent. Used for company parents (ORG-02),
 * department parents (ORG-05) and managers (PPL-01).
 */
export function wouldCreateCycle(
  id: string,
  parentId: string,
  parentOf: ReadonlyMap<string, string | null>,
): boolean {
  const seen = new Set<string>();
  let current: string | null | undefined = parentId;
  while (current !== null && current !== undefined) {
    if (current === id) {
      return true;
    }
    if (seen.has(current)) {
      // An existing cycle elsewhere: stop rather than loop forever.
      return true;
    }
    seen.add(current);
    current = parentOf.get(current);
  }
  return false;
}
