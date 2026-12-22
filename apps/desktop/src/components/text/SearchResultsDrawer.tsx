import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { engineClient } from '../../services/engineClient';
import { highlightTextSegmentsMulti } from './utils/logHighlight';

export interface GroupedSearchHitRow {
  lineNumber: number;
  hitCount: number;
  firstHitIndex: number;
}

interface SearchResultsDrawerProps {
  open: boolean;
  docId: number;
  cacheResetKey: string;
  groupedHits: GroupedSearchHitRow[];
  totalRawHits: number;
  hitsTruncated?: boolean;
  partial?: boolean;
  scannedLines?: number;
  activeLineNumber: number | null;
  scanning: boolean;
  stale?: boolean;
  query: string | string[];
  caseSensitive: boolean;
  useRegex: boolean;
  onJumpLine: (lineNumber: number, firstHitIndex: number) => void;
  onFocusEditor: () => void;
  onStopScan: () => void;
  onClose: () => void;
}

const ROW_HEIGHT_PX = 24;
const OVERSCAN_ROWS = 6;
const MAX_CACHE_LINES = 400;
const MIN_HEIGHT_PX = 110;
const MAX_HEIGHT_PX = 420;
const DEFAULT_HEIGHT_PX = 180;

export function SearchResultsDrawer({
  open,
  docId,
  cacheResetKey,
  groupedHits,
  totalRawHits,
  hitsTruncated = false,
  partial = false,
  scannedLines,
  activeLineNumber,
  scanning,
  stale = false,
  query,
  caseSensitive,
  useRegex,
  onJumpLine,
  onFocusEditor,
  onStopScan,
  onClose,
}: SearchResultsDrawerProps) {
  const { t, i18n } = useTranslation('common');
  const [heightPx, setHeightPx] = useState(DEFAULT_HEIGHT_PX);
  const [scrollTop, setScrollTop] = useState(0);
  const [cursorIdx, setCursorIdx] = useState<number>(-1);
  const [cacheTick, setCacheTick] = useState(0);

  const listRef = useRef<HTMLDivElement>(null);
  const wasOpenRef = useRef(false);
  const cacheRef = useRef<Map<number, string>>(new Map());
  const inFlightRef = useRef<Set<number>>(new Set());
  const fetchSeqRef = useRef(0);

  useEffect(() => {
    const justOpened = open && !wasOpenRef.current;
    wasOpenRef.current = open;
    if (justOpened) {
      const id = window.setTimeout(() => listRef.current?.focus(), 0);
      return () => window.clearTimeout(id);
    }
    return undefined;
  }, [open]);

  useEffect(() => {
    cacheRef.current.clear();
    inFlightRef.current.clear();
    fetchSeqRef.current += 1;
    setScrollTop(0);
    setCacheTick((c) => c + 1);
  }, [docId, cacheResetKey]);

  useEffect(() => {
    if (activeLineNumber === null) return;
    const idx = groupedHits.findIndex((h) => h.lineNumber === activeLineNumber);
    if (idx >= 0) {
      setCursorIdx(idx);
    }
  }, [activeLineNumber, groupedHits]);

  const visibleRowCount = Math.max(4, Math.ceil(heightPx / ROW_HEIGHT_PX));
  const startIdx = Math.max(0, Math.floor(scrollTop / ROW_HEIGHT_PX) - OVERSCAN_ROWS);
  const endIdx = Math.min(groupedHits.length, startIdx + visibleRowCount + OVERSCAN_ROWS * 2);

  const visibleSlice = useMemo(
    () => groupedHits.slice(startIdx, endIdx),
    [groupedHits, startIdx, endIdx],
  );

  // Batch fetch visible uncached snippets on demand with a 400-line LRU cache.
  useEffect(() => {
    if (!open || visibleSlice.length === 0) return;
    const missing: number[] = [];
    for (const row of visibleSlice) {
      if (!cacheRef.current.has(row.lineNumber) && !inFlightRef.current.has(row.lineNumber)) {
        missing.push(row.lineNumber);
      }
      if (missing.length >= 60) break;
    }
    if (missing.length === 0) return;

    const seq = ++fetchSeqRef.current;
    for (const ln of missing) inFlightRef.current.add(ln);

    void engineClient
      .textReadLines(docId, missing, 0, 8192)
      .then((slices) => {
        if (seq !== fetchSeqRef.current) return;
        const map = cacheRef.current;
        for (const s of slices) {
          if (map.has(s.line_number)) map.delete(s.line_number);
          map.set(s.line_number, s.text);
        }
        for (const ln of missing) {
          if (!map.has(ln)) {
            map.set(ln, '');
          }
        }
        while (map.size > MAX_CACHE_LINES) {
          const oldestKey = map.keys().next().value;
          if (oldestKey === undefined) break;
          map.delete(oldestKey);
        }
        setCacheTick((c) => c + 1);
      })
      .catch(() => {})
      .finally(() => {
        for (const ln of missing) inFlightRef.current.delete(ln);
      });
  }, [open, docId, visibleSlice, cacheTick]);

  const handleResizePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    const startY = e.clientY;
    const startH = heightPx;

    const onMove = (moveEvt: PointerEvent) => {
      const delta = startY - moveEvt.clientY;
      setHeightPx(Math.max(MIN_HEIGHT_PX, Math.min(MAX_HEIGHT_PX, startH + delta)));
    };
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };

  const ensureIndexVisible = (idx: number) => {
    const el = listRef.current;
    if (!el) return;
    const rowTop = idx * ROW_HEIGHT_PX;
    const rowBottom = rowTop + ROW_HEIGHT_PX;
    const viewH = el.clientHeight || heightPx - 32;
    if (rowTop < el.scrollTop) {
      el.scrollTop = rowTop;
      setScrollTop(rowTop);
    } else if (rowBottom > el.scrollTop + viewH) {
      const nextTop = Math.max(0, rowBottom - viewH);
      el.scrollTop = nextTop;
      setScrollTop(nextTop);
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (groupedHits.length === 0) {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
      return;
    }

    const resolvedCursorIdx =
      cursorIdx >= 0 && cursorIdx < groupedHits.length
        ? cursorIdx
        : activeLineNumber !== null
          ? groupedHits.findIndex((h) => h.lineNumber === activeLineNumber)
          : -1;

    if (e.key === 'ArrowDown') {
      e.preventDefault();
      e.stopPropagation();
      const nextIdx =
        resolvedCursorIdx < 0 ? 0 : Math.min(groupedHits.length - 1, resolvedCursorIdx + 1);
      setCursorIdx(nextIdx);
      ensureIndexVisible(nextIdx);
      const item = groupedHits[nextIdx];
      onJumpLine(item.lineNumber, item.firstHitIndex);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      e.stopPropagation();
      const prevIdx =
        resolvedCursorIdx < 0 ? groupedHits.length - 1 : Math.max(0, resolvedCursorIdx - 1);
      setCursorIdx(prevIdx);
      ensureIndexVisible(prevIdx);
      const item = groupedHits[prevIdx];
      onJumpLine(item.lineNumber, item.firstHitIndex);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      e.stopPropagation();
      if (resolvedCursorIdx >= 0 && resolvedCursorIdx < groupedHits.length) {
        const item = groupedHits[resolvedCursorIdx];
        onJumpLine(item.lineNumber, item.firstHitIndex);
      }
      onFocusEditor();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      onClose();
    }
  };

  if (!open) return null;

  const numFmt = new Intl.NumberFormat(i18n.language);
  const totalHeight = groupedHits.length * ROW_HEIGHT_PX;
  // Touch cacheTick so memoized snippets observe newly hydrated lines
  void cacheTick;

  return (
    <section
      data-testid="search-results-drawer"
      aria-label={t('text_viewer.search_results_title')}
      style={{ height: `${heightPx}px` }}
      className="flex shrink-0 flex-col border-t border-[var(--ov-border)] bg-[var(--ov-chrome)] text-xs"
    >
      {/* Drag Splitter */}
      <div
        role="separator"
        tabIndex={0}
        aria-orientation="horizontal"
        aria-label={t('text_viewer.search_results_title')}
        aria-valuenow={heightPx}
        aria-valuemin={MIN_HEIGHT_PX}
        aria-valuemax={MAX_HEIGHT_PX}
        data-testid="search-results-resizer"
        onPointerDown={handleResizePointerDown}
        onKeyDown={(e) => {
          const step = e.shiftKey ? 48 : 16;
          let next: number | null = null;
          if (e.key === 'ArrowUp') next = heightPx + step;
          else if (e.key === 'ArrowDown') next = heightPx - step;
          else if (e.key === 'Home') next = MIN_HEIGHT_PX;
          else if (e.key === 'End') next = MAX_HEIGHT_PX;
          if (next === null) return;
          e.preventDefault();
          setHeightPx(Math.max(MIN_HEIGHT_PX, Math.min(MAX_HEIGHT_PX, next)));
        }}
        className="h-1 w-full shrink-0 cursor-row-resize bg-transparent transition-colors hover:bg-[var(--ov-fg)]/25"
      />

      {/* Drawer Header */}
      <div className="flex items-center justify-between gap-2 border-b border-[var(--ov-border-subtle)] px-3 py-1">
        <div className="flex min-w-0 items-center gap-2">
          <span className="font-semibold text-[var(--ov-fg)]">
            {t('text_viewer.search_results_title')}
          </span>
          <span className={`ov-num font-mono text-[11px] text-[var(--ov-muted)] ${stale ? 'opacity-50' : ''}`}>
            {t('text_viewer.search_results_line_hits', {
              lines: numFmt.format(groupedHits.length),
              hits: hitsTruncated ? `${numFmt.format(totalRawHits)}+` : numFmt.format(totalRawHits),
            })}
          </span>
          {stale && (
            <span data-testid="drawer-stale-badge" className="truncate rounded bg-[var(--ov-surface)] px-1.5 py-0.5 text-[10px] text-[var(--ov-muted)]">
              {t('text_viewer.results_stale')}
            </span>
          )}
          {hitsTruncated && !scanning && (
            <span
              data-testid="search-hits-truncated-badge"
              className="truncate rounded bg-[var(--ov-surface)] px-1.5 py-0.5 text-[10px] text-[var(--ov-log-warn)]"
            >
              {t('text_viewer.search_hits_truncated_hint')}
            </span>
          )}
          {partial && (
            <span
              data-testid="search-partial-badge"
              className="truncate rounded bg-[var(--ov-surface)] px-1.5 py-0.5 text-[10px] text-[var(--ov-log-warn)]"
            >
              {t('text_viewer.long_line_partial_hint')}
            </span>
          )}
          {scanning && scannedLines !== undefined && scannedLines > 0 && (
            <span data-testid="search-scanned-lines" className="ov-num font-mono text-[10px] text-[var(--ov-muted)]">
              {t('text_viewer.search_scanned_lines', { count: scannedLines })}
            </span>
          )}
          {scanning && (
            <span
              data-testid="search-results-scanning"
              className="inline-flex items-center gap-1.5 rounded-full bg-[var(--ov-accent-soft)] px-2 py-0.5 text-[10px] font-medium text-[var(--ov-fg)]"
            >
              <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-emerald-500" />
              <span>{t('text_viewer.search_results_scanning')}</span>
            </span>
          )}
        </div>

        <div className="flex items-center gap-1">
          {scanning && (
            <button
              type="button"
              data-testid="search-results-stop-btn"
              onClick={onStopScan}
              className="ov-btn-ghost px-2 text-[11px] text-[var(--ov-log-error)]"
            >
              {t('text_viewer.search_results_stop')}
            </button>
          )}
          <button
            type="button"
            data-testid="search-results-close-btn"
            onClick={onClose}
            aria-label={t('text_viewer.search_close')}
            className="ov-btn-ghost px-1.5 text-sm leading-none"
          >
            ×
          </button>
        </div>
      </div>

      {/* Virtualized Results Body */}
      <div
        ref={listRef}
        data-testid="search-results-list"
        tabIndex={0}
        onKeyDown={handleKeyDown}
        onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}
        className="min-h-0 flex-1 overflow-auto bg-[var(--ov-bg)] outline-none"
      >
        {groupedHits.length === 0 ? (
          <div className="flex h-full items-center justify-center px-3 text-[11px] text-[var(--ov-muted)]">
            {t('text_viewer.search_results_empty')}
          </div>
        ) : (
          <div
            style={{
              height: `${totalHeight}px`,
              position: 'relative',
              width: 'max-content',
              minWidth: '100%',
            }}
          >
            <div style={{ transform: `translateY(${startIdx * ROW_HEIGHT_PX}px)` }}>
              {visibleSlice.map((row, offset) => {
                const absoluteIdx = startIdx + offset;
                const rawText = cacheRef.current.get(row.lineNumber);
                const isSelected =
                  absoluteIdx === cursorIdx || row.lineNumber === activeLineNumber;
                const segments =
                  rawText !== undefined
                    ? highlightTextSegmentsMulti(rawText, query, caseSensitive, useRegex, [])
                    : null;

                return (
                  <button
                    key={row.lineNumber}
                    type="button"
                    data-testid={`search-result-row-${row.lineNumber}`}
                    style={{ height: `${ROW_HEIGHT_PX}px` }}
                    onClick={() => {
                      setCursorIdx(absoluteIdx);
                      onJumpLine(row.lineNumber, row.firstHitIndex);
                    }}
                    className={`flex w-max min-w-full items-center gap-2 border-b border-[var(--ov-border-subtle)]/60 px-3 text-start font-mono text-[11px] transition-colors ${
                      isSelected
                        ? 'bg-[var(--ov-accent-soft)] text-[var(--ov-fg)]'
                        : 'text-[var(--ov-fg)] hover:bg-[var(--ov-chrome)]'
                    }`}
                  >
                    <span className="ov-num w-14 shrink-0 text-end text-[var(--ov-muted)]">
                      {row.lineNumber + 1}
                    </span>
                    {row.hitCount > 1 && (
                      <span
                        data-testid={`search-result-hits-${row.lineNumber}`}
                        className="ov-num shrink-0 rounded bg-[var(--ov-surface)] px-1.5 py-0.5 text-[10px] font-semibold text-[var(--ov-muted)]"
                      >
                        ×{row.hitCount}
                      </span>
                    )}
                    <span className="whitespace-pre">
                      {segments ? (
                        segments.map((seg, segIdx) =>
                          seg.kind === 'search' ? (
                            <mark
                              key={segIdx}
                              className="rounded-sm bg-amber-300/60 px-0.5 text-[var(--ov-fg)] dark:bg-amber-400/35"
                            >
                              {seg.text}
                            </mark>
                          ) : (
                            <span key={segIdx}>{seg.text}</span>
                          ),
                        )
                      ) : (
                        <span className="text-[var(--ov-muted)]">…</span>
                      )}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        )}
      </div>
    </section>
  );
}
