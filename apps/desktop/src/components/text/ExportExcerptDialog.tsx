import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { TextExcerptFormat, TextExcerptSource, TextExportExcerptResponse } from '../../types/engine';
import { DISMISS_PRIORITY, registerDismissible } from '../../utils/shortcut';

import { IconClose } from '../Icons';

export interface ExcerptExportRequest {
  source: TextExcerptSource;
  sanitize: boolean;
  contextRadius: number;
  includeLineNumbers: boolean;
  format: TextExcerptFormat;
}

interface ExportExcerptDialogProps {
  open: boolean;
  defaultSource: TextExcerptSource;
  bookmarkCount: number;
  bookmarkLines?: number[];
  totalLines?: number;
  indexingComplete?: boolean;
  filteredLineCount?: number;
  isFilterActive?: boolean;
  filteredScopePartial?: boolean;
  filterPreviewVersion?: symbol;
  bookmarkPreviewVersion?: symbol;
  onPreview?: (req: ExcerptExportRequest) => Promise<TextExportExcerptResponse | null>;
  bookmarkSpanRange?: string | null;
  bookmarkSpanLines?: number;
  statusMessage: string | null;
  filteredStale?: boolean;
  bookmarksStale?: boolean;
  bookmarksNeedReview?: number;
  onCopy: (req: ExcerptExportRequest) => void;
  onSave: (req: ExcerptExportRequest) => void;
  onClose: () => void;
}

const CONTEXT_OPTIONS = [0, 5, 20] as const;
const EXPORT_LINE_CAP = 10_000;
const PREVIEW_CHAR_CAP = 12_000;

/** Count each source line at most once; the backend merges overlapping
 * bookmark context intervals in the same way. Unknown total is an upper bound. */
function bookmarkContextCount(bookmarks: number[], radius: number, total: number | undefined): number {
  if (total === 0) return 0;
  let count = 0;
  let end = -1;
  for (const line of [...new Set(bookmarks)].sort((a, b) => a - b)) {
    const start = Math.max(0, line - radius);
    const last = total === undefined ? line + radius : Math.min(total - 1, line + radius);
    if (last < start) continue;
    const next = Math.max(start, end + 1);
    if (last >= next) count += last - next + 1;
    end = Math.max(end, last);
  }
  return count;
}

export function ExportExcerptDialog({
  open,
  defaultSource,
  bookmarkCount,
  bookmarkLines = [],
  totalLines,
  indexingComplete = false,
  filteredLineCount,
  isFilterActive = false,
  filteredScopePartial = false,
  filterPreviewVersion,
  bookmarkPreviewVersion,
  onPreview,
  bookmarkSpanRange = null,
  bookmarkSpanLines = 0,
  statusMessage,
  filteredStale = false,
  bookmarksStale = false,
  bookmarksNeedReview = 0,
  onCopy,
  onSave,
  onClose,
}: ExportExcerptDialogProps) {
  const { t, i18n } = useTranslation('common');
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const [source, setSource] = useState<TextExcerptSource>(defaultSource);
  const [contextRadius, setContextRadius] = useState<number>(0);
  const [includeLineNumbers, setIncludeLineNumbers] = useState<boolean>(false);
  const [format, setFormat] = useState<TextExcerptFormat>('plain');
  const [sanitize, setSanitize] = useState<boolean>(true);
  const [preview, setPreview] = useState<{ identity: string; version?: symbol; result: TextExportExcerptResponse } | null>(null);
  const [previewStatus, setPreviewStatus] = useState<string | null>(null);
  const [previewBusy, setPreviewBusy] = useState(false);
  const previewSequence = useRef(0);
  const previewVersion = source === 'filtered' ? filterPreviewVersion : bookmarkPreviewVersion;
  const reviewBlocked = source !== 'filtered' && bookmarksNeedReview > 0;
  const sourceStale = source === 'filtered' ? filteredStale : bookmarksStale || reviewBlocked;
  const reqIdentity = JSON.stringify([open, source, sanitize, contextRadius, includeLineNumbers, format, sourceStale]);
  const previewIdentityRef = useRef({ identity: reqIdentity, version: previewVersion });
  previewIdentityRef.current = { identity: reqIdentity, version: previewVersion };
  useEffect(() => {
    setPreview(null);
    setPreviewBusy(false);
    setPreviewStatus(null);
    return () => { previewSequence.current++; };
  }, [reqIdentity, previewVersion]);

  useEffect(() => {
    if (open) {
      setSource(defaultSource);
    }
  }, [open, defaultSource]);

  useEffect(() => {
    if (!open) return;
    const onMouseDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (target && dialogRef.current?.contains(target)) {
        return;
      }
      if (
        target instanceof Element &&
        target.closest('[data-testid="export-toggle-btn"], [data-testid="bookmarks-export-btn"]')
      ) {
        return;
      }
      onClose();
    };
    window.addEventListener('mousedown', onMouseDown);
    const unregisterDismiss = registerDismissible(DISMISS_PRIORITY.MODAL, () => {
      onClose();
      return true;
    });
    return () => {
      window.removeEventListener('mousedown', onMouseDown);
      unregisterDismiss();
    };
  }, [open, onClose]);

  if (!open) return null;

  const canBookmarkSpan = bookmarkCount >= 2 && bookmarkSpanRange !== null;
  const numFmt = new Intl.NumberFormat(i18n.language);
  const effectiveCount = source === 'bookmarks'
    ? bookmarkLines.length ? bookmarkContextCount(bookmarkLines, contextRadius, indexingComplete ? totalLines : undefined) : bookmarkCount
    : source === 'bookmark_span' ? bookmarkSpanLines : (isFilterActive ? filteredLineCount : totalLines);
  const countUncertain = source === 'filtered' ? filteredScopePartial || !indexingComplete
    : source === 'bookmarks' && contextRadius > 0 && !indexingComplete;
  const actualPreview = preview?.identity === reqIdentity && preview.version === previewVersion ? preview.result : null;

  const buildReq = (): ExcerptExportRequest => ({
    source,
    sanitize,
    contextRadius: source === 'bookmarks' ? contextRadius : 0,
    includeLineNumbers,
    format,
  });

  async function loadPreview() {
    if (!onPreview || previewBusy || sourceStale) return;
    const seq = ++previewSequence.current;
    const current = () => seq === previewSequence.current &&
      previewIdentityRef.current.identity === reqIdentity && previewIdentityRef.current.version === previewVersion;
    setPreview(null);
    setPreviewStatus(null);
    setPreviewBusy(true);
    try {
      const result = await onPreview(buildReq());
      if (!current()) return;
      if (result) setPreview({ identity: reqIdentity, version: previewVersion, result });
      else setPreviewStatus(t('text_viewer.results_stale'));
    } catch {
      if (current()) setPreviewStatus(t('text_viewer.export_preview_failed'));
    } finally { if (current()) setPreviewBusy(false); }
  }

  return (
    <div
      ref={dialogRef}
      data-testid="export-excerpt-dialog"
      role="dialog"
      aria-label={t('text_viewer.export_title')}
      className="ov-popover fixed end-6 top-16 z-40 flex max-h-[calc(100dvh-5rem)] w-96 max-w-[calc(100vw-3rem)] flex-col gap-2.5 overflow-auto rounded-lg p-3 text-xs"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="font-semibold text-[var(--ov-fg)]">
          {t('text_viewer.export_title')}
        </span>
        <button
          type="button"
          onClick={onClose}
          aria-label={t('text_viewer.search_close')}
          className="ov-btn-ghost px-1.5 text-sm leading-none"
        >
          <IconClose size={12} />
        </button>
      </div>

      {/* Excerpt Source */}
      <div className="flex flex-col gap-1.5">
        <label className="flex cursor-pointer items-center gap-2">
          <input
            type="radio"
            name="export-source"
            data-testid="export-source-filtered"
            checked={source === 'filtered'}
            onChange={() => setSource('filtered')}
          />
          <span>{t(isFilterActive ? 'text_viewer.export_source_filtered' : 'text_viewer.export_source_entire_file')}</span>
        </label>

        <div className="flex flex-col gap-1">
          <label className="flex cursor-pointer items-center gap-2">
            <input
              type="radio"
              name="export-source"
              data-testid="export-source-bookmarks"
              checked={source === 'bookmarks'}
              disabled={bookmarkCount === 0}
              onChange={() => setSource('bookmarks')}
            />
            <span className={bookmarkCount === 0 ? 'opacity-50' : ''}>
              {t('text_viewer.export_source_bookmarks', { count: bookmarkCount })}
            </span>
          </label>
          {source === 'bookmarks' && bookmarkCount > 0 && (
            <div className="flex items-center gap-1 ps-5">
              <span className="text-[11px] text-[var(--ov-muted)]">
                {t('text_viewer.export_context_label')}
              </span>
              {CONTEXT_OPTIONS.map((rad) => (
                <button
                  key={rad}
                  type="button"
                  data-testid={`export-context-${rad}`}
                  onClick={() => setContextRadius(rad)}
                  className={`rounded border px-1.5 py-0.5 font-mono text-[10px] ${
                    contextRadius === rad
                      ? 'border-[var(--ov-fg)] bg-[var(--ov-accent-soft)] font-semibold text-[var(--ov-fg)]'
                      : 'border-[var(--ov-border)] bg-[var(--ov-surface)] text-[var(--ov-muted)] hover:text-[var(--ov-fg)]'
                  }`}
                >
                  ±{rad}
                </button>
              ))}
            </div>
          )}
        </div>

        <label className="flex cursor-pointer items-center gap-2">
          <input
            type="radio"
            name="export-source"
            data-testid="export-source-bookmark-span"
            checked={source === 'bookmark_span'}
            disabled={!canBookmarkSpan}
            onChange={() => setSource('bookmark_span')}
          />
          <span className={!canBookmarkSpan ? 'opacity-50' : ''}>
            {t('text_viewer.export_source_bookmark_span', {
              range: canBookmarkSpan
                ? `${bookmarkSpanRange} · ${numFmt.format(bookmarkSpanLines)}`
                : '-',
            })}
          </span>
        </label>
      </div>

      <div className="rounded bg-[var(--ov-surface)] px-2 py-1.5 text-[11px] text-[var(--ov-muted)]" data-testid="export-scope-description">
        {effectiveCount !== undefined && <div>{t(countUncertain ? 'text_viewer.export_scope_estimate' : 'text_viewer.export_scope_count', { count: effectiveCount })}</div>}
        {source === 'bookmarks' && <div>{t(contextRadius === 0 ? 'text_viewer.export_scope_marked_only' : 'text_viewer.export_scope_marked_context')}</div>}
        {source === 'bookmark_span' && <div>{t('text_viewer.export_scope_contiguous')}</div>}
        <div>{t('text_viewer.export_scope_limit')}</div>
        {effectiveCount !== undefined && effectiveCount > EXPORT_LINE_CAP && (
          <div role="status" data-testid="export-scope-limit-warning" className="text-[var(--ov-log-warn)]">
            {t(source === 'bookmark_span' ? 'text_viewer.export_span_limit_warning' : 'text_viewer.export_scope_limit_warning')}
          </div>
        )}
      </div>

      {/* Format & Presentation Options */}
      <div className="flex flex-col gap-2 border-t border-[var(--ov-border-subtle)] pt-2">
        <div className="flex items-center justify-between gap-2">
          <span className="text-[11px] text-[var(--ov-muted)]">
            {t('text_viewer.export_format_label')}
          </span>
          <div className="ov-segmented">
            <button
              type="button"
              data-testid="export-format-plain"
              onClick={() => setFormat('plain')}
              className={`ov-seg-item text-[11px] ${
                format === 'plain' ? 'ov-seg-item-active' : ''
              }`}
            >
              {t('text_viewer.export_format_plain')}
            </button>
            <button
              type="button"
              data-testid="export-format-markdown"
              onClick={() => setFormat('markdown')}
              className={`ov-seg-item text-[11px] ${
                format === 'markdown' ? 'ov-seg-item-active' : ''
              }`}
            >
              {t('text_viewer.export_format_markdown')}
            </button>
          </div>
        </div>

        {format === 'markdown' && source !== 'filtered' &&
          <div className="text-[11px] text-[var(--ov-muted)]">{t('text_viewer.export_report_notes_hint')}</div>}
        <label className="flex cursor-pointer items-center gap-2">
          <input
            type="checkbox"
            data-testid="export-linenumbers-checkbox"
            checked={includeLineNumbers}
            onChange={(e) => setIncludeLineNumbers(e.target.checked)}
          />
          <span>{t('text_viewer.export_linenumbers_label')}</span>
        </label>

        <label className="flex cursor-pointer items-center gap-2">
          <input
            type="checkbox"
            data-testid="export-sanitize-checkbox"
            checked={sanitize}
            onChange={(e) => setSanitize(e.target.checked)}
          />
          <span>{t('text_viewer.export_sanitize_label')}</span>
        </label>
      </div>

      {onPreview && (
        <div className="flex min-w-0 flex-col gap-1 border-t border-[var(--ov-border-subtle)] pt-2">
          <button type="button" data-testid="export-preview-btn" onClick={() => void loadPreview()}
            disabled={previewBusy || sourceStale}
            className="ov-btn-ghost self-start px-2 text-[11px] disabled:opacity-50">
            {t(previewBusy ? 'text_viewer.export_preview_loading' : 'text_viewer.export_preview')}
          </button>
          {previewStatus && <div role="status" className="text-[var(--ov-muted)]">{previewStatus}</div>}
          {actualPreview && (
            <div className="flex min-w-0 flex-col gap-1" data-testid="export-preview">
              <div>{t('text_viewer.export_preview_count', { lines: actualPreview.line_count, redacted: actualPreview.redacted_count })}</div>
              {(actualPreview.truncated || (actualPreview.partial_lines ?? 0) > 0) && (
                <div role="status" data-testid="export-preview-limit" className="text-[var(--ov-log-warn)]">
                  {actualPreview.truncated && t('text_viewer.export_truncated_hint')}
                  {(actualPreview.partial_lines ?? 0) > 0 && ' ' + t('text_viewer.export_partial_lines_hint', { count: actualPreview.partial_lines })}
                </div>
              )}
              <pre className="max-h-36 min-w-0 overflow-auto whitespace-pre-wrap break-all rounded bg-[var(--ov-bg)] p-2 font-mono text-[10px]">{actualPreview.content.slice(0, PREVIEW_CHAR_CAP)}</pre>
              {actualPreview.content.length > PREVIEW_CHAR_CAP && <div className="text-[var(--ov-muted)]">{t('text_viewer.export_preview_clipped')}</div>}
            </div>
          )}
        </div>
      )}
      <div className="flex items-center justify-end gap-2 pt-1">
        <button
          type="button"
          disabled={sourceStale}
          data-testid="export-copy-btn"
          onClick={() => onCopy(buildReq())}
          className="ov-btn-ghost border border-[var(--ov-border)] px-2.5 py-1 text-[11px]"
        >
          {t('text_viewer.export_copy')}
        </button>
        <button
          type="button"
          disabled={sourceStale}
          data-testid="export-save-btn"
          onClick={() => onSave(buildReq())}
          className="rounded bg-[var(--ov-fg)] px-2.5 py-1 text-[11px] font-medium text-[var(--ov-bg)] hover:opacity-85"
        >
          {t('text_viewer.export_save')}
        </button>
      </div>

      {sourceStale && (
        <div role="status" data-testid="export-blocked-msg" className="text-[11px] text-[var(--ov-log-warn)]">
          {t(reviewBlocked ? 'bookmarks.export_needs_review'
            : source === 'filtered' ? 'text_viewer.results_stale' : 'bookmarks.not_visible',
            { count: bookmarksNeedReview })}
        </div>
      )}
      {source === 'filtered' && bookmarksNeedReview > 0 && (
        <div role="status" data-testid="export-review-excluded-msg" className="text-[11px] text-[var(--ov-log-warn)]">
          {t('bookmarks.export_needs_review_excluded', { count: bookmarksNeedReview })}
        </div>
      )}
      {statusMessage && (
        <div
          data-testid="export-status-msg"
          className="rounded bg-[var(--ov-surface)] px-2 py-1 text-[11px] text-[var(--ov-fg)]"
        >
          {statusMessage}
        </div>
      )}
    </div>
  );
}
