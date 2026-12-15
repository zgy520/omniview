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
  let quoted = false;
  let commas = 0;
  let semicolons = 0;
  let previous = -1;
  for (const line of prefix.slice(0, CSV_SAMPLE_LINES).sort((a,b) => a.line_number-b.line_number)) {
    const { text } = line;
    // Engine column limits count Unicode scalar values, not UTF-16 code units.
    if (line.line_number >= CSV_SAMPLE_LINES) break;
    if (previous+1 !== line.line_number || line.truncated || text.length > 2*CSV_SAMPLE_COLS) {
      quoted=false; commas=0; semicolons=0; previous=line.line_number;
      continue;
    }
    previous = line.line_number;
    let chars = 0;
    for (const ch of text) {
      if (++chars > CSV_SAMPLE_COLS) break;
      // An escaped "" toggles twice with no separator in between.
      if (ch === '"') quoted = !quoted;
      else if (!quoted && ch === ',') commas++;
      else if (!quoted && ch === ';') semicolons++;
    }
    if (chars > CSV_SAMPLE_COLS) { quoted=false; commas=0; semicolons=0; continue; }
    if (quoted || !text.trim()) continue;
    if (semicolons === 0 || (records > 0 && semicolons !== firstSemicolons)) return ',';
    if (records === 0) {
      firstSemicolons = semicolons;
      firstCommas = commas;
    } else if (commas !== firstCommas) {
      consistentCommas = false;
    }
    records++;
    commas=0; semicolons=0;
  }
  return records >= 2 && !(firstCommas > 0 && consistentCommas) ? ';' : ',';
}

export function resolveCsvColumnCount(header: string[] | null, rows: string[][]): number {
  let maxCols = header ? header.length : 0;
  for (const row of rows) {
    if (row.length > maxCols) maxCols = row.length;
  }
  return maxCols;
}
