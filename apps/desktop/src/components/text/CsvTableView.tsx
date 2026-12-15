import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type {
  CsvColumnStats,
  CsvSortDirection,
  CsvSortStatus,
  CsvWindowBody,
} from '../../generated/text';
import { InlineLimitControl, ValueSizeBadge } from './json/InlineLimitControl';
import { useInlineLimit } from './structuredViewPrefs';
import { resolveCsvColumnCount } from './utils/csv';
import { cutInline, utf8ByteLength } from './utils/jsonValueFormat';

interface CsvTableViewProps {
  records: CsvWindowBody;
  headerMatches?: boolean;
  partial?: boolean;
  /** Number of records truncated/skipped by CSV parser limits (>32 KiB cell / >512 cols / >64 KiB span). */
  skippedOversizedRecords?: number;
  /** Total lines in the backing document (used for match totals or viewport-only caveats). */
  totalLines?: number;
  /** Controlled header row toggle when driven by whole-file CSV engine window. */
  hasHeader?: boolean;
  onHasHeaderChange?: (next: boolean) => void;
  /** Controlled sort state & status when driven by whole-file CSV engine sorting. */
  sortState?: { colIndex: number; dir: CsvSortDirection } | null;
  onSortChange?: (next: { colIndex: number; dir: CsvSortDirection } | null) => void;
  sortStatus?: CsvSortStatus;
  /** Whole-file column statistics computed by the engine for the selected column. */
  externalColStats?: CsvColumnStats | null;
  onSelectStatsCol?: (colIndex: number | null) => void;
  /** Controlled filter text when whole-file filtering is driven by the parent/engine. */
  filterQuery?: string;
  /** Delegates filtering to whole-file engine search instead of only the visible viewport slice. */
  onFilterQueryChange?: (query: string) => void;
  /** True while the engine is applying or progressively scanning the CSV filter. */
  filterPending?: boolean;
  /** Total matched lines reported by the engine (may include header line 0 if it matched). */
  externalMatchedLines?: number | null;
  /** True when the engine filter hit its max match cap. */
  externalFilterTruncated?: boolean;
  /**
   * Visible width of the hosting horizontal scroller. The sticky toolbar is pinned to this
   * width so long selected-cell values truncate instead of widening the whole table layer.
   */
  viewportWidth?: number;
}

interface SelectedCell {
  rowLineNumber: number;
  colIndex: number;
  colLabel: string;
}

type SortDirection = 'asc' | 'desc';

interface SortState {
  colIndex: number;
  dir: SortDirection;
}

function parseNumericCell(val: string): number | null {
  const t = val.trim().replace(/,/g, '');
  if (!t) return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
}

export function CsvTableView({
  totalLines,
  hasHeader: controlledHasHeader,
  onHasHeaderChange,
  sortState: controlledSortState,
  onSortChange,
  sortStatus = 'none',
  externalColStats = null,
  onSelectStatsCol,
  filterQuery,
  onFilterQueryChange,
  filterPending = false,
  externalMatchedLines = null,
  externalFilterTruncated = false,
  viewportWidth,
  records,
  headerMatches,
  partial,
  skippedOversizedRecords = 0,
}: CsvTableViewProps) {
  const { t, i18n } = useTranslation('common');
  // Rows come from the hosting virtual scroller (only the visible window is rendered), so
  // cells may use the full chosen inline limit.
  const inlineLimit = useInlineLimit();
  const [localHasHeader, setLocalHasHeader] = useState(true);
  const [selection, setSelectedCell] = useState<SelectedCell | null>(null);
  const [selectedColStatsIdx, setSelectedColStatsIdx] = useState<number | null>(null);
  const [localSortState, setLocalSortState] = useState<SortState | null>(null);
  const [localFilterText, setLocalFilterText] = useState('');
  const [copied, setCopied] = useState(false);
  const copiedTimerRef = useRef<number | null>(null);
  const toolbarRef = useRef<HTMLDivElement | null>(null);
  const [toolbarHeight, setToolbarHeight] = useState<number>(29);

  const hasHeader = controlledHasHeader !== undefined ? controlledHasHeader : localHasHeader;
  const setHasHeader = (next: boolean) => {
    if (onHasHeaderChange) {
      onHasHeaderChange(next);
    } else {
      setLocalHasHeader(next);
    }
  };
  const isWholeFileSort = typeof onSortChange === 'function';
  const sortState = controlledSortState !== undefined ? controlledSortState : localSortState;

  // The "copied" feedback must not outlive the table: its timer would update a view that is gone.
  useEffect(
    () => () => {
      if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
    },
    [],
  );

  useEffect(() => {
    const el = toolbarRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const sync = () => {
      const h = Math.round(el.getBoundingClientRect().height);
      if (h > 0) setToolbarHeight(h);
    };
    sync();
    const ro = new ResizeObserver(sync);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const isWholeFileFilter = typeof onFilterQueryChange === 'function';
  const filterText = filterQuery !== undefined ? filterQuery : localFilterText;
  const trimmedFilter = filterText.trim();
  const handleFilterChange = (next: string) => {
    if (onFilterQueryChange) {
      onFilterQueryChange(next);
    } else {
      setLocalFilterText(next);
    }
  };

  const headerCells = hasHeader ? records.header?.cells ?? null : null;
  const parsedRows = useMemo(() => records.rows.filter((r) => !hasHeader || r.record !== 0)
    .map((r) => ({ lineNumber: r.line, recordNumber: r.record, cells: r.cells, incomplete: r.incomplete })),
  [hasHeader, records.rows]);
  const selectedRow = selection && parsedRows.find((r) => r.lineNumber === selection.rowLineNumber && !r.incomplete);
  const selectedCell = selection && selectedRow ? {...selection, value: selectedRow.cells[selection.colIndex] ?? ''} : null;

  const colCount = useMemo(
    () =>
      resolveCsvColumnCount(
        headerCells,
        parsedRows.map((r) => r.cells),
      ),
    [headerCells, parsedRows],
  );

  const colLabels = useMemo(() => {
    const labels: string[] = [];
    for (let c = 0; c < colCount; c += 1) {
      const h = headerCells?.[c]?.trim();
      labels.push(h || `Col ${c + 1}`);
    }
    return labels;
  }, [colCount, headerCells]);

  // Detect numeric columns so numbers right-align cleanly
  const numericCols = useMemo(() => {
    const flags: boolean[] = [];
    for (let c = 0; c < colCount; c += 1) {
      let nonEmpty = 0;
      let numeric = 0;
      for (let r = 0; r < Math.min(parsedRows.length, 200); r += 1) {
        const val = (parsedRows[r].cells[c] ?? '').trim();
        if (!val) continue;
        nonEmpty += 1;
        if (parseNumericCell(val) !== null) numeric += 1;
      }
      flags.push(nonEmpty > 0 && numeric / nonEmpty >= 0.85);
    }
    return flags;
  }, [colCount, parsedRows]);

  const displayedRows = useMemo(() => {
    const needle = trimmedFilter.toLowerCase();
    // When whole-file engine filtering is active, `lines` are already the matched rows across the entire file.
    let rows =
      !isWholeFileFilter && needle
        ? parsedRows.filter((row) => row.cells.some((c) => c.toLowerCase().includes(needle)))
        : parsedRows;

    if (sortState && !isWholeFileSort) {
      const { colIndex, dir } = sortState;
      const mult = dir === 'asc' ? 1 : -1;
      const collator = new Intl.Collator(i18n.language, { numeric: true, sensitivity: 'base' });
      rows = [...rows].sort((a, b) => {
        const av = (a.cells[colIndex] ?? '').trim();
        const bv = (b.cells[colIndex] ?? '').trim();
        if (!av && !bv) return 0;
        if (!av) return 1;
        if (!bv) return -1;
        const an = parseNumericCell(av);
        const bn = parseNumericCell(bv);
        if (an !== null && bn !== null) {
          return (an - bn) * mult;
        }
        return collator.compare(av, bv) * mult;
      });
    }
    return rows;
  }, [parsedRows, trimmedFilter, isWholeFileFilter, sortState, isWholeFileSort, i18n.language]);

  const totalDocLines = totalLines ?? records.rows.length;
  const totalDataRows = headerCells ? Math.max(0, totalDocLines - 1) : totalDocLines;
  const isViewportOnlyFilter =
    !isWholeFileFilter && totalLines !== undefined && totalLines > records.rows.length;
  const headerMatchesFilter =
    trimmedFilter.length > 0 &&
    hasHeader &&
    (headerMatches ?? headerCells?.some((v) => v.toLowerCase().includes(trimmedFilter.toLowerCase())));
  const matchedDataRows = isWholeFileFilter
    ? Math.max(0, (externalMatchedLines ?? parsedRows.length) - (headerMatchesFilter ? 1 : 0))
    : displayedRows.length;

  const activeColStats = useMemo(() => {
    const colIdx = selectedColStatsIdx ?? selectedCell?.colIndex ?? null;
    if (colIdx === null || colIdx >= colCount) return null;
    if (externalColStats && externalColStats.col_index === colIdx) {
      return {
        colLabel: colLabels[colIdx] ?? `Col ${colIdx + 1}`,
        nonEmpty: externalColStats.non_empty,
        unique: externalColStats.unique,
        uniqueCapped: externalColStats.unique_capped,
        isNumeric: externalColStats.is_numeric,
        sum: externalColStats.sum,
        avg: externalColStats.avg,
        min: externalColStats.min,
        max: externalColStats.max,
        isWholeFile: true,
      };
    }
    let nonEmpty = 0;
    const uniq = new Set<string>();
    let numCount = 0;
    let sum = 0;
    let min: number | null = null;
    let max: number | null = null;
    for (const row of displayedRows) {
      const val = (row.cells[colIdx] ?? '').trim();
      if (!val) continue;
      nonEmpty += 1;
      uniq.add(val);
      const n = parseNumericCell(val);
      if (n !== null) {
        numCount += 1;
        sum += n;
        min = min === null ? n : Math.min(min, n);
        max = max === null ? n : Math.max(max, n);
      }
    }
    return {
      colLabel: colLabels[colIdx] ?? `Col ${colIdx + 1}`,
      nonEmpty,
      unique: uniq.size,
      uniqueCapped: false,
      isNumeric: numCount > 0 && numCount === nonEmpty,
      sum,
      avg: numCount > 0 ? sum / numCount : 0,
      min,
      max,
      isWholeFile: false,
    };
  }, [selectedColStatsIdx, selectedCell, colCount, displayedRows, colLabels, externalColStats]);

  const handleHeaderClick = (cIdx: number) => {
    setSelectedColStatsIdx(cIdx);
    onSelectStatsCol?.(cIdx);
    const computeNext = (prev: SortState | null): SortState | null => {
      if (!prev || prev.colIndex !== cIdx) return { colIndex: cIdx, dir: 'asc' };
      if (prev.dir === 'asc') return { colIndex: cIdx, dir: 'desc' };
      return null;
    };
    if (onSortChange) {
      onSortChange(computeNext(sortState));
    } else {
      setLocalSortState(computeNext);
    }
  };

  const handleCopyCell = () => {
    if (!selectedCell) return;
    void navigator.clipboard?.writeText(selectedCell.value);
    setCopied(true);
    if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
    copiedTimerRef.current = window.setTimeout(() => {
      copiedTimerRef.current = null;
      setCopied(false);
    }, 1200);
  };

  const numFmt = useMemo(
    () => new Intl.NumberFormat(i18n.language, { maximumFractionDigits: 2 }),
    [i18n.language],
  );

  const partialWindowTotalRows =
    trimmedFilter && isWholeFileFilter ? matchedDataRows : totalDataRows;
  const isPartialWindow =
    displayedRows.length > 0 &&
    (partialWindowTotalRows > displayedRows.length || isViewportOnlyFilter);

  return (
    <div data-testid="csv-table-view" className="flex min-w-full flex-col">
      {/* Compact Sticky Control, Quick Filter & Cell Formula / Column Stats Bar */}
      <div
        ref={toolbarRef}
        data-testid="csv-toolbar"
        style={viewportWidth && viewportWidth > 0 ? { width: `${viewportWidth}px` } : undefined}
        className="sticky start-0 top-0 z-20 flex flex-wrap items-center gap-2 border-b border-[var(--ov-border)] bg-[var(--ov-chrome)] px-2.5 py-1 font-sans text-[11px]"
      >
        <label className="flex shrink-0 cursor-pointer select-none items-center gap-1.5 text-[var(--ov-fg)]">
          <input
            type="checkbox"
            data-testid="csv-header-toggle"
            checked={hasHeader}
            onChange={(e) => setHasHeader(e.target.checked)}
            className="h-3.5 w-3.5 accent-[var(--ov-fg)]"
          />
          <span>{t('text_viewer.csv_first_row_header')}</span>
        </label>

        <div className="relative flex items-center gap-1">
          <input
            type="text"
            data-testid="csv-filter-input"
            value={filterText}
            onChange={(e) => handleFilterChange(e.target.value)}
            placeholder={t('text_viewer.csv_filter_placeholder')}
            className="ov-input h-5 w-40 pe-5 text-[11px]"
          />
          {filterText.length > 0 && (
            <button
              type="button"
              data-testid="csv-filter-clear-btn"
              onClick={() => handleFilterChange('')}
              aria-label={t('text_viewer.search_close')}
              className="absolute end-1 text-xs leading-none text-[var(--ov-muted)] hover:text-[var(--ov-fg)]"
            >
              ×
            </button>
          )}
        </div>

        {trimmedFilter.length > 0 && (
          <span
            data-testid="csv-filter-status"
            className="ov-num shrink-0 rounded bg-[var(--ov-surface)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--ov-muted)]"
          >
            {filterPending
              ? t('text_viewer.csv_filter_searching')
              : isWholeFileFilter
                ? externalFilterTruncated
                  ? t('text_viewer.csv_filter_matches_truncated', { count: matchedDataRows })
                  : t('text_viewer.csv_filter_matches', {
                      count: matchedDataRows,
                      total: totalDataRows,
                    })
                : isViewportOnlyFilter
                  ? t('text_viewer.csv_filter_matches_viewport', {
                      count: matchedDataRows,
                      visible: parsedRows.length,
                      total: totalDataRows,
                    })
                  : t('text_viewer.csv_filter_matches', {
                      count: matchedDataRows,
                      total: parsedRows.length,
                    })}
          </span>
        )}

        {sortState && !isWholeFileSort && isPartialWindow && (
          <span
            data-testid="csv-sort-window-badge"
            title={t('text_viewer.csv_sort_window_tooltip', {
              rows: displayedRows.length,
              total: partialWindowTotalRows,
            })}
            className="ov-num shrink-0 rounded border border-[var(--ov-border)] bg-[var(--ov-surface)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--ov-muted)]"
          >
            {t('text_viewer.csv_sort_window_badge', {
              rows: displayedRows.length,
              total: partialWindowTotalRows,
            })}
          </span>
        )}
        {sortState && isWholeFileSort && sortStatus === 'pending' && (
          <span
            data-testid="csv-sort-status-badge"
            className="ov-num shrink-0 rounded border border-[var(--ov-border)] bg-[var(--ov-surface)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--ov-muted)]"
          >
            {t('text_viewer.csv_sort_pending')}
          </span>
        )}
        {sortState && isWholeFileSort && sortStatus === 'budget_exceeded' && (
          <span
            data-testid="csv-sort-status-badge"
            className="ov-num shrink-0 rounded border border-amber-500/40 bg-amber-500/10 px-1.5 py-0.5 font-mono text-[10px] text-[var(--ov-fg)]"
          >
            {t('text_viewer.csv_sort_budget_exceeded')}
          </span>
        )}

        <span className="ov-divider" />

        <InlineLimitControl />
        {!trimmedFilter && filterPending && !partial && <span role="status">{t('text_viewer.indexing_badge')}</span>}

        <span className="ov-divider" />

        {selectedCell ? (
          // `basis-64` (not a zero basis): when less than that is left on a toolbar line the bar
          // wraps to its own line instead of being squeezed narrower than its copy button.
          <div
            data-testid="csv-cell-bar"
            className="flex min-w-0 grow basis-64 items-center gap-2"
          >
            <span
              title={`R${selectedCell.rowLineNumber + 1} · ${selectedCell.colLabel}`}
              className="ov-num min-w-0 max-w-64 truncate rounded bg-[var(--ov-surface)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--ov-muted)]"
            >
              R{selectedCell.rowLineNumber + 1} · {selectedCell.colLabel}
            </span>
            <span
              data-testid="csv-cell-full-value"
              className="min-w-0 flex-1 truncate font-mono text-[var(--ov-fg)]"
              title={selectedCell.value}
            >
              {selectedCell.value}
            </span>
            <button
              type="button"
              data-testid="csv-cell-copy-btn"
              onClick={handleCopyCell}
              className="ov-btn-ghost h-5 shrink-0 px-2 text-[10px]"
            >
              {copied ? t('text_viewer.json_copied') : t('text_viewer.csv_copy_cell')}
            </button>
          </div>
        ) : (
          <span className="truncate text-[var(--ov-muted)]">
            {t('text_viewer.csv_select_cell_hint')}
          </span>
        )}

        {skippedOversizedRecords > 0 && (
          <span
            data-testid="csv-oversized-skipped"
            className="ov-num shrink-0 rounded border border-amber-500/40 bg-amber-500/10 px-1.5 py-0.5 font-mono text-[10px] text-[var(--ov-fg)]"
          >
            {t('text_viewer.csv_oversized_skipped', { count: skippedOversizedRecords })}
          </span>
        )}
        {partial && <span data-testid="csv-partial">{t('text_viewer.csv_incomplete')}</span>}
        {activeColStats && (
          <span
            data-testid="csv-col-stats"
            className="ov-num ms-auto shrink-0 rounded bg-[var(--ov-surface)] px-2 py-0.5 font-mono text-[10px] text-[var(--ov-muted)]"
          >
            {activeColStats.isNumeric
              ? t('text_viewer.csv_col_stats_num', {
                  nonEmpty: activeColStats.nonEmpty,
                  unique: activeColStats.uniqueCapped
                    ? `${numFmt.format(activeColStats.unique)}+`
                    : activeColStats.unique,
                  sum: numFmt.format(activeColStats.sum),
                  avg: numFmt.format(activeColStats.avg),
                })
              : t('text_viewer.csv_col_stats_text', {
                  nonEmpty: activeColStats.nonEmpty,
                  unique: activeColStats.uniqueCapped
                    ? `${numFmt.format(activeColStats.unique)}+`
                    : activeColStats.unique,
                })}
            {activeColStats.isWholeFile &&
              activeColStats.isNumeric &&
              activeColStats.min !== null &&
              activeColStats.max !== null && (
                <span data-testid="csv-col-stats-range" className="ms-1 opacity-85">
                  {t('text_viewer.csv_col_stats_range', {
                    min: numFmt.format(activeColStats.min),
                    max: numFmt.format(activeColStats.max),
                  })}
                </span>
              )}
            {!activeColStats.isWholeFile && isPartialWindow && (
              <span data-testid="csv-col-stats-scope" className="ms-1 opacity-80">
                {t('text_viewer.csv_col_stats_window_suffix', { rows: displayedRows.length })}
              </span>
            )}
          </span>
        )}
      </div>

      <table className="w-full border-collapse text-start text-xs">
        <thead
          data-testid="csv-sticky-thead"
          style={{ top: `${toolbarHeight}px` }}
          className="sticky z-10 bg-[var(--ov-surface)] shadow-[0_1px_0_var(--ov-border)]"
        >
          <tr>
            <th className="w-12 border-e border-[var(--ov-border)] px-2 py-1.5 text-end font-mono text-[10px] font-semibold text-[var(--ov-muted)]">
              #
            </th>
            {colLabels.map((label, cIdx) => {
              const isSorted = sortState?.colIndex === cIdx;
              const isNum = numericCols[cIdx];
              const head = cutInline(label, inlineLimit);
              return (
                <th
                  key={cIdx}
                  data-testid={`csv-th-${cIdx}`}
                  title={
                    isSorted && !isWholeFileSort && isPartialWindow
                      ? `${label} — ${t('text_viewer.csv_sort_window_tooltip', {
                          rows: displayedRows.length,
                          total: partialWindowTotalRows,
                        })}`
                      : label
                  }
                  onClick={() => handleHeaderClick(cIdx)}
                  className={`cursor-pointer select-none whitespace-nowrap border-e border-[var(--ov-border)] px-2.5 py-1.5 font-sans text-[11px] font-semibold text-[var(--ov-fg)] hover:bg-[var(--ov-surface-hover)] ${
                    isNum ? 'text-end' : 'text-start'
                  }`}
                >
                  <span>
                    {head.text}
                    {head.truncated && '…'}
                  </span>
                  {isSorted && (
                    <span className="ms-1 text-[10px] opacity-75">
                      {sortState.dir === 'asc' ? '▲' : '▼'}
                    </span>
                  )}
                </th>
              );
            })}
          </tr>
        </thead>
        <tbody>
          {!filterPending && displayedRows.length === 0 && trimmedFilter.length > 0 ? (
            <tr data-testid="csv-filter-empty">
              <td
                colSpan={Math.max(1, colCount) + 1}
                className="px-4 py-8 text-center font-sans text-xs text-[var(--ov-muted)]"
              >
                {isWholeFileFilter
                  ? t('text_viewer.csv_filter_no_matches_all', { total: totalDataRows })
                  : isViewportOnlyFilter
                    ? t('text_viewer.csv_filter_no_matches_viewport', {
                        visible: parsedRows.length,
                        total: totalDataRows,
                      })
                    : t('text_viewer.csv_filter_no_matches')}
              </td>
            </tr>
          ) : (
            displayedRows.map((row) => (
              <tr
                key={row.lineNumber}
                className="border-b border-[var(--ov-border-subtle)] hover:bg-[var(--ov-surface)]"
              >
                <td className="ov-num border-e border-[var(--ov-border)] bg-[var(--ov-surface)]/70 px-2 py-1 text-end font-mono text-[11px] text-[var(--ov-muted)]">
                  {row.recordNumber + 1}
                </td>
                {row.incomplete ? <td colSpan={Math.max(1,colCount)}>{t('text_viewer.csv_incomplete')}</td> : Array.from({ length: colCount }, (_, cIdx) => {
                  const cell = row.cells[cIdx] ?? '';
                  const isSelected =
                    selectedCell?.rowLineNumber === row.lineNumber &&
                    selectedCell?.colIndex === cIdx;
                  const isNum = numericCols[cIdx];
                  // Inline rule: show the cell in full up to the limit (the table scrolls
                  // horizontally); cut longer cells and mark them with their size.
                  const shown = cutInline(cell, inlineLimit);
                  return (
                    <td
                      key={cIdx}
                      data-testid={`csv-cell-${row.lineNumber}-${cIdx}`}
                      title={cell}
                      onClick={() => {
                        setSelectedCell({
                          rowLineNumber: row.lineNumber,
                          colIndex: cIdx,
                          colLabel: colLabels[cIdx] ?? `Col ${cIdx + 1}`,
                        });
                        setSelectedColStatsIdx(cIdx);
                        onSelectStatsCol?.(cIdx);
                      }}
                      className={`cursor-pointer whitespace-nowrap border-e border-[var(--ov-border-subtle)] px-2.5 py-1 ${
                        isNum ? 'ov-num text-end font-mono' : 'text-start'
                      } ${
                        isSelected
                          ? 'bg-[var(--ov-accent-soft)] ring-1 ring-inset ring-[var(--ov-fg)]/45'
                          : ''
                      }`}
                    >
                      {shown.truncated && (
                        <ValueSizeBadge
                          testId={`csv-size-${row.lineNumber}-${cIdx}`}
                          shownChars={shown.text.length}
                          totalBytes={utf8ByteLength(cell)}
                        />
                      )}
                      {shown.text}
                      {shown.truncated && '…'}
                    </td>
                  );
                })}
              </tr>
            ))
          )}
        </tbody>
      </table>
    </div>
  );
}
