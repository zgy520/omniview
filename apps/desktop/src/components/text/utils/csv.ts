import type { TextLineSlice } from '../../../types/engine';

export type CsvDelimiter = ',' | ';' | '\t';
export const CSV_SAMPLE_LINES = 8;
export const CSV_SAMPLE_COLS = 1024;

/** Prefer the existing comma dialect unless only semicolons give consistent multi-column rows. */
export function detectCsvDelimiter(prefix: readonly TextLineSlice[]): ',' | ';' {
  let records = 0;
  let firstCommas = 0;
  let firstSemicolons = 0;
  let consistentCommas = true;
  for (const line of prefix.slice(0, CSV_SAMPLE_LINES)) {
    const { text } = line;
    // Engine column limits count Unicode scalar values, not UTF-16 code units.
    if (line.line_number >= CSV_SAMPLE_LINES || line.truncated || text.length > 2 * CSV_SAMPLE_COLS) continue;
    let quoted = false;
    let commas = 0;
    let semicolons = 0;
    let chars = 0;
    for (const ch of text) {
      if (++chars > CSV_SAMPLE_COLS) break;
      // An escaped "" toggles twice with no separator in between.
      if (ch === '"') quoted = !quoted;
      else if (!quoted && ch === ',') commas++;
      else if (!quoted && ch === ';') semicolons++;
    }
    if (chars > CSV_SAMPLE_COLS || quoted || !text.trim()) continue;
    if (semicolons === 0 || (records > 0 && semicolons !== firstSemicolons)) return ',';
    if (records === 0) {
      firstSemicolons = semicolons;
      firstCommas = commas;
    } else if (commas !== firstCommas) {
      consistentCommas = false;
    }
    records++;
  }
  return records >= 2 && !(firstCommas > 0 && consistentCommas) ? ';' : ',';
}

/** Parses one physical CSV/TSV line for lightweight read-only preview. */
export function parseDelimitedLine(line: string, delimiter: string): string[] {
  const cells: string[] = [];
  let cur = '';
  let inQuotes = false;

  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        if (i + 1 < line.length && line[i + 1] === '"') {
          cur += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      cells.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  cells.push(cur);
  return cells;
}

export function resolveCsvColumnCount(header: string[] | null, rows: string[][]): number {
  let maxCols = header ? header.length : 0;
  for (const row of rows) {
    if (row.length > maxCols) maxCols = row.length;
  }
  return maxCols;
}
