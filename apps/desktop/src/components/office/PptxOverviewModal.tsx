import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { OfficeDocumentInfo } from '../../types/engine';
import { useModalFocusTrap } from '../../utils/focusTrap';
import { DISMISS_PRIORITY, registerDismissible } from '../../utils/shortcut';

import { IconClose } from '../Icons';

interface PptxOverviewModalProps {
  open: boolean;
  info: OfficeDocumentInfo;
  scannedTitles?: Record<number, string>;
  activeSlideIndex: number;
  onSelectSlide: (slideIndex: number) => void;
  onClose: () => void;
}

/**
 * Grid overview modal for PPTX decks (`PPT-02`).
 * Supports title filtering, keyboard Arrow navigation, Enter jump, and Escape dismiss.
 */
export function PptxOverviewModal({
  open,
  info,
  scannedTitles,
  activeSlideIndex,
  onSelectSlide,
  onClose,
}: PptxOverviewModalProps) {
  const { t } = useTranslation('common');
  const [filterText, setFilterText] = useState('');
  const [focusedIndex, setFocusedIndex] = useState(activeSlideIndex);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const cardRefs = useRef<Map<number, HTMLButtonElement>>(new Map());
  const wasOpenRef = useRef(false);
  // Tab trap + focus return; the card-focus effect below still chooses the
  // initial card (it runs after this hook's effect on open).
  useModalFocusTrap(open, dialogRef);

  useEffect(() => {
    if (!open) {
      wasOpenRef.current = false;
      return undefined;
    }
    setFocusedIndex(activeSlideIndex);
    setFilterText('');
    return registerDismissible(DISMISS_PRIORITY.MODAL, () => {
      onClose();
      return true;
    });
  }, [activeSlideIndex, onClose, open]);

  const slides = useMemo(() => {
    const q = filterText.trim().toLowerCase();
    const titleByIdx = new Map(info.slides.map((s) => [s.slide_index, s.title]));
    const list: { index: number; title: string }[] = [];
    for (let i = 0; i < info.slide_count; i += 1) {
      const rawTitle = titleByIdx.get(i)?.trim() || scannedTitles?.[i]?.trim() || '';
      const label =
        rawTitle ||
        t('office_viewer.slide_counter', { current: i + 1, total: info.slide_count });
      if (!q || label.toLowerCase().includes(q) || String(i + 1).includes(q)) {
        list.push({ index: i, title: label });
      }
    }
    return list;
  }, [filterText, info.slide_count, info.slides, scannedTitles, t]);

  useEffect(() => {
    if (!open || wasOpenRef.current) return;
    wasOpenRef.current = true;
    const targetCard = cardRefs.current.get(activeSlideIndex) ?? (slides[0] ? cardRefs.current.get(slides[0].index) : null);
    if (targetCard) {
      targetCard.focus();
    } else {
      dialogRef.current?.focus();
    }
  }, [open, activeSlideIndex, slides]);

  if (!open) return null;

  return (
    <div
      ref={dialogRef}
      tabIndex={-1}
      data-testid="pptx-overview-modal"
      role="dialog"
      aria-modal="true"
      aria-label={t('office_viewer.pptx_overview_title')}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-6 outline-none"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      onKeyDown={(e) => {
        if (slides.length === 0) return;
        const inInput = e.target instanceof HTMLInputElement;
        if (inInput && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) return;
        const pos = Math.max(
          0,
          slides.findIndex((s) => s.index === focusedIndex),
        );
        if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
          e.preventDefault();
          const next = slides[(pos + 1) % slides.length].index;
          setFocusedIndex(next);
          if (!inInput) cardRefs.current.get(next)?.focus();
        } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
          e.preventDefault();
          const prev = slides[(pos - 1 + slides.length) % slides.length].index;
          setFocusedIndex(prev);
          if (!inInput) cardRefs.current.get(prev)?.focus();
        } else if (e.key === 'Enter' && !inInput) {
          e.preventDefault();
          onSelectSlide(slides[pos].index);
          onClose();
        }
      }}
    >
      <div className="flex max-h-[82vh] w-full max-w-4xl flex-col overflow-hidden rounded-xl border border-[var(--ov-border)] bg-[var(--ov-bg)] shadow-2xl">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--ov-border-subtle)] px-4 py-2.5">
          <div className="flex items-center gap-2">
            <span className="text-sm font-semibold text-[var(--ov-fg)]">
              {t('office_viewer.pptx_overview_title')}
            </span>
            <span className="rounded bg-[var(--ov-surface)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--ov-muted)]">
              {slides.length} / {info.slide_count}
            </span>
          </div>
          <div className="flex items-center gap-2">
            <input
              type="text"
              data-testid="pptx-overview-filter"
              value={filterText}
              onChange={(e) => setFilterText(e.target.value)}
              placeholder={t('office_viewer.pptx_overview_filter')}
              aria-label={t('office_viewer.pptx_overview_filter')}
              className="h-7 w-48 rounded border border-[var(--ov-border)] bg-[var(--ov-surface)] px-2 text-xs text-[var(--ov-fg)] outline-none focus:border-[var(--ov-accent)]"
            />
            <button
              type="button"
              data-testid="pptx-overview-close"
              aria-label={t('properties.close')}
              onClick={onClose}
              className="ov-btn-ghost px-2 py-1 text-xs"
            >
              <IconClose size={12} />
            </button>
          </div>
        </div>
        <div className="min-h-0 flex-1 overflow-auto p-4">
          {slides.length === 0 ? (
            <div className="py-10 text-center text-xs text-[var(--ov-muted)]">
              {t('office_viewer.search_no_results')}
            </div>
          ) : (
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4">
              {slides.map((slide) => {
                const isActive = slide.index === activeSlideIndex;
                const isFocused = slide.index === focusedIndex;
                return (
                  <button
                    key={slide.index}
                    ref={(el) => {
                      if (el) cardRefs.current.set(slide.index, el);
                      else cardRefs.current.delete(slide.index);
                    }}
                    type="button"
                    data-testid={`pptx-overview-card-${slide.index}`}
                    aria-current={isActive ? 'page' : undefined}
                    onClick={() => {
                      onSelectSlide(slide.index);
                      onClose();
                    }}
                    className={`flex min-w-0 flex-col justify-between rounded-lg border p-3 text-start transition-colors ${
                      isActive
                        ? 'border-[var(--ov-accent)] bg-[var(--ov-accent-soft)]'
                        : isFocused
                          ? 'border-[var(--ov-fg)] bg-[var(--ov-surface)]'
                          : 'border-[var(--ov-border-subtle)] bg-[var(--ov-surface)] hover:border-[var(--ov-border)]'
                    }`}
                  >
                    <span className="mb-2 inline-flex w-fit rounded bg-[var(--ov-bg)] px-1.5 py-0.5 font-mono text-[10px] font-semibold text-[var(--ov-muted)]">
                      #{slide.index + 1}
                    </span>
                    <span className="line-clamp-2 break-words text-xs font-medium text-[var(--ov-fg)]">
                      {slide.title}
                    </span>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
