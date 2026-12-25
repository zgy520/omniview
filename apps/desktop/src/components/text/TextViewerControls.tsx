import { LOG_WINDOWS, type LogWindow } from './utils/logTime';
import { LogWindowMenu } from './LogWindowMenu';
import { memo, useMemo, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import {
  IconBookmark,
  IconFitWidth,
  IconPencil,
  IconPreview,
  IconReset,
  IconSource,
  IconWidthCentered,
  IconWrap,
} from '../Icons';
import { ViewerStatusItems } from '../ShellSlots';
import { ViewerDocumentBar } from '../ViewerDocumentBar';
import { ViewerMoreMenu } from '../ViewerMoreMenu';
import type { LogFixedPrefix, MarkdownWidthMode, TextViewMode } from '../../types/text';
import type { TextDocumentInfo } from '../../types/engine';
import type { TextAdaptiveCapabilities } from './utils/textDocumentProfile';
import type { EncodingGroup } from './utils/textViewerHelpers';
import { useTextSelectionStats } from './useTextSelectionStats';
import { createLogNumberFormat } from './utils/logNumbers';

function SourcePosition({ scroller, filtered, fallback, log, approximate }: {
  scroller: RefObject<HTMLDivElement | null>;
  filtered: boolean;
  fallback: number | null;
  log: boolean;
  approximate: boolean;
}) {
  const { t, i18n } = useTranslation('common');
  const measured = useTextSelectionStats(scroller, filtered);
  const stats = approximate || fallback === null ? null : measured;
  const numbers = useMemo(() => createLogNumberFormat(i18n.language), [i18n.language]);
  // Selection measurements describe an exact, materialized source row. A
  // locating preview has no source coordinate; only its requested row is
  // approximate. In particular, a filtered index is never a source line.
  const sourceLine = stats?.line ?? fallback;
  const estimated = approximate && !stats;
  const line = sourceLine === null ? '' : numbers.exact(sourceLine);
  const shortLine = log && sourceLine !== null ? numbers.count(sourceLine) : line;
  const column = stats?.column == null ? undefined : numbers.exact(stats.column);
  const positionLabel = (display: string) => sourceLine === null
    ? t('status.source_line_pending')
    : estimated ? t('status.source_line_estimated', { line: display })
      : column ? t(log ? 'status.source_line_column' : 'status.line_column', { line: display, column })
        : t(log ? 'status.source_line_pos' : 'status.line_pos', { line: display });
  const position = positionLabel(line);
  const selection = stats?.characters ? t('status.selection_chars', { count: stats.characters }) : '';
  const lines = stats && stats.lines > 1 ? t('status.selection_lines', { count: stats.lines }) : '';
  const scope = selection && [
    stats?.partial && t('status.selection_partial'),
    filtered && t('status.selection_filtered'),
  ].filter(Boolean).join(' · ');
  const summary = [scope, lines, selection].filter(Boolean).join(' · ');
  const detailLabel = (parts: string[]) => log ? parts.filter(Boolean).reduce((leading, detail) =>
    leading ? t('status.source_position_detail', { leading, detail }) : detail, '') : parts.filter(Boolean).join(' · ');
  const label = detailLabel([position, summary, t('status.selection_hint')]);
  const compactScope = stats?.partial ? t('status.selection_partial') : scope;

  return (
    <span
      data-testid="text-source-position"
      className={`ov-num group block min-w-0 max-w-full w-[24ch] truncate font-mono text-[11px] sm:w-[38ch] xl:w-[52ch]${log ? ' focus:w-auto focus:whitespace-normal focus:outline-offset-2' : ''}`}
      tabIndex={log ? 0 : undefined}
      title={label}
      aria-label={label}
    >
      {log ? <>
        <span aria-hidden="true" className="group-focus:hidden">{positionLabel(shortLine)}</span>
        <span aria-hidden="true" className="hidden group-focus:inline">{position}</span>
      </> : <>
        <span className={column ? 'hidden xl:inline' : undefined}>{position}</span>
        {column && <span className="xl:hidden">{line}:{column}</span>}
      </>}
      {selection && (
        <>
          <span className="hidden xl:inline"> · {summary}</span>
          <span className="xl:hidden">
            {compactScope && ` · ${compactScope}`}
            {lines && <span className="hidden sm:inline"> · {lines}</span>}
            {' · '}{t('status.selection_short', { count: stats?.characters })}
          </span>
        </>
      )}
    </span>
  );
}

export interface TextViewerControlsProps {
  docId?: number;
  sourceScroller?: RefObject<HTMLDivElement | null>;
  filtered?: boolean;
  info: TextDocumentInfo | null;
  wrap: boolean;
  logFixedPrefix?: LogFixedPrefix;
  onLogFixedPrefixChange?: (value: LogFixedPrefix) => void;
  showWhitespace?: boolean;
  viewMode: TextViewMode;
  mdWidthMode: MarkdownWidthMode;
  isJsonFile: boolean;
  isIgnoreFile: boolean;
  isConfigFile: boolean;
  isXmlFile: boolean;
  isProseEligible: boolean;
  bookmarksOpen: boolean;
  bookmarkCount: number;
  tailEnabled: boolean;
  toolsMenuOpen: boolean;
  toolsMenuWrapRef: RefObject<HTMLDivElement | null>;
  foldAllStacks: boolean;
  histogramOpen: boolean;
  hasSelectedTimeRange: boolean;
  forceLogMode: boolean;
  gotoOpen: boolean;
  exportOpen: boolean;
  adaptiveCaps: TextAdaptiveCapabilities;
  totalLines: number;
  estimatedTotalLines?: number | null;
  formattedLineCount: string;
  startLine: number;
  displayLineNumber?: number | null;
  positionApproximate?: boolean;
  encodingGroups: EncodingGroup[];
  encodingModified: boolean;
  detectedEncoding: string | null;
  onToggleWrap: () => void;
  onToggleWhitespace?: () => void;
  onToggleMarkdown: () => void;
  onMdWidthChange: (mode: MarkdownWidthMode) => void;
  onToggleCsvTable: () => void;
  onToggleJsonTree: () => void;
  onToggleIgnoreRules: () => void;
  onToggleConfigView: () => void;
  onToggleXmlTree: () => void;
  onToggleProseReader: () => void;
  onToggleBookmarks: () => void;
  onToggleTail: () => void;
  openLogEnd: boolean;
  onToggleLogEnd: () => void;
  onLogWindow: (scope: LogWindow) => void;
  onToggleToolsMenu: () => void;
  onRequestEdit?: () => void;
  onOpenGoTo: () => void;
  onToggleFoldAllStacks: () => void;
  onToggleHistogram: () => void;
  onOpenExport: () => void;
  onOpenDiff?: () => void;
  onToggleForceLogMode: () => void;
  onEncodingChange: (encoding: string) => void;
}

export const TextViewerControls = memo(function TextViewerControls({
  docId,
  sourceScroller,
  filtered = false,
  info,
  wrap,
  logFixedPrefix,
  onLogFixedPrefixChange,
  showWhitespace = false,
  viewMode,
  mdWidthMode,
  isJsonFile,
  isIgnoreFile,
  isConfigFile,
  isXmlFile,
  isProseEligible,
  bookmarksOpen,
  bookmarkCount,
  tailEnabled,
  toolsMenuOpen,
  toolsMenuWrapRef,
  foldAllStacks,
  histogramOpen,
  hasSelectedTimeRange,
  forceLogMode,
  gotoOpen,
  exportOpen,
  adaptiveCaps,
  totalLines,
  estimatedTotalLines,
  formattedLineCount,
  startLine,
  displayLineNumber,
  positionApproximate = false,
  encodingGroups,
  encodingModified,
  detectedEncoding,
  onToggleWrap,
  onToggleWhitespace,
  onToggleMarkdown,
  onMdWidthChange,
  onToggleCsvTable,
  onToggleJsonTree,
  onToggleIgnoreRules,
  onToggleConfigView,
  onToggleXmlTree,
  onToggleProseReader,
  onToggleBookmarks,
  onToggleTail,
  openLogEnd,
  onToggleLogEnd,
  onLogWindow,
  onToggleToolsMenu,
  onRequestEdit,
  onOpenGoTo,
  onToggleFoldAllStacks,
  onToggleHistogram,
  onOpenExport,
  onOpenDiff,
  onToggleForceLogMode,
  onEncodingChange,
}: TextViewerControlsProps) {
  const { t, i18n } = useTranslation('common');
  const numbers = useMemo(() => createLogNumberFormat(i18n.language), [i18n.language]);
  const compactCounts = adaptiveCaps.isLogProfile;
  const countLabel = (compact: boolean) => info && !info.indexing_complete
    ? estimatedTotalLines
      ? t('text_viewer.estimated_line_count', {
          count: estimatedTotalLines,
          formatted: (compact ? numbers.count : numbers.exact)(estimatedTotalLines),
        })
      : t('text_viewer.indexing_badge')
    : t('text_viewer.line_count', { count: totalLines, formatted: compact ? numbers.count(totalLines) : formattedLineCount });
  const exactCountLabel = countLabel(false);
  const displayCountLabel = compactCounts ? countLabel(true) : exactCountLabel;
  const markdown = info?.is_markdown ?? (adaptiveCaps.profile === 'markdown');
  const reader = viewMode === 'markdown';
  const isSourceView = viewMode === 'source';
  const isFullWidth = mdWidthMode === 'full';
  const nextWidth: MarkdownWidthMode = isFullWidth ? 'standard' : 'full';
  const showExportItem = adaptiveCaps.isLogProfile || bookmarkCount > 0 || exportOpen;
  const moreMenuActive =
    foldAllStacks ||
    histogramOpen ||
    hasSelectedTimeRange ||
    forceLogMode ||
    Boolean(logFixedPrefix && logFixedPrefix.mode !== 'off') ||
    gotoOpen ||
    exportOpen ||
    bookmarksOpen;
  const moreMenuIndicator =
    foldAllStacks ||
    histogramOpen ||
    hasSelectedTimeRange ||
    forceLogMode ||
    bookmarkCount > 0;

  const runMenuAction = (action: () => void) => {
    onToggleToolsMenu();
    toolsMenuWrapRef.current?.querySelector('button')?.focus();
    action();
  };

  return (
    <>
      <ViewerDocumentBar docId={docId}>
        {onRequestEdit && (
          <button
            type="button"
            data-testid="text-edit-btn"
            aria-label={t('editor.edit')}
            title={`${t('editor.edit')} (Ctrl+E)`}
            onClick={onRequestEdit}
            className="ov-btn-ghost ov-md-tool shrink-0"
          >
            <IconPencil size={14} />
          </button>
        )}
        {markdown ? (
          <>
            <button
              type="button"
              className="ov-btn-ghost ov-md-tool"
              onClick={onToggleMarkdown}
              aria-label={t(reader ? 'text_viewer.md_show_source' : 'text_viewer.md_show_reader')}
            >
              {reader ? <IconSource /> : <IconPreview />}
            </button>
            {reader ? (
              <>
                <button
                  type="button"
                  data-testid="md-width-toggle-btn"
                  data-width-mode={isFullWidth ? 'full' : 'standard'}
                  aria-pressed={isFullWidth}
                  className={`ov-btn-ghost ov-md-tool ${isFullWidth ? 'ov-btn-ghost-active' : ''}`}
                  aria-label={t('text_viewer.md_width_hint', {
                    current: t(`text_viewer.md_width_${isFullWidth ? 'full' : 'standard'}`),
                    next: t(`text_viewer.md_width_${nextWidth}`),
                  })}
                  onClick={() => onMdWidthChange(nextWidth)}
                >
                  {isFullWidth ? <IconFitWidth /> : <IconWidthCentered />}
                </button>
                <button
                  type="button"
                  data-testid="bookmarks-toggle-btn"
                  aria-label={t('text_viewer.bookmarks_toggle')}
                  aria-pressed={bookmarksOpen}
                  onClick={onToggleBookmarks}
                  className={`ov-btn-ghost ov-md-tool relative ${bookmarksOpen ? 'ov-btn-ghost-active' : ''}`}
                >
                  <IconBookmark size={14} />
                  {bookmarkCount > 0 && (
                    <span
                      aria-hidden="true"
                      className="absolute end-1 top-1 h-1.5 w-1.5 rounded-full bg-amber-500"
                    />
                  )}
                </button>
              </>
            ) : (
              <button
                type="button"
                data-testid="text-wrap-toggle-btn"
                onClick={onToggleWrap}
                aria-label={wrap ? t('text_viewer.wrap_on') : t('text_viewer.wrap_off')}
                aria-pressed={wrap}
                className={`ov-btn-ghost ov-md-tool ${wrap ? 'ov-btn-ghost-active' : ''}`}
              >
                <IconWrap size={14} />
              </button>
            )}
          </>
        ) : (
          <>
            {(() => {
              const structuredMode: {
                mode: TextViewMode;
                labelKey: string;
                toggleTestId?: string;
                onToggle: () => void;
              } | null = info?.is_csv
                ? {
                    mode: 'csv_table',
                    labelKey: 'text_viewer.mode_csv_table',
                    onToggle: onToggleCsvTable,
                  }
                : isJsonFile
                  ? {
                      mode: 'json_tree',
                      labelKey: 'text_viewer.mode_json_tree',
                      toggleTestId: 'json-tree-toggle-btn',
                      onToggle: onToggleJsonTree,
                    }
                  : isIgnoreFile
                    ? {
                        mode: 'ignore_rules',
                        labelKey: 'text_viewer.mode_ignore_rules',
                        toggleTestId: 'ignore-rules-toggle-btn',
                        onToggle: onToggleIgnoreRules,
                      }
                    : isConfigFile
                      ? {
                          mode: 'config_view',
                          labelKey: 'text_viewer.mode_config_view',
                          toggleTestId: 'config-view-toggle-btn',
                          onToggle: onToggleConfigView,
                        }
                      : isXmlFile
                        ? {
                            mode: 'xml_tree',
                            labelKey: 'text_viewer.mode_xml_tree',
                            toggleTestId: 'xml-tree-toggle-btn',
                            onToggle: onToggleXmlTree,
                          }
                        : isProseEligible
                          ? {
                              mode: 'prose_reader',
                              labelKey: 'text_viewer.mode_prose_reader',
                              toggleTestId: 'prose-reader-toggle-btn',
                              onToggle: onToggleProseReader,
                            }
                          : null;

              if (!structuredMode) return null;
              const isStructured = viewMode === structuredMode.mode;
              return (
                <div
                  role="group"
                  aria-label={t(structuredMode.labelKey)}
                  className="ov-segmented shrink-0"
                >
                  <button
                    type="button"
                    data-testid="text-mode-source-btn"
                    aria-pressed={!isStructured}
                    onClick={() => {
                      if (isStructured) structuredMode.onToggle();
                    }}
                    className={`ov-seg-item ${!isStructured ? 'ov-seg-item-active' : ''}`}
                  >
                    {t('text_viewer.mode_source')}
                  </button>
                  <button
                    type="button"
                    data-testid={structuredMode.toggleTestId}
                    aria-pressed={isStructured}
                    onClick={structuredMode.onToggle}
                    className={`ov-seg-item ${isStructured ? 'ov-seg-item-active' : ''}`}
                  >
                    {t(structuredMode.labelKey)}
                  </button>
                </div>
              );
            })()}

            {adaptiveCaps.isLogProfile && isSourceView && <LogWindowMenu filtered={Boolean(filtered)} onApply={onLogWindow} />}

            {adaptiveCaps.showTail && isSourceView && (
              <button
                type="button"
                data-testid="tail-toggle-btn"
                aria-pressed={tailEnabled}
                title={`${tailEnabled ? t('text_viewer.tail_following') : t('text_viewer.tail_toggle')} (Alt+T)`}
                onClick={onToggleTail}
                className={`ov-btn-ghost ${tailEnabled ? 'ov-btn-ghost-active' : ''}`}
              >
                <span
                  className={`inline-block h-2 w-2 rounded-full ${
                    tailEnabled ? 'bg-emerald-500' : 'bg-[var(--ov-muted)]/50'
                  }`}
                />
                <span>{t('text_viewer.tail_toggle')}</span>
              </button>
            )}

            {isSourceView && (
              <button
                type="button"
                data-testid="text-wrap-toggle-btn"
                onClick={onToggleWrap}
                aria-label={wrap ? t('text_viewer.wrap_on') : t('text_viewer.wrap_off')}
                aria-pressed={wrap}
                className={`ov-btn-ghost ov-md-tool ${wrap ? 'ov-btn-ghost-active' : ''}`}
              >
                <IconWrap size={14} />
              </button>
            )}
          </>
        )}

        {isSourceView && (
          <ViewerMoreMenu
            wrapRef={toolsMenuWrapRef}
            open={toolsMenuOpen}
            active={moreMenuActive}
            indicator={moreMenuIndicator}
            indicatorTestId="log-tools-active-dot"
            label={t('text_viewer.md_more')}
            onToggle={onToggleToolsMenu}
            buttonTestId="log-tools-menu-btn"
            menuTestId="log-tools-popover"
            menuClassName="min-w-52"
          >
            {adaptiveCaps.isLogProfile && (
              <>
                {isSourceView && logFixedPrefix && onLogFixedPrefixChange && (
                  <div className="flex min-w-0 flex-col gap-1 px-2 py-1">
                    <label className="text-[11px] font-medium" htmlFor={`log-fixed-prefix-${docId}`}>
                      {t('text_viewer.fixed_prefix')}
                    </label>
                    <select
                      id={`log-fixed-prefix-${docId}`}
                      data-testid="log-fixed-prefix-mode"
                      className="ov-menu-item min-w-0 w-full"
                      value={logFixedPrefix.mode}
                      onKeyDown={(event) => { if (['Home', 'End', 'ArrowUp', 'ArrowDown'].includes(event.key)) event.stopPropagation(); }}
                      onChange={(event) => onLogFixedPrefixChange({ ...logFixedPrefix, mode: event.target.value as LogFixedPrefix['mode'] })}
                    >
                      <option value="off">{t('text_viewer.fixed_prefix_off')}</option>
                      <option value="line">{t('text_viewer.fixed_prefix_line')}</option>
                      <option value="time">{t('text_viewer.fixed_prefix_time')}</option>
                      <option value="level">{t('text_viewer.fixed_prefix_level')}</option>
                      <option value="field">{t('text_viewer.fixed_prefix_field')}</option>
                    </select>
                    {logFixedPrefix.mode === 'field' && (
                      <input
                        aria-label={t('text_viewer.fixed_prefix_field_name')}
                        title={t('text_viewer.fixed_prefix_field_name')}
                        data-testid="log-fixed-prefix-field"
                        className="min-w-0 w-full rounded border border-[var(--ov-border)] bg-[var(--ov-bg)] px-2 py-1 font-mono text-xs"
                        maxLength={64}
                        value={logFixedPrefix.field}
                        onKeyDown={(event) => { if (['Home', 'End', 'ArrowUp', 'ArrowDown'].includes(event.key)) event.stopPropagation(); }}
                        onChange={(event) => onLogFixedPrefixChange({ ...logFixedPrefix, field: event.target.value })}
                      />
                    )}
                    {wrap && logFixedPrefix.mode !== 'off' && logFixedPrefix.mode !== 'line' &&
                      <span className="text-[11px] text-[var(--ov-muted)]">{t('text_viewer.fixed_prefix_wrap_paused')}</span>}
                  </div>
                )}
                <button type="button" role="menuitemcheckbox" aria-checked={openLogEnd}
                  data-testid="open-log-end" className="ov-menu-item justify-between"
                  onClick={() => runMenuAction(onToggleLogEnd)}>
                  {t('text_viewer.open_log_end')} {openLogEnd && <span aria-hidden="true">✓</span>}
                </button>
                {LOG_WINDOWS.slice(0, 3).map((scope) => (
                  <button key={scope.key} type="button" role="menuitem"
                    data-testid={`log-${scope.key}`} className="ov-menu-item"
                    onClick={() => runMenuAction(() => onLogWindow(scope))}>
                    {t(`text_viewer.${scope.key}`)}
                  </button>
                ))}
                <select className="ov-menu-item w-full min-w-0" data-testid="log-window"
                  aria-label={t('text_viewer.recent_window')} value=""
                  onChange={(event) => {
                    const scope = LOG_WINDOWS[Number(event.target.value)];
                    if (scope) runMenuAction(() => onLogWindow(scope));
                  }}>
                  <option value="" disabled>{t('text_viewer.recent_window')}</option>
                  {LOG_WINDOWS.slice(3).map((scope: LogWindow, index) => (
                    <option key={index} value={index + 3}>
                      {t(`text_viewer.${scope.key}`, { count: scope.lines ?? scope.minutes })}
                    </option>
                  ))}
                </select>
              </>
            )}
            <button
              type="button"
              role="menuitemcheckbox"
              data-testid="bookmarks-toggle-btn"
              aria-checked={bookmarksOpen}
              className={`ov-menu-item justify-between ${bookmarksOpen ? 'ov-menu-item-active' : ''}`}
              onClick={() => runMenuAction(onToggleBookmarks)}
            >
              <span>
                {t('text_viewer.bookmarks_toggle')}
                {bookmarkCount > 0 && ` (${bookmarkCount})`}
              </span>
              {bookmarksOpen && <span aria-hidden="true" className="text-[11px] font-semibold">✓</span>}
            </button>
            {markdown && adaptiveCaps.showTail && (
              <button
                type="button"
                role="menuitemcheckbox"
                aria-checked={tailEnabled}
                className={`ov-menu-item justify-between ${tailEnabled ? 'ov-menu-item-active' : ''}`}
                onClick={() => runMenuAction(onToggleTail)}
              >
                <span>{t('text_viewer.tail_toggle')}</span>
                {tailEnabled && <span aria-hidden="true" className="text-[11px] font-semibold">✓</span>}
              </button>
            )}
            <div className="ov-menu-separator" />
            <button
              type="button"
              role="menuitem"
              data-testid="goto-toggle-btn"
              onClick={onOpenGoTo}
              className="ov-menu-item justify-between gap-3"
            >
              <span>{t('text_viewer.goto_toggle')}</span>
              <kbd className="ov-kbd">Ctrl+G</kbd>
            </button>
            {isSourceView && onToggleWhitespace && (
              <button
                type="button"
                role="menuitemcheckbox"
                aria-checked={showWhitespace}
                data-testid="whitespace-toggle-btn"
                onClick={() => runMenuAction(onToggleWhitespace)}
                className={`ov-menu-item justify-between gap-3 ${showWhitespace ? 'ov-menu-item-active' : ''}`}
              >
                <span>{t('text_viewer.whitespace_toggle')}</span>
                {showWhitespace && <span aria-hidden="true" className="text-[11px] font-semibold">✓</span>}
              </button>
            )}
            {adaptiveCaps.showFoldStacks && (
              <button
                type="button"
                role="menuitemcheckbox"
                aria-checked={foldAllStacks}
                data-testid="fold-stacks-toggle-btn"
                onClick={onToggleFoldAllStacks}
                className={`ov-menu-item justify-between gap-3 ${foldAllStacks ? 'ov-menu-item-active' : ''}`}
              >
                <span>{t('text_viewer.fold_stacks')}</span>
                {foldAllStacks && <span aria-hidden="true" className="text-[11px] font-semibold">✓</span>}
              </button>
            )}
            {adaptiveCaps.showTimeline && (
              <button
                type="button"
                role="menuitemcheckbox"
                aria-checked={histogramOpen || hasSelectedTimeRange}
                data-testid="histogram-toggle-btn"
                onClick={onToggleHistogram}
                className={`ov-menu-item justify-between gap-3 ${
                  histogramOpen || hasSelectedTimeRange ? 'ov-menu-item-active' : ''
                }`}
              >
                <span>{t('text_viewer.histogram_toggle')}</span>
                <span className="flex items-center gap-1.5">
                  {(histogramOpen || hasSelectedTimeRange) && (
                    <span aria-hidden="true" className="text-[11px] font-semibold">✓</span>
                  )}
                  <kbd className="ov-kbd">Alt+H</kbd>
                </span>
              </button>
            )}
            {onOpenDiff && (
              <button
                type="button"
                role="menuitem"
                data-testid="diff-open-btn"
                onClick={() => runMenuAction(onOpenDiff)}
                className="ov-menu-item justify-between gap-3"
              >
                <span>{t('text_viewer.diff_open')}</span>
              </button>
            )}
            {showExportItem && (
              <button
                type="button"
                role="menuitem"
                data-testid="export-toggle-btn"
                onClick={onOpenExport}
                className="ov-menu-item justify-between gap-3"
              >
                <span>{t('text_viewer.export_toggle')}</span>
              </button>
            )}
            {adaptiveCaps.showLogModeToggleInTools && (
              <>
                <div className="ov-menu-separator" />
                <button
                  type="button"
                  role="menuitemcheckbox"
                  aria-checked={forceLogMode}
                  data-testid="log-mode-toggle-btn"
                  onClick={onToggleForceLogMode}
                  className={`ov-menu-item justify-between gap-3 ${forceLogMode ? 'ov-menu-item-active' : ''}`}
                >
                  <span>{t('text_viewer.log_mode_toggle')}</span>
                  {forceLogMode && <span aria-hidden="true" className="text-[11px] font-semibold">✓</span>}
                </button>
              </>
            )}
          </ViewerMoreMenu>
        )}
      </ViewerDocumentBar>

      <ViewerStatusItems>
        <span
          data-testid="text-total-lines"
          className="ov-num group font-mono text-[11px]"
          tabIndex={compactCounts ? 0 : undefined}
          title={compactCounts ? exactCountLabel : undefined}
          aria-label={compactCounts ? exactCountLabel : undefined}
        >
          {displayCountLabel !== exactCountLabel ? <>
            <span aria-hidden="true" className="group-focus:hidden">{displayCountLabel}</span>
            <span aria-hidden="true" className="hidden group-focus:inline">{exactCountLabel}</span>
          </> : displayCountLabel}
        </span>
        {isSourceView && sourceScroller ? (
          <SourcePosition
            key={`${docId}:${info?.encoding}:${filtered}`}
            scroller={sourceScroller}
            filtered={filtered}
            fallback={displayLineNumber === undefined ? startLine + 1 : displayLineNumber}
            log={compactCounts}
            approximate={positionApproximate}
          />
        ) : (isSourceView || viewMode === 'csv_table') && (
          <span className="ov-num font-mono text-[11px]">
            {displayLineNumber === null ? t('status.source_line_pending') : t('status.line_pos', { line: numbers.exact(displayLineNumber ?? startLine + 1) })}
          </span>
        )}
        {info && (
          <>
            <span className="ov-divider" />
            <select
              data-testid="status-encoding-select"
              aria-label={t('text_viewer.encoding')}
              title={t('text_viewer.encoding')}
              value={info.encoding}
              onChange={(e) => onEncodingChange(e.target.value)}
              className="ov-select-compact cursor-pointer rounded bg-transparent px-1.5 py-0.5 font-mono text-[11px] font-medium text-[var(--ov-fg)] outline-none transition-colors hover:bg-[var(--ov-accent-soft)]"
            >
              {encodingGroups.map((group) => (
                <optgroup
                  key={group.labelKey}
                  label={t(`text_viewer.${group.labelKey}`)}
                  className="bg-[var(--ov-popover-bg)] text-[var(--ov-muted)]"
                >
                  {group.options.map((enc) => (
                    <option
                      key={enc}
                      value={enc}
                      className="bg-[var(--ov-popover-bg)] text-[var(--ov-popover-fg)]"
                    >
                      {enc}
                    </option>
                  ))}
                </optgroup>
              ))}
            </select>
            {encodingModified && detectedEncoding && (
              <button
                type="button"
                data-testid="status-encoding-reset"
                aria-label={t('text_viewer.encoding_reset', { encoding: detectedEncoding })}
                title={t('text_viewer.encoding_reset', { encoding: detectedEncoding })}
                onClick={() => onEncodingChange(detectedEncoding)}
                className="inline-flex h-5 w-5 items-center justify-center rounded text-[var(--ov-muted)] transition-colors hover:bg-[var(--ov-accent-soft)] hover:text-[var(--ov-fg)]"
              >
                <IconReset size={12} />
              </button>
            )}
            {info.line_ending && info.line_ending !== 'none' && (
              <>
                <span className="ov-divider" />
                <span
                  data-testid="status-line-ending"
                  data-line-ending={info.line_ending}
                  className="ov-num font-mono text-[11px] text-[var(--ov-muted)]"
                >
                  {info.line_ending === 'mixed' ? 'CRLF/LF' : info.line_ending.toUpperCase()}
                </span>
              </>
            )}
          </>
        )}
      </ViewerStatusItems>
    </>
  );
});
