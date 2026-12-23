// Spreadsheet (CSV) files for the admin downloads, built the same way everywhere.
//
// Names, notes, addresses and ad tags are whatever a visitor typed or sent. A
// cell that starts with = + - or @ runs as a formula when the file is opened in
// Excel or Google Sheets, so every text cell is checked here, once, and marked as
// plain text when it could run. No download can forget the check.

/** A value this site made itself (an id, a hash). Written as it is, never marked. */
class RawCell {
  constructor(readonly text: string) {}
}

/**
 * For a value our own code generated, such as an order id or a click id that was
 * already checked. Skips the formula mark, which would break a file another
 * system reads. Never wrap anything a visitor typed.
 */
export function rawCell(value: string | number): RawCell {
  return new RawCell(String(value));
}

/**
 * Text that a spreadsheet would run as a formula gets a leading apostrophe,
 * which Excel and Sheets read as "this is text". That covers a first character
 * of = + - @ (also behind leading spaces), and a leading tab or line return,
 * which some spreadsheets skip before reading the formula. A plain number and
 * a phone number written as digits only (+16305550142) are left alone.
 */
function noFormula(text: string): string {
  if (!/^[\t\r]|^\s*[=+\-@]/.test(text)) return text;
  if (/^\+?[\d.]+$/.test(text)) return text;
  return `'${text}`;
}

/**
 * The same check on every text value of a row, for a caller that needs the row
 * itself made safe. `csvCell` already does this; running both marks a cell once.
 */
export function noFormulas(row: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(row).map(([k, v]) => [k, typeof v === 'string' ? noFormula(v) : v]));
}

function quoted(text: string): string {
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/** One cell. Dates become ISO times, lists are joined with "; ", empty values are blank. */
export function csvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (value instanceof RawCell) return quoted(value.text);
  if (value instanceof Date) return quoted(value.toISOString());
  if (Array.isArray(value)) return quoted(noFormula(value.join('; ')));
  if (typeof value === 'string') return quoted(noFormula(value));
  return quoted(String(value));
}

/** A whole file: the header line, then one line per row, in the order of `headers`. */
export function toCsv(headers: string[], rows: Array<Record<string, unknown>>): string {
  const headerLine = headers.join(',');
  const lines = rows.map((row) => headers.map((h) => csvCell(row[h])).join(','));
  return [headerLine, ...lines].join('\r\n') + '\r\n';
}

/** The file as a download. Never cached: it holds customer details. */
export function csvResponse(filename: string, body: string): Response {
  return new Response(body, {
    status: 200,
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="${filename}"`,
      'Cache-Control': 'no-store',
    },
  });
}
