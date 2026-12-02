import { describe, expect, it } from 'vitest';
import { usableDefaultCompany } from './openable-companies';

const DF = '0190a6f0-0000-7000-8000-000000000001';
const DF18 = '0190a6f0-0000-7000-8000-000000000002';

describe('usableDefaultCompany (PPL-02)', () => {
  it('keeps a default the user can still open', () => {
    expect(usableDefaultCompany(DF18, [DF, DF18])).toEqual({
      defaultCompanyId: DF18,
      clear: false,
    });
  });

  it('ignores and clears a default the user can no longer open', () => {
    expect(usableDefaultCompany(DF18, [DF])).toEqual({ defaultCompanyId: null, clear: true });
    expect(usableDefaultCompany(DF18, [])).toEqual({ defaultCompanyId: null, clear: true });
  });

  it('has nothing to do without a default', () => {
    expect(usableDefaultCompany(null, [DF])).toEqual({ defaultCompanyId: null, clear: false });
  });
});
