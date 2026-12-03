import { z } from 'zod';
import type { ImportRowError } from '../../db/schema';
import { normalizePhone } from '../../iam/users/person-data';
import { contractEndDateProblem } from '../employment-rules';
import {
  EMPLOYMENT_TYPE_LABELS,
  IMPORT_COLUMNS,
  type ImportColumn,
  type ImportRowErrorCode,
  matchEnum,
  WORK_ARRANGEMENT_LABELS,
} from './import-columns';

/** A spreadsheet cell as the readers return it (CSV cells are always text). */
export type CellValue = string | number | boolean | Date | null;

/** The normalized values of a row, by column (codes and `YYYY-MM-DD` dates; `null` when empty). */
export type ImportValues = Record<ImportColumn, string | null>;

export interface NormalizedRow {
  readonly rowNo: number;
  /** The cells as text, in the file's column order (for the error report). */
  readonly cells: string[];
  readonly values: ImportValues;
  readonly errors: ImportRowError[];
}

/** What the database says about the rows (PPL-01 checks), read in the company's tenant context. */
export interface ImportLookups {
  /** Existing accounts by lower-cased email, and whether they have an active employment here. */
  readonly accounts: ReadonlyMap<string, { readonly activeHere: boolean }>;
  /** Active employees of the company by employee number. */
  readonly activeEmployeeNos: ReadonlySet<string>;
  /** Departments, positions and work locations of the company by upper-case code. */
  readonly departments: ReadonlyMap<string, { readonly archived: boolean }>;
  readonly positions: ReadonlyMap<string, { readonly archived: boolean }>;
  readonly locations: ReadonlyMap<string, { readonly archived: boolean }>;
}

export interface CheckedRow extends NormalizedRow {
  readonly status: 'valid' | 'invalid';
  /** The email belongs to an existing account, which the row links ("akun terhubung"). */
  readonly linkedAccount: boolean;
}

const emailSchema = z.email().max(320);

/** A cell as text: trimmed strings, whole numbers without decimals, dates as `YYYY-MM-DD`. */
export function cellText(value: CellValue): string {
  if (value === null) {
    return '';
  }
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? '' : isoDate(value);
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? String(value) : '';
  }
  return String(value).trim();
}

/**
 * A date cell (PPL-04): a real spreadsheet date, `YYYY-MM-DD`, `DD/MM/YYYY`, or an Excel serial
 * number (a date cell without a date format). `null` when empty, `'invalid'` otherwise.
 */
export function parseImportDate(value: CellValue): string | null | 'invalid' {
  if (value === null || (typeof value === 'string' && value.trim() === '')) {
    return null;
  }
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? 'invalid' : isoDate(value);
  }
  if (typeof value === 'number') {
    // Excel's 1900 date system: day 1 is 1900-01-01, with the 1900 leap-year bug (epoch 1899-12-30).
    if (!Number.isInteger(value) || value < 1 || value > 2_958_465) {
      return 'invalid';
    }
    return isoDate(new Date(Date.UTC(1899, 11, 30) + value * 86_400_000));
  }
  if (typeof value !== 'string') {
    return 'invalid';
  }
  const text = value.trim();
  const iso = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(text);
  const local = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(text);
  const parts = iso
    ? { year: iso[1], month: iso[2], day: iso[3] }
    : local
      ? { year: local[3], month: local[2], day: local[1] }
      : undefined;
  if (parts === undefined) {
    return 'invalid';
  }
  const year = Number(parts.year);
  const month = Number(parts.month);
  const day = Number(parts.day);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    year < 1900 ||
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return 'invalid';
  }
  return isoDate(date);
}

/**
 * A phone cell, normalized like PPL-01 (`08…` becomes `+628…`). Spreadsheets drop the leading zero
 * of numbers typed as numbers, so a bare `8…` is read as `08…` and a bare `62…` as `+62…`.
 */
export function parseImportPhone(value: CellValue): string | null | 'invalid' {
  const text = cellText(value);
  if (text === '') {
    return null;
  }
  const digits = text.replace(/[\s.\-()]/g, '');
  const candidate = /^8\d{7,12}$/.test(digits)
    ? `0${digits}`
    : /^62\d{8,13}$/.test(digits)
      ? `+${digits}`
      : text;
  return normalizePhone(candidate) ?? 'invalid';
}

/** Reads and normalizes one data row; field errors are `{ field, code }` (PPL-04). */
export function normalizeRow(
  rowNo: number,
  cells: readonly CellValue[],
  indexOf: ReadonlyMap<ImportColumn, number>,
): NormalizedRow {
  const errors: ImportRowError[] = [];
  const fail = (field: ImportColumn, code: ImportRowErrorCode) => {
    errors.push({ field, code });
  };
  const cell = (column: ImportColumn): CellValue => {
    const index = indexOf.get(column);
    return index === undefined ? null : (cells[index] ?? null);
  };
  const text = (column: ImportColumn): string | null => {
    const value = cellText(cell(column));
    return value === '' ? null : value;
  };
  const values = Object.fromEntries(IMPORT_COLUMNS.map((column) => [column, null])) as ImportValues;

  const email = text('email');
  if (email === null) {
    fail('email', 'required');
  } else if (!emailSchema.safeParse(email).success) {
    fail('email', 'invalid_email');
  } else {
    values.email = email;
  }

  const fullName = text('nama_lengkap');
  if (fullName === null) {
    fail('nama_lengkap', 'required');
  } else if (fullName.length < 2 || fullName.length > 120) {
    fail('nama_lengkap', 'invalid_length');
  } else {
    values.nama_lengkap = fullName;
  }

  const phone = parseImportPhone(cell('telepon'));
  if (phone === 'invalid') {
    fail('telepon', 'invalid_phone');
  } else {
    values.telepon = phone;
  }

  const employeeNo = text('nomor_pegawai');
  if (employeeNo === null) {
    fail('nomor_pegawai', 'required');
  } else if (employeeNo.length > 30) {
    fail('nomor_pegawai', 'invalid_length');
  } else {
    values.nomor_pegawai = employeeNo;
  }

  for (const [column, labels] of [
    ['jenis_kepegawaian', EMPLOYMENT_TYPE_LABELS],
    ['pengaturan_kerja', WORK_ARRANGEMENT_LABELS],
  ] as const) {
    const raw = text(column);
    const code = raw === null ? null : matchEnum<string>(labels, raw);
    if (raw === null) {
      fail(column, 'required');
    } else if (code === null) {
      fail(column, 'invalid_value');
    } else {
      values[column] = code;
    }
  }

  for (const column of ['kode_departemen', 'kode_jabatan', 'kode_lokasi'] as const) {
    values[column] = text(column)?.toUpperCase() ?? null;
  }
  const managerNo = text('nomor_pegawai_atasan');
  if (managerNo !== null && managerNo.length > 30) {
    fail('nomor_pegawai_atasan', 'invalid_length');
  } else {
    values.nomor_pegawai_atasan = managerNo;
  }

  const joinDate = parseImportDate(cell('tanggal_bergabung'));
  if (joinDate === null) {
    fail('tanggal_bergabung', 'required');
  } else if (joinDate === 'invalid') {
    fail('tanggal_bergabung', 'invalid_date');
  } else {
    values.tanggal_bergabung = joinDate;
  }
  const contractEnd = parseImportDate(cell('tanggal_akhir_kontrak'));
  if (contractEnd === 'invalid') {
    fail('tanggal_akhir_kontrak', 'invalid_date');
  } else {
    values.tanggal_akhir_kontrak = contractEnd;
  }
  const employmentType = values.jenis_kepegawaian;
  if (
    values.tanggal_akhir_kontrak !== null &&
    employmentType !== null &&
    values.tanggal_bergabung !== null &&
    contractEndDateProblem(
      employmentType as Parameters<typeof contractEndDateProblem>[0],
      values.tanggal_bergabung,
      values.tanggal_akhir_kontrak,
    ) !== null
  ) {
    fail('tanggal_akhir_kontrak', 'contract_end_date_invalid');
  }

  return { rowNo, cells: cells.map(cellText), values, errors };
}

/** Whether every cell of a row is empty (such rows are left out). */
export function isEmptyRow(cells: readonly CellValue[]): boolean {
  return cells.every((value) => cellText(value) === '');
}

/**
 * The PPL-01 checks of every row against the company and against the other rows of the file
 * (PPL-04): duplicates in the file, existing employments and numbers, structure codes, managers
 * (an active employee, or another valid row of the file; no cycles inside the file).
 */
export function checkRows(rows: readonly NormalizedRow[], lookups: ImportLookups): CheckedRow[] {
  const errors = new Map(rows.map((row) => [row.rowNo, [...row.errors]]));
  const fail = (row: NormalizedRow, field: ImportColumn, code: ImportRowErrorCode) => {
    const list = errors.get(row.rowNo) ?? [];
    if (!list.some((error) => error.field === field && error.code === code)) {
      list.push({ field, code });
    }
    errors.set(row.rowNo, list);
  };

  // Duplicates inside the file: every occurrence is invalid.
  for (const [column, key] of [
    ['email', (value: string) => value.toLowerCase()],
    ['nomor_pegawai', (value: string) => value],
  ] as const) {
    const seen = new Map<string, NormalizedRow[]>();
    for (const row of rows) {
      const value = row.values[column];
      if (value !== null) {
        seen.set(key(value), [...(seen.get(key(value)) ?? []), row]);
      }
    }
    for (const group of seen.values()) {
      if (group.length > 1) {
        for (const row of group) {
          fail(row, column, 'duplicate_in_file');
        }
      }
    }
  }

  for (const row of rows) {
    const { values } = row;
    const account =
      values.email === null ? undefined : lookups.accounts.get(values.email.toLowerCase());
    if (account?.activeHere === true) {
      fail(row, 'email', 'already_active');
    }
    if (values.nomor_pegawai !== null && lookups.activeEmployeeNos.has(values.nomor_pegawai)) {
      fail(row, 'nomor_pegawai', 'employee_no_taken');
    }
    for (const [column, map, prefix] of [
      ['kode_departemen', lookups.departments, 'department'],
      ['kode_jabatan', lookups.positions, 'position'],
      ['kode_lokasi', lookups.locations, 'location'],
    ] as const) {
      const code = values[column];
      if (code !== null) {
        const found = map.get(code);
        if (found === undefined) {
          fail(row, column, `${prefix}_not_found`);
        } else if (found.archived) {
          fail(row, column, `${prefix}_archived`);
        }
      }
    }
  }

  // Managers: an active employee first, else another row of the file.
  const rowByNo = new Map<string, NormalizedRow>();
  for (const row of rows) {
    if (row.values.nomor_pegawai !== null && !rowByNo.has(row.values.nomor_pegawai)) {
      rowByNo.set(row.values.nomor_pegawai, row);
    }
  }
  const managerRow = new Map<number, number>();
  for (const row of rows) {
    const managerNo = row.values.nomor_pegawai_atasan;
    if (managerNo === null) {
      continue;
    }
    if (managerNo === row.values.nomor_pegawai) {
      fail(row, 'nomor_pegawai_atasan', 'manager_invalid');
    } else if (lookups.activeEmployeeNos.has(managerNo)) {
      // An existing employee: PPL-01 checks it again when the row is created.
    } else {
      const target = rowByNo.get(managerNo);
      if (target === undefined) {
        fail(row, 'nomor_pegawai_atasan', 'manager_not_found');
      } else {
        managerRow.set(row.rowNo, target.rowNo);
      }
    }
  }
  for (const rowNo of rowsInManagerCycles(managerRow)) {
    const row = rows.find((item) => item.rowNo === rowNo);
    if (row !== undefined) {
      fail(row, 'nomor_pegawai_atasan', 'manager_cycle');
    }
  }
  // A row whose manager row cannot be imported cannot be imported either.
  let changed = true;
  while (changed) {
    changed = false;
    for (const [rowNo, targetNo] of managerRow) {
      const row = rows.find((item) => item.rowNo === rowNo);
      if (
        row !== undefined &&
        (errors.get(targetNo)?.length ?? 0) > 0 &&
        (errors.get(rowNo)?.length ?? 0) === 0
      ) {
        fail(row, 'nomor_pegawai_atasan', 'manager_invalid');
        changed = true;
      }
    }
  }

  return rows.map((row) => {
    const rowErrors = errors.get(row.rowNo) ?? [];
    const valid = rowErrors.length === 0;
    return {
      ...row,
      errors: rowErrors,
      status: valid ? 'valid' : 'invalid',
      linkedAccount:
        valid && row.values.email !== null && lookups.accounts.has(row.values.email.toLowerCase()),
    };
  });
}

/** Rows that lie on a cycle of in-file managers (row → its manager's row). */
export function rowsInManagerCycles(managerRow: ReadonlyMap<number, number>): Set<number> {
  const onCycle = new Set<number>();
  for (const start of managerRow.keys()) {
    const path: number[] = [];
    const seen = new Set<number>();
    let current: number | undefined = start;
    while (current !== undefined && !seen.has(current)) {
      seen.add(current);
      path.push(current);
      current = managerRow.get(current);
    }
    if (current !== undefined) {
      for (const rowNo of path.slice(path.indexOf(current))) {
        onCycle.add(rowNo);
      }
    }
  }
  return onCycle;
}

function isoDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}
