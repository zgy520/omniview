import { vi } from 'vitest';
import type { CsvColumnStats, CsvSortStatus } from '../../generated/text';
import { engineClient } from '../../services/engineClient';

// Mock the transport result, not CSV parsing. The real parser is covered by the contract bridge.
export function mockCsvWindow(cells: string[][], sourceLines = cells.map((_, i) => i), total = cells.length) {
  const records = cells.map((values, record) => ({
    cells: values,
    record,
    line: sourceLines[record],
    byte_offset: record * 16,
    incomplete: false,
  }));
  const parseNum = (raw: string): number | null => {
    const t = raw.trim().replace(/,/g, '');
    if (!t) return null;
    const n = Number(t);
    return Number.isFinite(n) ? n : null;
  };
  return vi.spyOn(engineClient, 'textCsvWindow').mockImplementation(async (_, args) => {
    const hasHeader = args.has_header ?? true;
    const matches = records.filter((r) =>
      r.cells.some((v) => v.toLowerCase().includes(args.filter.toLowerCase())),
    );
    let ordered = matches;
    let sortStatus: CsvSortStatus = 'none';
    if (args.sort_col !== undefined && args.sort_dir !== undefined) {
      const col = args.sort_col;
      const mult = args.sort_dir === 'asc' ? 1 : -1;
      const dataOnly = hasHeader ? matches.filter((r) => r.record !== 0) : [...matches];
      dataOnly.sort((a, b) => {
        const av = (a.cells[col] ?? '').trim();
        const bv = (b.cells[col] ?? '').trim();
        if (!av && !bv) return a.record - b.record;
        if (!av) return 1;
        if (!bv) return -1;
        const an = parseNum(av);
        const bn = parseNum(bv);
        if (an !== null && bn !== null) return (an - bn) * mult || a.record - b.record;
        if (an !== null) return -1 * mult;
        if (bn !== null) return 1 * mult;
        return av.toLowerCase().localeCompare(bv.toLowerCase()) * mult || a.record - b.record;
      });
      ordered = dataOnly;
      sortStatus = 'applied';
    }
    let colStats: CsvColumnStats | null = null;
    if (args.stats_col !== undefined) {
      const col = args.stats_col;
      const scope = hasHeader ? matches.filter((r) => r.record !== 0) : matches;
      let nonEmpty = 0;
      const uniq = new Set<string>();
      let numCount = 0;
      let sum = 0;
      let min: number | null = null;
      let max: number | null = null;
      for (const r of scope) {
        const v = (r.cells[col] ?? '').trim();
        if (!v) continue;
        nonEmpty += 1;
        uniq.add(v);
        const n = parseNum(v);
        if (n !== null) {
          numCount += 1;
          sum += n;
          min = min === null ? n : Math.min(min, n);
          max = max === null ? n : Math.max(max, n);
        }
      }
      colStats = {
        col_index: col,
        non_empty: nonEmpty,
        unique: uniq.size,
        unique_capped: false,
        is_numeric: numCount > 0 && numCount === nonEmpty,
        sum,
        avg: numCount > 0 ? sum / numCount : 0,
        min,
        max,
        number_format: args.number_format === 'comma_decimal' ? 'comma_decimal' : 'dot_decimal',
        ambiguous: 0,
        mixed: false,
      };
    }
    const start =
      args.source_line === null || sortStatus === 'applied'
        ? args.start
        : Math.max(0, matches.filter((r) => r.line <= args.source_line!).length - 1);
    return {
      start,
      total_records: total,
      matched_records: args.filter ? matches.length : total,
      header_matches: matches.includes(records[0]),
      complete: true,
      partial: false,
      scanned_bytes: 100,
      asset_id: '1',
      skipped_oversized_records: 0,
      sort_status: sortStatus,
      col_stats: colStats,
      stats_status: colStats ? ('ready' as const) : ('none' as const),
      collation: null,
      header: records[0],
      rows: ordered.slice(start, start + args.count),
    };
  });
}
