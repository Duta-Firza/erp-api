import { describe, expect, it } from 'vitest';
import {
  EMPLOYMENT_TYPE_LABELS,
  headerKey,
  IMPORT_COLUMNS,
  mapHeaders,
  matchEnum,
  WORK_ARRANGEMENT_LABELS,
} from './import-columns';
import {
  type CellValue,
  checkRows,
  type ImportLookups,
  isEmptyRow,
  normalizeRow,
  parseImportDate,
  parseImportPhone,
  rowsInManagerCycles,
} from './import-validation';

const { indexOf } = mapHeaders([...IMPORT_COLUMNS]);

/** A valid row in template column order, with overrides by column. */
function row(overrides: Partial<Record<(typeof IMPORT_COLUMNS)[number], CellValue>> = {}) {
  const base: Record<string, CellValue> = {
    email: 'andi@example.test',
    nama_lengkap: 'Andi Pratama',
    telepon: '0812 1111 2222',
    nomor_pegawai: 'E-001',
    jenis_kepegawaian: 'Tetap (PKWTT)',
    pengaturan_kerja: 'Kantor',
    kode_departemen: 'ops',
    kode_jabatan: 'OPS-MGR',
    nomor_pegawai_atasan: null,
    kode_lokasi: 'HQ',
    tanggal_bergabung: '2026-01-05',
    tanggal_akhir_kontrak: null,
    ...overrides,
  };
  return IMPORT_COLUMNS.map((column) => base[column] ?? null);
}

const lookups: ImportLookups = {
  accounts: new Map([
    ['linked@example.test', { activeHere: false }],
    ['active@example.test', { activeHere: true }],
  ]),
  activeEmployeeNos: new Set(['E-900']),
  departments: new Map([
    ['OPS', { archived: false }],
    ['OLD', { archived: true }],
  ]),
  positions: new Map([['OPS-MGR', { archived: false }]]),
  locations: new Map([['HQ', { archived: false }]]),
};

const check = (...rows: CellValue[][]) =>
  checkRows(
    rows.map((cells, index) => normalizeRow(index + 2, cells, indexOf)),
    lookups,
  );

describe('header matching (PPL-04)', () => {
  it('ignores case, spaces and underscores, and unknown columns', () => {
    expect(headerKey(' Nama Lengkap ')).toBe(headerKey('nama_lengkap'));
    expect(headerKey('\uFEFFEMAIL')).toBe('email');
    const mapped = mapHeaders(['Catatan', 'EMAIL', 'Nama Lengkap', 'nomorPegawai']);
    expect(mapped.indexOf.get('email')).toBe(1);
    expect(mapped.indexOf.get('nama_lengkap')).toBe(2);
    expect(mapped.indexOf.get('nomor_pegawai')).toBe(3);
    expect(mapped.missing).toEqual(['jenis_kepegawaian', 'pengaturan_kerja', 'tanggal_bergabung']);
  });

  it('needs no optional column', () => {
    expect(
      mapHeaders([
        'email',
        'nama_lengkap',
        'nomor_pegawai',
        'jenis_kepegawaian',
        'pengaturan_kerja',
        'tanggal_bergabung',
      ]).missing,
    ).toEqual([]);
  });
});

describe('enum labels and codes', () => {
  it.each([
    ['Tetap (PKWTT)', 'permanent'],
    ['tetap', 'permanent'],
    ['PKWT', 'contract'],
    ['kontrak', 'contract'],
    ['Masa Percobaan', 'probation'],
    ['MAGANG', 'intern'],
    ['lepas', 'freelance'],
    ['contract', 'contract'],
  ])('reads the employment type %s', (input, expected) => {
    expect(matchEnum(EMPLOYMENT_TYPE_LABELS, input)).toBe(expected);
  });

  it.each([
    ['Kantor', 'office'],
    ['jarak jauh', 'remote'],
    ['WFH', 'remote'],
    ['Hibrida', 'hybrid'],
    ['field', 'field'],
  ])('reads the work arrangement %s', (input, expected) => {
    expect(matchEnum(WORK_ARRANGEMENT_LABELS, input)).toBe(expected);
  });

  it('refuses unknown values', () => {
    expect(matchEnum(EMPLOYMENT_TYPE_LABELS, 'harian')).toBeNull();
    expect(matchEnum(WORK_ARRANGEMENT_LABELS, '')).toBeNull();
  });
});

describe('parseImportDate', () => {
  it('reads real date cells, ISO and Indonesian text dates, and Excel serials', () => {
    expect(parseImportDate(new Date(Date.UTC(2026, 0, 5)))).toBe('2026-01-05');
    expect(parseImportDate('2026-01-05')).toBe('2026-01-05');
    expect(parseImportDate('5/1/2026')).toBe('2026-01-05');
    expect(parseImportDate('05/01/2026')).toBe('2026-01-05');
    expect(parseImportDate(46027)).toBe('2026-01-05');
    expect(parseImportDate(null)).toBeNull();
    expect(parseImportDate('  ')).toBeNull();
  });

  it.each(['2026-02-30', '31/04/2026', '2026/01/05', 'kemarin', '1/13/2026', 0.5, -3, true])(
    'refuses %j',
    (input) => {
      expect(parseImportDate(input)).toBe('invalid');
    },
  );
});

describe('parseImportPhone', () => {
  it('normalizes like PPL-01, also when a spreadsheet dropped the leading zero', () => {
    expect(parseImportPhone('0812-1111-2222')).toBe('+6281211112222');
    expect(parseImportPhone(81211112222)).toBe('+6281211112222');
    expect(parseImportPhone('6281211112222')).toBe('+6281211112222');
    expect(parseImportPhone('+62 812 1111 2222')).toBe('+6281211112222');
    expect(parseImportPhone('')).toBeNull();
    expect(parseImportPhone('12345')).toBe('invalid');
  });
});

describe('normalizeRow (PPL-04)', () => {
  it('normalizes a valid row', () => {
    const result = normalizeRow(2, row(), indexOf);
    expect(result.errors).toEqual([]);
    expect(result.values).toMatchObject({
      email: 'andi@example.test',
      telepon: '+6281211112222',
      jenis_kepegawaian: 'permanent',
      pengaturan_kerja: 'office',
      kode_departemen: 'OPS',
      tanggal_bergabung: '2026-01-05',
    });
    expect(result.cells[2]).toBe('0812 1111 2222');
  });

  it('reports each problem as { field, code }', () => {
    const result = normalizeRow(
      3,
      row({
        email: 'not-an-email',
        nama_lengkap: 'A',
        telepon: '123',
        nomor_pegawai: null,
        jenis_kepegawaian: 'harian',
        pengaturan_kerja: null,
        tanggal_bergabung: '30/02/2026',
        tanggal_akhir_kontrak: 'nanti',
      }),
      indexOf,
    );
    expect(result.errors).toEqual([
      { field: 'email', code: 'invalid_email' },
      { field: 'nama_lengkap', code: 'invalid_length' },
      { field: 'telepon', code: 'invalid_phone' },
      { field: 'nomor_pegawai', code: 'required' },
      { field: 'jenis_kepegawaian', code: 'invalid_value' },
      { field: 'pengaturan_kerja', code: 'required' },
      { field: 'tanggal_bergabung', code: 'invalid_date' },
      { field: 'tanggal_akhir_kontrak', code: 'invalid_date' },
    ]);
  });

  it('checks the contract end date against the type and the join date', () => {
    const permanent = normalizeRow(2, row({ tanggal_akhir_kontrak: '2027-01-01' }), indexOf);
    expect(permanent.errors).toEqual([
      { field: 'tanggal_akhir_kontrak', code: 'contract_end_date_invalid' },
    ]);
    const before = normalizeRow(
      2,
      row({ jenis_kepegawaian: 'Kontrak', tanggal_akhir_kontrak: '2025-12-31' }),
      indexOf,
    );
    expect(before.errors).toEqual([
      { field: 'tanggal_akhir_kontrak', code: 'contract_end_date_invalid' },
    ]);
  });

  it('tells empty rows apart', () => {
    expect(isEmptyRow([null, '', '  '])).toBe(true);
    expect(isEmptyRow([null, 0])).toBe(false);
  });
});

describe('checkRows (PPL-04)', () => {
  it('marks every occurrence of a duplicate email or number in the file', () => {
    const rows = check(
      row(),
      row({ email: 'ANDI@example.test', nomor_pegawai: 'E-002' }),
      row({ email: 'other@example.test', nomor_pegawai: 'E-001' }),
    );
    expect(rows.map((item) => item.errors)).toEqual([
      [
        { field: 'email', code: 'duplicate_in_file' },
        { field: 'nomor_pegawai', code: 'duplicate_in_file' },
      ],
      [{ field: 'email', code: 'duplicate_in_file' }],
      [{ field: 'nomor_pegawai', code: 'duplicate_in_file' }],
    ]);
  });

  it('applies the PPL-01 checks against the company', () => {
    const [active, taken, codes, linked] = check(
      row({ email: 'active@example.test' }),
      row({ email: 'b@example.test', nomor_pegawai: 'E-900' }),
      row({
        email: 'c@example.test',
        nomor_pegawai: 'E-003',
        kode_departemen: 'old',
        kode_jabatan: 'NOPE',
        kode_lokasi: 'MARS',
      }),
      row({ email: 'linked@example.test', nomor_pegawai: 'E-004' }),
    );
    expect(active?.errors).toEqual([{ field: 'email', code: 'already_active' }]);
    expect(taken?.errors).toEqual([{ field: 'nomor_pegawai', code: 'employee_no_taken' }]);
    expect(codes?.errors).toEqual([
      { field: 'kode_departemen', code: 'department_archived' },
      { field: 'kode_jabatan', code: 'position_not_found' },
      { field: 'kode_lokasi', code: 'location_not_found' },
    ]);
    expect(linked).toMatchObject({ status: 'valid', linkedAccount: true });
    expect(active).toMatchObject({ status: 'invalid', linkedAccount: false });
  });

  it('resolves managers to active employees or to other rows of the file', () => {
    const rows = check(
      row({ email: 'a@example.test', nomor_pegawai: 'A', nomor_pegawai_atasan: 'E-900' }),
      row({ email: 'b@example.test', nomor_pegawai: 'B', nomor_pegawai_atasan: 'A' }),
      row({ email: 'c@example.test', nomor_pegawai: 'C', nomor_pegawai_atasan: 'ZZZ' }),
      row({ email: 'd@example.test', nomor_pegawai: 'D', nomor_pegawai_atasan: 'D' }),
    );
    expect(rows.map((item) => [item.status, item.errors])).toEqual([
      ['valid', []],
      ['valid', []],
      ['invalid', [{ field: 'nomor_pegawai_atasan', code: 'manager_not_found' }]],
      ['invalid', [{ field: 'nomor_pegawai_atasan', code: 'manager_invalid' }]],
    ]);
  });

  it('rejects cycles of managers inside the file, and rows under an invalid manager row', () => {
    const rows = check(
      row({ email: 'a@example.test', nomor_pegawai: 'A', nomor_pegawai_atasan: 'B' }),
      row({ email: 'b@example.test', nomor_pegawai: 'B', nomor_pegawai_atasan: 'A' }),
      row({ email: 'c@example.test', nomor_pegawai: 'C', nomor_pegawai_atasan: 'D' }),
      row({ email: 'not-an-email', nomor_pegawai: 'D' }),
      row({ email: 'e@example.test', nomor_pegawai: 'E', nomor_pegawai_atasan: 'C' }),
    );
    expect(rows.map((item) => item.errors)).toEqual([
      [{ field: 'nomor_pegawai_atasan', code: 'manager_cycle' }],
      [{ field: 'nomor_pegawai_atasan', code: 'manager_cycle' }],
      [{ field: 'nomor_pegawai_atasan', code: 'manager_invalid' }],
      [{ field: 'email', code: 'invalid_email' }],
      [{ field: 'nomor_pegawai_atasan', code: 'manager_invalid' }],
    ]);
  });

  it('finds the rows on manager cycles only', () => {
    expect(
      [
        ...rowsInManagerCycles(
          new Map([
            [2, 3],
            [3, 4],
            [4, 2],
            [5, 2],
            [6, 7],
          ]),
        ),
      ].sort(),
    ).toEqual([2, 3, 4]);
  });
});
