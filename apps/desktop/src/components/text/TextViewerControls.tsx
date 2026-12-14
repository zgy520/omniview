import type { RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import {
  IconBookmark,
  IconFitWidth,
  IconPreview,
  IconReset,
  IconSource,
  IconWidthCentered,
  IconWrap,
} from '../Icons';
import { ViewerStatusItems } from '../ShellSlots';
import { ViewerDocumentBar } from '../ViewerDocumentBar';
import { ViewerMoreMenu } from '../ViewerMoreMenu';
import type { MarkdownWidthMode, TextViewMode } from '../../types/text';
import type { TextDocumentInfo } from '../../types/engine';
import type { TextAdaptiveCapabilities } from './utils/textDocumentProfile';
import type { EncodingGroup } from './utils/textViewerHelpers';

export interface TextViewerControlsProps {
  docId?: number;
  info: TextDocumentInfo | null;
  wrap: boolean;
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
  formattedLineCount: string;
  startLine: number;
  displayLineNumber?: number;
  encodingGroups: EncodingGroup[];
  encodingModified: boolean;
  detectedEncoding: string | null;
  onToggleWrap: () => void;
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
  onToggleToolsMenu: () => void;
  onOpenGoTo: () => void;
  onToggleFoldAllStacks: () => void;
  onToggleHistogram: () => void;
  onOpenExport: () => void;
  onToggleForceLogMode: () => void;
  onEncodingChange: (encoding: string) => void;
}

export function TextViewerControls({
  docId,
  info,
  wrap,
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
  formattedLineCount,
  startLine,
  displayLineNumber,
  encodingGroups,
  encodingModified,
  detectedEncoding,
  onToggleWrap,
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
  onToggleToolsMenu,
  onOpenGoTo,
  onToggleFoldAllStacks,
  onToggleHistogram,
  onOpenExport,
  onToggleForceLogMode,
  onEncodingChange,
}: TextViewerControlsProps) {
  const { t } = useTranslation('common');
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
            {info?.is_csv && (
              <button
                type="button"
                onClick={onToggleCsvTable}
                className={`ov-btn-ghost ${viewMode === 'csv_table' ? 'ov-btn-ghost-active' : ''}`}
              >
                {viewMode === 'csv_table'
                  ? t('text_viewer.mode_source')
                  : t('text_viewer.mode_csv_table')}
              </button>
            )}

            {isJsonFile && (
              <button
                type="button"
                data-testid="json-tree-toggle-btn"
                onClick={onToggleJsonTree}
                className={`ov-btn-ghost ${viewMode === 'json_tree' ? 'ov-btn-ghost-active' : ''}`}
              >
                {viewMode === 'json_tree'
                  ? t('text_viewer.mode_source')
                  : t('text_viewer.mode_json_tree')}
              </button>
            )}

            {isIgnoreFile && (
              <button
                type="button"
                data-testid="ignore-rules-toggle-btn"
                onClick={onToggleIgnoreRules}
                className={`ov-btn-ghost ${viewMode === 'ignore_rules' ? 'ov-btn-ghost-active' : ''}`}
              >
                {viewMode === 'ignore_rules'
                  ? t('text_viewer.mode_source')
                  : t('text_viewer.mode_ignore_rules')}
              </button>
            )}

            {isConfigFile && (
              <button
                type="button"
                data-testid="config-view-toggle-btn"
                onClick={onToggleConfigView}
                className={`ov-btn-ghost ${viewMode === 'config_view' ? 'ov-btn-ghost-active' : ''}`}
              >
                {viewMode === 'config_view'
                  ? t('text_viewer.mode_source')
                  : t('text_viewer.mode_config_view')}
              </button>
            )}

            {isXmlFile && (
              <button
                type="button"
                data-testid="xml-tree-toggle-btn"
                onClick={onToggleXmlTree}
                className={`ov-btn-ghost ${viewMode === 'xml_tree' ? 'ov-btn-ghost-active' : ''}`}
              >
                {viewMode === 'xml_tree'
                  ? t('text_viewer.mode_source')
                  : t('text_viewer.mode_xml_tree')}
              </button>
            )}

            {isProseEligible && (
              <button
                type="button"
                data-testid="prose-reader-toggle-btn"
                onClick={onToggleProseReader}
                className={`ov-btn-ghost ${viewMode === 'prose_reader' ? 'ov-btn-ghost-active' : ''}`}
              >
                {viewMode === 'prose_reader'
                  ? t('text_viewer.mode_source')
                  : t('text_viewer.mode_prose_reader')}
              </button>
            )}

            {adaptiveCaps.showTail && isSourceView && (
              <button
                type="button"
                data-testid="tail-toggle-btn"
                title={tailEnabled ? t('text_viewer.tail_following') : t('text_viewer.tail_toggle')}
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
            <button
              type="button"
              role="menuitemcheckbox"
              data-testid="bookmarks-toggle-btn"
              aria-checked={bookmarksOpen}
              className="ov-menu-item"
              onClick={() => runMenuAction(onToggleBookmarks)}
            >
              {t('text_viewer.bookmarks_toggle')}
              {bookmarkCount > 0 && ` (${bookmarkCount})`}
            </button>
            {markdown && adaptiveCaps.showTail && (
              <button
                type="button"
                role="menuitemcheckbox"
                aria-checked={tailEnabled}
                className="ov-menu-item"
                onClick={() => runMenuAction(onToggleTail)}
              >
                {t('text_viewer.tail_toggle')}
              </button>
            )}
            <div className="my-0.5 border-t border-[var(--ov-border-subtle)]" />
            <button
              type="button"
              role="menuitem"
              data-testid="goto-toggle-btn"
              onClick={onOpenGoTo}
              className="ov-menu-item flex items-center justify-between gap-3 text-start"
            >
              <span>{t('text_viewer.goto_toggle')}</span>
              <kbd className="ov-kbd">Ctrl+G</kbd>
            </button>
            {adaptiveCaps.showFoldStacks && (
              <button
                type="button"
                role="menuitem"
                data-testid="fold-stacks-toggle-btn"
                onClick={onToggleFoldAllStacks}
                className="ov-menu-item flex items-center justify-between gap-3 text-start"
              >
                <span>{t('text_viewer.fold_stacks')}</span>
                {foldAllStacks && <span className="text-[11px] font-semibold">✓</span>}
              </button>
            )}
            {adaptiveCaps.showTimeline && (
              <button
                type="button"
                role="menuitem"
                data-testid="histogram-toggle-btn"
                onClick={onToggleHistogram}
                className="ov-menu-item flex items-center justify-between gap-3 text-start"
              >
                <span>{t('text_viewer.histogram_toggle')}</span>
                {(histogramOpen || hasSelectedTimeRange) && (
                  <span className="text-[11px] font-semibold">✓</span>
                )}
              </button>
            )}
            {showExportItem && (
              <button
                type="button"
                role="menuitem"
                data-testid="export-toggle-btn"
                onClick={onOpenExport}
                className="ov-menu-item flex items-center justify-between gap-3 text-start"
              >
                <span>{t('text_viewer.export_toggle')}</span>
              </button>
            )}
            {adaptiveCaps.showLogModeToggleInTools && (
              <>
                <div className="my-0.5 border-t border-[var(--ov-border-subtle)]" />
                <button
                  type="button"
                  role="menuitem"
                  data-testid="log-mode-toggle-btn"
                  onClick={onToggleForceLogMode}
                  className="ov-menu-item flex items-center justify-between gap-3 text-start"
                >
                  <span>{t('text_viewer.log_mode_toggle')}</span>
                  {forceLogMode && <span className="text-[11px] font-semibold">✓</span>}
                </button>
              </>
            )}
          </ViewerMoreMenu>
        )}
      </ViewerDocumentBar>

      <ViewerStatusItems>
        <span className="ov-num font-mono text-[11px]">
          {info && !info.indexing_complete
            ? t('text_viewer.indexing_badge')
            : t('text_viewer.line_count', { count: totalLines, formatted: formattedLineCount })}
        </span>
        {(viewMode === 'source' || viewMode === 'csv_table') && (
          <span className="ov-num font-mono text-[11px]">
            {t('status.line_pos', { line: displayLineNumber ?? startLine + 1 })}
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
          </>
        )}
      </ViewerStatusItems>
    </>
  );
}
