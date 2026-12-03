import { describe, expect, it } from 'vitest';
import { IMPORT_COLUMNS, IMPORT_ROW_ERROR_CODES, LOCALES } from '../../db/schema';
import { describeRowErrors, IMPORT_MESSAGES } from './import-messages';

describe('error report messages (PPL-04)', () => {
  it.each(LOCALES)('has a %s label for every column and a message for every code', (locale) => {
    const messages: { columns: Record<string, string>; codes: Record<string, string> } =
      IMPORT_MESSAGES[locale];
    for (const column of IMPORT_COLUMNS) {
      expect(messages.columns[column]?.trim(), `${locale} column ${column}`).toBeTruthy();
    }
    for (const code of IMPORT_ROW_ERROR_CODES) {
      expect(messages.codes[code]?.trim(), `${locale} code ${code}`).toBeTruthy();
    }
    expect(Object.keys(messages.codes).sort()).toEqual([...IMPORT_ROW_ERROR_CODES].sort());
    expect(Object.keys(messages.columns).sort()).toEqual([...IMPORT_COLUMNS].sort());
  });

  it('writes <column>: <message> joined by "; " in the given language', () => {
    const errors = [
      { field: 'kode_departemen', code: 'department_not_found' },
      { field: 'email', code: 'required' },
    ] as const;
    expect(describeRowErrors(errors, 'id')).toBe(
      'Kode departemen: Tidak ada departemen dengan kode ini.; Email: Wajib diisi.',
    );
    expect(describeRowErrors(errors, 'en')).toBe(
      'Department code: No department has this code.; Email: Required.',
    );
    expect(describeRowErrors([], 'id')).toBe('');
  });
});
