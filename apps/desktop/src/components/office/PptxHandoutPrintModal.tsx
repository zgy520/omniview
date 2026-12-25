import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { engineClient } from '../../services/engineClient';
import type { OfficeDocumentInfo, PptxSlideContent } from '../../types/engine';
import { printReaderArticle } from '../../utils/readerPrint';
import { useModalFocusTrap } from '../../utils/focusTrap';
import { DISMISS_PRIORITY, registerDismissible } from '../../utils/shortcut';
import { rewriteOfficeMediaHtml } from './officeHelpers';

import { IconClose } from '../Icons';

export const MAX_HANDOUT_PRINT_SLIDES = 60;

type SlidesPerPage = 2 | 4 | 6;

interface PptxHandoutPrintModalProps {
  open: boolean;
  docId: number;
  info: OfficeDocumentInfo;
  onClose: () => void;
}

/**
 * Handout print modal for PPTX decks (`PPT-05`):
 * 2 / 4 / 6 slides per page, optional speaker notes, bounded slide cap.
 */
export function PptxHandoutPrintModal({
  open,
  docId,
  info,
  onClose,
}: PptxHandoutPrintModalProps) {
  const { t } = useTranslation('common');
  const [slidesPerPage, setSlidesPerPage] = useState<SlidesPerPage>(4);
  const [includeNotes, setIncludeNotes] = useState(true);
  const [loading, setLoading] = useState(false);
  const [slides, setSlides] = useState<PptxSlideContent[]>([]);
  const [truncated, setTruncated] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  useModalFocusTrap(open, dialogRef);

  useEffect(() => {
    if (!open) return undefined;
    return registerDismissible(DISMISS_PRIORITY.MODAL, () => {
      onClose();
      return true;
    });
  }, [onClose, open]);

  useEffect(() => {
    if (!open) return undefined;
    let cancelled = false;
    const count = Math.min(info.slide_count, MAX_HANDOUT_PRINT_SLIDES);
    setTruncated(info.slide_count > MAX_HANDOUT_PRINT_SLIDES);
    setLoading(true);
    setError(null);
    void (async () => {
      const loaded: PptxSlideContent[] = [];
      try {
        for (let i = 0; i < count; i += 1) {
          const s = await engineClient.officeGetSlide(docId, i);
          if (cancelled) return;
          loaded.push(s);
        }
        if (!cancelled) {
          setSlides(loaded);
          setLoading(false);
        }
      } catch (err) {
        if (!cancelled) {
          setError(String(err));
          setLoading(false);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [docId, info.slide_count, open]);

  if (!open) return null;

  const gridColsClass =
    slidesPerPage === 2
      ? 'grid-cols-1'
      : slidesPerPage === 4
        ? 'grid-cols-2'
        : 'grid-cols-3';

  return (
    <div
      ref={dialogRef}
      data-testid="pptx-handout-print-modal"
      role="dialog"
      aria-modal="true"
      aria-label={t('office_viewer.pptx_handout_title')}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-6"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="flex max-h-[85vh] w-full max-w-4xl flex-col overflow-hidden rounded-xl border border-[var(--ov-border)] bg-[var(--ov-bg)] shadow-2xl">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--ov-border-subtle)] px-4 py-2.5 text-xs">
          <span className="text-sm font-semibold text-[var(--ov-fg)]">
            {t('office_viewer.pptx_handout_title')}
          </span>
          <div className="flex flex-wrap items-center gap-3">
            <label className="flex items-center gap-1.5">
              <span className="text-[var(--ov-muted)]">
                {t('office_viewer.pptx_handout_layout')}
              </span>
              <select
                data-testid="pptx-handout-per-page"
                value={slidesPerPage}
                onChange={(e) => setSlidesPerPage(Number(e.target.value) as SlidesPerPage)}
                className="rounded border border-[var(--ov-border)] bg-[var(--ov-surface)] px-1.5 py-0.5 text-xs text-[var(--ov-fg)]"
              >
                <option value={2}>2</option>
                <option value={4}>4</option>
                <option value={6}>6</option>
              </select>
            </label>
            <label className="flex items-center gap-1.5">
              <input
                type="checkbox"
                data-testid="pptx-handout-notes-toggle"
                checked={includeNotes}
                onChange={(e) => setIncludeNotes(e.target.checked)}
              />
              <span>{t('office_viewer.pptx_handout_notes')}</span>
            </label>
            <button
              type="button"
              data-testid="pptx-handout-print-confirm"
              disabled={loading || slides.length === 0}
              onClick={() => printReaderArticle('office', window, docId, onClose)}
              className="ov-btn-primary px-3 py-1"
            >
              {t('office_viewer.print_action')}
            </button>
            <button
              type="button"
              data-testid="pptx-handout-close"
              aria-label={t('properties.close')}
              onClick={onClose}
              className="ov-btn-ghost px-2 py-1"
            >
              <IconClose size={12} />
            </button>
          </div>
        </div>

        {truncated && (
          <div
            data-testid="pptx-handout-truncated"
            className="border-b border-[var(--ov-border-subtle)] bg-[var(--ov-surface)] px-4 py-1 text-[11px] text-[var(--ov-muted)]"
          >
            {t('office_viewer.pptx_handout_truncated', { max: MAX_HANDOUT_PRINT_SLIDES })}
          </div>
        )}

        <div className="min-h-0 flex-1 overflow-auto p-4">
          {loading ? (
            <div className="py-10 text-center text-xs text-[var(--ov-muted)]">
              {t('office_viewer.loading')}
            </div>
          ) : error ? (
            <div className="py-6 text-xs text-[var(--ov-danger)]">{error}</div>
          ) : (
            <div
              data-ov-print-root=""
              data-ov-print-doc={String(docId)}
              className={`grid ${gridColsClass} gap-3`}
            >
              {slides.map((s) => (
                <div
                  key={s.slide_index}
                  className="flex min-w-0 flex-col rounded border border-[var(--ov-border)] bg-white p-2 text-black"
                >
                  <div className="mb-1 flex items-center justify-between text-[10px] font-semibold text-neutral-600">
                    <span>#{s.slide_index + 1}</span>
                    <span className="truncate">{s.title}</span>
                  </div>
                  <div
                    className="max-h-40 overflow-hidden text-[10px] leading-snug"
                    dangerouslySetInnerHTML={{
                      __html: rewriteOfficeMediaHtml(s.html, docId),
                    }}
                  />
                  {includeNotes && s.notes && (
                    <div className="mt-1.5 border-t border-neutral-200 pt-1 text-[10px] text-neutral-700 whitespace-pre-wrap break-words">
                      {s.notes}
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
