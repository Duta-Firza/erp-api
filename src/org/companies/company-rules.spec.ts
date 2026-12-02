import { describe, expect, it } from 'vitest';
import {
  companyCodeProblem,
  isValidTaxId,
  normalizeTaxId,
  wouldCreateCycle,
} from './company-rules';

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

describe('wouldCreateCycle', () => {
  const parentOf = new Map<string, string | null>([
    ['A', null],
    ['B', 'A'],
    ['C', 'B'],
    ['D', null],
  ]);

  it('refuses a company as its own parent', () => {
    expect(wouldCreateCycle('A', 'A', parentOf)).toBe(true);
  });

  it('refuses A → B → A and longer cycles', () => {
    expect(wouldCreateCycle('A', 'B', parentOf)).toBe(true);
    expect(wouldCreateCycle('A', 'C', parentOf)).toBe(true);
  });

  it('accepts a parent outside the subtree', () => {
    expect(wouldCreateCycle('C', 'D', parentOf)).toBe(false);
    expect(wouldCreateCycle('D', 'C', parentOf)).toBe(false);
  });

  it('stops on a cycle that already exists elsewhere', () => {
    const broken = new Map<string, string | null>([
      ['X', 'Y'],
      ['Y', 'X'],
    ]);
    expect(wouldCreateCycle('Z', 'X', broken)).toBe(true);
  });
});
