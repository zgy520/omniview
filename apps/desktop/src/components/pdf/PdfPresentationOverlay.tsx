import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { ThemeId } from '../../store/appStore';
import type { PdfPaperToneMode } from '../../types/pdf';
import type { PdfPageMetric } from '../../types/engine';
import { PdfPageSurface } from './PdfPageSurface';
import {
  clampAuxiliaryPdfZoom,
  getRotatedPagePts,
  PDF_CSS_PT_SCALE,
  type PdfRotation,
} from './pdfGeometry';

export interface PdfPresentationOverlayProps {
  docId: number;
  pages: PdfPageMetric[];
  pageIndex: number;
  onPageChange: (nextPage: number) => void;
  onExit: () => void;
  rotation: PdfRotation;
  paperTone: PdfPaperToneMode;
  theme: ThemeId;
  lossless?: boolean;
  nextReqId: () => number;
  onExternalLinkClick: (uri: string) => void;
}

export function PdfPresentationOverlay({
  docId,
  pages,
  pageIndex,
  onPageChange,
  onExit,
  rotation,
  paperTone,
  theme,
  lossless = false,
  nextReqId,
  onExternalLinkClick,
}: PdfPresentationOverlayProps) {
  const { t, i18n } = useTranslation('common');
  const rootRef = useRef<HTMLDivElement | null>(null);
  const onExitRef = useRef(onExit);
  onExitRef.current = onExit;
  const wheelLockRef = useRef<number>(0);
  const hudTimerRef = useRef<number | null>(null);
  const [hudVisible, setHudVisible] = useState<boolean>(true);
  const [box, setBox] = useState<{ w: number; h: number }>({
    w: typeof window !== 'undefined' ? window.innerWidth : 1280,
    h: typeof window !== 'undefined' ? window.innerHeight : 800,
  });

  const clampedPage = Math.max(0, Math.min(pageIndex, Math.max(0, pages.length - 1)));
  const metric = pages[clampedPage];

  // Enter native browser fullscreen once on mount; never re-run on parent re-renders/slide changes.
  useEffect(() => {
    let active = true;
    const el = rootRef.current;
    if (el && typeof el.requestFullscreen === 'function') {
      void el.requestFullscreen().catch(() => {});
    }
    const onFsChange = () => {
      if (active && document.fullscreenElement === null) {
        onExitRef.current();
      }
    };
    document.addEventListener('fullscreenchange', onFsChange);
    return () => {
      active = false;
      document.removeEventListener('fullscreenchange', onFsChange);
      if (document.fullscreenElement && typeof document.exitFullscreen === 'function') {
        void document.exitFullscreen().catch(() => {});
      }
    };
  }, []);

  // Measure viewport dimensions cleanly on resize
  useEffect(() => {
    const measure = () => {
      const el = rootRef.current;
      setBox({
        w: el?.clientWidth || window.innerWidth || 1280,
        h: el?.clientHeight || window.innerHeight || 800,
      });
    };
    measure();
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, []);

  // Auto-hide HUD after 2.2s of pointer inactivity
  const bumpHud = () => {
    setHudVisible(true);
    if (hudTimerRef.current !== null) {
      window.clearTimeout(hudTimerRef.current);
    }
    hudTimerRef.current = window.setTimeout(() => {
      setHudVisible(false);
      hudTimerRef.current = null;
    }, 2200);
  };

  useEffect(() => {
    bumpHud();
    return () => {
      if (hudTimerRef.current !== null) {
        window.clearTimeout(hudTimerRef.current);
      }
    };
  }, []);

  // Keyboard navigation inside presentation overlay (capture phase isolates presentation from main viewer keys)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' || e.key === 'F5') {
        e.preventDefault();
        e.stopPropagation();
        onExitRef.current();
        return;
      }
      if (e.key === ' ') {
        e.preventDefault();
        e.stopPropagation();
        if (e.shiftKey) {
          if (clampedPage > 0) onPageChange(clampedPage - 1);
        } else if (clampedPage + 1 < pages.length) {
          onPageChange(clampedPage + 1);
        }
        return;
      }
      if (e.key === 'ArrowRight' || e.key === 'ArrowDown' || e.key === 'PageDown') {
        e.preventDefault();
        e.stopPropagation();
        if (clampedPage + 1 < pages.length) {
          onPageChange(clampedPage + 1);
        }
        return;
      }
      if (e.key === 'ArrowLeft' || e.key === 'ArrowUp' || e.key === 'PageUp' || e.key === 'Backspace') {
        e.preventDefault();
        e.stopPropagation();
        if (clampedPage > 0) {
          onPageChange(clampedPage - 1);
        }
        return;
      }
      if (e.key === 'Home') {
        e.preventDefault();
        e.stopPropagation();
        onPageChange(0);
        return;
      }
      if (e.key === 'End' && pages.length > 0) {
        e.preventDefault();
        e.stopPropagation();
        onPageChange(pages.length - 1);
        return;
      }
      // Prevent main viewer & shell shortcuts from leaking behind fullscreen presentation
      const mod = e.ctrlKey || e.metaKey;
      const lower = e.key.toLowerCase();
      if (
        (mod &&
          (lower === 'f' ||
            lower === 'g' ||
            lower === 'd' ||
            lower === 'p' ||
            (e.shiftKey && lower === 'a') ||
            e.key === '=' ||
            e.key === '+' ||
            e.key === '-' ||
            e.key === '0')) ||
        (e.altKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) ||
        e.key === 'F11' ||
        (!mod &&
          !e.altKey &&
          (lower === 'h' ||
            lower === 'v' ||
            lower === 'g' ||
            e.key === '[' ||
            e.key === ']' ||
            e.key === '【' ||
            e.key === '】'))
      ) {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [clampedPage, pages.length, onPageChange]);

  const fitZoom = useMemo(() => {
    if (!metric) return 1.0;
    const { widthPt, heightPt } = getRotatedPagePts(metric, rotation);
    const padX = 48;
    const padY = 56;
    const availW = Math.max(240, box.w - padX);
    const availH = Math.max(240, box.h - padY);
    const zW = availW / Math.max(1, widthPt * PDF_CSS_PT_SCALE);
    const zH = availH / Math.max(1, heightPt * PDF_CSS_PT_SCALE);
    return clampAuxiliaryPdfZoom(Math.min(zW, zH));
  }, [metric, rotation, box.w, box.h]);

  if (!metric) return null;

  const pageStr = new Intl.NumberFormat(i18n.language).format(clampedPage + 1);
  const totalStr = new Intl.NumberFormat(i18n.language).format(pages.length);

  return (
    <div
      ref={rootRef}
      data-testid="pdf-presentation-overlay"
      role="dialog"
      aria-modal="true"
      aria-label={t('pdf_viewer.presentation_mode')}
      onPointerMove={bumpHud}
      onWheel={(e) => {
        const now = Date.now();
        if (now - wheelLockRef.current < 220) return;
        if (Math.abs(e.deltaY) < 12) return;
        wheelLockRef.current = now;
        if (e.deltaY > 0 && clampedPage + 1 < pages.length) {
          onPageChange(clampedPage + 1);
        } else if (e.deltaY < 0 && clampedPage > 0) {
          onPageChange(clampedPage - 1);
        }
      }}
      onClick={(e) => {
        // Click left third -> previous page; click right two-thirds -> next page
        const rect = e.currentTarget.getBoundingClientRect();
        const relX = (e.clientX - rect.left) / Math.max(1, rect.width);
        if (relX < 0.33) {
          if (clampedPage > 0) onPageChange(clampedPage - 1);
        } else if (clampedPage + 1 < pages.length) {
          onPageChange(clampedPage + 1);
        }
      }}
      className="fixed inset-0 z-50 flex select-none items-center justify-center bg-neutral-950"
    >
      <div className="flex min-h-0 min-w-0 items-center justify-center">
        <PdfPageSurface
          key={clampedPage}
          docId={docId}
          metric={metric}
          zoom={fitZoom}
          rotation={rotation}
          handMode={false}
          disableTextSelection={true}
          paperTone={paperTone}
          theme={theme}
          lossless={lossless}
          contentBox={null}
          viewportCrop={null}
          nextReqId={nextReqId}
          highlights={[]}
          pageLabel={t('pdf_viewer.page_number', { page: clampedPage + 1 })}
          onInternalLinkClick={(destPage) => onPageChange(destPage)}
          onExternalLinkClick={onExternalLinkClick}
        />
      </div>

      {/* Subtle Auto-Hiding Bottom Presentation HUD */}
      <div
        onClick={(e) => e.stopPropagation()}
        className={`fixed bottom-5 start-1/2 flex -translate-x-1/2 items-center gap-2 rounded-full border border-white/15 bg-neutral-900/90 px-3.5 py-1.5 text-xs text-neutral-100 shadow-lg backdrop-blur transition-opacity duration-200 ${
          hudVisible ? 'opacity-100' : 'pointer-events-none opacity-0'
        }`}
      >
        <button
          type="button"
          data-testid="pdf-presentation-prev"
          disabled={clampedPage <= 0}
          onClick={() => onPageChange(Math.max(0, clampedPage - 1))}
          className="rounded px-2 py-0.5 hover:bg-white/10 disabled:opacity-35"
          aria-label={t('pdf_viewer.prev_page')}
        >
          <span className="ov-dir-glyph" aria-hidden="true">‹</span>
        </button>
        <span
          data-testid="pdf-presentation-page"
          className="ov-num min-w-[4.5rem] text-center font-mono text-[11px]"
        >
          {pageStr} / {totalStr}
        </span>
        <button
          type="button"
          data-testid="pdf-presentation-next"
          disabled={clampedPage + 1 >= pages.length}
          onClick={() => onPageChange(Math.min(pages.length - 1, clampedPage + 1))}
          className="rounded px-2 py-0.5 hover:bg-white/10 disabled:opacity-35"
          aria-label={t('pdf_viewer.next_page')}
        >
          <span className="ov-dir-glyph" aria-hidden="true">›</span>
        </button>
        <span className="h-3.5 w-px bg-white/20" />
        <button
          type="button"
          data-testid="pdf-presentation-exit"
          onClick={onExit}
          className="rounded px-2 py-0.5 text-[11px] hover:bg-white/15"
        >
          {t('pdf_viewer.presentation_exit')}
        </button>
      </div>
    </div>
  );
}
