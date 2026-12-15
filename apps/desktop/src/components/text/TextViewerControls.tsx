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

            {adaptiveCaps.showTail && isSourceView && (
              <button
                type="button"
                data-testid="tail-toggle-btn"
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
            {info.line_ending && info.line_ending !== 'none' && (
              <>
                <span className="ov-divider" />
                <span
                  data-testid="status-line-ending"
                  data-line-ending={info.line_ending}
                  className="ov-num font-mono text-[11px] text-[var(--ov-muted)]"
                >
                  {info.line_ending === 'crlf'
                    ? 'CRLF'
                    : info.line_ending === 'mixed'
                      ? 'CRLF/LF'
                      : 'LF'}
                </span>
              </>
            )}
          </>
        )}
      </ViewerStatusItems>
    </>
  );
}
