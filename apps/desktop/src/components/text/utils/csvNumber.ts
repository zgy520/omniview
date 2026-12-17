import type { CsvNumberFormat } from '../../../generated/text';
import { utf8ByteLength } from './jsonValueFormat';

/**
 * Numbers in CSV cells, read exactly as the engine reads them
 * (`crates/omniview-viewer-text/src/csv/number.rs`). Both implementations are tested against
 * `tests/fixtures/csv_numeric_cases.json`, which states the grammar.
 */

/** Cells longer than this many UTF-8 bytes are text. */
const MAX_NUMBER_BYTES = 128;

export type CsvDecimal = 'dot' | 'comma';

/** Separators that may group the integer digits in threes whatever the decimal separator is. */
const NEUTRAL_GROUP_SEPARATORS = new Set([' ', '\u00a0', '\u202f', "'", '\u2019']);

/** The characters Unicode calls White_Space: what the engine trims from a cell. */
const EDGE_SPACE =
  /^[\t-\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+|[\t-\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+$/g;

function allDigits(text: string): boolean {
  return /^[0-9]+$/.test(text);
}

/**
 * The digits of an integer part: plain digits, or groups of three joined by one separator, the
 * first group being one to three digits not starting with 0. `null` when it is neither.
 */
function integerDigits(part: string, decimal: CsvDecimal): string | null {
  const separator = [...part].find((ch) => ch < '0' || ch > '9');
  if (separator === undefined) return part;
  const other = decimal === 'dot' ? ',' : '.';
  if (separator !== other && !NEUTRAL_GROUP_SEPARATORS.has(separator)) return null;
  const groups = part.split(separator);
  for (let i = 0; i < groups.length; i += 1) {
    const group = groups[i];
    const wellFormed =
      i === 0
        ? group.length >= 1 && group.length <= 3 && allDigits(group) && !group.startsWith('0')
        : group.length === 3 && allDigits(group);
    if (!wellFormed) return null;
  }
  return groups.join('');
}

/** The value of `raw` when numbers are written with the given decimal separator. */
export function parseCsvNumber(raw: string, decimal: CsvDecimal): number | null {
  const text = raw.replace(EDGE_SPACE, '');
  // A UTF-16 string is never longer than its UTF-8 encoding.
  if (!text || text.length > MAX_NUMBER_BYTES || utf8ByteLength(text) > MAX_NUMBER_BYTES) {
    return null;
  }
  let normalized = '';
  let unsigned = text;
  if (text.startsWith('+')) {
    unsigned = text.slice(1);
  } else if (text.startsWith('-') || text.startsWith('\u2212')) {
    normalized = '-';
    unsigned = text.slice(1);
  }
  const exponentAt = unsigned.search(/[eE]/);
  const mantissa = exponentAt >= 0 ? unsigned.slice(0, exponentAt) : unsigned;
  const exponent = exponentAt >= 0 ? unsigned.slice(exponentAt + 1) : null;
  const separatorAt = mantissa.indexOf(decimal === 'dot' ? '.' : ',');
  const integer = separatorAt >= 0 ? mantissa.slice(0, separatorAt) : mantissa;
  const fraction = separatorAt >= 0 ? mantissa.slice(separatorAt + 1) : null;
  if (integer === '') {
    // `.5` is a number; a lone separator or sign is not.
    if (fraction === null) return null;
    normalized += '0';
  } else {
    const digits = integerDigits(integer, decimal);
    if (digits === null) return null;
    normalized += digits;
  }
  if (fraction !== null) {
    if (!allDigits(fraction)) return null;
    normalized += `.${fraction}`;
  }
  if (exponent !== null) {
    if (!allDigits(exponent.replace(/^[+-]/, ''))) return null;
    normalized += `e${exponent}`;
  }
  const value = Number(normalized);
  return Number.isFinite(value) ? value : null;
}

/**
 * How the cells of one column are read: with a decimal point, with a decimal comma, or, when
 * the format is `auto`, `mixed` (the column has cells for each convention, so only cells with
 * one reading count) or `unproven` (no cell decides: a lone dot is a decimal point, a lone
 * comma is not guessed).
 */
export type CsvNumberRule = 'dot' | 'comma' | 'mixed' | 'unproven';

/** The rule of a column, given the format chosen for the file and the cells of the column. */
export function resolveCsvNumberRule(
  format: CsvNumberFormat,
  cells: Iterable<string>,
): CsvNumberRule {
  if (format === 'dot_decimal') return 'dot';
  if (format === 'comma_decimal') return 'comma';
  let dotOnly = false;
  let commaOnly = false;
  for (const cell of cells) {
    const dot = parseCsvNumber(cell, 'dot');
    const comma = parseCsvNumber(cell, 'comma');
    if (dot !== null && comma === null) dotOnly = true;
    else if (dot === null && comma !== null) commaOnly = true;
    if (dotOnly && commaOnly) return 'mixed';
  }
  if (dotOnly) return 'dot';
  if (commaOnly) return 'comma';
  return 'unproven';
}

export type CsvCellValue =
  | { kind: 'number'; value: number }
  /** A number in both conventions with different values, in a column that does not decide. */
  | { kind: 'ambiguous' }
  | { kind: 'text' };

/** What a cell is under the rule of its column. */
export function csvCellValue(rule: CsvNumberRule, text: string): CsvCellValue {
  const number = (value: number | null): CsvCellValue =>
    value === null ? { kind: 'text' } : { kind: 'number', value };
  if (rule === 'dot') return number(parseCsvNumber(text, 'dot'));
  if (rule === 'comma') return number(parseCsvNumber(text, 'comma'));
  const dot = parseCsvNumber(text, 'dot');
  const comma = parseCsvNumber(text, 'comma');
  if (dot === null || comma === null || dot === comma) return number(dot ?? comma);
  if (rule === 'unproven' && !text.includes(',')) return number(dot);
  return { kind: 'ambiguous' };
}

/** The convention a rule reports; a mixed column reports the default one. */
export function reportedCsvNumberFormat(rule: CsvNumberRule): 'dot_decimal' | 'comma_decimal' {
  return rule === 'comma' ? 'comma_decimal' : 'dot_decimal';
}
