import writeExcelFile from 'write-excel-file/node';
import { toCsv } from '../../common/export/csv-writer';
import { BALANCE_IMPORT_COLUMNS, type BalanceImportColumn } from '../../db/schema';
import { MAX_BALANCE_IMPORT_ROWS, REQUIRED_BALANCE_COLUMNS } from './balance-import-validation';

/** What the "Petunjuk" sheet lists for the company. */
export interface BalanceTemplateFacts {
  /** `leave_settings.leave_start_date`: the balances are as of this date. */
  readonly leaveStartDate: string;
  /** The active tracked types. */
  readonly types: readonly { code: string; name: string }[];
}

const COLUMN_HELP: Readonly<Record<BalanceImportColumn, string>> = {
  nomor_pegawai: 'Nomor pegawai aktif di perusahaan ini.',
  kode_cuti: 'Kode jenis cuti yang memakai saldo (daftar di bawah).',
  saldo:
    'Sisa cuti per tanggal mulai, termasuk saldo terbawa. Dari −365 sampai 365, kelipatan 0,5 (misalnya 6 atau 2,5).',
  saldo_terbawa:
    'Bagian saldo yang terbawa dari tahun sebelumnya, dari 0 sampai saldo. Kosongkan kalau tidak ada.',
  terbawa_berlaku_sampai:
    'Hari terakhir saldo terbawa bisa dipakai, tidak sebelum tanggal mulai. Kosongkan kalau tidak hangus.',
  catatan: 'Catatan, paling banyak 500 karakter.',
};

function exampleRow(facts: BalanceTemplateFacts): Record<BalanceImportColumn, string> {
  return {
    nomor_pegawai: 'PEG-0001',
    kode_cuti: facts.types[0]?.code ?? 'ANNUAL',
    saldo: '8',
    saldo_terbawa: '2',
    terbawa_berlaku_sampai: '',
    catatan: 'Sisa cuti dari sistem lama',
  };
}

const bold = (value: string) => ({ value, fontWeight: 'bold' as const });

/** The XLSX template: "Saldo" (header and an example row) and "Petunjuk" (rules and codes). */
export async function xlsxBalanceTemplate(facts: BalanceTemplateFacts): Promise<Buffer> {
  const example = exampleRow(facts);
  const balances = [
    BALANCE_IMPORT_COLUMNS.map((column) => bold(column)),
    BALANCE_IMPORT_COLUMNS.map((column) =>
      column === 'saldo' || column === 'saldo_terbawa'
        ? { value: Number(example[column]), type: Number }
        : { value: example[column], type: String },
    ),
  ];
  const help: (string | { value: string; fontWeight: 'bold' } | null)[][] = [
    [bold('Petunjuk impor saldo awal cuti')],
    [
      `Isi sisa cuti setiap pegawai per tanggal mulai cuti perusahaan (${facts.leaveStartDate}), satu pegawai dan jenis cuti per baris, paling banyak ${MAX_BALANCE_IMPORT_ROWS} baris dan 5 MB. Jangan lupa hapus baris contoh sebelum mengunggah.`,
    ],
    [],
    [bold('Kolom'), bold('Wajib'), bold('Keterangan')],
    ...BALANCE_IMPORT_COLUMNS.map((column) => [
      column,
      REQUIRED_BALANCE_COLUMNS.includes(column) ? 'Ya' : 'Tidak',
      COLUMN_HELP[column],
    ]),
    [],
    [bold('Kode cuti'), bold('Nama')],
    ...facts.types.map((item) => [item.code, item.name]),
  ];
  return writeExcelFile([
    {
      sheet: 'Saldo',
      data: balances,
      columns: BALANCE_IMPORT_COLUMNS.map((column) => ({ width: Math.max(14, column.length + 4) })),
      stickyRowsCount: 1,
    },
    { sheet: 'Petunjuk', data: help, columns: [{ width: 28 }, { width: 12 }, { width: 80 }] },
  ]).toBuffer();
}

/** The CSV template: the header row and the example row only (UTF-8 with a BOM). */
export function csvBalanceTemplate(facts: BalanceTemplateFacts): string {
  const example = exampleRow(facts);
  return toCsv([
    [...BALANCE_IMPORT_COLUMNS],
    BALANCE_IMPORT_COLUMNS.map((column) => example[column]),
  ]);
}
