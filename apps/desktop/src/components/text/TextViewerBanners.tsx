import { useTranslation } from 'react-i18next';
import type { TextFilterSummary, TextLineSlice } from '../../types/engine';
import { IconClose } from '../Icons';
import { LogTraceBar } from './LogInspectorDrawer';
import type { SourceCopyError } from './useSourceSelection';
import type { TraceSelection } from './utils/logStructured';
import {
  formatClockTimestamp,
  formatWindowTimestamp,
  isClockRecentRange,
  logWindowLabel,
  type LogWindow,
} from './utils/logTime';
import { MAX_SOURCE_COPY_BYTES } from './utils/sourceCopy';

export interface TextViewerTopBannersProps {
  docId: number;
  trace: TraceSelection | null;
  filterSummary: TextFilterSummary | null;
  searchError: string | null;
  filteredLines: TextLineSlice[];
  focusedLineNumber: number | null;
  searchMode: 'find' | 'filter';
  logWindow: LogWindow | null;
  resultsStale: boolean;
  isFilterActive: boolean;
  bookmarkReturnVisible: boolean;
  onResumeTrace: () => void;
  onReturnFromTrace: () => void;
  onClearLogWindow: () => void;
  onReturnToFilter: () => void;
  onDismissBookmarkReturn: () => void;
}

export function TextViewerTopBanners({
  docId,
  trace,
  filterSummary,
  searchError,
  filteredLines,
  focusedLineNumber,
  searchMode,
  logWindow,
  resultsStale,
  isFilterActive,
  bookmarkReturnVisible,
  onResumeTrace,
  onReturnFromTrace,
  onClearLogWindow,
  onReturnToFilter,
  onDismissBookmarkReturn,
}: TextViewerTopBannersProps) {
  const { t } = useTranslation('common');

  return (
    <>
      {trace && (
        <LogTraceBar
          key={`${docId}:${trace.sourceLine}:${trace.key}`}
          docId={docId}
          selection={trace}
          summary={filterSummary}
          error={searchError}
          row={filteredLines.find((l) => l.line_number === focusedLineNumber) ?? filteredLines[0]}
          inSource={searchMode === 'find'}
          onResume={onResumeTrace}
          onReturn={onReturnFromTrace}
        />
      )}
      {logWindow && searchMode === 'filter' && (
        <div className="flex min-w-0 flex-wrap items-center gap-2 px-3 py-1 text-xs">
          <button
            type="button"
            className="ov-btn-ghost min-w-0 truncate"
            data-testid="log-window-active"
            onClick={onClearLogWindow}
          >
            <span className="inline-flex items-center gap-1">
              {t(logWindowLabel(logWindow).key, logWindowLabel(logWindow).params)} <IconClose size={10} />
            </span>
          </button>
          <span>
            {t(logWindow.scope === 'file' ? 'text_viewer.recent_scope_file' : 'text_viewer.recent_scope_current')}
            {' · '}
            {t('text_viewer.reverse_hint')}
          </span>
          {!resultsStale && filterSummary?.resolved_recent_range && (
            <span className="min-w-0 break-words" data-testid="log-window-relative-range">
              {isClockRecentRange(filterSummary.resolved_recent_range, filterSummary.partial)
                ? t('text_viewer.recent_clock_uncertain', {
                    start: formatClockTimestamp(filterSummary.resolved_recent_range[0]),
                    end: formatClockTimestamp(filterSummary.resolved_recent_range[1]),
                  })
                : t('text_viewer.recent_interval', {
                    start: formatWindowTimestamp(filterSummary.resolved_recent_range[0], true),
                    end: formatWindowTimestamp(filterSummary.resolved_recent_range[1], true),
                  })}
            </span>
          )}
          {!resultsStale && (logWindow.durationMs || logWindow.minutes) &&
            filterSummary?.partial && !filterSummary.scanning &&
            !filterSummary.resolved_recent_range && (
              <span role="status">{t('text_viewer.recent_timestamp_unknown')}</span>
            )}
        </div>
      )}
      {bookmarkReturnVisible && !isFilterActive && (
        <div className="flex min-w-0 flex-wrap items-center gap-2 px-3 py-1 text-xs">
          <button
            type="button"
            className="ov-btn-ghost min-w-0 truncate"
            data-testid="return-to-filter"
            onClick={onReturnToFilter}
          >
            {t('text_viewer.return_to_filter')}
          </button>
          <button
            type="button"
            className="ov-btn-ghost shrink-0"
            data-testid="return-to-filter-dismiss"
            onClick={onDismissBookmarkReturn}
          >
            <IconClose size={11} />
          </button>
        </div>
      )}
    </>
  );
}

export interface TextViewerStatusBannersProps {
  sourceLocating: boolean;
  hasPreview: boolean;
  startLine: number;
  incompleteGzip: string | null;
  sourceCopyError: SourceCopyError | null;
  tailNotice: string | null;
  onDismissTailNotice: () => void;
}

export function TextViewerStatusBanners({
  sourceLocating,
  hasPreview,
  startLine,
  incompleteGzip,
  sourceCopyError,
  tailNotice,
  onDismissTailNotice,
}: TextViewerStatusBannersProps) {
  const { t, i18n } = useTranslation('common');

  return (
    <>
      {sourceLocating && (
        <div
          role="status"
          data-testid={hasPreview ? 'viewport-approximate' : 'viewport-locating'}
          className="min-w-0 shrink-0 wrap-anywhere border-b border-[var(--ov-border)] px-3 py-1 text-xs"
        >
          {t(
            hasPreview
              ? 'text_viewer.approximate_rows'
              : 'text_viewer.locating_line',
            { line: new Intl.NumberFormat(i18n.language).format(startLine + 1) },
          )}
        </div>
      )}
      {incompleteGzip && (
        <div
          role="status"
          data-testid="gzip-incomplete"
          className="min-w-0 shrink-0 wrap-anywhere border-b border-[var(--ov-border)] px-3 py-1 text-xs"
        >
          {t('text_viewer.gzip_incomplete', { reason: incompleteGzip })}
        </div>
      )}
      {sourceCopyError && (
        <div
          role="alert"
          data-testid="source-copy-error"
          className="min-w-0 shrink-0 wrap-anywhere px-3 py-1 text-xs"
        >
          {sourceCopyError === 'too_large'
            ? t('text_viewer.copy_too_large', { limit: MAX_SOURCE_COPY_BYTES / (1024 * 1024) })
            : t('office_viewer.copy_failed')}
        </div>
      )}
      {/* Tail Truncation / Rotation Notice */}
      {tailNotice && (
        <div
          data-testid="tail-event-notice"
          className="flex items-center justify-between gap-2 border-b border-[var(--ov-border)] bg-[var(--ov-surface)] px-3 py-1 text-xs text-[var(--ov-fg)]"
        >
          <span>{tailNotice}</span>
          <button
            type="button"
            onClick={onDismissTailNotice}
            className="ov-btn-ghost text-[11px]"
          >
            <IconClose size={11} />
          </button>
        </div>
      )}
    </>
  );
}
