/** UTF-8 byte order mark: Excel then opens the CSV as UTF-8. */
export const UTF8_BOM = '\uFEFF';

/**
 * Neutralizes spreadsheet formulas (PPL-04): a cell that starts with `=`, `@`, a tab or a carriage
 * return, or with `+` or `-` not followed by a digit, is prefixed with `'`. Numbers such as
 * `+6281…` or `-5` stay as they are.
 */
export function escapeFormula(value: string): string {
  if (/^[=@\t\r]/.test(value) || /^[+-](?![0-9])/.test(value)) {
    return `'${value}`;
  }
  return value;
}

/** One CSV field (RFC 4180): quoted when it holds a comma, a quote or a line break. */
export function csvField(value: string): string {
  const safe = escapeFormula(value);
  return /[",\r\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}

/** A CSV document with a BOM and CRLF line ends. */
export function toCsv(rows: readonly (readonly string[])[]): string {
  const lines = rows.map((row) => row.map(csvField).join(','));
  return `${UTF8_BOM}${lines.join('\r\n')}\r\n`;
}
