import writeExcelFile from 'write-excel-file/node';
import { toCsv } from '../../common/export/csv-writer';
import {
  EMPLOYMENT_TYPE_LABELS,
  IMPORT_COLUMNS,
  type ImportColumn,
  MAX_IMPORT_ROWS,
  REQUIRED_IMPORT_COLUMNS,
  WORK_ARRANGEMENT_LABELS,
} from './import-columns';

/** The company's active codes, listed on the "Petunjuk" sheet. */
export interface TemplateCodes {
  readonly departments: readonly { code: string; name: string }[];
  readonly positions: readonly { code: string; title: string }[];
  readonly locations: readonly { code: string; name: string }[];
}

/** What each column holds, for the "Petunjuk" sheet (the template is an Indonesian document). */
const COLUMN_HELP: Readonly<Record<ImportColumn, string>> = {
  email: 'Email kerja, juga untuk masuk. Akun yang sudah ada akan ditautkan.',
  nama_lengkap: '2–120 karakter. Diabaikan kalau akunnya sudah ada.',
  telepon: 'Contoh 081234567890 atau +6281234567890.',
  nomor_pegawai: 'Unik di perusahaan, paling banyak 30 karakter.',
  jenis_kepegawaian: 'Lihat daftar jenis kepegawaian di bawah.',
  pengaturan_kerja: 'Lihat daftar pengaturan kerja di bawah.',
  kode_departemen: 'Kode departemen aktif (daftar di bawah).',
  kode_jabatan: 'Kode jabatan utama yang aktif (daftar di bawah).',
  nomor_pegawai_atasan: 'Nomor pegawai atasan: pegawai aktif, atau baris lain di file ini.',
  kode_lokasi: 'Kode lokasi kerja aktif (daftar di bawah).',
  tanggal_bergabung: 'Sel tanggal, YYYY-MM-DD, atau DD/MM/YYYY.',
  tanggal_akhir_kontrak:
    'Hanya untuk kontrak, percobaan dan magang; tidak sebelum tanggal bergabung.',
};

function exampleRow(codes: TemplateCodes): Record<ImportColumn, string> {
  return {
    email: 'nama.pegawai@contoh.co.id',
    nama_lengkap: 'Nama Pegawai',
    telepon: '081234567890',
    nomor_pegawai: 'PEG-0001',
    jenis_kepegawaian: EMPLOYMENT_TYPE_LABELS.permanent[0] ?? 'permanent',
    pengaturan_kerja: WORK_ARRANGEMENT_LABELS.office[0] ?? 'office',
    kode_departemen: codes.departments[0]?.code ?? '',
    kode_jabatan: codes.positions[0]?.code ?? '',
    nomor_pegawai_atasan: '',
    kode_lokasi: codes.locations[0]?.code ?? '',
    tanggal_bergabung: '2026-01-05',
    tanggal_akhir_kontrak: '',
  };
}

const bold = (value: string) => ({ value, fontWeight: 'bold' as const });

/** The XLSX template: "Pegawai" (header and an example row) and "Petunjuk" (rules and codes). */
export async function xlsxTemplate(codes: TemplateCodes): Promise<Buffer> {
  const example = exampleRow(codes);
  const [year, month, day] = example.tanggal_bergabung.split('-').map(Number);
  const employees = [
    IMPORT_COLUMNS.map((column) => bold(column)),
    IMPORT_COLUMNS.map((column) =>
      column === 'tanggal_bergabung'
        ? {
            value: new Date(Date.UTC(year ?? 2026, (month ?? 1) - 1, day ?? 5)),
            type: Date,
            format: 'yyyy-mm-dd',
          }
        : { value: example[column], type: String },
    ),
  ];
  const help: (string | { value: string; fontWeight: 'bold' } | null)[][] = [
    [bold('Petunjuk impor pegawai')],
    [
      `Isi satu pegawai per baris di lembar "Pegawai", paling banyak ${MAX_IMPORT_ROWS} baris dan 5 MB. Jangan lupa hapus baris contoh sebelum mengunggah.`,
    ],
    [],
    [bold('Kolom'), bold('Wajib'), bold('Keterangan')],
    ...IMPORT_COLUMNS.map((column) => [
      column,
      REQUIRED_IMPORT_COLUMNS.includes(column) ? 'Ya' : 'Tidak',
      COLUMN_HELP[column],
    ]),
    [],
    [bold('Jenis kepegawaian'), bold('Kode')],
    ...Object.entries(EMPLOYMENT_TYPE_LABELS).map(([code, labels]) => [labels.join(' / '), code]),
    [],
    [bold('Pengaturan kerja'), bold('Kode')],
    ...Object.entries(WORK_ARRANGEMENT_LABELS).map(([code, labels]) => [labels.join(' / '), code]),
    [],
    [bold('Kode departemen'), bold('Nama')],
    ...codes.departments.map((item) => [item.code, item.name]),
    [],
    [bold('Kode jabatan'), bold('Nama')],
    ...codes.positions.map((item) => [item.code, item.title]),
    [],
    [bold('Kode lokasi'), bold('Nama')],
    ...codes.locations.map((item) => [item.code, item.name]),
  ];
  return writeExcelFile([
    {
      sheet: 'Pegawai',
      data: employees,
      columns: IMPORT_COLUMNS.map((column) => ({ width: Math.max(14, column.length + 4) })),
      stickyRowsCount: 1,
    },
    { sheet: 'Petunjuk', data: help, columns: [{ width: 28 }, { width: 28 }, { width: 70 }] },
  ]).toBuffer();
}

/** The CSV template: the header row and the example row only (UTF-8 with a BOM). */
export function csvTemplate(codes: TemplateCodes): string {
  const example = exampleRow(codes);
  return toCsv([[...IMPORT_COLUMNS], IMPORT_COLUMNS.map((column) => example[column])]);
}
