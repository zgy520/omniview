import {
  useMemo,
  type CSSProperties,
  type MouseEvent,
  type PointerEvent,
  type RefObject,
  type SyntheticEvent,
  type WheelEvent,
} from 'react';
import { useTranslation } from 'react-i18next';
import { rewriteEpubResourceUrls } from '../../services/engineClient';
import type { EpubChapterContent } from '../../types/engine';
import { EpubFrame } from './EpubFrame';
import {
  COLUMN_GAP,
  computeFontStack,
  computeMeasureMaxWidth,
  computePaginatedColumnHeight,
  epubReaderTextAttrs,
} from './epubPagination';
import { wrapEpubChapterHtml } from './epubRoot';
import type { EpubLoadChapter, EpubLoadError } from './useEpubChapterLoader';
import type { EpubContentHandlers } from './useEpubContentInteractions';
import type { EpubViewState } from './useEpubViewState';

interface EpubChapterStageProps {
  docId: number;
  view: EpubViewState;
  stageRef: RefObject<HTMLDivElement | null>;
  contentRef: RefObject<HTMLElement | null>;
  chapter: EpubChapterContent | null;
  bookLanguage: string | undefined;
  loadError: EpubLoadError | null;
  processedHtml: string;
  /** Publisher stylesheet of `chapter` (empty in clean mode). */
  processedCss: string;
  fxlPartnerChapter: EpubChapterContent | null;
  fxlVisualOrder?: 'ltr' | 'rtl';
  isFixedLayout: boolean;
  isPaginated: boolean;
  hidePaginatedScrollbar: boolean;
  stageSize: { w: number; h: number };
  trackWidth: number | null;
  contentHandlers: EpubContentHandlers;
  onStageClick: (e: MouseEvent<HTMLDivElement>) => void;
  onStagePointerDown?: (e: PointerEvent<HTMLDivElement>) => void;
  onStagePointerMove?: (e: PointerEvent<HTMLDivElement>) => void;
  onStagePointerUp?: (e: PointerEvent<HTMLDivElement>) => void;
  onStagePointerCancel?: (e: PointerEvent<HTMLDivElement>) => void;
  onStageScroll: () => void;
  onStageWheel: (e: WheelEvent<HTMLDivElement>) => void;
  onStageLoad: (e: SyntheticEvent<HTMLDivElement>) => void;
  /** A book frame of the stage finished preparing its document (content can now render). */
  onFrameReady: () => void;
  loadChapter: EpubLoadChapter;
}

type ArticleStyle = CSSProperties & Record<string, string | number | undefined>;

/**
 * The reading stage: the scroll container and the chapter article for each layout (fixed
 * layout with optional spread, horizontal or vertical pages, continuous scroll).
 *
 * Book content lives in sandboxed frames (ADR-006). Reflowable chapters render, together with the
 * stage element that scrolls them, into one frame that fills the reading area and stays mounted
 * across chapters and layouts. Fixed-layout pages each get a frame of their own inside a stage of
 * the app document.
 */
export function EpubChapterStage({
  docId,
  view,
  stageRef,
  contentRef,
  chapter,
  bookLanguage,
  loadError,
  processedHtml,
  processedCss,
  fxlPartnerChapter,
  fxlVisualOrder = 'ltr',
  isFixedLayout,
  isPaginated,
  hidePaginatedScrollbar,
  stageSize,
  trackWidth,
  contentHandlers,
  onStageClick,
  onStagePointerDown,
  onStagePointerMove,
  onStagePointerUp,
  onStagePointerCancel,
  onStageScroll,
  onStageWheel,
  onStageLoad,
  onFrameReady,
  loadChapter,
}: EpubChapterStageProps) {
  const { t } = useTranslation('common');
  const {
    layout,
    writingMode,
    verticalDirection,
    verticalStepMode,
    fontSize,
    lineHeight,
    padPx,
    fontFamily,
    styleMode,
    textAlign,
    hyphens,
    measureWidth,
    paragraphSpacing,
    fontWeight,
    letterSpacing,
    wordSpacing,
    paragraphIndent,
    footnoteDisplay,
    showRuby,
    textDirection,
    fxlZoom,
    fxlSpreadEnabled,
  } = view;
  const lang = bookLanguage || undefined;
  const paginatedColumnHeight = computePaginatedColumnHeight(stageSize.h, fontSize, lineHeight);
  const fontStack = computeFontStack(fontFamily);
  const publisherClass = styleMode === 'publisher' ? 'ov-epub-publisher' : '';
  const frameTitle = chapter?.title || t('epub_viewer.book_frame');
  // Reader settings consumed by the `ov-epub-reader` layer (epubReader.css) on reflowable articles.
  const readerTextAttrs = epubReaderTextAttrs({
    fontStack,
    footnoteDisplay,
    textAlign,
    hyphens,
    measureWidth,
    paragraphSpacing,
    fontWeight,
    showRuby,
    letterSpacing,
    wordSpacing,
    paragraphIndent,
  });
  const readerTextStyle: ArticleStyle = {
    fontSize: `${fontSize}px`,
    lineHeight: `${lineHeight}`,
    fontFamily: fontStack,
    '--ov-epub-fs': `${fontSize}px`,
    '--ov-epub-lh': `${lineHeight}`,
    '--ov-epub-ls': `${letterSpacing}em`,
    '--ov-epub-ws': `${wordSpacing}em`,
    ...(fontStack ? { '--ov-epub-font': fontStack } : {}),
  };
  // Right-to-left text in horizontal layouts; page order stays left-to-right for now.
  const contentDir = writingMode === 'horizontal' && textDirection === 'rtl' ? 'rtl' : undefined;
  const verticalClass =
    writingMode === 'vertical'
      ? verticalDirection === 'lr'
        ? 'ov-epub-vertical ov-epub-vertical-lr'
        : 'ov-epub-vertical'
      : '';
  const isLargeChapterScroll = !isPaginated && (chapter?.html.length ?? 0) >= 350_000;
  const { onClick, onMouseOver, onMouseOut, onContextMenu, onKeyDown } = contentHandlers;
  // The chapter-end buttons follow the app's reading direction, not the book's.
  const uiDir = typeof document !== 'undefined' ? document.documentElement.dir || undefined : undefined;

  const partnerHtml = useMemo(() => {
    if (!fxlSpreadEnabled || !fxlPartnerChapter) return null;
    return wrapEpubChapterHtml(
      rewriteEpubResourceUrls(fxlPartnerChapter.html, docId),
      fxlPartnerChapter.root,
    );
  }, [fxlSpreadEnabled, fxlPartnerChapter, docId]);

  const partnerCss = useMemo(() => {
    if (!partnerHtml || !fxlPartnerChapter?.css || styleMode !== 'publisher') return '';
    return rewriteEpubResourceUrls(fxlPartnerChapter.css, docId);
  }, [partnerHtml, fxlPartnerChapter, styleMode, docId]);

  function renderFixedLayout(current: EpubChapterContent) {
    if (!current.fixed_viewport) {
      return (
        <EpubFrame
          docId={docId}
          variant="flow"
          title={frameTitle}
          className="block h-full w-full"
          publisherCss={processedCss}
          publisherCssTestId="epub-publisher-style"
          onDocument={onFrameReady}
        >
          <article
            ref={contentRef}
            data-testid="epub-chapter-article"
            data-ov-print-root=""
            lang={lang}
            onClick={onClick}
            onContextMenu={onContextMenu}
            onKeyDown={onKeyDown}
            className={`ov-epub-content ov-epub-fixed-layout ov-epub-fxl-flow ${publisherClass}`}
            style={{ '--ov-page-h': `${Math.max(240, stageSize.h)}px` } as ArticleStyle}
            dangerouslySetInnerHTML={{ __html: processedHtml }}
          />
        </EpubFrame>
      );
    }
    const [vpW, vpH] = current.fixed_viewport;
    const hasPair = Boolean(partnerHtml && fxlPartnerChapter);
    const pairVpW = fxlPartnerChapter?.fixed_viewport?.[0] ?? vpW;
    const pairVpH = fxlPartnerChapter?.fixed_viewport?.[1] ?? vpH;
    const totalLogicalW = hasPair ? vpW + pairVpW + 8 : vpW;
    const totalLogicalH = hasPair ? Math.max(vpH, pairVpH) : vpH;
    const fitScale = Math.min(
      Math.max(0.2, (stageSize.w - 32) / Math.max(1, totalLogicalW)),
      Math.max(0.2, (stageSize.h - 32) / Math.max(1, totalLogicalH)),
      2.5,
    );
    const scale = fxlZoom === 'fit' ? fitScale : fxlZoom;
    return (
      <div
        data-testid={hasPair ? 'epub-fxl-spread' : undefined}
        data-spread-dir={hasPair ? fxlVisualOrder : undefined}
        className={`flex min-h-full min-w-full items-center-safe justify-center-safe gap-2 p-4 ${
          hasPair && fxlVisualOrder === 'rtl' ? 'flex-row-reverse' : ''
        }`}
      >
        <div
          data-testid="epub-fxl-canvas"
          className="relative shrink-0 overflow-hidden rounded border border-[var(--ov-border-subtle)] bg-[var(--ov-bg)] shadow-sm"
          style={{
            width: `${Math.round(vpW * scale)}px`,
            height: `${Math.round(vpH * scale)}px`,
          }}
        >
          <EpubFrame
            docId={docId}
            variant="page"
            title={frameTitle}
            className="block h-full w-full"
            publisherCss={processedCss}
            publisherCssTestId="epub-publisher-style"
            onDocument={onFrameReady}
          >
            <article
              ref={contentRef}
              data-testid="epub-chapter-article"
              data-ov-print-root=""
              lang={lang}
              onClick={onClick}
              onContextMenu={onContextMenu}
              onKeyDown={onKeyDown}
              className={`ov-epub-content ov-epub-fixed-layout ${publisherClass}`}
              style={{
                width: `${vpW}px`,
                height: `${vpH}px`,
                transform: `scale(${scale})`,
                transformOrigin: 'top left',
              }}
              dangerouslySetInnerHTML={{ __html: processedHtml }}
            />
          </EpubFrame>
        </div>
        {hasPair && partnerHtml && fxlPartnerChapter && (
          <div
            data-testid="epub-fxl-canvas-partner"
            className="relative shrink-0 overflow-hidden rounded border border-[var(--ov-border-subtle)] bg-[var(--ov-bg)] shadow-sm"
            style={{
              width: `${Math.round(pairVpW * scale)}px`,
              height: `${Math.round(pairVpH * scale)}px`,
            }}
          >
            <EpubFrame
              docId={docId}
              variant="page"
              title={fxlPartnerChapter.title || t('epub_viewer.book_frame')}
              className="block h-full w-full"
              publisherCss={partnerCss}
              onDocument={onFrameReady}
            >
              <article
                lang={lang}
                onClick={onClick}
                className={`ov-epub-content ov-epub-fixed-layout ${publisherClass}`}
                style={{
                  width: `${pairVpW}px`,
                  height: `${pairVpH}px`,
                  transform: `scale(${scale})`,
                  transformOrigin: 'top left',
                }}
                dangerouslySetInnerHTML={{ __html: partnerHtml }}
              />
            </EpubFrame>
          </div>
        )}
      </div>
    );
  }

  function renderHorizontalPages() {
    return (
      <div
        data-testid="epub-paginated-track"
        style={{
          minWidth: trackWidth ? `${trackWidth}px` : undefined,
          height: `${Math.max(240, stageSize.h)}px`,
        }}
      >
        <article
          ref={contentRef}
          data-testid="epub-chapter-article"
          data-ov-print-root=""
          lang={lang}
          data-ov-dir={contentDir}
          {...readerTextAttrs}
          onClick={onClick}
          onMouseOver={onMouseOver}
          onMouseOut={onMouseOut}
          onContextMenu={onContextMenu}
          onKeyDown={onKeyDown}
          className={`ov-epub-content ov-epub-paginated ${
            layout === 'single' ? 'ov-epub-paginated-single' : ''
          } ${publisherClass}`}
          style={
            {
              ...readerTextStyle,
              padding: 0,
              width: `${Math.max(280, stageSize.w)}px`,
              height: `${paginatedColumnHeight}px`,
              maxHeight: `${paginatedColumnHeight}px`,
              boxSizing: 'border-box',
              columnCount: layout === 'spread' ? 2 : 1,
              columnGap: `${COLUMN_GAP}px`,
              columnFill: 'auto',
              '--ov-page-h': `${paginatedColumnHeight}px`,
            } as ArticleStyle
          }
          dangerouslySetInnerHTML={{ __html: processedHtml }}
        />
      </div>
    );
  }

  function renderVerticalPages() {
    return (
      <div
        data-testid="epub-paginated-track"
        style={{
          minWidth: verticalStepMode === 'page' && trackWidth ? `${trackWidth}px` : undefined,
          height: `${Math.max(240, stageSize.h)}px`,
        }}
      >
        <article
          ref={contentRef}
          data-testid="epub-chapter-article"
          data-ov-print-root=""
          lang={lang}
          {...readerTextAttrs}
          onClick={onClick}
          onMouseOver={onMouseOver}
          onMouseOut={onMouseOut}
          onContextMenu={onContextMenu}
          onKeyDown={onKeyDown}
          className={`ov-epub-content ${verticalClass} ov-epub-paginated ${publisherClass}`}
          style={
            {
              ...readerTextStyle,
              padding: 0,
              width: 'fit-content',
              height: `${Math.max(240, stageSize.h)}px`,
              maxHeight: `${Math.max(240, stageSize.h)}px`,
              boxSizing: 'border-box',
              '--ov-page-h': `${Math.max(240, stageSize.h)}px`,
            } as ArticleStyle
          }
          dangerouslySetInnerHTML={{ __html: processedHtml }}
        />
      </div>
    );
  }

  function renderScroll(current: EpubChapterContent) {
    const horizontalScroll = !isPaginated && writingMode === 'horizontal';
    return (
      <>
        <article
          ref={contentRef}
          data-testid="epub-chapter-article"
          data-ov-print-root=""
          lang={lang}
          data-ov-dir={contentDir}
          {...readerTextAttrs}
          onClick={onClick}
          onMouseOver={onMouseOver}
          onMouseOut={onMouseOut}
          onContextMenu={onContextMenu}
          onKeyDown={onKeyDown}
          className={`ov-epub-content ${publisherClass} ${verticalClass} ${
            isPaginated ? 'ov-epub-paginated' : ''
          } ${isLargeChapterScroll ? 'ov-epub-large-scroll' : ''} ${
            horizontalScroll ? 'ov-epub-scroll-article' : ''
          }`}
          style={
            {
              ...readerTextStyle,
              ...(horizontalScroll
                ? {
                    maxWidth: computeMeasureMaxWidth(measureWidth) ?? 'none',
                    paddingBlock: `${padPx}px`,
                    paddingInline: `${padPx}px`,
                  }
                : isPaginated
                  ? { padding: 0 }
                  : { padding: `${padPx}px` }),
              ...(writingMode === 'vertical'
                ? {
                    width: 'fit-content',
                    height: `${Math.max(240, stageSize.h)}px`,
                    maxHeight: `${Math.max(240, stageSize.h)}px`,
                    boxSizing: 'border-box',
                    '--ov-page-h': `${Math.max(240, stageSize.h)}px`,
                  }
                : undefined),
            } as ArticleStyle
          }
          dangerouslySetInnerHTML={{ __html: processedHtml }}
        />
        {horizontalScroll && (
          <div
            data-testid="epub-scroll-chapter-nav"
            dir={uiDir}
            className="ov-epub-chapter-nav"
            style={{ maxWidth: computeMeasureMaxWidth(measureWidth) ?? 'none' }}
          >
            <button
              type="button"
              data-testid="epub-scroll-prev-chapter"
              disabled={current.prev_index === null}
              onClick={() =>
                current.prev_index !== null && void loadChapter(current.prev_index, 0, null, 'start')
              }
              className="ov-epub-nav-btn"
            >
              <span className="ov-dir-glyph" aria-hidden="true">←</span> {t('epub_viewer.prev_chapter')}
            </button>
            <button
              type="button"
              data-testid="epub-scroll-next-chapter"
              disabled={current.next_index === null}
              onClick={() =>
                current.next_index !== null && void loadChapter(current.next_index, 0, null, 'start')
              }
              className="ov-epub-nav-btn"
            >
              {t('epub_viewer.next_chapter')} <span className="ov-dir-glyph" aria-hidden="true">→</span>
            </button>
          </div>
        )}
      </>
    );
  }

  function renderEmpty() {
    if (loadError) {
      return (
        <div className="flex min-h-full w-full p-6 text-center text-sm">
          <div
            data-testid="epub-load-error"
            role="alert"
            className="m-auto flex max-w-md flex-col items-center gap-3"
          >
            <p className="break-words text-[var(--ov-danger)]">{loadError.message}</p>
            <button
              type="button"
              data-testid="epub-load-retry"
              onClick={loadError.retry}
              className="rounded border border-[var(--ov-border)] bg-[var(--ov-surface)] px-3 py-1.5 text-xs font-medium text-[var(--ov-fg)] hover:border-[var(--ov-fg)]"
            >
              {t('app_shell.reload_file')}
            </button>
          </div>
        </div>
      );
    }
    return (
      <div className="flex h-full w-full items-center justify-center text-sm text-[var(--ov-muted)]">
        {t('epub_viewer.loading')}
      </div>
    );
  }

  const stageOverflowClass =
    isPaginated || writingMode === 'vertical'
      ? 'overflow-x-auto overflow-y-hidden'
      : 'overflow-y-auto overflow-x-hidden';
  const stageModifiers = `${hidePaginatedScrollbar ? ' ov-scrollbar-none' : ''}${
    chapter && writingMode === 'vertical' && !isFixedLayout ? ` ${verticalClass}` : ''
  }`;

  return (
    <div
      className="flex min-h-0 min-w-0 flex-1 overflow-hidden"
      style={
        isPaginated
          ? {
              paddingBlock: `${Math.min(padPx, 28)}px`,
              paddingInline: `${padPx}px`,
            }
          : undefined
      }
    >
      {isFixedLayout ? (
        <div
          ref={stageRef}
          data-testid="epub-reading-stage"
          onClick={onStageClick}
          onPointerDown={onStagePointerDown}
          onPointerMove={onStagePointerMove}
          onPointerUp={onStagePointerUp}
          onPointerCancel={onStagePointerCancel}
          onScroll={onStageScroll}
          onWheel={onStageWheel}
          onLoadCapture={onStageLoad}
          className={`min-h-0 min-w-0 flex-1 ${stageOverflowClass}${stageModifiers}`}
        >
          {chapter ? renderFixedLayout(chapter) : renderEmpty()}
        </div>
      ) : (
        <>
          {!chapter && renderEmpty()}
          <EpubFrame
            key={docId}
            docId={docId}
            variant="stage"
            title={frameTitle}
            hidden={!chapter}
            testId="epub-stage-frame"
            className="block min-h-0 min-w-0 flex-1"
            publisherCss={processedCss}
            publisherCssTestId="epub-publisher-style"
            onDocument={onFrameReady}
          >
            <div
              ref={stageRef}
              data-testid="epub-reading-stage"
              onClick={onStageClick}
              onPointerDown={onStagePointerDown}
              onPointerMove={onStagePointerMove}
              onPointerUp={onStagePointerUp}
              onPointerCancel={onStagePointerCancel}
              onScroll={onStageScroll}
              onWheel={onStageWheel}
              onLoadCapture={onStageLoad}
              className={`ov-epub-stage ${stageOverflowClass}${stageModifiers}`}
            >
              {chapter &&
                (isPaginated && writingMode === 'horizontal'
                  ? renderHorizontalPages()
                  : isPaginated && writingMode === 'vertical'
                    ? renderVerticalPages()
                    : renderScroll(chapter))}
            </div>
          </EpubFrame>
        </>
      )}
    </div>
  );
}
