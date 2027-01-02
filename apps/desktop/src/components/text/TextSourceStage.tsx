import type { Dispatch, MutableRefObject, RefObject, SetStateAction } from 'react';
import { useTranslation } from 'react-i18next';
import type {
  TextDocumentInfo,
  TextFilterSummary,
  TextLineSlice,
  TextMinimapResponse,
  TextViewMode,
} from '../../types/engine';
import type { LogFixedPrefix } from '../../types/text';
import { IconChevronLeft, IconChevronRight, IconClose } from '../Icons';
import { CodeOutlinePanel, type CodeOutlineStatus } from './CodeOutlinePanel';
import { CsvTableView } from './CsvTableView';
import type { LogBookmarkItem } from './LogBookmarksPanel';
import { LogInspectorDrawer } from './LogInspectorDrawer';
import { LogMinimapRuler } from './LogMinimapRuler';
import { TextLineViewport } from './TextLineViewport';
import type { useCsvWindow } from './useCsvWindow';
import type { TextContextMenuState, TextExpandedLineEntry } from './useTextLineInteractions';
import type { ExpandedContexts } from './useTextSearchFilter';
import type { CodeOutlineItem } from './utils/codeOutline';
import type { CsvDelimiter } from './utils/csv';
import { readFixedLogCopy } from './utils/logFixedPrefix';
import type { HighlightRule } from './utils/logHighlight';
import type { TraceSelection } from './utils/logStructured';
import type { FoldableLineRow } from './utils/stackTraceFold';
import type { SyntaxLanguage } from './utils/syntaxHighlight';
import type { TextAdaptiveCapabilities } from './utils/textDocumentProfile';
import { readSourceSelection, type SourceSelection } from './utils/textSelectionStats';
import type { FilterChipItem } from './utils/textViewerHelpers';

export interface TextSourceStageProps {
  docId: number;
  title: string;
  uri: string;
  tocSide: 'left' | 'right';
  viewMode: TextViewMode;
  info: TextDocumentInfo | null;
  encoding: string;
  csvDelimiter: CsvDelimiter;
  csv: ReturnType<typeof useCsvWindow>;
  scrollRef: RefObject<HTMLDivElement | null>;
  needsScrollSyncRef: MutableRefObject<boolean>;
  scrollbarPointerDownRef: MutableRefObject<boolean>;
  pendingWordSelection: MutableRefObject<SourceSelection | null>;
  pendingLogEnd: MutableRefObject<number | null>;
  outlineToggleRef: RefObject<HTMLButtonElement | null>;
  outlinePanelRef: RefObject<HTMLElement | null>;
  showCodeOutlineBtn: boolean;
  codeOutlineOpen: boolean;
  outlineVariant: 'plain' | 'code';
  codeOutlineItems: CodeOutlineItem[];
  codeOutlineTruncated: boolean;
  codeOutlineStatus: CodeOutlineStatus;
  onToggleCodeOutline: () => Promise<void> | void;
  onCloseCodeOutline: () => void;
  showLineNumbers: boolean;
  wrap: boolean;
  logFixedPrefix: LogFixedPrefix;
  showWhitespace: boolean;
  fontSize: number;
  lineHeight: number;
  viewportHeight: number;
  viewportWidth: number;
  needsVirtualScroll: boolean;
  totalVirtualHeight: number;
  activeStartRow: number;
  startLine: number;
  visibleRows: number;
  totalLines: number;
  sourceLocating: boolean;
  preview: string[] | null;
  wrapSubline: { row: number; offsetPx: number } | null;
  displayRows: FoldableLineRow[];
  isFilterActive: boolean;
  filterSummary: TextFilterSummary | null;
  activeHitLine: number | null | undefined;
  activeHit: {
    lineNumber: number;
    occurrenceIndex: number;
    startByte: number;
    endByte: number;
  } | null;
  searchHitLines: number[];
  focusedLine: TextLineSlice | null;
  setFocusedLine: Dispatch<SetStateAction<TextLineSlice | null>>;
  adaptiveCaps: TextAdaptiveCapabilities;
  syntaxLang: SyntaxLanguage | null;
  selectedWord: string;
  setSelectedWord: Dispatch<SetStateAction<string>>;
  searchOpen: boolean;
  searchQuery: string;
  includeChips: FilterChipItem[];
  caseSensitive: boolean;
  useRegex: boolean;
  effectiveHighlightRules: HighlightRule[];
  expandedContexts: ExpandedContexts;
  resultsStale: boolean;
  expandedLines: Record<number, TextExpandedLineEntry>;
  bookmarks: LogBookmarkItem[];
  bookmarksAvailable: boolean;
  dragTargetLine: number | null;
  tailEnabled: boolean;
  tailPaused: boolean;
  pendingTailLines: number;
  pendingErrors: number;
  countIncomplete: boolean;
  minimap: TextMinimapResponse | null;
  drawerCacheEpoch: number;
  inspectedLine: TextLineSlice | null;
  inspectorRow: TextLineSlice | null;
  onScroll: () => void;
  onJumpToLine: (lineNum: number) => void;
  onInspectLine: (line: TextLineSlice) => void;
  onLoadMoreLine: (line: TextLineSlice) => void;
  onOpenContextMenu: (payload: TextContextMenuState) => void;
  onToggleBookmark?: (line: TextLineSlice) => void;
  onToggleStackHead: (headLine: number, currentlyCollapsed: boolean) => void;
  onToggleContext: (lineNum: number) => void;
  onMoreContext: (lineNum: number) => void;
  onJumpFromFilteredToSource: (lineNum: number) => void;
  onClearAllFilters: () => void;
  onCancelWindowAnchor: () => void;
  onResumeTail: () => void;
  onMinimapJumpRatio: (ratio: number) => void;
  onCloseInspector: () => void;
  onCaptureTraceRoundTrip: () => void;
  onToggleTailForTrace: () => void;
  onStartTrace: (selection: TraceSelection) => void;
  onQuickFilter: (kind: 'include' | 'exclude', token: string, structured?: boolean) => void;
  onHighlightField: (token: string, structured?: boolean) => void;
}

export function TextSourceStage({
  docId,
  title,
  uri,
  tocSide,
  viewMode,
  info,
  encoding,
  csvDelimiter,
  csv,
  scrollRef,
  needsScrollSyncRef,
  scrollbarPointerDownRef,
  pendingWordSelection,
  pendingLogEnd,
  outlineToggleRef,
  outlinePanelRef,
  showCodeOutlineBtn,
  codeOutlineOpen,
  outlineVariant,
  codeOutlineItems,
  codeOutlineTruncated,
  codeOutlineStatus,
  onToggleCodeOutline,
  onCloseCodeOutline,
  showLineNumbers,
  wrap,
  logFixedPrefix,
  showWhitespace,
  fontSize,
  lineHeight,
  viewportHeight,
  viewportWidth,
  needsVirtualScroll,
  totalVirtualHeight,
  activeStartRow,
  startLine,
  visibleRows,
  totalLines,
  sourceLocating,
  preview,
  wrapSubline,
  displayRows,
  isFilterActive,
  filterSummary,
  activeHitLine,
  activeHit,
  searchHitLines,
  focusedLine,
  setFocusedLine,
  adaptiveCaps,
  syntaxLang,
  selectedWord,
  setSelectedWord,
  searchOpen,
  searchQuery,
  includeChips,
  caseSensitive,
  useRegex,
  effectiveHighlightRules,
  expandedContexts,
  resultsStale,
  expandedLines,
  bookmarks,
  bookmarksAvailable,
  dragTargetLine,
  tailEnabled,
  tailPaused,
  pendingTailLines,
  pendingErrors,
  countIncomplete,
  minimap,
  drawerCacheEpoch,
  inspectedLine,
  inspectorRow,
  onScroll,
  onJumpToLine,
  onInspectLine,
  onLoadMoreLine,
  onOpenContextMenu,
  onToggleBookmark,
  onToggleStackHead,
  onToggleContext,
  onMoreContext,
  onJumpFromFilteredToSource,
  onClearAllFilters,
  onCancelWindowAnchor,
  onResumeTail,
  onMinimapJumpRatio,
  onCloseInspector,
  onCaptureTraceRoundTrip,
  onToggleTailForTrace,
  onStartTrace,
  onQuickFilter,
  onHighlightField,
}: TextSourceStageProps) {
  const { t } = useTranslation('common');

  return (
    <div
      data-testid="text-source-row"
      data-side={tocSide}
      data-open={viewMode === 'source' && codeOutlineOpen}
      className="ov-md-stage relative flex min-h-0 min-w-0 flex-1 overflow-hidden"
    >
      {showCodeOutlineBtn && viewMode === 'source' && (
        <button
          ref={outlineToggleRef}
          type="button"
          data-testid="code-outline-toggle-btn"
          className="ov-md-toc-handle"
          aria-expanded={codeOutlineOpen}
          aria-label={t(
            outlineVariant === 'plain'
              ? 'text_viewer.plain_outline_title'
              : 'text_viewer.code_outline_title',
          )}
          title={t(
            outlineVariant === 'plain'
              ? 'text_viewer.plain_outline_title'
              : 'text_viewer.code_outline_title',
          )}
          onClick={() => void onToggleCodeOutline()}
        >
          {(tocSide === 'left') !== codeOutlineOpen ? (
            <IconChevronRight />
          ) : (
            <IconChevronLeft />
          )}
        </button>
      )}
      <div
        ref={scrollRef}
        tabIndex={-1}
        onScroll={onScroll}
        onMouseDown={(event) => {
          if (event.button !== 0) return;
          const el = event.currentTarget;
          const trackWidth = el.offsetWidth - el.clientWidth;
          if (trackWidth <= 0) return;
          const rect = el.getBoundingClientRect();
          const isRtl = getComputedStyle(el).direction === 'rtl';
          const onVerticalTrack = isRtl
            ? event.clientX <= rect.left + trackWidth
            : event.clientX >= rect.left + el.clientWidth;
          if (onVerticalTrack) scrollbarPointerDownRef.current = true;
        }}
        onKeyDown={(event) => {
          if (event.target !== event.currentTarget || viewMode !== 'source' ||
              !(event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10'))) return;
          const row = event.currentTarget.querySelector<HTMLElement>(`[data-testid="log-line-${focusedLine?.line_number}"]`)
            ?? event.currentTarget.querySelector<HTMLElement>('[data-testid^="log-line-"]');
          if (!row) return;
          event.preventDefault();
          const rect = row.getBoundingClientRect();
          row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true,
            clientX: rect.x + 16, clientY: rect.y + rect.height / 2 }));
        }}
        onCopy={(event) => {
          if (event.defaultPrevented || viewMode !== 'source' || !adaptiveCaps.isLogProfile ||
              sourceLocating || logFixedPrefix.mode === 'off') return;
          const copied = readFixedLogCopy(event.currentTarget);
          if (copied === null) return;
          event.preventDefault();
          event.clipboardData.setData('text/plain', copied);
        }}
        onMouseUp={(event) => {
          if (viewMode !== 'source') return;
          const selection = readSourceSelection(event.currentTarget);
          const text = selection && selection.start.row === selection.end.row &&
            selection.end.offset - selection.start.offset <= 2048
            ? document.getSelection()?.toString().trim() ?? '' : '';
          const word = /^[A-Za-z_$][A-Za-z0-9_$]{1,63}$/.test(text) ? text : '';
          if (word !== selectedWord) {
            pendingWordSelection.current = selection;
            setSelectedWord(word);
          }
        }}
        data-testid="text-virtual-scroller"
        data-hide-numbers={!showLineNumbers || undefined}
        className="ov-text-mono relative min-h-0 flex-1 overflow-auto outline-none"
        style={{ fontSize: `${fontSize}px`, lineHeight: `${lineHeight}px` }}
      >
        <div
          style={{
            ...(needsVirtualScroll
              ? { height: `${totalVirtualHeight}px` }
              : { minHeight: `${totalVirtualHeight}px` }),
            minWidth: '100%',
          }}
        >
          <div
            data-testid="text-viewport-layer"
            style={{
              position: 'sticky',
              top: 0,
              ...(needsVirtualScroll
                ? { height: `${viewportHeight}px`, overflowY: 'clip' as const }
                : undefined),
              width: wrap ? '100%' : 'max-content',
              minWidth: '100%',
            }}
          >
            {viewMode === 'csv_table' ? (
              <CsvTableView key={`${docId}:${encoding}:${csvDelimiter}`}
                bookmarkScroller={scrollRef}
                locateBookmark={csv.locate}
                records={csv.page ?? { header: null, rows: [] }}
                headerMatches={csv.page?.header_matches}
                partial={csv.failed || csv.page?.partial}
                skippedOversizedRecords={csv.page?.skipped_oversized_records ?? 0}
                totalLines={csv.page?.total_records ?? 0}
                hasHeader={csv.hasHeader}
                onHasHeaderChange={(next) => { needsScrollSyncRef.current = true; csv.changeHasHeader(next); }}
                sortState={csv.sort}
                onSortChange={(next) => { needsScrollSyncRef.current = true; csv.changeSort(next); }}
                sortStatus={csv.page?.sort_status ?? 'none'}
                collation={csv.page?.collation ?? null}
                externalColStats={csv.page?.col_stats ?? null}
                statsStatus={csv.page?.stats_status ?? 'none'}
                onSelectStatsCol={csv.setStatsCol}
                numberFormat={csv.numberFormat}
                onNumberFormatChange={(next) => {
                  // Only a sorted table starts over; otherwise the rows stay where they are.
                  if (csv.sort) needsScrollSyncRef.current = true;
                  csv.changeNumberFormat(next);
                }}
                filterQuery={csv.filter}
                onFilterQueryChange={(value) => { needsScrollSyncRef.current = true; csv.changeFilter(value); }}
                filterPending={!csv.page?.complete}
                externalMatchedLines={csv.page?.matched_records ?? 0}
                viewportWidth={viewportWidth}
              />
            ) : sourceLocating ? (
              <div className="min-w-0 select-none px-3" inert>
                {preview?.map((text, i) => (
                  <div key={i} data-testid={`log-line-${startLine + i}`}
                    className={wrap ? 'whitespace-pre-wrap wrap-anywhere' : 'whitespace-pre'}
                    style={{ minBlockSize: lineHeight }}>{text}</div>
                ))}
              </div>
            ) : (
              <div
                data-testid="text-viewport-offset"
                data-offset-px={
                  wrap && wrapSubline && wrapSubline.row === activeStartRow
                    ? wrapSubline.offsetPx
                    : 0
                }
                style={
                  wrap && wrapSubline && wrapSubline.row === activeStartRow &&
                  wrapSubline.offsetPx > 0
                    ? { transform: `translateY(-${wrapSubline.offsetPx}px)` }
                    : undefined
                }
              >
                <TextLineViewport
                  key={`${docId}:${encoding}`}
                  displayRows={displayRows}
                  isFilterActive={isFilterActive}
                  filterSummary={filterSummary}
                  activeHitLine={activeHitLine}
                  activeHit={activeHit}
                  focusedLineNumber={focusedLine?.line_number ?? null}
                  adaptiveCaps={adaptiveCaps}
                  syntaxLang={syntaxLang}
                  selectedWord={selectedWord}
                  csvDelimiter={info?.is_csv ? csvDelimiter : undefined}
                  searchOpen={searchOpen}
                  searchQuery={searchQuery}
                  includeChips={includeChips}
                  caseSensitive={caseSensitive}
                  useRegex={useRegex}
                  highlightRules={effectiveHighlightRules}
                  expandedContexts={expandedContexts}
                  contextTotalLines={totalLines}
                  contextIndexingComplete={info?.indexing_complete}
                  contextMaxHeight={Math.max(lineHeight, Math.floor(viewportHeight * 0.45))}
                  contextMaxWidth={viewportWidth > 0 ? viewportWidth : undefined}
                  contextControlsDisabled={resultsStale}
                  expandedLines={expandedLines}
                  bookmarks={bookmarks}
                  wrap={wrap}
                  logFixedPrefix={logFixedPrefix}
                  viewportWidth={viewportWidth}
                  fontSize={fontSize}
                  showWhitespace={showWhitespace}
                  lineEnding={info?.line_ending}
                  onFocusLine={setFocusedLine}
                  onInspectLine={onInspectLine}
                  onLoadMoreLine={onLoadMoreLine}
                  onOpenContextMenu={onOpenContextMenu}
                  onToggleBookmark={bookmarksAvailable ? onToggleBookmark : undefined}
                  onToggleStackHead={onToggleStackHead}
                  onToggleContext={onToggleContext}
                  onMoreContext={onMoreContext}
                  onJumpFromFilteredToSource={onJumpFromFilteredToSource}
                  onClearAllFilters={onClearAllFilters}
                />
              </div>
            )}
          </div>
        </div>

        {dragTargetLine !== null && (
          <div
            data-testid="scroll-drag-target"
            role="status"
            className="ov-popover fixed end-6 top-24 z-30 rounded-full px-3 py-1 text-xs"
          >
            <span className="ov-num font-mono">
              {t('text_viewer.drag_target_line', { line: dragTargetLine })}
            </span>
          </div>
        )}

        {/* Smart Tail Auto-Paused Floating Resume Banner */}
        {tailEnabled && tailPaused && (
          <div
            data-testid="tail-paused-banner"
            className="ov-popover fixed end-6 bottom-9 z-30 flex items-center gap-2 rounded-full px-3 py-1 text-xs"
          >
            <span>{t('text_viewer.tail_paused')}</span>
            {pendingTailLines > 0 && (
              <span className="ov-num font-mono text-[11px] font-semibold">
                {t('text_viewer.tail_new_lines', { count: pendingTailLines })} ·{' '}
                {countIncomplete && '≥'}{t('text_viewer.tail_errors', { count: pendingErrors })}
              </span>
            )}
            <button
              type="button"
              data-testid="tail-resume-btn"
              onClick={() => { onCancelWindowAnchor(); onResumeTail(); }}
              className="rounded-full bg-[var(--ov-fg)] px-2 py-0.5 text-[11px] font-medium text-[var(--ov-bg)] hover:opacity-85"
            >
              {t('text_viewer.tail_resume')}
            </button>
          </div>
        )}
      </div>

      {viewMode === 'source' &&
        !isFilterActive &&
        (adaptiveCaps.showLogMinimap || searchHitLines.length > 0) && (
          <LogMinimapRuler
            minimap={minimap}
            currentStartLine={startLine}
            visibleRows={visibleRows}
            totalLines={totalLines}
            searchHitLines={searchHitLines}
            activeHitLine={activeHitLine}
            onJumpRatio={onMinimapJumpRatio}
          />
        )}

      {viewMode === 'source' && codeOutlineOpen && (
        <CodeOutlinePanel
          panelRef={outlinePanelRef}
          variant={outlineVariant}
          items={codeOutlineItems}
          truncated={codeOutlineTruncated}
          status={codeOutlineStatus}
          activeLine={focusedLine?.line_number ?? startLine}
          onJumpLine={(lineNum) => {
            setFocusedLine({
              line_number: lineNum,
              byte_offset: 0,
              text: '',
              truncated: false,
              total_line_bytes: 0,
            });
            onJumpToLine(lineNum);
            // Narrow stage: the panel floats over the text, so a jump
            // collapses it and hands focus back to the toggle handle.
            if (
              outlinePanelRef.current &&
              window.getComputedStyle(outlinePanelRef.current).position === 'absolute'
            ) {
              onCloseCodeOutline();
            }
          }}
          onClose={onCloseCodeOutline}
        />
      )}

      {inspectedLine && !inspectorRow && (
        <aside className="flex w-80 shrink-0 flex-col border-s border-[var(--ov-border)] bg-[var(--ov-chrome)] p-2 text-xs">
          <button type="button" className="ov-btn-ghost self-end" onClick={onCloseInspector}
            aria-label={t('text_viewer.inspector_close')}><IconClose size={12} /></button>
          <span role="status">{t('text_viewer.inspector_loading_full')}</span>
        </aside>
      )}
      {inspectedLine && inspectorRow && (
        <LogInspectorDrawer
          key={`${docId}:${drawerCacheEpoch}:${inspectorRow.line_number}:${inspectorRow.byte_offset}`}
          docId={docId}
          line={inspectorRow}
          sourceTitle={title}
          sourceUri={uri}
          onClose={onCloseInspector}
          onTrace={(selection) => {
            pendingLogEnd.current = null;
            onCaptureTraceRoundTrip();
            if (tailEnabled) onToggleTailForTrace();
            onCloseInspector();
            onStartTrace(selection);
          }}
          onIncludeField={(token, structured) => onQuickFilter('include', token, structured)}
          onExcludeField={(token, structured) => onQuickFilter('exclude', token, structured)}
          onHighlightField={onHighlightField}
        />
      )}
    </div>
  );
}
