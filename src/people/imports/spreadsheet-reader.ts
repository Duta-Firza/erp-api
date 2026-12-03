import { parse } from 'csv-parse/sync';
import { readSheet } from 'read-excel-file/node';
import type { EmployeeImportFormat } from '../../db/schema';
import { isCsvText } from '../../platform/storage/file-purposes';
import type { CellValue } from './import-validation';
import { assertSafeWorkbook, XlsxGuardError } from './xlsx-guard';

/** The file cannot be read as a spreadsheet of its format (`IMPORT_FILE_INVALID`). */
export class SpreadsheetUnreadableError extends Error {
  override readonly name = 'SpreadsheetUnreadableError';
}

export interface SheetContent {
  /** Row 1. */
  readonly headers: string[];
  /** Rows 2 and later, as the file holds them (empty rows included), with their row number. */
  readonly rows: { readonly rowNo: number; readonly cells: CellValue[] }[];
}

/**
 * Reads the first sheet of an XLSX file (after the ZIP guard) or a UTF-8 CSV (PPL-04). Cell text is
 * never logged.
 */
export async function readSpreadsheet(
  bytes: Buffer,
  format: EmployeeImportFormat,
): Promise<SheetContent> {
  const table = format === 'xlsx' ? await readXlsx(bytes) : readCsv(bytes);
  const [header = [], ...data] = table;
  return {
    headers: header.map((value) => (value === null ? '' : String(value).trim())),
    rows: data.map((cells, index) => ({ rowNo: index + 2, cells })),
  };
}

async function readXlsx(bytes: Buffer): Promise<CellValue[][]> {
  try {
    assertSafeWorkbook(bytes);
  } catch (error) {
    if (error instanceof XlsxGuardError) {
      throw new SpreadsheetUnreadableError(error.message);
    }
    throw error;
  }
  try {
    const rows = await readSheet(bytes);
    return rows.map((row) => row.map((value) => (value === undefined ? null : value)));
  } catch {
    throw new SpreadsheetUnreadableError('The workbook cannot be read');
  }
}

function readCsv(bytes: Buffer): CellValue[][] {
  if (!isCsvText(bytes)) {
    throw new SpreadsheetUnreadableError('Not UTF-8 text');
  }
  try {
    const text = bytes.toString('utf8');
    // Spreadsheets in Indonesian locales often save CSV with semicolons.
    const firstLine = text.replace(/^\uFEFF/, '').split(/\r?\n/, 1)[0] ?? '';
    const delimiter =
      (firstLine.match(/;/g)?.length ?? 0) > (firstLine.match(/,/g)?.length ?? 0) ? ';' : ',';
    return parse(text, {
      bom: true,
      delimiter,
      relax_column_count: true,
      skip_empty_lines: false,
    }) as string[][];
  } catch {
    throw new SpreadsheetUnreadableError('The CSV cannot be parsed');
  }
}
