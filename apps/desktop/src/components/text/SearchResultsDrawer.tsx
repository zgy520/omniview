import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { engineClient, nextEngineRequestId } from '../../services/engineClient';
import type { TextLineSlice } from '../../types/engine';
import { highlightTextSegmentsMulti, type MultiHighlightSegment } from './utils/logHighlight';

import { IconClose } from '../Icons';

export interface GroupedSearchHitRow {
  lineNumber: number;
  hitCount: number;
  firstHitIndex: number;
  firstHitStartByte?: number;
  firstHitEndByte?: number;
}

interface SearchResultsDrawerProps {
  open: boolean;
  docId: number;
  sourceTitle?: string;
  sourceUri?: string;
  logEvidence?: boolean;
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
const PREVIEW_CHARS = 400;
const PREVIEW_BYTES = 768;
const MAX_EVIDENCE_LINES = 10_000;

const cacheKey = (row: GroupedSearchHitRow) =>
  `${row.lineNumber}:${row.firstHitStartByte ?? ''}:${row.firstHitEndByte ?? ''}`;

/** Preserve existing highlights when cropping, rather than rerunning regexes
 * against an artificial start/end of the source line. */
function snippetSegments(slice: TextLineSlice, query: string | string[], caseSensitive: boolean, useRegex: boolean, clip: boolean) {
  const all: MultiHighlightSegment[] = slice.highlight_range
    ? [
        { text: slice.text.slice(0, slice.highlight_range[0]), kind: 'none' },
        { text: slice.text.slice(...slice.highlight_range), kind: 'search' },
        { text: slice.text.slice(slice.highlight_range[1]), kind: 'none' },
      ]
    : highlightTextSegmentsMulti(slice.text, query, caseSensitive, useRegex, []) ?? [{ text: slice.text, kind: 'none' }];
  if (!clip) return { cropped: all, clippedStart: Boolean(slice.clipped_start), clippedEnd: slice.truncated };
  let first = 0;
  for (const segment of all) {
    if (segment.kind === 'search') break;
    first += segment.text.length;
  }
  // If no exact match could be located, show the prefix, not an invented hit.
  if (first === slice.text.length) first = 0;
  let start = slice.text.length <= PREVIEW_CHARS ? 0 : Math.max(0, first - 120);
  let end = Math.min(slice.text.length, start + PREVIEW_CHARS);
  if (start > 0 && /[\uDC00-\uDFFF]/.test(slice.text[start])) start--;
  if (end < slice.text.length && /[\uDC00-\uDFFF]/.test(slice.text[end])) end++;
  let offset = 0;
  const cropped = all.flatMap((segment) => {
    const lo = Math.max(0, start - offset);
    const hi = Math.min(segment.text.length, end - offset);
    offset += segment.text.length;
    return hi > lo ? [{ ...segment, text: segment.text.slice(lo, hi) }] : [];
  });
  return { cropped, clippedStart: Boolean(slice.clipped_start || start > 0), clippedEnd: slice.truncated || end < slice.text.length };
}

export function SearchResultsDrawer({
  open,
  docId,
  sourceTitle,
  sourceUri,
  logEvidence = true,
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
  const cacheRef = useRef<Map<string, TextLineSlice | null>>(new Map());
  const busyRef = useRef(false);
  const fetchSeqRef = useRef(0);
  const requestIdsRef = useRef(new Set<number>());
  const [selected, setSelected] = useState<Set<number>>(() => new Set());
  const [copying, setCopying] = useState(false);
  const [copyStatus, setCopyStatus] = useState<string | null>(null);
  const scope = JSON.stringify([open, docId, cacheResetKey, sourceUri, stale, query, caseSensitive, useRegex, logEvidence]);
  const scopeRef = useRef(scope);
  scopeRef.current = scope;
  const staleRef = useRef(stale);
  staleRef.current = stale;
  const copySequence = useRef(0);
  const selectedRows = useMemo(() => selected.size ? groupedHits.filter((row) => selected.has(row.lineNumber)) : [], [groupedHits, selected]);
  const selectedIdentity = JSON.stringify(selectedRows.map((row) => [row.lineNumber, row.firstHitStartByte, row.firstHitEndByte]));
  const selectedIdentityRef = useRef(selectedIdentity);
  selectedIdentityRef.current = selectedIdentity;

  async function copySelected() {
    if (stale || copying || selectedRows.length === 0 || selectedRows.length > MAX_EVIDENCE_LINES) return;
    const identity = selectedIdentity;
    const seq = ++copySequence.current;
    const current = () => scope === scopeRef.current && identity === selectedIdentityRef.current &&
      seq === copySequence.current && !staleRef.current;
    setCopying(true);
    setCopyStatus(null);
    try {
      const response = await engineClient.textBuildExcerpt(docId, 'bookmarks',
        selectedRows.map((row) => row.lineNumber), false, MAX_EVIDENCE_LINES,
        { context_radius: 0, include_line_numbers: true, format: 'plain', title: sourceTitle });
      if (!current()) return;
      // A partial row or an omitted selected line is not complete evidence.
      if (response.truncated || (response.partial_lines ?? 0) > 0 || response.line_count !== selectedRows.length) {
        setCopyStatus(t('text_viewer.search_evidence_incomplete'));
        return;
      }
      if (!navigator.clipboard) throw new Error();
      await navigator.clipboard.writeText((sourceUri || sourceTitle ? (sourceUri ?? sourceTitle) + '\n' : '') + response.content);
      if (current()) setCopyStatus(t('text_viewer.inspector_copied'));
    } catch {
      if (current()) setCopyStatus(t('text_viewer.inspector_copy_failed'));
    } finally {
      if (scope === scopeRef.current && seq === copySequence.current) setCopying(false);
    }
  }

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
    busyRef.current = false;
    fetchSeqRef.current += 1;
    setScrollTop(0);
    setSelected(new Set());
    setCopyStatus(null);
    setCopying(false);
    setCacheTick((c) => c + 1);
    return () => {
      fetchSeqRef.current += 1;
      copySequence.current++;
      for (const requestId of requestIdsRef.current) void engineClient.requestCancel(requestId).catch(() => {});
      requestIdsRef.current.clear();
    };
  }, [scope]);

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

  // A single visible batch at a time. Deep hits use bounded engine-provided
  // byte windows with exact UTF-16 anchors; never infer legacy-encoding offsets.
  useEffect(() => {
    if (!open || stale || busyRef.current || visibleSlice.length === 0) return;
    const missing = visibleSlice.filter((row) => !cacheRef.current.has(cacheKey(row))).slice(0, 60);
    if (missing.length === 0) return;
    const seq = fetchSeqRef.current;
    busyRef.current = true;
    const stillCurrent = () => seq === fetchSeqRef.current && scope === scopeRef.current;
    const fetch = async () => {
      let slices: TextLineSlice[] = [];
      try {
        slices = await engineClient.textReadLines(docId, missing.map((row) => row.lineNumber), 0, 8192);
      } catch { /* mark missing previews unavailable until the next scope */ }
      if (!stillCurrent()) return;
      const byLine = new Map(slices.map((slice) => [slice.line_number, slice]));
      let cursor = 0;
      const process = async () => {
        while (stillCurrent() && cursor < missing.length) {
          const row = missing[cursor++];
          let slice = byLine.get(row.lineNumber) ?? null;
          if (logEvidence && row.firstHitStartByte !== undefined && slice?.truncated) {
            const requestId = nextEngineRequestId();
            requestIdsRef.current.add(requestId);
            try {
              const hit = await engineClient.textReadFullLine(docId, row.lineNumber, PREVIEW_BYTES, {
                aroundByte: row.firstHitStartByte, aroundEndByte: row.firstHitEndByte, requestId,
              });
              if (hit?.line_number === row.lineNumber) slice = hit;
            } catch { /* retain explicitly clipped prefix */ }
            finally { requestIdsRef.current.delete(requestId); }
          }
          if (!stillCurrent()) return;
          const map = cacheRef.current;
          map.set(cacheKey(row), slice);
          while (map.size > MAX_CACHE_LINES) {
            const key = map.keys().next().value;
            if (key === undefined) break;
            map.delete(key);
          }
          setCacheTick((c) => c + 1);
        }
      };
      await Promise.all(Array.from({ length: 4 }, () => process()));
      if (stillCurrent()) {
        busyRef.current = false;
        setCacheTick((c) => c + 1);
      }
    };
    void fetch();
  }, [open, stale, docId, scope, visibleSlice, cacheTick, logEvidence]);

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
    if (stale || groupedHits.length === 0) {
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

        <div className="flex shrink-0 items-center gap-1">
          {logEvidence && selectedRows.length > 0 && (
            <button
              type="button"
              data-testid="search-copy-evidence"
              disabled={stale || copying || selectedRows.length > MAX_EVIDENCE_LINES}
              title={t('text_viewer.search_copy_evidence', { count: selectedRows.length })}
              onClick={() => void copySelected()}
              className="ov-btn-ghost max-w-36 truncate px-2 text-[11px] disabled:opacity-50"
            >{t('text_viewer.search_copy_evidence', { count: selectedRows.length })}</button>
          )}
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
            <IconClose size={12} />
          </button>
        </div>
      </div>

      {copyStatus && <div role="status" data-testid="search-evidence-status" className="break-all px-3 py-1 text-[11px] text-[var(--ov-muted)]">{copyStatus}</div>}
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
                const slice = stale ? undefined : cacheRef.current.get(cacheKey(row));
                const isSelected =
                  absoluteIdx === cursorIdx || row.lineNumber === activeLineNumber;
                const snippet = slice ? snippetSegments(slice, query, caseSensitive, useRegex, logEvidence) : null;

                return (
                  <div key={row.lineNumber} className="flex w-max min-w-full items-center gap-1 border-b border-[var(--ov-border-subtle)]/60 ps-2"
                    style={{ height: `${ROW_HEIGHT_PX}px` }}>
                    {logEvidence && <input
                      type="checkbox"
                      className="shrink-0"
                      data-testid={`search-evidence-select-${row.lineNumber}`}
                      aria-label={t('text_viewer.search_evidence_select', { line: numFmt.format(row.lineNumber + 1) })}
                      checked={selected.has(row.lineNumber)}
                      disabled={stale || copying}
                      onChange={(e) => {
                        const checked = e.currentTarget.checked;
                        setSelected((prev) => {
                          const next = new Set(prev);
                          if (checked) next.add(row.lineNumber);
                          else next.delete(row.lineNumber);
                          return next;
                        });
                        setCopyStatus(null);
                      }}
                    />}
                    <button
                    type="button"
                    data-testid={`search-result-row-${row.lineNumber}`}
                    disabled={stale}
                    style={{ height: `${ROW_HEIGHT_PX}px` }}
                    onClick={() => {
                      setCursorIdx(absoluteIdx);
                      onJumpLine(row.lineNumber, row.firstHitIndex);
                    }}
                    className={`flex w-max min-w-0 flex-1 items-center gap-2 px-2 text-start font-mono text-[11px] transition-colors ${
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
                    <span className="min-w-0 whitespace-pre">
                      {snippet?.clippedStart && <span aria-label={t('text_viewer.search_excerpt_clipped')}>…</span>}
                      {snippet ? (
                        snippet.cropped.map((seg, segIdx) =>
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
                        <span className="text-[var(--ov-muted)]">{slice === null ? t('text_viewer.search_excerpt_unavailable') : '…'}</span>
                      )}
                      {snippet?.clippedEnd && <span aria-label={t('text_viewer.search_excerpt_clipped')}>…</span>}
                    </span>
                  </button>
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>
    </section>
  );
}
