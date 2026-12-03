import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildZip, zipBomb } from '../../../test/support/zip';
import { IMPORT_COLUMNS, mapHeaders } from './import-columns';
import { csvTemplate, xlsxTemplate } from './import-template';
import { normalizeRow } from './import-validation';
import { readSpreadsheet, SpreadsheetUnreadableError } from './spreadsheet-reader';

const fixture = (name: string) =>
  readFileSync(join(__dirname, '../../../test/fixtures/employee-import', name));

const codes = {
  departments: [{ code: 'OPS', name: 'Operasional' }],
  positions: [{ code: 'OPS-MGR', title: 'Manajer Operasional' }],
  locations: [{ code: 'HQ-JKT', name: 'Kantor Pusat Jakarta' }],
};

describe('readSpreadsheet (PPL-04)', () => {
  it.each(['contoh-impor.xlsx', 'contoh-impor.csv'])('reads the example file %s', async (name) => {
    const sheet = await readSpreadsheet(fixture(name), name.endsWith('xlsx') ? 'xlsx' : 'csv');
    expect(sheet.headers).toEqual([...IMPORT_COLUMNS]);
    const { indexOf, missing } = mapHeaders(sheet.headers);
    expect(missing).toEqual([]);
    const rows = sheet.rows.map((row) => normalizeRow(row.rowNo, row.cells, indexOf));
    expect(rows.map((row) => row.rowNo)).toEqual([2, 3, 4, 5, 6]);
    expect(rows.every((row) => row.errors.length === 0)).toBe(true);
    expect(rows[0]?.values).toMatchObject({
      email: 'rudi.hartono@example.test',
      telepon: '+6281311110101',
      jenis_kepegawaian: 'permanent',
      tanggal_bergabung: '2026-11-02',
    });
    // The phone typed as a number lost its leading zero; the dates are real cells in the XLSX.
    expect(rows[1]?.values).toMatchObject({
      telepon: '+6281311110102',
      tanggal_bergabung: '2026-11-09',
      tanggal_akhir_kontrak: '2027-11-08',
    });
    expect(rows[2]?.values).toMatchObject({
      tanggal_bergabung: '2026-11-09',
      tanggal_akhir_kontrak: '2027-11-08',
    });
  });

  it('reads semicolon-separated CSV and skips nothing silently', async () => {
    const csv = Buffer.from('﻿email;nama_lengkap\r\na@b.co;Ani\r\n;\r\n', 'utf8');
    const sheet = await readSpreadsheet(csv, 'csv');
    expect(sheet.headers).toEqual(['email', 'nama_lengkap']);
    expect(sheet.rows).toEqual([
      { rowNo: 2, cells: ['a@b.co', 'Ani'] },
      { rowNo: 3, cells: ['', ''] },
    ]);
  });

  it('refuses ZIP bombs, ZIPs that are not workbooks and broken files', async () => {
    await expect(readSpreadsheet(zipBomb(100 * 1024 * 1024), 'xlsx')).rejects.toBeInstanceOf(
      SpreadsheetUnreadableError,
    );
    await expect(
      readSpreadsheet(buildZip([{ name: 'a.txt', data: Buffer.from('x') }]), 'xlsx'),
    ).rejects.toBeInstanceOf(SpreadsheetUnreadableError);
    await expect(readSpreadsheet(Buffer.from('not a zip'), 'xlsx')).rejects.toBeInstanceOf(
      SpreadsheetUnreadableError,
    );
    await expect(readSpreadsheet(Buffer.from([0x61, 0x00, 0x62]), 'csv')).rejects.toBeInstanceOf(
      SpreadsheetUnreadableError,
    );
    await expect(readSpreadsheet(Buffer.from([0xff, 0xfe, 0x61]), 'csv')).rejects.toBeInstanceOf(
      SpreadsheetUnreadableError,
    );
  });
});

describe('the import template (PPL-04)', () => {
  it('has the columns, an example row and the Petunjuk sheet with the codes', async () => {
    const xlsx = await xlsxTemplate(codes);
    const sheet = await readSpreadsheet(xlsx, 'xlsx');
    expect(sheet.headers).toEqual([...IMPORT_COLUMNS]);
    const [example] = sheet.rows;
    const { indexOf } = mapHeaders(sheet.headers);
    expect(normalizeRow(2, example?.cells ?? [], indexOf)).toMatchObject({
      errors: [],
      values: { kode_departemen: 'OPS', tanggal_bergabung: '2026-01-05' },
    });
    const { default: readXlsxFile } = await import('read-excel-file/node');
    const sheets = await readXlsxFile(xlsx);
    expect(sheets.map((item) => item.sheet)).toEqual(['Pegawai', 'Petunjuk']);
    const help = JSON.stringify(sheets[1]?.data);
    for (const text of ['OPS', 'OPS-MGR', 'HQ-JKT', 'Tetap (PKWTT)', 'Jarak jauh', 'permanent']) {
      expect(help).toContain(text);
    }
  });

  it('has a CSV variant with the header and the example row', () => {
    const lines = csvTemplate(codes).split('\r\n');
    expect(lines[0]).toBe(`﻿${IMPORT_COLUMNS.join(',')}`);
    expect(lines[1]).toContain('nama.pegawai@contoh.co.id');
    expect(lines).toHaveLength(3);
  });
});
