import {
  type EmploymentType,
  IMPORT_COLUMNS,
  type ImportColumn,
  type WorkArrangement,
} from '../../db/schema';

export {
  IMPORT_COLUMNS,
  IMPORT_ROW_ERROR_CODES,
  type ImportColumn,
  type ImportRowErrorCode,
} from '../../db/schema';

/** Columns the file must have (`IMPORT_MISSING_COLUMNS` otherwise). The others may be left out. */
export const REQUIRED_IMPORT_COLUMNS: readonly ImportColumn[] = [
  'email',
  'nama_lengkap',
  'nomor_pegawai',
  'jenis_kepegawaian',
  'pengaturan_kerja',
  'tanggal_bergabung',
];

/** At most this many data rows per file (PPL-04). */
export const MAX_IMPORT_ROWS = 1000;

/** A header matches a column key without regard to case, spaces or underscores. */
export function headerKey(header: string): string {
  return header
    .replace(/^\uFEFF/, '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s_]+/g, '');
}

/**
 * Maps a header row to the columns (the first matching header wins; unknown headers are ignored)
 * and lists the required columns that are missing.
 */
export function mapHeaders(headers: readonly string[]): {
  readonly indexOf: ReadonlyMap<ImportColumn, number>;
  readonly missing: ImportColumn[];
} {
  const byKey = new Map(IMPORT_COLUMNS.map((column) => [headerKey(column), column]));
  const indexOf = new Map<ImportColumn, number>();
  headers.forEach((header, index) => {
    const column = byKey.get(headerKey(header));
    if (column !== undefined && !indexOf.has(column)) {
      indexOf.set(column, index);
    }
  });
  return {
    indexOf,
    missing: REQUIRED_IMPORT_COLUMNS.filter((column) => !indexOf.has(column)),
  };
}

/**
 * The accepted Indonesian labels per code (PPL-04). The first label is the one the template shows;
 * the API code itself is always accepted too. Matching ignores case, spaces and punctuation.
 */
export const EMPLOYMENT_TYPE_LABELS: Readonly<Record<EmploymentType, readonly string[]>> = {
  permanent: ['Tetap (PKWTT)', 'Tetap', 'PKWTT', 'Karyawan tetap'],
  contract: ['Kontrak (PKWT)', 'Kontrak', 'PKWT'],
  probation: ['Percobaan', 'Masa percobaan'],
  intern: ['Magang'],
  freelance: ['Lepas', 'Freelance', 'Pekerja lepas'],
};

export const WORK_ARRANGEMENT_LABELS: Readonly<Record<WorkArrangement, readonly string[]>> = {
  office: ['Kantor', 'WFO'],
  remote: ['Jarak jauh', 'Remote', 'WFH'],
  hybrid: ['Hibrida', 'Hybrid'],
  field: ['Lapangan'],
};

function labelKey(value: string): string {
  return value
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '');
}

/** The code for a label or a code, or `null`. */
export function matchEnum<T extends string>(
  labels: Readonly<Record<T, readonly string[]>>,
  value: string,
): T | null {
  const key = labelKey(value);
  if (key === '') {
    return null;
  }
  for (const [code, names] of Object.entries(labels) as [T, readonly string[]][]) {
    if (labelKey(code) === key || names.some((name) => labelKey(name) === key)) {
      return code;
    }
  }
  return null;
}
