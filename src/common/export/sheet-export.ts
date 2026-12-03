import writeExcelFile from 'write-excel-file/node';
import { toCsv } from './csv-writer';

/** The two download formats of the report exports (ATT-10, LEV-08). */
export const SHEET_FORMATS = ['xlsx', 'csv'] as const;
export type SheetFormat = (typeof SHEET_FORMATS)[number];

/** One cell of an export: text, a number or a calendar date; `null` is empty. */
export type Cell =
  | { readonly kind: 'text'; readonly value: string }
  | { readonly kind: 'number'; readonly value: number }
  | { readonly kind: 'date'; readonly value: string }
  | null;

export interface ExportSheet {
  readonly name: string;
  readonly header: readonly string[];
  readonly rows: readonly (readonly Cell[])[];
}

export const textCell = (value: string | null | undefined): Cell =>
  value === null || value === undefined || value === '' ? null : { kind: 'text', value };
export const numberCell = (value: number | null | undefined): Cell =>
  value === null || value === undefined ? null : { kind: 'number', value };
export const dateCell = (value: string | null | undefined): Cell =>
  value === null || value === undefined ? null : { kind: 'date', value };

export const EXPORT_CONTENT_TYPES: Readonly<Record<SheetFormat, string>> = {
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  csv: 'text/csv; charset=utf-8',
};

/**
 * The file of a sheet. CSV (UTF-8 with a BOM) prefixes formula-like text with `'` (PPL-04). XLSX
 * stores text as typed string cells, which a spreadsheet never evaluates, so it keeps the text as
 * it is; dates are date cells and numbers number cells.
 */
export async function exportFile(sheet: ExportSheet, format: SheetFormat): Promise<Buffer> {
  if (format === 'csv') {
    return Buffer.from(
      toCsv([
        [...sheet.header],
        ...sheet.rows.map((row) => row.map((cell) => (cell === null ? '' : String(cell.value)))),
      ]),
      'utf8',
    );
  }
  const data = [
    sheet.header.map((value) => ({ value, fontWeight: 'bold' as const })),
    ...sheet.rows.map((row) =>
      row.map((cell) => {
        if (cell === null) {
          return null;
        }
        if (cell.kind === 'number') {
          return { value: cell.value, type: Number };
        }
        if (cell.kind === 'date') {
          const [year = 1970, month = 1, day = 1] = cell.value.split('-').map(Number);
          return {
            value: new Date(Date.UTC(year, month - 1, day)),
            type: Date,
            format: 'yyyy-mm-dd',
          };
        }
        return { value: cell.value, type: String };
      }),
    ),
  ];
  return writeExcelFile(data, {
    sheet: sheet.name,
    columns: sheet.header.map((label) => ({ width: Math.min(40, Math.max(12, label.length + 4)) })),
    stickyRowsCount: 1,
  }).toBuffer();
}
