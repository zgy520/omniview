import { contributeContextMenuItems } from '../../utils/contextMenuContributions';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { engineClient } from '../../services/engineClient';
import { useAppStore } from '../../store/appStore';
import type { OfficeDocumentInfo, PptxSearchHit, PptxSlideContent } from '../../types/engine';
import {
  DISMISS_PRIORITY,
  isZoomInShortcut,
  isZoomOutShortcut,
  isZoomResetShortcut,
  registerDismissible,
  registerDocumentKeyHandler,
} from '../../utils/shortcut';
import { registerPropertiesCapability } from '../../viewers/propertiesCapability';
import { emitZoomFeedback, registerZoomFitCapability } from '../../viewers/zoomFitCapability';
import {
  notifyFindCapabilityChanged,
  registerFindCapability,
} from '../../viewers/findCapability';
import { registerPrintCapability } from '../../viewers/printCapability';
import {
  registerViewerCommandProvider,
  type ViewerPaletteCommand,
} from '../../utils/commandRegistry';
import { recordViewerFirstContentPaint } from '../../utils/perfTrace';
import {
  IconChevronLeft,
  IconChevronRight,
  IconClose,
  IconNotes,
  IconPixelGrid,
  IconPresentation,
  IconSearch,
} from '../Icons';
import { ViewerStatusItems } from '../ShellSlots';
import { ViewerDocumentBar } from '../ViewerDocumentBar';
import { ViewerStepper } from '../ViewerStepper';
import {
  formatOfficeComplexNotice, readableText, rewriteOfficeMediaHtml, type OfficeExcerpt, type OfficeExcerptRef,
} from './officeHelpers';
import { selectionAt } from '../../utils/selectionAt';
import { PptxOverviewModal } from './PptxOverviewModal';
import { PptxHandoutPrintModal } from './PptxHandoutPrintModal';

export interface PptxStageViewProps {
  docId: number;
  info: OfficeDocumentInfo;
  slideIndex: number;
  activeSlide: PptxSlideContent | null;
  slideLoadError?: boolean;
  onRetrySlide?: () => void;
  onSelectSlide: (slideIndex: number, action?: number) => void;
  reserveAction?: () => number;
  onPrevSlide: () => void;
  onNextSlide: () => void;
  initialZoom?: number;
  onZoomChange?: (zoom: number) => void;
  onOpenProperties?: () => void;
  excerptRef?: OfficeExcerptRef;
  onExcerpt?: (excerpt: OfficeExcerpt) => void;
}

export function PptxStageView({
  docId,
  info,
  slideIndex,
  activeSlide,
  slideLoadError,
  onRetrySlide,
  onSelectSlide,
  reserveAction,
  onPrevSlide,
  onNextSlide,
  initialZoom = 1,
  onZoomChange,
  onOpenProperties,
  excerptRef,
  onExcerpt,
}: PptxStageViewProps) {
  const { t, i18n } = useTranslation('common');
  const tocSide = useAppStore((s) => s.tocSide);
  const stageViewportRef = useRef<HTMLDivElement | null>(null);
  const slideStageRef = useRef<HTMLDivElement | null>(null);
  // While the next slide loads the previous one is still shown, so go by what is on screen.
  const quoteSlide = (selected?: string): OfficeExcerpt => ({
    text: selected?.trim() ? selected : readableText(slideStageRef.current),
    at: { slideIndex: activeSlide?.slide_index ?? slideIndex },
  });
  const quoteSlideRef = useRef(quoteSlide);
  quoteSlideRef.current = quoteSlide;
  useEffect(() => {
    if (!excerptRef) return;
    excerptRef.current = () => quoteSlideRef.current();
    return () => { excerptRef.current = null; };
  }, [excerptRef]);
  const presentSlideStageRef = useRef<HTMLDivElement | null>(null);
  const presentationOverlayRef = useRef<HTMLDivElement | null>(null);
  const toggleRef = useRef<HTMLButtonElement | null>(null);
  const panelRef = useRef<HTMLElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  const [navOpen, setNavOpen] = useState<boolean>(info.slide_count > 1);
  const [notesOpen, setNotesOpen] = useState<boolean>(false);
  const [overviewOpen, setOverviewOpen] = useState<boolean>(false);
  const [handoutPrintOpen, setHandoutPrintOpen] = useState<boolean>(false);
  const [presenting, setPresenting] = useState<boolean>(false);
  const [screenBlank, setScreenBlank] = useState<'none' | 'black' | 'white'>('none');
  const [laserActive, setLaserActive] = useState<boolean>(false);
  const [laserPos, setLaserPos] = useState<{ x: number; y: number } | null>(null);
  const screenBlankRef = useRef(screenBlank);
  screenBlankRef.current = screenBlank;
  const [presentViewport, setPresentViewport] = useState<{ w: number; h: number }>({
    w: typeof window !== 'undefined' ? window.innerWidth : 1280,
    h: typeof window !== 'undefined' ? window.innerHeight : 720,
  });
  const [zoomFactor, setLocalZoom] = useState(() => Math.max(0.5, Math.min(2.5, initialZoom)));
  const zoomFactorRef = useRef<number>(zoomFactor);
  zoomFactorRef.current = zoomFactor;
  const setZoomFactor = useCallback((next: number) => {
    if (zoomFactorRef.current === next) return;
    zoomFactorRef.current = next;
    setLocalZoom(next);
    onZoomChange?.(next);
  }, [onZoomChange]);
  const [viewportSize, setViewportSize] = useState<{ w: number; h: number }>({ w: 800, h: 520 });

  // Search state
  const [searchOpen, setSearchOpen] = useState<boolean>(false);
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [activeSearchQuery, setActiveSearchQuery] = useState<string>('');
  const [searchHits, setSearchHits] = useState<PptxSearchHit[]>([]);
  const [searchTotalHits, setSearchTotalHits] = useState<number>(0);
  const [searchTruncated, setSearchTruncated] = useState<boolean>(false);
  const [activeHitIdx, setActiveHitIdx] = useState<number>(0);
  const [searchError, setSearchError] = useState<boolean>(false);
  const searchSeqRef = useRef<number>(0);
  const searchedQueryRef = useRef<string>('');
  // PPT-01: slide 0 title arrives synchronously; remaining slide titles load asynchronously
  // after Slide 1 is presented so large decks do not block first paint.
  const [scannedTitles, setScannedTitles] = useState<Record<number, string>>({});
  const [scannedComplexReasons, setScannedComplexReasons] = useState<string[]>([]);
  const titleScanStartedDocRef = useRef<number | null>(null);
  const hasActiveSlide = activeSlide !== null;

  useEffect(() => {
    setScannedTitles({});
    setScannedComplexReasons([]);
    titleScanStartedDocRef.current = null;
  }, [docId]);

  useEffect(() => {
    if (info.slide_count <= 1 || !hasActiveSlide) return;
    if (titleScanStartedDocRef.current === docId) return;
    const needsScan = info.slides.some((s) => s.slide_index > 0 && !s.title);
    if (!needsScan) return;
    titleScanStartedDocRef.current = docId;
    let cancelled = false;
    let completed = false;
    const scanBatch = async (startSlide: number) => {
      let next: number | null = startSlide;
      while (!cancelled && next !== null) {
        let res;
        try {
          res = await engineClient.officeScanPptxTitles(docId, next, 50);
        } catch {
          return;
        }
        if (cancelled) return;
        if (res.summaries.length > 0) {
          setScannedTitles((prev) => {
            const updated = { ...prev };
            let changed = false;
            for (const s of res.summaries) {
              if (s.title && updated[s.slide_index] !== s.title) {
                updated[s.slide_index] = s.title;
                changed = true;
              }
            }
            return changed ? updated : prev;
          });
        }
        if (res.complex_element_reasons.length > 0) {
          setScannedComplexReasons((prev) => {
            const merged = new Set(prev);
            let changed = false;
            for (const r of res.complex_element_reasons) {
              if (!merged.has(r)) {
                merged.add(r);
                changed = true;
              }
            }
            return changed ? Array.from(merged) : prev;
          });
        }
        next = res.next_slide ?? null;
      }
      if (!cancelled) completed = true;
    };
    const timer = window.setTimeout(() => {
      void scanBatch(1);
    }, 0);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      if (!completed && titleScanStartedDocRef.current === docId) {
        titleScanStartedDocRef.current = null;
      }
    };
  }, [docId, info.slide_count, info.slides, hasActiveSlide]);

  const canvasW = activeSlide?.canvas_width || info.canvas_width || 960;
  const canvasH = activeSlide?.canvas_height || info.canvas_height || 540;

  useEffect(() => {
    const el = stageViewportRef.current;
    if (!el) return;
    const update = () => {
      if (el.clientWidth > 0 && el.clientHeight > 0) {
        setViewportSize({ w: el.clientWidth, h: el.clientHeight });
      }
    };
    update();
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(update);
      ro.observe(el);
      return () => ro.disconnect();
    }
    return undefined;
  }, []);

  const f3StepRef = useRef<(delta: -1 | 1) => void>(() => {});

  useEffect(() => {
    if (!searchOpen) return;
    return registerDismissible(DISMISS_PRIORITY.BAR, () => {
      setSearchOpen(false);
      return true;
    });
  }, [searchOpen]);

  const closeNav = useCallback(() => {
    setNavOpen(false);
    window.setTimeout(() => toggleRef.current?.focus(), 0);
  }, []);

  // Single-layer Escape (BAR, above zen/focus MODE): with the slide focused
  // and the slide list floating over it on a narrow stage, Escape closes only
  // the list and returns focus to its handle. Search and presenting (MODE,
  // handled separately) keep their layers.
  useEffect(() => {
    if (!navOpen || info.slide_count <= 1 || searchOpen || presenting) return;
    return registerDismissible(DISMISS_PRIORITY.BAR, () => {
      const st = useAppStore.getState();
      const focusedDocId =
        st.focusedPane === 'secondary' && st.secondaryDocId !== null
          ? st.secondaryDocId
          : st.activeDocId;
      if (st.secondaryDocId !== null && focusedDocId !== docId) return false;
      closeNav();
      return true;
    });
  }, [navOpen, info.slide_count, searchOpen, presenting, closeNav, docId]);

  useEffect(() => {
    if (!presenting) return;
    let active = true;
    const el = presentationOverlayRef.current;
    const syncViewport = () => {
      setPresentViewport({
        w: el?.clientWidth || window.innerWidth || 1280,
        h: el?.clientHeight || window.innerHeight || 720,
      });
    };
    syncViewport();
    if (el && typeof el.requestFullscreen === 'function') {
      void el.requestFullscreen().catch(() => {});
    }
    const onFsChange = () => {
      syncViewport();
      if (active && !document.fullscreenElement) {
        setPresenting(false);
      }
    };
    window.addEventListener('resize', syncViewport);
    document.addEventListener('fullscreenchange', onFsChange);
    const unregisterDismiss = registerDismissible(DISMISS_PRIORITY.MODE, () => {
      if (screenBlankRef.current !== 'none') {
        setScreenBlank('none');
        return true;
      }
      setPresenting(false);
      return true;
    });
    return () => {
      active = false;
      unregisterDismiss();
      setScreenBlank('none');
      setLaserActive(false);
      setLaserPos(null);
      window.removeEventListener('resize', syncViewport);
      document.removeEventListener('fullscreenchange', onFsChange);
      if (document.fullscreenElement && typeof document.exitFullscreen === 'function') {
        void document.exitFullscreen().catch(() => {});
      }
    };
  }, [presenting]);

  const isDefaultZoom = Math.abs(zoomFactor - 1) < 0.01;
  const pptxViewId = useAppStore(
    (s) => s.viewBindings[docId]?.viewId ?? `document:${docId}`,
  );
  const searchOpenRef = useRef(searchOpen);
  searchOpenRef.current = searchOpen;

  useEffect(() => {
    notifyFindCapabilityChanged();
  }, [searchOpen]);

  useLayoutEffect(() => {
    return registerFindCapability(pptxViewId, {
      open: () => {
        setSearchOpen(true);
        window.setTimeout(() => searchInputRef.current?.focus(), 0);
      },
      close: () => setSearchOpen(false),
      toggle: () => {
        setSearchOpen((prev) => {
          const next = !prev;
          if (next) window.setTimeout(() => searchInputRef.current?.focus(), 0);
          return next;
        });
      },
      step: (delta) => f3StepRef.current(delta),
      isOpen: () => searchOpenRef.current,
    });
  }, [pptxViewId]);

  useLayoutEffect(() => {
    return registerPrintCapability(pptxViewId, {
      print: () => setHandoutPrintOpen(true),
    });
  }, [pptxViewId]);

  useLayoutEffect(() => {
    const fitSlide = () => setZoomFactor(1);
    return registerZoomFitCapability(pptxViewId, {
      fitPage: fitSlide,
      actualSize: fitSlide,
      getActiveMode: () => (Math.abs(zoomFactorRef.current - 1) < 0.01 ? 'fit_page' : 'custom'),
      zoomIn: () => {
        const next = Math.min(2.5, Math.round((zoomFactorRef.current + 0.15) * 100) / 100);
        setZoomFactor(next);
      },
      zoomOut: () => {
        const next = Math.max(0.5, Math.round((zoomFactorRef.current - 0.15) * 100) / 100);
        setZoomFactor(next);
      },
      resetZoom: fitSlide,
      getZoomLabel: () => `${Math.round(zoomFactorRef.current * 100)}%`,
    });
  }, [pptxViewId, isDefaultZoom, setZoomFactor]);

  useLayoutEffect(() => {
    if (!onOpenProperties) return;
    return registerPropertiesCapability(pptxViewId, {
      openProperties: onOpenProperties,
      propertiesLabelKey: 'menu.document_properties',
    });
  }, [pptxViewId, onOpenProperties]);

  const paletteCommandsRef = useRef<() => ViewerPaletteCommand[]>(() => []);
  paletteCommandsRef.current = () => [
    {
      inContextMenu: true,
      id: 'pptx-presentation',
      label: t('office_viewer.present_mode'),
      shortcut: 'F5',
      keywords: 'presentation fullscreen slideshow',
      run: () => setPresenting((v) => !v),
    },
  ];

  useEffect(() => {
    return registerViewerCommandProvider(docId, () => paletteCommandsRef.current());
  }, [docId]);

  // Keyboard shortcuts: F5 presentation mode, Ctrl+F search, F3/Shift+F3 find step, Ctrl++/-/0 zoom, presentation navigation
  useEffect(() => {
    return registerDocumentKeyHandler(docId, (e, ctx) => {
      if (ctx.mod && !e.altKey && e.key.toLowerCase() === 'f') {
        e.preventDefault();
        setSearchOpen(true);
        window.setTimeout(() => searchInputRef.current?.focus(), 0);
        return true;
      }
      if (e.key === 'F3' && !ctx.mod && !e.altKey) {
        e.preventDefault();
        f3StepRef.current(e.shiftKey ? -1 : 1);
        return true;
      }
      if (!ctx.isEditable && !ctx.mod && !e.altKey && !e.shiftKey && e.key === 'F5') {
        e.preventDefault();
        setPresenting(true);
        return true;
      }
      if (!ctx.isEditable) {
        if (isZoomInShortcut(e)) {
          e.preventDefault();
          const next = Math.min(2.5, Math.round((zoomFactorRef.current + 0.15) * 100) / 100);
          setZoomFactor(next);
          emitZoomFeedback(`${Math.round(next * 100)}%`);
          return true;
        }
        if (isZoomOutShortcut(e)) {
          e.preventDefault();
          const next = Math.max(0.5, Math.round((zoomFactorRef.current - 0.15) * 100) / 100);
          setZoomFactor(next);
          emitZoomFeedback(`${Math.round(next * 100)}%`);
          return true;
        }
        if (isZoomResetShortcut(e)) {
          e.preventDefault();
          setZoomFactor(1);
          emitZoomFeedback('100%');
          return true;
        }
      }
      if (presenting && !ctx.isEditable && !ctx.mod && !e.altKey) {
        const lower = e.key.toLowerCase();
        if (lower === 'b') {
          e.preventDefault();
          setScreenBlank((cur) => (cur === 'black' ? 'none' : 'black'));
          return true;
        }
        if (lower === 'w') {
          e.preventDefault();
          setScreenBlank((cur) => (cur === 'white' ? 'none' : 'white'));
          return true;
        }
        if (lower === 'l') {
          e.preventDefault();
          setLaserActive((on) => {
            if (on) setLaserPos(null);
            return !on;
          });
          return true;
        }
        if (e.key === ' ' || e.key === 'Enter') {
          e.preventDefault();
          if (screenBlankRef.current !== 'none') {
            setScreenBlank('none');
          } else {
            onNextSlide();
          }
          return true;
        }
        if (e.key === 'Home') {
          e.preventDefault();
          onSelectSlide(0);
          return true;
        }
        if (e.key === 'End') {
          e.preventDefault();
          onSelectSlide(Math.max(0, info.slide_count - 1));
          return true;
        }
      }
      return false;
    });
  }, [presenting, onNextSlide, onSelectSlide, info.slide_count, setZoomFactor]);

  const runSearch = useCallback(
    async (queryText: string) => {
      const q = queryText.trim();
      const seq = ++searchSeqRef.current;
      if (!q) {
        searchedQueryRef.current = '';
        setActiveSearchQuery('');
        setSearchHits([]);
        setSearchTotalHits(0);
        setSearchTruncated(false);
        setSearchError(false);
        setActiveHitIdx(0);
        return;
      }
      try {
        const action = reserveAction?.();
        const res = await engineClient.officeSearchPptx(docId, q, false, 200);
        if (searchSeqRef.current !== seq) return;
        searchedQueryRef.current = q;
        setActiveSearchQuery(q);
        setSearchError(false);
        setSearchHits(res.hits);
        setSearchTotalHits(res.total_hits);
        setSearchTruncated(res.truncated);
        setActiveHitIdx(0);
        if (res.hits.length > 0) {
          onSelectSlide(res.hits[0].slide_index, action);
        }
      } catch {
        if (searchSeqRef.current !== seq) return;
        searchedQueryRef.current = '';
        setActiveSearchQuery('');
        setSearchHits([]);
        setSearchTotalHits(0);
        setSearchTruncated(false);
        setSearchError(true);
      }
    },
    [docId, onSelectSlide, reserveAction],
  );

  const jumpHit = useCallback(
    (nextIdx: number) => {
      if (searchHits.length === 0) return;
      const wrapped = ((nextIdx % searchHits.length) + searchHits.length) % searchHits.length;
      setActiveHitIdx(wrapped);
      onSelectSlide(searchHits[wrapped].slide_index);
    },
    [searchHits, onSelectSlide],
  );

  f3StepRef.current = (delta) => {
    if (searchQuery.trim()) {
      if (!searchOpen) {
        setSearchOpen(true);
      }
      if (searchHits.length > 0 && searchedQueryRef.current === searchQuery.trim()) {
        jumpHit(activeHitIdx + delta);
      } else {
        void runSearch(searchQuery);
      }
      return;
    }
    setSearchOpen(true);
    window.setTimeout(() => searchInputRef.current?.focus(), 0);
  };

  const slideHtmlWithMedia = useMemo(() => {
    if (!activeSlide?.html) return '';
    return rewriteOfficeMediaHtml(activeSlide.html, docId);
  }, [activeSlide?.html, docId]);

  useEffect(() => {
    if (!activeSlide) return;
    const rafId = window.requestAnimationFrame(() => {
      recordViewerFirstContentPaint(docId);
    });
    return () => window.cancelAnimationFrame(rafId);
  }, [docId, activeSlide]);

  // Clear CSS Custom Highlights on unmount.
  useEffect(() => {
    return () => {
      if (typeof CSS !== 'undefined' && 'highlights' in CSS) {
        CSS.highlights.delete('ov-office-hit');
        CSS.highlights.delete('ov-office-hit-active');
      }
    };
  }, []);

  // Highlight in-slide search matches via CSS Custom Highlight API without mutating slide DOM layout.
  useEffect(() => {
    const clearHighlights = () => {
      if (typeof CSS !== 'undefined' && 'highlights' in CSS) {
        CSS.highlights.delete('ov-office-hit');
        CSS.highlights.delete('ov-office-hit-active');
      }
    };
    const q = activeSearchQuery.trim().toLowerCase();
    const stageEl = presenting ? presentSlideStageRef.current : slideStageRef.current;
    if (!searchOpen || !q || !stageEl || !slideHtmlWithMedia) {
      clearHighlights();
      return;
    }

    const ranges: Range[] = [];
    const walker = document.createTreeWalker(stageEl, NodeFilter.SHOW_TEXT);
    let node: Node | null = walker.nextNode();
    while (node && ranges.length < 500) {
      const txt = node.nodeValue ?? '';
      if (txt) {
        const lower = txt.toLowerCase();
        let pos = 0;
        while (pos <= lower.length - q.length && ranges.length < 500) {
          const found = lower.indexOf(q, pos);
          if (found < 0) break;
          const r = document.createRange();
          r.setStart(node, found);
          r.setEnd(node, found + q.length);
          ranges.push(r);
          pos = found + Math.max(1, q.length);
        }
      }
      node = walker.nextNode();
    }

    if (typeof CSS !== 'undefined' && 'highlights' in CSS && typeof Highlight !== 'undefined') {
      if (ranges.length > 0) {
        CSS.highlights.set('ov-office-hit', new Highlight(...ranges));
        CSS.highlights.set('ov-office-hit-active', new Highlight(ranges[0]));
      } else {
        clearHighlights();
      }
    }
  }, [searchOpen, activeSearchQuery, slideHtmlWithMedia, presenting]);

  const fitScale = useMemo(() => {
    const availW = Math.max(240, viewportSize.w - 48);
    const availH = Math.max(180, viewportSize.h - 48);
    const base = Math.min(availW / canvasW, availH / canvasH);
    return Math.max(0.25, Math.min(2.5, base * zoomFactor));
  }, [viewportSize.w, viewportSize.h, canvasW, canvasH, zoomFactor]);

  const presentScale = useMemo(() => {
    return Math.max(
      0.3,
      Math.min((presentViewport.w - 32) / canvasW, (presentViewport.h - 32) / canvasH),
    );
  }, [presentViewport.w, presentViewport.h, canvasW, canvasH]);

  const totalSlidesFmt = new Intl.NumberFormat(i18n.language).format(info.slide_count);
  const currentSlideFmt = new Intl.NumberFormat(i18n.language).format(slideIndex + 1);
  const hasMultipleSlides = info.slide_count > 1;
  const hasNotes = Boolean(activeSlide?.notes && activeSlide.notes.trim().length > 0);

  return (
    <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
      <ViewerDocumentBar docId={docId}>
        {hasNotes && (
          <button
            type="button"
            data-testid="pptx-notes-btn"
            aria-label={t('office_viewer.speaker_notes')}
            aria-pressed={notesOpen}
            onClick={() => setNotesOpen((v) => !v)}
            className={`ov-btn-ghost ov-md-tool ${notesOpen ? 'ov-btn-ghost-active' : ''}`}
          >
            <IconNotes size={14} />
          </button>
        )}

        <button
          type="button"
          data-testid="pptx-overview-btn"
          aria-label={t('office_viewer.pptx_overview_title')}
          onClick={() => setOverviewOpen(true)}
          className="ov-btn-ghost ov-md-tool"
        >
          <IconPixelGrid size={14} />
        </button>

        <button
          type="button"
          data-testid="pptx-present-btn"
          aria-label={t('office_viewer.present_mode')}
          onClick={() => setPresenting(true)}
          className="ov-btn-ghost ov-md-tool"
        >
          <IconPresentation size={14} />
        </button>
      </ViewerDocumentBar>

      {searchOpen && (
        <div
          data-testid="office-search-bar"
          className="ov-searchbar shrink-0 gap-2 text-xs"
        >
          <IconSearch size={13} className="shrink-0 text-[var(--ov-muted)]" />
          <input
            ref={searchInputRef}
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                if (
                  searchHits.length > 0 &&
                  searchedQueryRef.current === searchQuery.trim() &&
                  searchQuery.trim() !== ''
                ) {
                  jumpHit(e.shiftKey ? activeHitIdx - 1 : activeHitIdx + 1);
                } else {
                  void runSearch(searchQuery);
                }
              } else if (e.key === 'Escape') {
                e.preventDefault();
                setSearchOpen(false);
              }
            }}
            placeholder={t('text_viewer.search_placeholder')}
            className="ov-input min-w-0 flex-1 rounded px-2 py-1 text-xs"
          />
          <button
            type="button"
            onClick={() => void runSearch(searchQuery)}
            className="ov-btn-ghost"
          >
            {t('text_viewer.search_toggle')}
          </button>
          <span className="ov-num shrink-0 text-[11px] text-[var(--ov-muted)]">
            {searchHits.length > 0 ? `${activeHitIdx + 1} / ${searchHits.length}` : '0'}
          </span>
          {searchTruncated && searchHits.length > 0 && (
            <span
              data-testid="office-search-truncated"
              className="shrink-0 rounded bg-amber-500/15 px-1.5 py-0.5 font-mono text-[10px] text-amber-600"
            >
              {t('office_viewer.search_truncated', {
                shown: searchHits.length,
                total: searchTotalHits,
              })}
            </span>
          )}
          {searchError && (
            <span data-testid="office-search-error" className="shrink-0 text-[11px] text-red-600">
              {t('office_viewer.search_failed')}
            </span>
          )}
          <button
            type="button"
            disabled={searchHits.length === 0}
            onClick={() => jumpHit(activeHitIdx - 1)}
            className="ov-btn-ghost disabled:opacity-40"
          >
            {t('text_viewer.search_prev')}
          </button>
          <button
            type="button"
            disabled={searchHits.length === 0}
            onClick={() => jumpHit(activeHitIdx + 1)}
            className="ov-btn-ghost disabled:opacity-40"
          >
            {t('text_viewer.search_next')}
          </button>
          <button
            type="button"
            aria-label={t('text_viewer.search_close')}
            onClick={() => setSearchOpen(false)}
            className="ov-btn-ghost"
          >
            <IconClose size={12} />
          </button>
        </div>
      )}

      <div
        className="ov-md-stage relative flex min-h-0 min-w-0 flex-1 overflow-hidden"
        data-side={tocSide}
        data-open={navOpen && hasMultipleSlides}
      >
        {hasMultipleSlides && (
          <button
            ref={toggleRef}
            type="button"
            data-testid="pptx-nav-toggle-btn"
            className="ov-md-toc-handle"
            aria-expanded={navOpen}
            aria-label={t('office_viewer.slide_list')}
            title={t('office_viewer.slide_list')}
            onClick={() => setNavOpen((v) => !v)}
          >
            {(tocSide === 'left') !== navOpen ? <IconChevronRight /> : <IconChevronLeft />}
          </button>
        )}

        {navOpen && hasMultipleSlides && (
          <aside
            ref={panelRef}
            data-testid="pptx-slide-sidebar"
            className="ov-md-toc-panel flex min-h-0 shrink-0 flex-col overflow-auto bg-[var(--ov-bg)] p-2.5 text-xs"
          >
            <ul className="flex flex-col gap-1 pt-5">
              {info.slides.map((s) => (
                <li key={s.slide_index} className="ov-md-toc-item">
                  <button
                    type="button"
                    aria-current={s.slide_index === slideIndex ? 'location' : undefined}
                    onClick={() => {
                      onSelectSlide(s.slide_index);
                      if (
                        panelRef.current &&
                        window.getComputedStyle(panelRef.current).position === 'absolute'
                      ) {
                        closeNav();
                      }
                    }}
                    className={`ov-md-toc-entry w-full rounded px-2.5 py-2 text-start transition-colors ${
                      s.slide_index === slideIndex ? 'bg-[var(--ov-surface)] font-medium text-[var(--ov-fg)]' : ''
                    }`}
                  >
                    <div className="ov-num text-[10px] text-[var(--ov-muted)]">{s.slide_index + 1}</div>
                    <div className="truncate">
                      {s.title ||
                        scannedTitles[s.slide_index] ||
                        t('office_viewer.slide_counter', {
                          current: new Intl.NumberFormat(i18n.language).format(s.slide_index + 1),
                          total: totalSlidesFmt,
                        })}
                    </div>
                  </button>
                </li>
              ))}
            </ul>
          </aside>
        )}

        <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          <div
            ref={stageViewportRef}
            onContextMenu={(e) => {
              const selected = selectionAt(slideStageRef.current, e.target)?.text;
              contributeContextMenuItems([
                ...(onExcerpt && activeSlide ? [{ id: 'excerpt-canvas', label: t('notes.excerpt_to_canvas'),
                  run: () => onExcerpt(quoteSlideRef.current(selected)) }] : []),
                ...(slideIndex > 0 ? [{ id: 'slide-prev', label: t('office_viewer.prev_slide'), run: onPrevSlide }] : []),
                ...(slideIndex < info.slide_count - 1 ? [{ id: 'slide-next', label: t('office_viewer.next_slide'), run: onNextSlide }] : []),
              ]);
            }}
            className="flex min-h-0 flex-1 items-center-safe justify-center-safe overflow-auto bg-[var(--ov-surface)] p-6"
          >
            <div
              style={{
                width: `${Math.round(canvasW * fitScale)}px`,
                height: `${Math.round(canvasH * fitScale)}px`,
              }}
              className="relative shrink-0 overflow-hidden rounded-sm border border-[var(--ov-border-subtle)] bg-white shadow-md"
            >
              <div
                ref={slideStageRef}
                data-testid="pptx-slide-stage"
                style={{
                  width: `${canvasW}px`,
                  height: `${canvasH}px`,
                  transform: `scale(${fitScale})`,
                  transformOrigin: 'top left',
                }}
                className="ov-office-slide ov-office-slide-canvas relative overflow-hidden bg-white text-neutral-900"
                dangerouslySetInnerHTML={{ __html: slideHtmlWithMedia }}
              />
              {(!activeSlide || slideLoadError) && (
                <div
                  data-testid={slideLoadError ? 'office-slide-error' : 'office-slide-loading'}
                  className="absolute inset-0 flex flex-col items-center-safe justify-center-safe gap-3 bg-white text-sm text-neutral-600"
                >
                  <span>
                    {slideLoadError ? t('office_viewer.load_failed') : t('office_viewer.loading')}
                  </span>
                  {slideLoadError && onRetrySlide && (
                    <button
                      type="button"
                      data-testid="office-slide-retry"
                      className="ov-btn-ghost"
                      onClick={onRetrySlide}
                    >
                      {t('office_viewer.retry')}
                    </button>
                  )}
                </div>
              )}
            </div>
          </div>

          {notesOpen && hasNotes && (
            <div
              data-testid="pptx-speaker-notes"
              className="max-h-36 shrink-0 overflow-auto border-t border-[var(--ov-border)] bg-[var(--ov-bg)] px-4 py-2.5 text-xs text-[var(--ov-fg)]"
            >
              <div className="mb-1 text-[11px] font-semibold text-[var(--ov-muted)]">
                {t('office_viewer.speaker_notes')}
              </div>
              <p className="whitespace-pre-wrap leading-relaxed">{activeSlide?.notes}</p>
            </div>
          )}
        </div>
      </div>

      <ViewerStatusItems>
        <ViewerStepper
          prevLabel={t('office_viewer.prev_slide')}
          nextLabel={t('office_viewer.next_slide')}
          label={t('office_viewer.slide_counter', {
            current: currentSlideFmt,
            total: totalSlidesFmt,
          })}
          canPrev={slideIndex > 0}
          canNext={slideIndex < info.slide_count - 1}
          onPrev={onPrevSlide}
          onNext={onNextSlide}
          prevTestId="pptx-prev-slide-btn"
          nextTestId="pptx-next-slide-btn"
        />
        {(info.has_complex_elements || scannedComplexReasons.length > 0) && (() => {
          const mergedReasons = Array.from(
            new Set([...(info.complex_element_reasons ?? []), ...scannedComplexReasons]),
          );
          const complexNotice = formatOfficeComplexNotice(
            { complex_element_reasons: mergedReasons },
            t,
          );
          return (
            <span
              data-testid="office-complex-notice"
              title={complexNotice}
              className="block max-w-[420px] break-words text-[11px]"
            >
              {complexNotice}
            </span>
          );
        })()}
      </ViewerStatusItems>

      {presenting && (
        <div
          ref={presentationOverlayRef}
          data-testid="pptx-presentation-overlay"
          onClick={() => {
            if (screenBlank !== 'none') {
              setScreenBlank('none');
            } else {
              onNextSlide();
            }
          }}
          onPointerMove={(e) => {
            if (laserActive) {
              setLaserPos({ x: e.clientX, y: e.clientY });
            }
          }}
          onPointerLeave={() => {
            if (laserActive) setLaserPos(null);
          }}
          className={`fixed inset-0 z-50 flex items-center-safe justify-center-safe overflow-auto bg-black p-4 ${
            laserActive && screenBlank === 'none' ? 'cursor-none' : ''
          }`}
        >
          <div
            style={{
              width: `${Math.round(canvasW * presentScale)}px`,
              height: `${Math.round(canvasH * presentScale)}px`,
            }}
            className="relative shrink-0 overflow-hidden bg-white shadow-2xl"
          >
            <div
              ref={presentSlideStageRef}
              style={{
                width: `${canvasW}px`,
                height: `${canvasH}px`,
                transform: `scale(${presentScale})`,
                transformOrigin: 'top left',
              }}
              className="ov-office-slide ov-office-slide-canvas relative overflow-hidden bg-white text-neutral-900"
              dangerouslySetInnerHTML={{ __html: slideHtmlWithMedia }}
            />
          </div>
          {screenBlank !== 'none' && (
            <div
              data-testid={`pptx-blank-${screenBlank}`}
              aria-hidden="true"
              className={`pointer-events-none fixed inset-0 z-[51] ${
                screenBlank === 'white' ? 'bg-white' : 'bg-black'
              }`}
            />
          )}
          {laserActive && laserPos && screenBlank === 'none' && (
            <div
              data-testid="pptx-laser-pointer"
              aria-hidden="true"
              style={{
                left: `${laserPos.x}px`,
                top: `${laserPos.y}px`,
                transform: 'translate(-50%, -50%)',
              }}
              className="pointer-events-none fixed z-[52] h-3.5 w-3.5 rounded-full bg-red-500 shadow-[0_0_12px_4px_rgba(239,68,68,0.85)]"
            />
          )}
          <div
            onClick={(e) => e.stopPropagation()}
            className="fixed bottom-4 end-4 z-[53] flex items-center gap-1.5 rounded-full bg-black/75 px-3 py-1 text-xs text-white"
          >
            <span className="ov-num font-mono">
              {currentSlideFmt} / {totalSlidesFmt}
            </span>
            <button
              type="button"
              data-testid="pptx-present-black-btn"
              aria-pressed={screenBlank === 'black'}
              title="B"
              onClick={() => setScreenBlank((c) => (c === 'black' ? 'none' : 'black'))}
              className={`rounded px-1.5 py-0.5 font-mono text-[11px] hover:bg-white/20 ${
                screenBlank === 'black' ? 'bg-white/25' : ''
              }`}
            >
              B
            </button>
            <button
              type="button"
              data-testid="pptx-present-white-btn"
              aria-pressed={screenBlank === 'white'}
              title="W"
              onClick={() => setScreenBlank((c) => (c === 'white' ? 'none' : 'white'))}
              className={`rounded px-1.5 py-0.5 font-mono text-[11px] hover:bg-white/20 ${
                screenBlank === 'white' ? 'bg-white/25' : ''
              }`}
            >
              W
            </button>
            <button
              type="button"
              data-testid="pptx-present-laser-btn"
              aria-pressed={laserActive}
              title="L"
              onClick={() =>
                setLaserActive((on) => {
                  if (on) setLaserPos(null);
                  return !on;
                })
              }
              className={`rounded px-1.5 py-0.5 font-mono text-[11px] hover:bg-white/20 ${
                laserActive ? 'bg-red-500/80 text-white' : ''
              }`}
            >
              L
            </button>
            <button
              type="button"
              onClick={() => setPresenting(false)}
              className="rounded px-1.5 py-0.5 hover:bg-white/20"
            >
              Esc
            </button>
          </div>
        </div>
      )}

      <PptxOverviewModal
        open={overviewOpen}
        info={info}
        scannedTitles={scannedTitles}
        activeSlideIndex={slideIndex}
        onSelectSlide={(idx) => onSelectSlide(idx)}
        onClose={() => setOverviewOpen(false)}
      />

      <PptxHandoutPrintModal
        open={handoutPrintOpen}
        docId={docId}
        info={info}
        onClose={() => setHandoutPrintOpen(false)}
      />
    </div>
  );
}
