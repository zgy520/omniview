import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { TextExcerptFormat, TextExcerptSource } from '../../types/engine';
import { DISMISS_PRIORITY, registerDismissible } from '../../utils/shortcut';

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
  bookmarkSpanRange?: string | null;
  bookmarkSpanLines?: number;
  statusMessage: string | null;
  filteredStale?: boolean;
  onCopy: (req: ExcerptExportRequest) => void;
  onSave: (req: ExcerptExportRequest) => void;
  onClose: () => void;
}

const CONTEXT_OPTIONS = [0, 5, 20] as const;

export function ExportExcerptDialog({
  open,
  defaultSource,
  bookmarkCount,
  bookmarkSpanRange = null,
  bookmarkSpanLines = 0,
  statusMessage,
  filteredStale = false,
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

  const buildReq = (): ExcerptExportRequest => ({
    source,
    sanitize,
    contextRadius: source === 'bookmarks' ? contextRadius : 0,
    includeLineNumbers,
    format,
  });

  return (
    <div
      ref={dialogRef}
      data-testid="export-excerpt-dialog"
      role="dialog"
      aria-label={t('text_viewer.export_title')}
      className="ov-popover fixed end-6 top-16 z-40 flex w-96 flex-col gap-2.5 rounded-lg p-3 text-xs"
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
          ×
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
          <span>{t('text_viewer.export_source_filtered')}</span>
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

      <div className="flex items-center justify-end gap-2 pt-1">
        <button
          type="button"
          disabled={filteredStale && source === 'filtered'}
          data-testid="export-copy-btn"
          onClick={() => onCopy(buildReq())}
          className="ov-btn-ghost border border-[var(--ov-border)] px-2.5 py-1 text-[11px]"
        >
          {t('text_viewer.export_copy')}
        </button>
        <button
          type="button"
          disabled={filteredStale && source === 'filtered'}
          data-testid="export-save-btn"
          onClick={() => onSave(buildReq())}
          className="rounded bg-[var(--ov-fg)] px-2.5 py-1 text-[11px] font-medium text-[var(--ov-bg)] hover:opacity-85"
        >
          {t('text_viewer.export_save')}
        </button>
      </div>

      {filteredStale && source === 'filtered' && (
        <div role="status" className="text-[11px] text-[var(--ov-log-warn)]">
          {t('text_viewer.results_stale')}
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
