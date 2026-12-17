import { describe, expect, it } from 'vitest';
import cases from '../../../../tests/fixtures/csv_numeric_cases.json';
import {
  csvCellValue,
  parseCsvNumber,
  reportedCsvNumberFormat,
  resolveCsvNumberRule,
} from '../components/text/utils/csvNumber';

// The engine is tested against the same file (crates/omniview-viewer-text/src/csv/number.rs).
describe('CSV numbers match the truth table shared with the engine', () => {
  it('reads every cell under both decimal conventions', () => {
    expect(cases.cells.length).toBeGreaterThanOrEqual(80);
    for (const cell of cases.cells) {
      expect([cell.text, parseCsvNumber(cell.text, 'dot')]).toEqual([cell.text, cell.dot_decimal]);
      expect([cell.text, parseCsvNumber(cell.text, 'comma')]).toEqual([
        cell.text,
        cell.comma_decimal,
      ]);
    }
  });

  it('resolves the rule of an auto column and the value of each of its cells', () => {
    expect(cases.auto_columns.length).toBeGreaterThanOrEqual(10);
    for (const column of cases.auto_columns) {
      const rule = resolveCsvNumberRule(
        'auto',
        column.cells.filter((cell) => cell.trim() !== ''),
      );
      const values = column.cells.map((cell) => csvCellValue(rule, cell));
      expect({
        name: column.name,
        number_format: reportedCsvNumberFormat(rule),
        mixed: rule === 'mixed',
        ambiguous: values.filter((value) => value.kind === 'ambiguous').length,
        numeric: values.map((value) => (value.kind === 'number' ? value.value : null)),
      }).toEqual({
        name: column.name,
        number_format: column.number_format,
        mixed: column.mixed,
        ambiguous: column.ambiguous,
        numeric: column.numeric,
      });
    }
  });

  it('reads every cell one way under an explicit format', () => {
    const cells = ['1,234', '1.234,56', '12.5'];
    expect(resolveCsvNumberRule('dot_decimal', cells)).toBe('dot');
    expect(resolveCsvNumberRule('comma_decimal', cells)).toBe('comma');
    expect(csvCellValue('dot', '1,234')).toEqual({ kind: 'number', value: 1234 });
    expect(csvCellValue('dot', '1.234,56')).toEqual({ kind: 'text' });
    expect(csvCellValue('comma', '1,234')).toEqual({ kind: 'number', value: 1.234 });
    expect(csvCellValue('comma', '12.5')).toEqual({ kind: 'text' });
  });

  it('measures the length limit in UTF-8 bytes after trimming what the engine trims', () => {
    expect(parseCsvNumber(`  ${'1'.repeat(128)}\u3000`, 'dot')).not.toBeNull();
    expect(parseCsvNumber('1'.repeat(129), 'dot')).toBeNull();
    // Groups joined by a three-byte separator: 26 groups are 101 characters but 151 bytes.
    const grouped = (groups: number) =>
      ['1', ...Array.from({ length: groups - 1 }, () => '234')].join('\u202f');
    expect(grouped(26).length).toBe(101);
    expect(parseCsvNumber(grouped(26), 'dot')).toBeNull();
    // 22 groups are 127 bytes, which fits.
    expect(parseCsvNumber(grouped(22), 'dot')).toBe(Number(`1${'234'.repeat(21)}`));
    // A byte order mark is not white space to the engine, so it is not trimmed here either.
    expect(parseCsvNumber('\ufeff12', 'dot')).toBeNull();
  });
});
