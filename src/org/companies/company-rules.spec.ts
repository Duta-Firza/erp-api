import { describe, expect, it } from 'vitest';
import { companyCodeProblem, isValidTaxId, normalizeTaxId } from './company-rules';

describe('companyCodeProblem', () => {
  it.each(['DF', 'DF18', 'DFT', 'DSAI', 'ADIGSI', 'A1', 'ABCDEFGHIJ'])('accepts %s', (code) => {
    expect(companyCodeProblem(code)).toBeNull();
  });

  it.each(['df18', 'Df', 'D', '1DF', 'ABCDEFGHIJK', 'DF-18', 'DF 18', '', 'DÉ'])(
    'refuses the malformed or lower-case code %j',
    (code) => {
      expect(companyCodeProblem(code)).toBe('COMPANY_CODE_INVALID');
    },
  );

  it.each([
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
    'ACCOUNT',
    'ACTIVATE',
    'DEV',
    'HELP',
    'PRIVACY',
  ])('refuses the reserved code %s', (code) => {
    expect(companyCodeProblem(code)).toBe('COMPANY_CODE_RESERVED');
  });
});

describe('NPWP', () => {
  it('strips dots, dashes and spaces before validation', () => {
    expect(normalizeTaxId('01.234.567.8-901.000')).toBe('012345678901000');
    expect(normalizeTaxId('0123 4567 8901 2345')).toBe('0123456789012345');
    expect(isValidTaxId('012345678901000')).toBe(true);
    expect(isValidTaxId('0123456789012345')).toBe(true);
  });

  it.each(['12345678901234', '12345678901234567', '01234567890100A'])('refuses %s', (value) => {
    expect(isValidTaxId(normalizeTaxId(value))).toBe(false);
  });
});
