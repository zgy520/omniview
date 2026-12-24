import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { ThemeId } from '../../store/appStore';
import type { PdfPaperToneMode } from '../../types/pdf';
import type { PdfContentBox, PdfPageMetric } from '../../types/engine';
import { IconWinClose } from '../Icons';
import { PdfPageSurface } from './PdfPageSurface';
import type { ComponentProps } from 'react';
import {
  clampAuxiliaryPdfZoom,
  computeNormalizedViewportCrop,
  useDevicePixelRatio,
  getRotatedPageCssSize,
  getRotatedPagePts,
  PDF_CSS_PT_SCALE,
  shouldUseCropRendering,
  transformRectForRotation,
  type PdfRotation,
  type ViewportBox,
} from './pdfGeometry';

export interface PdfSplitPaneProps {
  docId: number;
  pages: PdfPageMetric[];
  pageIndex: number;
  onPageChange: (nextPage: number) => void;
  mainCurrentPage: number;
  onSyncFromMain: () => void;
  onJumpMainToSplit: () => void;
  onClose: () => void;
  onActivate: () => void;
  onSelectionContextMenu: ComponentProps<typeof PdfPageSurface>['onSelectionContextMenu'];
  rotation: PdfRotation;
  paperTone: PdfPaperToneMode;
  theme: ThemeId;
  lossless?: boolean;
  contentBox: PdfContentBox | null;
  nextReqId: () => number;
  onExternalLinkClick: (uri: string) => void;
}

export function PdfSplitPane({
  docId,
  pages,
  pageIndex,
  onPageChange,
  mainCurrentPage,
  onSyncFromMain,
  onJumpMainToSplit,
  onClose,
  onActivate, onSelectionContextMenu,
  rotation,
  paperTone,
  theme,
  lossless = false,
  contentBox,
  nextReqId,
  onExternalLinkClick,
}: PdfSplitPaneProps) {
  const { t, i18n } = useTranslation('common');
  const stageRef = useRef<HTMLDivElement | null>(null);
  const [zoom, setZoom] = useState<number>(1.0);
  const dpr = useDevicePixelRatio();
  const [fitWidth, setFitWidth] = useState<boolean>(true);
  const [viewportBox, setViewportBox] = useState<ViewportBox>({
    scrollLeft: 0,
    scrollTop: 0,
    width: 480,
    height: 600,
  });

  const clampedPage = Math.max(0, Math.min(pageIndex, Math.max(0, pages.length - 1)));
  const metric = pages[clampedPage];

  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const measure = () => {
      setViewportBox((prev) => ({
        scrollLeft: el.scrollLeft,
        scrollTop: el.scrollTop,
        width: el.clientWidth > 0 ? el.clientWidth : prev.width,
        height: el.clientHeight > 0 ? el.clientHeight : prev.height,
      }));
    };
    measure();
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(measure);
      ro.observe(el);
      return () => ro.disconnect();
    }
    return undefined;
  }, []);

  const computedZoom = useMemo(() => {
    if (!fitWidth || !metric) return zoom;
    const availW = Math.max(200, viewportBox.width - 36);
    const { widthPt } = getRotatedPagePts(metric, rotation);
    const rotTrim = contentBox ? transformRectForRotation(contentBox, rotation) : null;
    const effWpt = widthPt * (rotTrim ? rotTrim.w : 1);
    return clampAuxiliaryPdfZoom(availW / Math.max(1, effWpt * PDF_CSS_PT_SCALE));
  }, [fitWidth, metric, zoom, viewportBox.width, rotation, contentBox]);

  const computedZoomRef = useRef(computedZoom);
  computedZoomRef.current = computedZoom;

  // Support Ctrl/Cmd + Wheel smooth zoom inside Split Pane
  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      const factor = Math.min(1.35, Math.max(0.74, Math.exp(-e.deltaY * 0.0018)));
      setFitWidth(false);
      setZoom(clampAuxiliaryPdfZoom(computedZoomRef.current * factor));
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, []);

  if (!metric) return null;

  const { widthPx: fullW, heightPx: fullH } = getRotatedPageCssSize(metric, computedZoom, rotation);
  const rotatedTrim = contentBox ? transformRectForRotation(contentBox, rotation) : null;
  const outerW = rotatedTrim ? Math.max(120, Math.round(fullW * rotatedTrim.w)) : fullW;
  const splitPad = 16;
  const pageOuterLeft = splitPad + Math.max(0, (viewportBox.width - splitPad * 2 - outerW) / 2);
  const pageFullLeft = pageOuterLeft - (rotatedTrim ? Math.round(rotatedTrim.x * fullW) : 0);
  const pageFullTop = splitPad - (rotatedTrim ? Math.round(rotatedTrim.y * fullH) : 0);
  const splitCrop = shouldUseCropRendering(metric, computedZoom, rotation, dpr)
    ? computeNormalizedViewportCrop(
        { left: pageFullLeft, top: pageFullTop, width: fullW, height: fullH },
        viewportBox,
      )
    : null;

  const pageNumFormatted = new Intl.NumberFormat(i18n.language).format(clampedPage + 1);
  const totalFormatted = new Intl.NumberFormat(i18n.language).format(pages.length);

  return (
    <section
      data-testid="pdf-split-pane"
      data-pdf-reading-surface="split"
      onPointerDownCapture={onActivate}
      onClickCapture={onActivate}
      onFocusCapture={onActivate}
      onWheelCapture={onActivate}
      onContextMenuCapture={onActivate}
      aria-label={t('pdf_viewer.split_pane_label')}
      className="flex min-h-0 min-w-0 flex-1 flex-col border-s border-[var(--ov-border-subtle)] bg-[var(--ov-surface)]"
    >
      {/* Compact Split Pane Header */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-1.5 border-b border-[var(--ov-border-subtle)] bg-[var(--ov-chrome)] px-2.5 py-1 text-xs">
        <div className="flex items-center gap-1">
          <span className="font-medium text-[var(--ov-fg)]">
            {t('pdf_viewer.split_pane_title')}
          </span>
          <button
            type="button"
            data-testid="pdf-split-prev"
            disabled={clampedPage <= 0}
            onClick={() => onPageChange(Math.max(0, clampedPage - 1))}
            className="rounded px-1.5 py-0.5 text-[var(--ov-muted)] hover:bg-[var(--ov-surface-hover)] hover:text-[var(--ov-fg)] disabled:opacity-40"
            aria-label={t('pdf_viewer.prev_page')}
          >
            ‹
          </button>
          <span
            data-testid="pdf-split-page-indicator"
            className="ov-num font-mono text-[11px] text-[var(--ov-fg)]"
          >
            {pageNumFormatted} / {totalFormatted}
          </span>
          <button
            type="button"
            data-testid="pdf-split-next"
            disabled={clampedPage + 1 >= pages.length}
            onClick={() => onPageChange(Math.min(pages.length - 1, clampedPage + 1))}
            className="rounded px-1.5 py-0.5 text-[var(--ov-muted)] hover:bg-[var(--ov-surface-hover)] hover:text-[var(--ov-fg)] disabled:opacity-40"
            aria-label={t('pdf_viewer.next_page')}
          >
            ›
          </button>
        </div>

        <div className="flex items-center gap-1">
          <button
            type="button"
            data-testid="pdf-split-sync-main"
            disabled={clampedPage === mainCurrentPage}
            onClick={onSyncFromMain}
            title={t('pdf_viewer.split_sync_from_main')}
            className="rounded px-1.5 py-0.5 text-[11px] text-[var(--ov-muted)] hover:bg-[var(--ov-surface-hover)] hover:text-[var(--ov-fg)] disabled:opacity-40"
          >
            {t('pdf_viewer.split_sync_btn')}
          </button>
          <button
            type="button"
            data-testid="pdf-split-send-main"
            disabled={clampedPage === mainCurrentPage}
            onClick={onJumpMainToSplit}
            title={t('pdf_viewer.split_jump_main')}
            className="rounded px-1.5 py-0.5 text-[11px] text-[var(--ov-muted)] hover:bg-[var(--ov-surface-hover)] hover:text-[var(--ov-fg)] disabled:opacity-40"
          >
            {t('pdf_viewer.split_swap_btn')}
          </button>
          <button
            type="button"
            data-testid="pdf-split-zoom-out"
            onClick={() => {
              setFitWidth(false);
              setZoom(clampAuxiliaryPdfZoom(computedZoom - 0.15));
            }}
            aria-label={t('pdf_viewer.zoom_out')}
            className="rounded px-1.5 py-0.5 text-[var(--ov-muted)] hover:bg-[var(--ov-surface-hover)] hover:text-[var(--ov-fg)]"
          >
            −
          </button>
          <button
            type="button"
            data-testid="pdf-split-fit"
            onClick={() => setFitWidth((v) => !v)}
            className={`ov-num rounded px-1.5 py-0.5 font-mono text-[11px] ${
              fitWidth
                ? 'bg-[var(--ov-surface-hover)] text-[var(--ov-fg)]'
                : 'text-[var(--ov-muted)] hover:bg-[var(--ov-surface-hover)]'
            }`}
            title={t('pdf_viewer.fit_width')}
          >
            {Math.round(computedZoom * 100)}%
          </button>
          <button
            type="button"
            data-testid="pdf-split-zoom-in"
            onClick={() => {
              setFitWidth(false);
              setZoom(clampAuxiliaryPdfZoom(computedZoom + 0.15));
            }}
            aria-label={t('pdf_viewer.zoom_in')}
            className="rounded px-1.5 py-0.5 text-[var(--ov-muted)] hover:bg-[var(--ov-surface-hover)] hover:text-[var(--ov-fg)]"
          >
            +
          </button>
          <button
            type="button"
            data-testid="pdf-split-close"
            onClick={onClose}
            aria-label={t('pdf_viewer.split_close')}
            title={t('pdf_viewer.split_close')}
            className="ms-1 rounded p-1 text-[var(--ov-muted)] hover:bg-[var(--ov-surface-hover)] hover:text-[var(--ov-fg)]"
          >
            <IconWinClose size={11} />
          </button>
        </div>
      </div>

      {/* Independent Scrollable Stage (w-max min-w-full prevents Flexbox left-edge clipping when zoomed) */}
      <div
        ref={stageRef}
        onScroll={(e) => {
          const el = e.currentTarget;
          setViewportBox((prev) => ({
            ...prev,
            scrollLeft: el.scrollLeft,
            scrollTop: el.scrollTop,
          }));
        }}
        className="relative min-h-0 flex-1 overflow-auto p-4 pb-8"
      >
        <div className="flex min-h-full w-max min-w-full items-start justify-center">
          <PdfPageSurface
            key={clampedPage}
            docId={docId}
            metric={metric}
            zoom={computedZoom}
            rotation={rotation}
            handMode={false}
            paperTone={paperTone}
            theme={theme}
            lossless={lossless}
            contentBox={contentBox}
            viewportCrop={splitCrop}
            nextReqId={nextReqId}
            highlights={[]}
            pageLabel={t('pdf_viewer.page_number', { page: clampedPage + 1 })}
            onInternalLinkClick={(destPage) => onPageChange(destPage)}
            onExternalLinkClick={onExternalLinkClick}
            onSelectionContextMenu={onSelectionContextMenu}
          />
        </div>
      </div>
    </section>
  );
}
