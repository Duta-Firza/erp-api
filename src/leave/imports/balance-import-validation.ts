import {
  BALANCE_IMPORT_COLUMNS,
  type BalanceImportColumn,
  type BalanceImportRowError,
  type BalanceImportRowErrorCode,
} from '../../db/schema';
import { headerKey } from '../../people/imports/import-columns';
import { type CellValue, cellText, parseImportDate } from '../../people/imports/import-validation';
import { isHalfStep, MAX_ADJUSTMENT_DAYS } from '../admin/admin-rules';
import { round2 } from '../ledger/ledger-rules';

/** Columns the file must have (`IMPORT_MISSING_COLUMNS` otherwise). */
export const REQUIRED_BALANCE_COLUMNS: readonly BalanceImportColumn[] = [
  'nomor_pegawai',
  'kode_cuti',
  'saldo',
];

/** At most this many data rows per file (LEV-08). */
export const MAX_BALANCE_IMPORT_ROWS = 5000;

/** The note of an opening balance written without `catatan` (at least 10 characters). */
export const DEFAULT_OPENING_NOTE = 'Saldo awal dari impor';

/** The normalized values of a row: numbers as decimal text, dates `YYYY-MM-DD`, null when empty. */
export type BalanceImportValues = Record<BalanceImportColumn, string | null>;

export interface NormalizedBalanceRow {
  readonly rowNo: number;
  /** The cells as text, in the file's column order (for the error report). */
  readonly cells: string[];
  readonly values: BalanceImportValues;
  readonly errors: BalanceImportRowError[];
}

/** What the database says about the rows, read in the company's tenant context. */
export interface BalanceImportLookups {
  /** Active employees of the company by employee number. */
  readonly employees: ReadonlyMap<string, { readonly id: string }>;
  /** Leave types of the company by upper-case code; archived ones are left out. */
  readonly types: ReadonlyMap<string, { readonly id: string; readonly tracked: boolean }>;
  /** `employeeId|leaveTypeId` pairs that already have an opening balance. */
  readonly openingBalances: ReadonlySet<string>;
}

export interface CheckedBalanceRow extends NormalizedBalanceRow {
  readonly status: 'valid' | 'invalid';
  readonly employeeId: string | null;
  readonly leaveTypeId: string | null;
}

/** Maps a header row to the columns and lists the required columns that are missing. */
export function mapBalanceHeaders(headers: readonly string[]): {
  readonly indexOf: ReadonlyMap<BalanceImportColumn, number>;
  readonly missing: BalanceImportColumn[];
} {
  const byKey = new Map(BALANCE_IMPORT_COLUMNS.map((column) => [headerKey(column), column]));
  const indexOf = new Map<BalanceImportColumn, number>();
  headers.forEach((header, index) => {
    const column = byKey.get(headerKey(header));
    if (column !== undefined && !indexOf.has(column)) {
      indexOf.set(column, index);
    }
  });
  return {
    indexOf,
    missing: REQUIRED_BALANCE_COLUMNS.filter((column) => !indexOf.has(column)),
  };
}

/**
 * A day amount cell (LEV-08): a number cell, or text with a decimal comma or dot ("1,5", "1.5",
 * "-2"). `null` when empty, `'invalid'` otherwise.
 */
export function parseImportNumber(value: CellValue): number | null | 'invalid' {
  if (value === null) {
    return null;
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : 'invalid';
  }
  if (typeof value !== 'string') {
    return 'invalid';
  }
  const text = value.trim().replace(/\s+/g, '').replace(/^[−–]/, '-');
  if (text === '') {
    return null;
  }
  if (!/^[+-]?\d+([.,]\d+)?$/.test(text)) {
    return 'invalid';
  }
  return Number(text.replace(',', '.'));
}

/** Reads and normalizes one data row; field errors are `{ field, code }` (LEV-08). */
export function normalizeBalanceRow(
  rowNo: number,
  cells: readonly CellValue[],
  indexOf: ReadonlyMap<BalanceImportColumn, number>,
  leaveStartDate: string,
): NormalizedBalanceRow {
  const errors: BalanceImportRowError[] = [];
  const fail = (field: BalanceImportColumn, code: BalanceImportRowErrorCode) => {
    errors.push({ field, code });
  };
  const cell = (column: BalanceImportColumn): CellValue => {
    const index = indexOf.get(column);
    return index === undefined ? null : (cells[index] ?? null);
  };
  const text = (column: BalanceImportColumn): string | null => {
    const value = cellText(cell(column));
    return value === '' ? null : value;
  };
  const values = Object.fromEntries(
    BALANCE_IMPORT_COLUMNS.map((column) => [column, null]),
  ) as BalanceImportValues;

  const employeeNo = text('nomor_pegawai');
  if (employeeNo === null) {
    fail('nomor_pegawai', 'required');
  } else if (employeeNo.length > 30) {
    fail('nomor_pegawai', 'invalid_length');
  } else {
    values.nomor_pegawai = employeeNo;
  }

  const code = text('kode_cuti')?.toUpperCase() ?? null;
  if (code === null) {
    fail('kode_cuti', 'required');
  } else if (code.length > 30) {
    fail('kode_cuti', 'invalid_length');
  } else {
    values.kode_cuti = code;
  }

  const amount = (column: 'saldo' | 'saldo_terbawa', min: number, max: number) => {
    const parsed = parseImportNumber(cell(column));
    if (parsed === null) {
      return null;
    }
    if (parsed === 'invalid') {
      fail(column, 'invalid_number');
      return null;
    }
    if (parsed < min || parsed > max) {
      fail(column, 'out_of_range');
      return null;
    }
    if (!isHalfStep(parsed)) {
      fail(column, 'invalid_step');
      return null;
    }
    values[column] = String(round2(parsed));
    return parsed;
  };
  const balance = amount('saldo', -MAX_ADJUSTMENT_DAYS, MAX_ADJUSTMENT_DAYS);
  if (balance === null && !errors.some((error) => error.field === 'saldo')) {
    fail('saldo', 'required');
  }
  const carried = amount('saldo_terbawa', 0, Math.max(balance ?? MAX_ADJUSTMENT_DAYS, 0));

  const expiresOn = parseImportDate(cell('terbawa_berlaku_sampai'));
  if (expiresOn === 'invalid') {
    fail('terbawa_berlaku_sampai', 'invalid_date');
  } else if (expiresOn !== null && expiresOn < leaveStartDate) {
    fail('terbawa_berlaku_sampai', 'before_start_date');
  } else if (carried !== null && carried > 0) {
    // Only carried days expire; the date is ignored without them.
    values.terbawa_berlaku_sampai = expiresOn;
  }

  const note = text('catatan');
  if (note !== null && note.length > 500) {
    fail('catatan', 'invalid_length');
  } else {
    values.catatan = note;
  }

  return { rowNo, cells: cells.map(cellText), values, errors };
}

/**
 * The checks of every row against the company and the other rows (LEV-08): an active employee
 * number, an active tracked type code, no duplicate employee and type in the file (every
 * occurrence is invalid), and no opening balance already recorded.
 */
export function checkBalanceRows(
  rows: readonly NormalizedBalanceRow[],
  lookups: BalanceImportLookups,
): CheckedBalanceRow[] {
  const counts = new Map<string, number>();
  for (const row of rows) {
    const { nomor_pegawai: no, kode_cuti: code } = row.values;
    if (no !== null && code !== null) {
      counts.set(`${no}|${code}`, (counts.get(`${no}|${code}`) ?? 0) + 1);
    }
  }
  return rows.map((row) => {
    const errors = [...row.errors];
    const fail = (field: BalanceImportColumn, code: BalanceImportRowErrorCode) => {
      errors.push({ field, code });
    };
    const { nomor_pegawai: no, kode_cuti: code } = row.values;
    if (no !== null && code !== null && (counts.get(`${no}|${code}`) ?? 0) > 1) {
      fail('nomor_pegawai', 'duplicate_in_file');
    }
    const employee = no === null ? undefined : lookups.employees.get(no);
    if (no !== null && employee === undefined) {
      fail('nomor_pegawai', 'employee_not_found');
    }
    const type = code === null ? undefined : lookups.types.get(code);
    if (code !== null) {
      if (type === undefined) {
        fail('kode_cuti', 'leave_type_not_found');
      } else if (!type.tracked) {
        fail('kode_cuti', 'leave_type_not_tracked');
      }
    }
    if (
      employee !== undefined &&
      type?.tracked === true &&
      lookups.openingBalances.has(`${employee.id}|${type.id}`)
    ) {
      fail('saldo', 'opening_balance_exists');
    }
    return {
      ...row,
      errors,
      status: errors.length === 0 ? 'valid' : 'invalid',
      employeeId: employee?.id ?? null,
      leaveTypeId: type?.id ?? null,
    };
  });
}

/** Whether every cell of a row is empty (such rows are left out). */
export function isEmptyBalanceRow(cells: readonly CellValue[]): boolean {
  return cells.every((value) => cellText(value) === '');
}
