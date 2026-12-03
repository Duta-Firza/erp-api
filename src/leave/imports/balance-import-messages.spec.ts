import { describe, expect, it } from 'vitest';
import { BALANCE_IMPORT_COLUMNS, BALANCE_IMPORT_ROW_ERROR_CODES } from '../../db/schema';
import { BALANCE_IMPORT_MESSAGES, describeBalanceRowErrors } from './balance-import-messages';

describe('the opening-balance error report text (LEV-08)', () => {
  it('has every column and code in both languages', () => {
    for (const locale of ['id', 'en'] as const) {
      for (const column of BALANCE_IMPORT_COLUMNS) {
        expect(BALANCE_IMPORT_MESSAGES[locale].columns[column]).not.toBe('');
      }
      for (const code of BALANCE_IMPORT_ROW_ERROR_CODES) {
        expect(BALANCE_IMPORT_MESSAGES[locale].codes[code]).not.toBe('');
      }
    }
  });

  it('writes `<column>: <message>` joined by `; `', () => {
    expect(
      describeBalanceRowErrors(
        [
          { field: 'nomor_pegawai', code: 'employee_not_found' },
          { field: 'saldo', code: 'invalid_step' },
        ],
        'en',
      ),
    ).toBe('Employee number: No active employee has this number.; Balance: Use steps of 0.5 days.');
  });
});
