import { describe, expect, it } from 'vitest';
import {
  type BalanceImportLookups,
  checkBalanceRows,
  mapBalanceHeaders,
  normalizeBalanceRow,
  parseImportNumber,
} from './balance-import-validation';

const START = '2026-06-01';
const { indexOf } = mapBalanceHeaders([
  'Nomor Pegawai',
  'kode_cuti',
  'SALDO',
  'saldo terbawa',
  'terbawa_berlaku_sampai',
  'catatan',
]);

const row = (cells: (string | number | Date | null)[], rowNo = 2) =>
  normalizeBalanceRow(rowNo, cells, indexOf, START);

describe('mapBalanceHeaders', () => {
  it('matches headers without regard to case or spaces and lists missing required columns', () => {
    expect(indexOf.get('saldo_terbawa')).toBe(3);
    expect(mapBalanceHeaders(['nomor_pegawai', 'catatan']).missing).toEqual(['kode_cuti', 'saldo']);
  });
});

describe('parseImportNumber (LEV-08)', () => {
  it.each([
    ['6', 6],
    ['2,5', 2.5],
    ['2.5', 2.5],
    [' -1,5 ', -1.5],
    ['−3', -3],
    [4, 4],
    ['', null],
    [null, null],
    ['1.000,5', 'invalid'],
    ['enam', 'invalid'],
  ])('%s → %s', (value, expected) => {
    expect(parseImportNumber(value)).toBe(expected);
  });
});

describe('normalizeBalanceRow', () => {
  it('normalizes numbers, half days, codes and dates', () => {
    expect(
      row(['DF-0001', 'annual', '8,5', 2, new Date(Date.UTC(2026, 11, 31)), 'Dari sistem lama']),
    ).toEqual({
      rowNo: 2,
      cells: ['DF-0001', 'annual', '8,5', '2', '2026-12-31', 'Dari sistem lama'],
      values: {
        nomor_pegawai: 'DF-0001',
        kode_cuti: 'ANNUAL',
        saldo: '8.5',
        saldo_terbawa: '2',
        terbawa_berlaku_sampai: '2026-12-31',
        catatan: 'Dari sistem lama',
      },
      errors: [],
    });
    expect(row(['DF-0001', 'ANNUAL', '-2', null, '15/07/2026', null]).values).toMatchObject({
      saldo: '-2',
      saldo_terbawa: null,
      terbawa_berlaku_sampai: null,
    });
  });

  it('reports each problem as { field, code }', () => {
    expect(row([null, null, null, null, null, null]).errors).toEqual([
      { field: 'nomor_pegawai', code: 'required' },
      { field: 'kode_cuti', code: 'required' },
      { field: 'saldo', code: 'required' },
    ]);
    expect(row(['A', 'ANNUAL', 'enam', null, null, null]).errors).toEqual([
      { field: 'saldo', code: 'invalid_number' },
    ]);
    expect(row(['A', 'ANNUAL', '366', null, null, null]).errors).toEqual([
      { field: 'saldo', code: 'out_of_range' },
    ]);
    expect(row(['A', 'ANNUAL', '1,25', null, null, null]).errors).toEqual([
      { field: 'saldo', code: 'invalid_step' },
    ]);
    expect(row(['A', 'ANNUAL', '4', '5', null, null]).errors).toEqual([
      { field: 'saldo_terbawa', code: 'out_of_range' },
    ]);
    expect(row(['A', 'ANNUAL', '-1', '1', null, null]).errors).toEqual([
      { field: 'saldo_terbawa', code: 'out_of_range' },
    ]);
    expect(row(['A', 'ANNUAL', '4', '2', '2026-05-31', null]).errors).toEqual([
      { field: 'terbawa_berlaku_sampai', code: 'before_start_date' },
    ]);
    expect(row(['A', 'ANNUAL', '4', '2', '31-02-2026', null]).errors).toEqual([
      { field: 'terbawa_berlaku_sampai', code: 'invalid_date' },
    ]);
    expect(row(['A', 'ANNUAL', '4', null, null, 'x'.repeat(501)]).errors).toEqual([
      { field: 'catatan', code: 'invalid_length' },
    ]);
  });
});

describe('checkBalanceRows', () => {
  const lookups: BalanceImportLookups = {
    employees: new Map([
      ['DF-0001', { id: 'e1' }],
      ['DF-0002', { id: 'e2' }],
    ]),
    types: new Map([
      ['ANNUAL', { id: 't1', tracked: true }],
      ['SICK', { id: 't2', tracked: false }],
    ]),
    openingBalances: new Set(['e2|t1']),
  };

  it('checks the company and the other rows of the file', () => {
    const checked = checkBalanceRows(
      [
        row(['DF-0001', 'ANNUAL', '8', null, null, null], 2),
        row(['DF-0001', 'ANNUAL', '6', null, null, null], 3),
        row(['DF-0002', 'ANNUAL', '6', null, null, null], 4),
        row(['DF-0009', 'SICK', '1', null, null, null], 5),
        row(['DF-0002', 'MATERNITY', '1', null, null, null], 6),
      ],
      lookups,
    );
    expect(checked.map((item) => [item.rowNo, item.status, item.errors])).toEqual([
      [2, 'invalid', [{ field: 'nomor_pegawai', code: 'duplicate_in_file' }]],
      [3, 'invalid', [{ field: 'nomor_pegawai', code: 'duplicate_in_file' }]],
      [4, 'invalid', [{ field: 'saldo', code: 'opening_balance_exists' }]],
      [
        5,
        'invalid',
        [
          { field: 'nomor_pegawai', code: 'employee_not_found' },
          { field: 'kode_cuti', code: 'leave_type_not_tracked' },
        ],
      ],
      [6, 'invalid', [{ field: 'kode_cuti', code: 'leave_type_not_found' }]],
    ]);
    const [valid] = checkBalanceRows([row(['DF-0001', 'ANNUAL', '8', null, null, null])], lookups);
    expect(valid).toMatchObject({ status: 'valid', employeeId: 'e1', leaveTypeId: 't1' });
  });
});
