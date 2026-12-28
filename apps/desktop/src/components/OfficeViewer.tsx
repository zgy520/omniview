import { appendDocRefToCanvas, excerptSource } from '../services/notesBridge';
import { contributeViewerCommands } from '../utils/commandRegistry';
import {
  consumePendingViewerJump, sheetPosition, subscribeViewerJump, type ViewerJump,
} from '../utils/viewerJumpBus';
import { useCallback, useEffect, useRef, useState } from 'react';
import { isPreviewDocId } from '../viewers/ViewerHostModeContext';
import { useTranslation } from 'react-i18next';
import { engineClient } from '../services/engineClient';
import { getViewerState, useAppStore } from '../store/appStore';
import type {
  AnchorCoordinate,
  ContentWidthMode,
  DocOpenResponse,
  OfficeDocumentInfo,
  OfficeTabViewState,
  PptxSlideContent,
} from '../types/engine';
import { normalizeAppError } from '../utils/appError';
import { isPropertiesShortcut, registerDocumentKeyHandler } from '../utils/shortcut';
import { registerViewerFlusher } from '../utils/viewerFlush';
import { useReadingProgress } from '../utils/readingProgress';
import { DocumentPropertiesModal, type DocumentPropertyRow } from './DocumentPropertiesModal';
import { DocxReaderView } from './office/DocxReaderView';
import { LegacyUnsupportedCard } from './office/LegacyUnsupportedCard';
import { parsePersistedOfficeState, type OfficeExcerpt, type OfficeExcerptRef } from './office/officeHelpers';
import { PptxStageView } from './office/PptxStageView';
import { SpreadsheetCanvasView, type SheetJump } from './office/SpreadsheetCanvasView';

interface OfficeViewerProps {
  tab: DocOpenResponse;
}

type OfficePosition = Pick<OfficeTabViewState, 'sheetIndex' | 'selectedRow' | 'selectedCol' | 'paragraphIndex' | 'slideIndex'>;

/** The position both reading progress and excerpt cards record. */
function officeAnchor(info: OfficeDocumentInfo, at: OfficePosition): AnchorCoordinate | null {
  switch (info.kind) {
    case 'spreadsheet':
      return {
        kind: 'spreadsheet_cell',
        sheet: info.sheets[at.sheetIndex]?.name ?? 'Sheet1',
        row: at.selectedRow,
        col: at.selectedCol,
      };
    case 'docx':
      return { kind: 'office_paragraph', section_id: 'docx', paragraph_index: at.paragraphIndex };
    case 'pptx':
      return { kind: 'office_paragraph', section_id: 'slide', paragraph_index: at.slideIndex };
    default:
      return null;
  }
}

const MAX_PPTX_SLIDE_CACHE = 12;
const MAX_EXCERPT_CHARS = 2000;
const PPTX_PREFETCH_DELAY_MS = 60;

export function OfficeViewer({ tab }: OfficeViewerProps) {
  const { t } = useTranslation('common');
  const saved =
    getViewerState<OfficeTabViewState>(tab.doc_id) ??
    parsePersistedOfficeState(tab.view_state);

  const initialAnchorSheetName =
    tab.last_anchor?.kind === 'spreadsheet_cell' ? tab.last_anchor.sheet : '';
  const initialAnchorRow = tab.last_anchor?.kind === 'spreadsheet_cell' ? tab.last_anchor.row : 0;
  const initialAnchorCol = tab.last_anchor?.kind === 'spreadsheet_cell' ? tab.last_anchor.col : 0;
  const initialAnchorPara =
    tab.last_anchor?.kind === 'office_paragraph' ? tab.last_anchor.paragraph_index : 0;

  const [info, setInfo] = useState<OfficeDocumentInfo | null>(null);
  const [infoError, setInfoError] = useState<boolean>(false);
  const [infoRetryNonce, setInfoRetryNonce] = useState<number>(0);
  const [slideError, setSlideError] = useState<boolean>(false);
  const [slideRetryNonce, setSlideRetryNonce] = useState<number>(0);
  const infoSeqRef = useRef<number>(0);
  const slideSeqRef = useRef<number>(0);
  const slideCacheRef = useRef<Map<number, PptxSlideContent>>(new Map());
  const slidePrefetchInFlightRef = useRef<Map<number, Promise<PptxSlideContent>>>(new Map());
  const activeDocIdRef = useRef<number>(tab.doc_id);
  activeDocIdRef.current = tab.doc_id;
  const [outlineOpen, setOutlineOpen] = useState<boolean>(saved?.outlineOpen ?? false);
  const [propertiesOpen, setPropertiesOpen] = useState<boolean>(false);
  const [paragraphIndex, setParagraphIndex] = useState<number>(
    saved?.paragraphIndex ?? initialAnchorPara,
  );
  const [docxScrollTop, setDocxScrollTop] = useState<number>(saved?.docxScrollTop ?? 0);
  const [slideIndex, setSlideIndex] = useState<number>(saved?.slideIndex ?? initialAnchorPara);
  const [activeSlide, setActiveSlide] = useState<PptxSlideContent | null>(null);
  const progress = useReadingProgress(tab.doc_id);
  const requestedSlide = useRef<{ index: number; action: number } | null>(null);
  const selectSlide = useCallback((index: number, action = progress.reserve()) => {
    if (index === slideIndex || progress.current() >= action || (requestedSlide.current?.action ?? 0) > action) return;
    requestedSlide.current = { index, action };
    setSlideIndex(index);
  }, [progress, slideIndex]);
  const [sheetIndex, setSheetIndex] = useState<number>(saved?.sheetIndex ?? 0);
  const [selectedRow, setSelectedRow] = useState<number>(saved?.selectedRow ?? initialAnchorRow);
  const [selectedCol, setSelectedCol] = useState<number>(saved?.selectedCol ?? initialAnchorCol);
  const [scrollRowStart, setScrollRowStart] = useState<number>(
    saved?.scrollRowStart ?? saved?.selectedRow ?? initialAnchorRow,
  );
  const [scrollColStart, setScrollColStart] = useState<number>(saved?.scrollColStart ?? 0);
  const [freezeHeader, setFreezeHeader] = useState<boolean>(saved?.freezeHeader ?? true);
  const [docxWidthMode, setDocxWidthMode] = useState<ContentWidthMode>(() => {
    if (saved?.docxWidthMode) return saved.docxWidthMode;
    return useAppStore.getState().defaultFitMode === 'fit_width' ? 'full' : 'standard';
  });
  const [docxZoom, setDocxZoom] = useState<number>(saved?.docxZoom ?? 1);
  const [officeZoom, setOfficeZoom] = useState(tab.zoom_scale);
  const [cellJump, setCellJump] = useState<SheetJump | null>(null);
  const [paragraphJump, setParagraphJump] = useState<{ paragraph: number; seq: number } | null>(null);
  const changeOfficeZoom = useCallback((zoom: number) => {
    progress.accept();
    setOfficeZoom(zoom);
  }, [progress]);

  const latestRef = useRef({
    sheetIndex,
    selectedRow,
    selectedCol,
    scrollRowStart,
    scrollColStart,
    freezeHeader,
    slideIndex,
    outlineOpen,
    paragraphIndex,
    docxScrollTop,
    docxWidthMode,
    docxZoom,
    officeZoom,
    info: null as OfficeDocumentInfo | null,
  });
  latestRef.current = {
    sheetIndex,
    selectedRow,
    selectedCol,
    scrollRowStart,
    scrollColStart,
    freezeHeader,
    slideIndex: activeSlide?.slide_index ?? latestRef.current.slideIndex,
    outlineOpen,
    paragraphIndex,
    docxScrollTop,
    docxWidthMode,
    docxZoom,
    officeZoom,
    info,
  };

  // Load metadata & resolve saved sheet index by anchor name if needed.
  // Request sequence guards against stale responses; failures surface an
  // error state with retry instead of infinite loading, and switching
  // documents clears the previous document's info/slide immediately.
  useEffect(() => {
    const seq = ++infoSeqRef.current;
    setInfo(null);
    setInfoError(false);
    setActiveSlide(null);
    setSlideError(false);
    void engineClient
      .officeGetInfo(tab.doc_id)
      .then((res) => {
        if (infoSeqRef.current !== seq) return;
        setInfo(res);
        if (res.kind === 'spreadsheet' && initialAnchorSheetName) {
          const matchedIdx = res.sheets.findIndex((s) => s.name === initialAnchorSheetName);
          // Sheet name is the原文坐标; saved index may point elsewhere after reorder.
          setSheetIndex(matchedIdx >= 0 ? matchedIdx : 0);
        }
        if (res.kind === 'pptx' && res.slide_count > 0) {
          setSlideIndex((prev) => Math.min(prev, res.slide_count - 1));
        }
      })
      .catch(() => {
        if (infoSeqRef.current === seq) setInfoError(true);
      });
    return () => {
      infoSeqRef.current += 1;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab.doc_id, infoRetryNonce]);

  const persistOfficeState = useCallback(async () => {
    const s = latestRef.current;
    if (!s.info) return;
    const docId = tab.doc_id;
    const store = useAppStore.getState();
    const viewSnapshot: OfficeTabViewState = {
      sheetIndex: s.sheetIndex,
      selectedRow: s.selectedRow,
      selectedCol: s.selectedCol,
      scrollRowStart: s.scrollRowStart,
      scrollColStart: s.scrollColStart,
      freezeHeader: s.freezeHeader,
      slideIndex: s.slideIndex,
      outlineOpen: s.outlineOpen,
      paragraphIndex: s.paragraphIndex,
      docxScrollTop: s.docxScrollTop,
      docxWidthMode: s.docxWidthMode,
      docxZoom: s.docxZoom,
    };
    store.setViewerState(docId, viewSnapshot as unknown as Record<string, unknown>);

    const anchor = officeAnchor(s.info, s);

    if (anchor) {
      store.updateTabAnchor(docId, anchor);
    }
    const zoom = s.info.kind === 'docx' ? s.docxZoom : s.officeZoom;
    const state = viewSnapshot as unknown as Record<string, unknown>;
    store.updateTabViewState(docId, state, zoom);
    await progress.save(progress.current(), { anchor, zoom, state });
  }, [tab.doc_id, progress]);

  // Register flusher & persist tab view state & anchor on unmount
  useEffect(() => {
    const unregister = registerViewerFlusher(tab.doc_id, persistOfficeState);
    return () => {
      unregister();
      void persistOfficeState().catch(() => {});
    };
  }, [tab.doc_id, persistOfficeState]);

  const excerptRef: OfficeExcerptRef = useRef(null);
  const sendExcerpt = useCallback(({ text, at }: OfficeExcerpt) => {
    const { info: shown, ...current } = latestRef.current;
    if (!shown) return;
    const pos = { ...current, ...at };
    const loc =
      shown.kind === 'pptx'
        ? t('office_viewer.excerpt_slide', { index: pos.slideIndex + 1 })
        : shown.kind === 'spreadsheet'
          ? t('office_viewer.excerpt_sheet_cell', {
              sheet: pos.sheetIndex + 1,
              row: pos.selectedRow + 1,
              col: pos.selectedCol + 1,
            })
          : t('office_viewer.excerpt_paragraph', { index: pos.paragraphIndex + 1 });
    void appendDocRefToCanvas({
      title: tab.metadata.title,
      ...excerptSource(tab),
      sourceUri: tab.uri,
      viewerKind: 'office',
      // An empty cell or a slide of pictures has no words. The card then says where it leads.
      excerpt: text.trim() ? text.slice(0, MAX_EXCERPT_CHARS) : `${tab.metadata.title} — ${loc}`,
      lineHint: 1 + (shown.kind === 'pptx' ? pos.slideIndex : shown.kind === 'docx' ? pos.paragraphIndex : pos.selectedRow),
      anchor: officeAnchor(shown, pos),
      defaults: {
        defaultNotebookTitle: t('notes.default_notebook'),
        defaultSectionTitle: t('notes.default_section'),
        defaultPageTitle: t('notes.default_page'),
      },
    }).catch(() => {});
  }, [t, tab]);

  // Register excerpt-to-canvas command so Office files participate in the Ctrl+K cross-pillar workflow.
  useEffect(() => {
    if (!info || info.kind === 'legacy_unsupported') return;
    return contributeViewerCommands(tab.doc_id, () => [
      {
        id: 'office.excerpt_to_canvas',
        label: t('notes.excerpt_to_canvas'),
        group: t('notes.palette_group'),
        run: () => void (async () => {
          const quoted = await Promise.resolve(excerptRef.current?.()).catch(() => null);
          sendExcerpt(quoted ?? { text: '' });
        })(),
      },
    ]);
  }, [info, sendExcerpt, t, tab.doc_id]);

  // Excerpt cards. The table and document views own their scroll position, so they are handed
  // the target, with a counter that makes following the same card twice work.
  const showAnchorRef = useRef((_anchor: AnchorCoordinate) => {});
  showAnchorRef.current = (anchor) => {
    if (info?.kind === 'spreadsheet') {
      const cell = sheetPosition(anchor, info.sheets);
      if (cell) setCellJump((prev) => ({ ...cell, seq: (prev?.seq ?? 0) + 1 }));
    } else if (anchor.kind !== 'office_paragraph') {
      return;
    } else if (info?.kind === 'pptx') {
      selectSlide(Math.min(Math.max(0, info.slide_count - 1), anchor.paragraph_index));
    } else if (info?.kind === 'docx') {
      setParagraphJump((prev) => ({ paragraph: anchor.paragraph_index, seq: (prev?.seq ?? 0) + 1 }));
    }
  };
  const canShowAnchor = Boolean(info && info.kind !== 'legacy_unsupported');
  useEffect(() => {
    if (!canShowAnchor) return;
    const applyJump = (jump: ViewerJump | null) => { if (jump) showAnchorRef.current(jump.anchor); };
    applyJump(consumePendingViewerJump(tab.uri, tab.doc_id));
    return subscribeViewerJump(tab.uri, applyJump, tab.doc_id);
  }, [canShowAnchor, tab.doc_id, tab.uri]);

  // Debounced Office state save
  useEffect(() => {
    if (!info) return;
    const timer = window.setTimeout(() => {
      void persistOfficeState().catch(() => {});
    }, 600);
    return () => window.clearTimeout(timer);
  }, [
    tab.doc_id,
    info,
    activeSlide,
    sheetIndex,
    selectedRow,
    selectedCol,
    scrollRowStart,
    scrollColStart,
    freezeHeader,
    slideIndex,
    outlineOpen,
    paragraphIndex,
    docxScrollTop,
    docxWidthMode,
    docxZoom,
    officeZoom,
    persistOfficeState,
  ]);

  const cachePptxSlide = useCallback((slide: PptxSlideContent) => {
    const cache = slideCacheRef.current;
    cache.delete(slide.slide_index);
    cache.set(slide.slide_index, slide);
    while (cache.size > MAX_PPTX_SLIDE_CACHE) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
  }, []);

  // Reset per-document PPTX slide cache when switching documents.
  useEffect(() => {
    slideCacheRef.current.clear();
    slidePrefetchInFlightRef.current.clear();
  }, [tab.doc_id]);

  // Load active PPTX slide with double-buffering: keep the previous slide visible while
  // the next slide loads (zero white flash), serve cached slides synchronously, and clear
  // stale content only on load failure so errors never masquerade as the wrong slide.
  useEffect(() => {
    if (!info || info.kind !== 'pptx') return;
    const seq = ++slideSeqRef.current;
    const requested = requestedSlide.current;
    const show = (slide: PptxSlideContent) => {
      if (requested && requested === requestedSlide.current && requested.index === slide.slide_index) {
        progress.accept(requested.action);
        requestedSlide.current = null;
      }
      setActiveSlide(slide);
    };
    const cached = slideCacheRef.current.get(slideIndex);
    if (cached && slideRetryNonce === 0) {
      slideCacheRef.current.delete(slideIndex);
      slideCacheRef.current.set(slideIndex, cached);
      setSlideError(false);
      show(cached);
      return;
    }
    setSlideError(false);
    const inFlight =
      slideRetryNonce === 0 ? slidePrefetchInFlightRef.current.get(slideIndex) : undefined;
    const req = inFlight ?? engineClient.officeGetSlide(tab.doc_id, slideIndex);
    void req
      .then((res) => {
        if (activeDocIdRef.current !== tab.doc_id) return;
        cachePptxSlide(res);
        if (slideSeqRef.current === seq) {
          show(res);
        }
      })
      .catch(() => {
        if (slideSeqRef.current === seq) {
          setActiveSlide(null);
          setSlideError(true);
        }
      });
    return () => {
      slideSeqRef.current += 1;
    };
  }, [tab.doc_id, info, slideIndex, slideRetryNonce, cachePptxSlide, progress]);

  // Background prefetch of the next slide after a short settle delay so rapid stepping skips
  // intermediate pages while normal forward reading hits the cache instantaneously.
  useEffect(() => {
    // Preview sessions do no neighbour prefetch (EXP-08a).
    if (!info || info.kind !== 'pptx' || slideError || isPreviewDocId(tab.doc_id)) return;
    if (!activeSlide || activeSlide.slide_index !== slideIndex) return;
    const nextIdx = slideIndex + 1;
    if (nextIdx >= info.slide_count) return;
    if (slideCacheRef.current.has(nextIdx) || slidePrefetchInFlightRef.current.has(nextIdx)) {
      return;
    }
    const docId = tab.doc_id;
    let timerCleared = false;
    const timer = window.setTimeout(() => {
      if (
        timerCleared ||
        activeDocIdRef.current !== docId ||
        slideCacheRef.current.has(nextIdx) ||
        slidePrefetchInFlightRef.current.has(nextIdx)
      ) {
        return;
      }
      // Keep the in-flight promise alive across slideIndex changes within the same document
      // so stepping into `nextIdx` while prefetch is running reuses it instead of re-parsing.
      const promise = engineClient.officeGetSlide(docId, nextIdx);
      slidePrefetchInFlightRef.current.set(nextIdx, promise);
      void promise
        .then((res) => {
          if (activeDocIdRef.current === docId) {
            cachePptxSlide(res);
          }
        })
        .catch(() => {
          // Best-effort prefetch; explicit navigation handles retries/errors.
        })
        .finally(() => {
          if (slidePrefetchInFlightRef.current.get(nextIdx) === promise) {
            slidePrefetchInFlightRef.current.delete(nextIdx);
          }
        });
    }, PPTX_PREFETCH_DELAY_MS);
    return () => {
      timerCleared = true;
      window.clearTimeout(timer);
    };
  }, [tab.doc_id, info, slideIndex, activeSlide, slideError, cachePptxSlide]);

  // Configurable properties shortcut across all Office document kinds.
  useEffect(() => {
    return registerDocumentKeyHandler(tab.doc_id, (e, ctx) => {
      if (isPropertiesShortcut(e, ctx)) {
        e.preventDefault();
        setPropertiesOpen((v) => !v);
        return true;
      }
      return false;
    });
  }, [tab.doc_id]);

  const openProperties = useCallback(() => setPropertiesOpen(true), []);

  // PPTX keyboard navigation
  useEffect(() => {
    if (!info || info.kind !== 'pptx') return;
    return registerDocumentKeyHandler(tab.doc_id, (e, ctx) => {
      if (ctx.isEditable || ctx.mod || e.altKey) return false;
      if (e.key === 'ArrowRight' || e.key === 'PageDown') {
        e.preventDefault();
        selectSlide(Math.min(Math.max(0, info.slide_count - 1), slideIndex + 1));
        return true;
      }
      if (e.key === 'ArrowLeft' || e.key === 'PageUp') {
        e.preventDefault();
        selectSlide(Math.max(0, slideIndex - 1));
        return true;
      }
      return false;
    });
  }, [info, selectSlide, slideIndex]);

  const handleOpenWithDefaultApp = useCallback(() => {
    void engineClient.openWithDefaultApp(tab.uri).catch((err) => {
      useAppStore.getState().setLastError(normalizeAppError(err));
    });
  }, [tab.uri]);

  const handleSpreadsheetInfoChange = useCallback((nextInfo: OfficeDocumentInfo) => {
    if (nextInfo.kind === 'spreadsheet') setInfo(nextInfo);
  }, []);

  const extraPropertyRows: DocumentPropertyRow[] =
    info?.kind === 'spreadsheet'
      ? [{ label: t('properties.extra_sheets'), value: info.sheets.length.toLocaleString() }]
      : info?.kind === 'pptx'
        ? [{ label: t('properties.extra_slides'), value: info.slide_count.toLocaleString() }]
        : [];

  const propertiesModal = (
    <DocumentPropertiesModal
      open={propertiesOpen}
      tab={tab}
      extraRows={extraPropertyRows}
      onClose={() => setPropertiesOpen(false)}
    />
  );

  if (!info) {
    if (infoError) {
      return (
        <div
          data-testid="office-info-error"
          className="flex flex-1 flex-col items-center-safe justify-center-safe gap-3 text-sm text-[var(--ov-muted)]"
        >
          <span>{t('office_viewer.load_failed')}</span>
          <button
            type="button"
            data-testid="office-info-retry"
            className="ov-btn-ghost"
            onClick={() => setInfoRetryNonce((n) => n + 1)}
          >
            {t('office_viewer.retry')}
          </button>
        </div>
      );
    }
    return (
      <div className="flex flex-1 items-center justify-center text-sm text-[var(--ov-muted)]">
        {t('office_viewer.loading')}
      </div>
    );
  }

  if (info.kind === 'legacy_unsupported') {
    return (
      <>
        <LegacyUnsupportedCard
          formatExt={info.format_ext}
          onOpenWithDefaultApp={handleOpenWithDefaultApp}
        />
        {propertiesModal}
      </>
    );
  }

  if (info.kind === 'spreadsheet') {
    return (
      <>
        <SpreadsheetCanvasView
          docId={tab.doc_id}
          progress={progress}
          excerptRef={excerptRef}
          onExcerpt={sendExcerpt}
          info={info}
          jump={cellJump}
          initialSheetIndex={sheetIndex}
          initialRow={selectedRow}
          initialCol={selectedCol}
          initialScrollRowStart={scrollRowStart}
          initialScrollColStart={scrollColStart}
          initialFreezeHeader={freezeHeader}
          initialZoom={officeZoom}
          onZoomChange={changeOfficeZoom}
          onOpenProperties={openProperties}
          onInfoChange={handleSpreadsheetInfoChange}
          onStateChange={(patch, action) => {
            if (Object.entries(patch).some(([key, value]) =>
              value !== undefined && value !== latestRef.current[key as keyof typeof latestRef.current])) {
              if (!progress.accept(action)) return;
            }
            if (patch.sheetIndex !== undefined) setSheetIndex(patch.sheetIndex);
            if (patch.selectedRow !== undefined) setSelectedRow(patch.selectedRow);
            if (patch.selectedCol !== undefined) setSelectedCol(patch.selectedCol);
            if (patch.scrollRowStart !== undefined) setScrollRowStart(patch.scrollRowStart);
            if (patch.scrollColStart !== undefined) setScrollColStart(patch.scrollColStart);
            if (patch.freezeHeader !== undefined) setFreezeHeader(patch.freezeHeader);
          }}
        />
        {propertiesModal}
      </>
    );
  }

  if (info.kind === 'docx') {
    return (
      <>
        <DocxReaderView
          docId={tab.doc_id}
          info={info}
          jump={paragraphJump}
          excerptRef={excerptRef}
          onExcerpt={sendExcerpt}
          outlineOpen={outlineOpen}
          onToggleOutline={(open) => { progress.accept(); setOutlineOpen((o) => (open !== undefined ? open : !o)); }}
          paragraphIndex={paragraphIndex}
          onSelectParagraph={(index) => { progress.accept(); setParagraphIndex(index); }}
          initialScrollTop={docxScrollTop}
          onScrollPositionChange={({ paragraphIndex: nextPara, scrollTop }) => {
            if (scrollTop !== latestRef.current.docxScrollTop) progress.accept();
            setParagraphIndex(nextPara);
            setDocxScrollTop(scrollTop);
          }}
          docxWidthMode={docxWidthMode}
          onSetWidthMode={(mode) => { progress.accept(); setDocxWidthMode(mode); }}
          onCycleWidthMode={() => {
            progress.accept();
            setDocxWidthMode((m) =>
              m === 'standard' ? 'wide' : m === 'wide' ? 'full' : 'standard',
            );
          }}
          docxZoom={docxZoom}
          onZoomChange={(zoom) => { progress.accept(); setDocxZoom(zoom); }}
          onOpenProperties={openProperties}
        />
        {propertiesModal}
      </>
    );
  }

  return (
    <>
      <PptxStageView
        docId={tab.doc_id}
        reserveAction={progress.reserve}
        excerptRef={excerptRef}
        onExcerpt={sendExcerpt}
        info={info}
        slideIndex={slideIndex}
        activeSlide={slideError ? null : activeSlide}
        initialZoom={officeZoom}
        onZoomChange={changeOfficeZoom}
        onOpenProperties={openProperties}
        slideLoadError={slideError}
        onRetrySlide={() => {
          requestedSlide.current = { index: slideIndex, action: progress.reserve() };
          setSlideRetryNonce((n) => n + 1);
        }}
        onSelectSlide={selectSlide}
        onPrevSlide={() => selectSlide(Math.max(0, slideIndex - 1))}
        onNextSlide={() => selectSlide(Math.min(info.slide_count - 1, slideIndex + 1))}
      />
      {propertiesModal}
    </>
  );
}
