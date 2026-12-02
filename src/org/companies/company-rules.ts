/** Codes that would collide with top-level web routes (ORG-02). */
export const RESERVED_COMPANY_CODES: ReadonlySet<string> = new Set([
  'API',
  'AUTH',
  'GROUP',
  'LOGIN',
  'LOGOUT',
  'ME',
  'SETTINGS',
  'ADMIN',
  'PUBLIC',
  'STATIC',
  'ASSETS',
]);

const CODE_PATTERN = /^[A-Z][A-Z0-9]{1,9}$/;

export type CompanyCodeProblem = 'COMPANY_CODE_INVALID' | 'COMPANY_CODE_RESERVED';

/**
 * Checks a new company code: 2 to 10 characters, an upper-case letter first, then upper-case
 * letters or digits; not reserved. Lower case is invalid (codes are stored upper case).
 */
export function companyCodeProblem(code: string): CompanyCodeProblem | null {
  if (!CODE_PATTERN.test(code)) {
    return 'COMPANY_CODE_INVALID';
  }
  return RESERVED_COMPANY_CODES.has(code) ? 'COMPANY_CODE_RESERVED' : null;
}

/** NPWP input with dots, dashes and spaces stripped. Valid NPWPs are then 15 or 16 digits. */
export function normalizeTaxId(input: string): string {
  return input.replace(/[.\-\s]/g, '');
}

export function isValidTaxId(normalized: string): boolean {
  return /^\d{15,16}$/.test(normalized);
}

/**
 * True when making `parentId` the parent of `companyId` would create a cycle (including pointing a
 * company at itself). `parentOf` maps every company to its current parent.
 */
export function wouldCreateCycle(
  companyId: string,
  parentId: string,
  parentOf: ReadonlyMap<string, string | null>,
): boolean {
  const seen = new Set<string>();
  let current: string | null | undefined = parentId;
  while (current !== null && current !== undefined) {
    if (current === companyId) {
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
