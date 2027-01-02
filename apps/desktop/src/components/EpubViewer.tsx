import { appendDocRefToCanvas, excerptSource } from '../services/notesBridge';
import { consumePendingViewerJump, subscribeViewerJump, type ViewerJump } from '../utils/viewerJumpBus';
import { contributeContextMenuItems } from '../utils/contextMenuContributions';
import { LAYOUT_OPTIONS } from './epub/EpubTypographyPopover';
import { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { rewriteEpubResourceUrls } from '../services/engineClient';
import { useAppStore } from '../store/appStore';
import { addBookmarkCommand } from '../viewers/bookmarkCapability';
import {
  notifyFindCapabilityChanged,
  type FindCapability,
} from '../viewers/findCapability';
import {
  notifyNavigationCapabilityChanged,
  registerNavigationCapability,
} from '../viewers/navigationCapability';
import { registerPrintCapability } from '../viewers/printCapability';
import { registerPropertiesCapability } from '../viewers/propertiesCapability';
import { DISMISS_PRIORITY, registerDismissible } from '../utils/shortcut';
import { registerZoomFitCapability } from '../viewers/zoomFitCapability';
import {
  registerViewerCommandProvider,
  type ViewerPaletteCommand,
} from '../utils/commandRegistry';
import type { DocOpenResponse, EpubSidebarTab, EpubTocItem } from '../types/engine';
import { printReaderArticle } from '../utils/readerPrint';
import { IconChevronLeft, IconChevronRight, IconClose } from './Icons';
import { ViewerStatusItems } from './ShellSlots';
import { ViewerStepper } from './ViewerStepper';
import { EpubChapterStage } from './epub/EpubChapterStage';
import {
  EpubContinuousStage,
  type EpubContinuousLocate,
  type EpubContinuousPosition,
} from './epub/EpubContinuousStage';
import { EpubFootnotePopover } from './epub/EpubFootnotePopover';
import { EpubImageLightbox } from './epub/EpubImageLightbox';
import { EpubPropertiesModal } from './epub/EpubPropertiesModal';
import { EpubSearchBar } from './epub/EpubSearchBar';
import { EpubSelectionMenu } from './epub/EpubSelectionMenu';
import { EpubSplitPane, type SplitBookmarkSurface } from './epub/EpubSplitPane';
import { EpubTocSidebar } from './epub/EpubTocSidebar';
import { EpubViewerMenu } from './epub/EpubViewerMenu';
import { useEpubAutoScroll } from './epub/useEpubAutoScroll';
import {
  EPUB_MEDIA_OVERLAY_RATES,
  useEpubMediaOverlay,
} from './epub/useEpubMediaOverlay';
import { formatInteger, formatPercent } from './epub/epubFormat';
import {
  COLUMN_GAP,
  DEFAULT_EPUB_FONT_SIZE,
  computeBookProgressPercent,
  captureVisibleAnchor,
} from './epub/epubPagination';
import {
  computeLinearBookProgress,
  estimateBookLocation,
  estimateRemainingMinutes,
  resolveCurrentPrintPage,
  resolveLinearBookRatio,
  resolveReadingTocItem,
} from './epub/epubProgress';
import { wrapEpubChapterHtml } from './epub/epubRoot';
import { useEpubBookmarks } from './epub/useEpubBookmarks';
import { useEpubChapterDecorations } from './epub/useEpubChapterDecorations';
import { useEpubChapterLoader } from './epub/useEpubChapterLoader';
import { useEpubContentInteractions } from './epub/useEpubContentInteractions';
import { useEpubFootnotes } from './epub/useEpubFootnotes';
import { useEpubLayout } from './epub/useEpubLayout';
import { useEpubNavigation } from './epub/useEpubNavigation';
import { useEpubPersistence } from './epub/useEpubPersistence';
import { useEpubPositionState } from './epub/useEpubPositionState';
import { useEpubSearchState, useEpubSearchSync } from './epub/useEpubSearch';
import { useEpubViewState } from './epub/useEpubViewState';
import { recordViewerFirstContentPaint } from '../utils/perfTrace';

interface EpubViewerProps {
  tab: DocOpenResponse;
  onRevealUri?: (uri: string) => void;
  onReloadTab?: (docId: number) => void;
  onOpenWithDefaultApp?: (uri: string) => void;
}

/**
 * EPUB reader. Composes the reader hooks in `./epub/` (their call order is also the order in
 * which their effects run) and lays out the chrome around the reading stage.
 */
export function EpubViewer({
  tab,
}: EpubViewerProps) {
  const { t, i18n } = useTranslation('common');
  const tocSide = useAppStore((s) => s.tocSide);
  const theme = useAppStore((s) => s.theme);
  const zenMode = useAppStore((s) => s.zenMode);
  const viewerRootRef = useRef<HTMLDivElement | null>(null);
  const tocToggleRef = useRef<HTMLButtonElement | null>(null);
  const tocPanelRef = useRef<HTMLElement | null>(null);
  const [sidebarTab, setSidebarTab] = useState<EpubSidebarTab>('toc');
  const [propertiesOpen, setPropertiesOpen] = useState<boolean>(false);
  // Bumped whenever a book frame of the stage has prepared its document: effects that work on the
  // chapter DOM re-run once content can exist in a newly mounted frame (ADR-006).
  const [frameEpoch, bumpFrameEpoch] = useReducer((n: number) => n + 1, 0);

  const view = useEpubViewState(tab);
  const pos = useEpubPositionState(view.savedView, view.initialAnchorSpine);
  const footnotes = useEpubFootnotes();
  const search = useEpubSearchState();
  const loader = useEpubChapterLoader({ tab, view, pos, setFootnote: footnotes.setFootnote });
  const { book, chapter, loadError, isFixedLayout, loadChapter } = loader;

  useEffect(() => {
    if (!chapter) return;
    const rafId = window.requestAnimationFrame(() => {
      recordViewerFirstContentPaint(tab.doc_id);
    });
    return () => window.cancelAnimationFrame(rafId);
  }, [tab.doc_id, chapter]);
  const { layout, writingMode, verticalStepMode, styleMode, tocOpen, setTocOpen } = view;
  const { spineIndex, blockIndex, pageIndex, totalPages } = pos;

  const isPaginated = !isFixedLayout && (layout === 'single' || layout === 'spread');
  const hidePaginatedScrollbar =
    isPaginated && !(writingMode === 'vertical' && verticalStepMode === 'line');

  const layoutApi = useEpubLayout({
    view,
    pos,
    chapter,
    isPaginated,
    hidePaginatedScrollbar,
    searchOpen: search.searchOpen,
    zenMode,
    footnote: footnotes.footnote,
    footnoteOpenedAtRef: footnotes.footnoteOpenedAtRef,
    closeFootnote: footnotes.closeFootnote,
    frameEpoch,
  });

  const processedHtml = useMemo(() => {
    if (!chapter) return '';
    return wrapEpubChapterHtml(rewriteEpubResourceUrls(chapter.html, tab.doc_id), chapter.root);
  }, [chapter, tab.doc_id]);

  const processedCss = useMemo(() => {
    if (!chapter?.css || styleMode !== 'publisher') return '';
    return rewriteEpubResourceUrls(chapter.css, tab.doc_id);
  }, [chapter?.css, styleMode, tab.doc_id]);

  const { chapterAnchors } = useEpubChapterDecorations({
    view,
    contentRef: pos.contentRef,
    chapter,
    processedHtml,
    isFixedLayout,
    isPaginated,
    stageSize: pos.stageSize,
    theme,
    missingAnchorToast: pos.missingAnchorToast,
    setMissingAnchorToast: pos.setMissingAnchorToast,
    staleAnchorToast: pos.staleAnchorToast,
    setStaleAnchorToast: pos.setStaleAnchorToast,
    setLayoutTick: pos.setLayoutTick,
    frameEpoch,
  });

  const navActionsRef = useRef<{
    onFindStep?: (delta: -1 | 1) => void;
    onPrint?: () => void;
    onToggleProperties?: () => void;
    onAddBookmark?: () => boolean;
  }>({});

  const nav = useEpubNavigation({
    docId: tab.doc_id,
    view,
    pos,
    book,
    chapter,
    fxlSpreadSlot: loader.fxlSpreadSlot,
    isPaginated,
    isFixedLayout,
    loadChapter,
    layoutApi,
    closeFootnote: footnotes.closeFootnote,
    setSearchOpen: search.setSearchOpen,
    searchInputRef: search.searchInputRef,
    onFindStep: (delta) => navActionsRef.current.onFindStep?.(delta),
    onPrint: () => navActionsRef.current.onPrint?.(),
    onToggleProperties: () => navActionsRef.current.onToggleProperties?.(),
    onAddBookmark: () => navActionsRef.current.onAddBookmark?.() ?? false,
  });
  const { navigateWithHistory, seekToChapterRatio } = nav;
  const lastScrubHistoryPushTsRef = useRef<number>(0);
  const [scrubPercent, setScrubPercent] = useState<number | null>(null);
  const scrubPointerActiveRef = useRef(false);
  const scrubCancelledRef = useRef(false);

  const epubViewId = useAppStore(
    (s) => s.viewBindings[tab.doc_id]?.viewId ?? `document:${tab.doc_id}`,
  );
  useEffect(() => {
    notifyFindCapabilityChanged();
  }, [search.searchOpen]);

  const findCapRef = useRef<FindCapability>({
    open: () => {},
    toggle: () => {},
    close: () => {},
    step: () => {},
    isOpen: () => false,
  });
  const stableFindCap = useMemo<FindCapability>(
    () => ({
      open: () => findCapRef.current.open(),
      toggle: () => findCapRef.current.toggle(),
      close: () => findCapRef.current.close(),
      step: (delta) => findCapRef.current.step?.(delta),
      isOpen: () => findCapRef.current.isOpen?.() ?? false,
    }),
    [],
  );

  const searchApi = useEpubSearchSync({
    progress: view.progress,
    tab,
    search,
    spineIndex,
    chapter,
    processedHtml,
    processedCss,
    stageRef: pos.stageRef,
    contentRef: pos.contentRef,
    stageWidth: pos.stageSize.w,
    totalPages,
    writingMode,
    footnoteDisplay: view.footnoteDisplay,
    focusElementInStage: layoutApi.focusElementInStage,
    openFootnote: footnotes.openFootnote,
    loadChapter,
    navigateWithHistory: nav.navigateWithHistory,
    pushNavLocation: nav.pushCurrentNavLocation,
    frameEpoch,
    spineCount: book?.spine_count ?? book?.spine.length ?? 0,
    viewId: epubViewId,
    capability: stableFindCap,
  });

  useEpubPersistence({
    docId: tab.doc_id,
    view,
    pos,
    book,
    chapter,
    navBackStack: nav.history.backStack,
    navForwardStack: nav.history.forwardStack,
  });

  const splitSurface = useRef<SplitBookmarkSurface | null>(null);
  const [comparisonActive, setComparisonActive] = useState(false);
  const useComparison = comparisonActive && view.splitOpen && !isFixedLayout && !!splitSurface.current;
  const marks = useEpubBookmarks({
    tab, spine: book?.spine ?? [], ready: !!book && !!chapter, progress:view.progress, setStaleAnchorToast:pos.setStaleAnchorToast,
    surface:useComparison ? 'comparison' : `${layout}:${view.continuousChapters}:${writingMode}:${isFixedLayout}`,
    navigationVersion:loader.navigationVersion,
    currentPosition:() => {
      if (useComparison) return splitSurface.current?.capture() ?? null;
      const article = pos.contentRef.current, stage = pos.stageRef.current;
      if (!article || !stage || chapter?.spine_index !== spineIndex) return null;
      const point = stage.ownerDocument === article.ownerDocument && !isFixedLayout
        ? captureVisibleAnchor(stage, article, writingMode, isPaginated, blockIndex, pos.charOffset, view.verticalDirection)
        : {blockIndex, charOffset:pos.charOffset};
      return {article, spineIndex, chapterTitle:chapter.title, ...point};
    },
    async navigate(loc, action, valid) {
      if (useComparison) return splitSurface.current?.reveal(loc, valid) ?? false;
      const from = nav.currentNavLocation();
      const reached = await loadChapter(loc.spine_index, loc.block_index, loc.fragment ?? null, 'start', loc.char_offset ?? 0, action, null, valid);
      if (!reached || !valid()) return false;
      nav.history.pushLocation(from);
      return true;
    },
  });
  const {bookmarks, bookmarkFeedback} = marks;
  const chooseReadingPane = (comparison: boolean) => { marks.cancelNavigation(); setComparisonActive(comparison); };

  const content = useEpubContentInteractions({
    captureBookmark:marks.captureSelection,
    docId: tab.doc_id,
    book,
    chapter,
    spineIndex,
    blockIndex,
    contentRef: pos.contentRef,
    chapterCacheRef: loader.chapterCacheRef,
    cacheChapter: loader.cacheChapter,
    footnoteDisplay: view.footnoteDisplay,
    styleMode,
    footnotes,
    navigateWithHistory,
  });

  const { footnote, closeFootnote } = footnotes;
  const {
    searchOpen,
    setSearchOpen,
    searchQuery,
    setSearchQuery,
    searchHits,
    searchTruncated,
    activeSearchHitIndex,
    setSearchMaxHits,
  } = search;

  const closeSearch = useCallback(() => {
    setSearchOpen(false);
    setSearchMaxHits(200);
    search.setSearchRegexInvalid(false);
    setSearchQuery('');
    search.setSearchHits([]);
  }, [setSearchOpen, setSearchMaxHits, search, setSearchQuery]);

  const lastSearchQueryRef = useRef<string>('');
  if (searchQuery.trim()) {
    lastSearchQueryRef.current = searchQuery.trim();
  }
  useEffect(() => {
    lastSearchQueryRef.current = '';
  }, [tab.doc_id]);

  const handlePrintEpub = useCallback(() => {
    // The chapter is printed from its own frame, with the frame's print rules.
    printReaderArticle('epub', pos.contentRef.current?.ownerDocument.defaultView ?? window);
  }, [pos.contentRef]);

  navActionsRef.current = {
    onFindStep: (delta) => {
      if (searchOpen) {
        if (searchHits.length > 0) {
          searchApi.jumpToSearchHit(activeSearchHitIndex + delta);
        } else {
          search.searchInputRef.current?.focus();
        }
        return;
      }
      const historyQuery = searchQuery.trim() || lastSearchQueryRef.current;
      if (historyQuery) {
        setSearchOpen(true);
        setSearchQuery(historyQuery);
        return;
      }
      setSearchOpen(true);
      window.setTimeout(() => {
        search.searchInputRef.current?.focus();
        search.searchInputRef.current?.select();
      }, 0);
    },
    onPrint: handlePrintEpub,
    onToggleProperties: () => setPropertiesOpen((v) => !v),
    onAddBookmark: () => {
      if (marks.available) marks.add();
      return marks.available;
    },
  };

  useEffect(() => {
    if (!searchOpen) return;
    return registerDismissible(DISMISS_PRIORITY.BAR, () => {
      closeSearch();
      return true;
    });
  }, [searchOpen, closeSearch]);

  const shellCtrlRef = useRef({
    toggleFind: () => {},
    print: handlePrintEpub,
    openProperties: () => setPropertiesOpen(true),
    isFixedLayout,
    hasBook: Boolean(book),
    hasChapter: Boolean(chapter),
  });
  shellCtrlRef.current = {
    toggleFind: () => {
      setSearchOpen((o) => {
        const next = !o;
        if (next) {
          window.setTimeout(() => {
            search.searchInputRef.current?.focus();
          }, 0);
        }
        return next;
      });
    },
    print: handlePrintEpub,
    openProperties: () => setPropertiesOpen(true),
    isFixedLayout,
    hasBook: Boolean(book),
    hasChapter: Boolean(chapter),
  };

  const isFxlFit = isFixedLayout && view.fxlZoom === 'fit';
  const isFxlActual =
    isFixedLayout && typeof view.fxlZoom === 'number' && Math.abs(view.fxlZoom - 1) < 0.01;
  const hasBook = Boolean(book);
  const hasChapter = Boolean(chapter);

  const openFind = useCallback(() => {
    setSearchOpen(true);
    window.setTimeout(() => {
      search.searchInputRef.current?.focus();
    }, 0);
  }, [setSearchOpen, search.searchInputRef]);

  findCapRef.current = {
    open: openFind,
    toggle: () => shellCtrlRef.current.toggleFind(),
    close: closeSearch,
    step: (delta) => navActionsRef.current.onFindStep?.(delta),
    isOpen: () => searchOpen,
  };

  useLayoutEffect(() => {
    if (!hasChapter) return;
    return registerPrintCapability(epubViewId, {
      print: () => shellCtrlRef.current.print(),
    });
  }, [epubViewId, hasChapter]);

  useLayoutEffect(() => {
    const fitFixedPage = () => view.applyFxlZoom('fit');
    return registerZoomFitCapability(epubViewId, {
      ...(isFixedLayout
        ? {
            fitPage: fitFixedPage,
            fitLabelKeys: { actual_size: 'epub_viewer.fxl_actual_size' },
            actualSize: () => {
              view.applyFxlZoom(1);
            },
            getActiveMode: () =>
              view.fxlZoomRef.current === 'fit'
                ? 'fit_page'
                : Math.abs(view.fxlZoomRef.current - 1) < 0.01
                  ? 'actual_size'
                  : 'custom',
            zoomIn: () => {
              view.stepFxlZoom(1);
            },
            zoomOut: () => {
              view.stepFxlZoom(-1);
            },
            resetZoom: fitFixedPage,
            getZoomLabel: () => {
              const cur = view.fxlZoomRef.current;
              return cur === 'fit'
                ? t('epub_viewer.fxl_zoom_fit_short')
                : formatPercent(i18n.language, cur * 100);
            },
          }
        : {
            zoomIn: () => {
              view.stepFontSize(1);
            },
            zoomOut: () => {
              view.stepFontSize(-1);
            },
            resetZoom: () => {
              view.applyFontSize(DEFAULT_EPUB_FONT_SIZE);
            },
            getZoomLabel: () =>
              formatPercent(
                i18n.language,
                Math.round((view.fontSizeRef.current / DEFAULT_EPUB_FONT_SIZE) * 100),
              ),
          }),
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [epubViewId, isFixedLayout, hasChapter, isFxlFit, isFxlActual, i18n.language, t]);

  const navCapRef = useRef({
    canGoBack: false,
    canGoForward: false,
    goBack: () => {},
    goForward: () => {},
  });
  navCapRef.current = {
    canGoBack: nav.history.canGoBack,
    canGoForward: nav.history.canGoForward,
    goBack: nav.handleGoBack,
    goForward: nav.handleGoForward,
  };

  useEffect(() => {
    notifyNavigationCapabilityChanged();
  }, [nav.history.canGoBack, nav.history.canGoForward]);

  useLayoutEffect(() => {
    if (!hasChapter) return;
    return registerNavigationCapability(epubViewId, {
      canGoBack: () => navCapRef.current.canGoBack,
      canGoForward: () => navCapRef.current.canGoForward,
      goBack: () => navCapRef.current.goBack(),
      goForward: () => navCapRef.current.goForward(),
    });
  }, [epubViewId, hasChapter]);

  useLayoutEffect(() => {
    if (!hasBook) return;
    return registerPropertiesCapability(epubViewId, {
      openProperties: () => shellCtrlRef.current.openProperties(),
      propertiesLabelKey: 'epub_viewer.properties_title',
    });
  }, [epubViewId, hasBook]);

  const paletteCommandsRef = useRef<() => ViewerPaletteCommand[]>(() => []);
  paletteCommandsRef.current = () => {
    if (!book) return [];
    const cmds: ViewerPaletteCommand[] = marks.available ? [
      {
        ...addBookmarkCommand,
        label: t(addBookmarkCommand.label),
        keywords: 'bookmark',
        run: marks.add,
      },
    ] : [];
    if (!isFixedLayout && book.spine_count > 0) {
      cmds.push({
        id: 'epub-split',
        label: t('epub_viewer.split_toggle'),
        keywords: 'split compare',
        run: () => {
          view.setSplitOpen((prev) => {
            if (!prev) {
              view.setSplitSpineIndex(spineIndex);
              view.setSplitFragment(null);
            }
            return !prev;
          });
        },
      });
    }
    return cmds;
  };

  useEffect(() => {
    return registerViewerCommandProvider(tab.doc_id, () => paletteCommandsRef.current());
  }, [tab.doc_id]);

  const hasSidebar = Boolean(
    book && (book.toc.length > 0 || bookmarks.length > 0 || searchHits.length > 0),
  );

  const closeToc = () => {
    setTocOpen(false);
    tocToggleRef.current?.focus({ preventScroll: true });
  };

  const closeTocWhenOverlay = () => {
    if (tocPanelRef.current && getComputedStyle(tocPanelRef.current).position === 'absolute') {
      closeToc();
    }
  };

  function handleTocClick(item: EpubTocItem) {
    navigateWithHistory(item.spine_index, 0, item.fragment);
    closeTocWhenOverlay();
  }

  const intraChapterProgress = isPaginated
    ? totalPages <= 1
      ? 0
      : Math.min(1, Math.max(0, pageIndex / (totalPages - 1)))
    : pos.scrollRatio;
  const bookProgress = book
    ? computeLinearBookProgress(book.spine, spineIndex, intraChapterProgress)
    : null;
  const bookProgressPct = book
    ? computeBookProgressPercent(book.spine, spineIndex, intraChapterProgress)
    : 0;
  const bookLocation = book
    ? estimateBookLocation(book.spine, spineIndex, intraChapterProgress)
    : null;
  const remainingMinutes = bookProgress
    ? estimateRemainingMinutes(bookProgress.totalBytes, bookProgress.completedBytes)
    : null;
  const currentPrintPage = book
    ? resolveCurrentPrintPage(
        book.page_list,
        spineIndex,
        pos.contentRef.current,
        pos.stageRef.current,
        writingMode,
        isPaginated,
        view.verticalDirection,
      )
    : null;

  const locale = i18n.language;
  const pageIndicatorLabel = t('epub_viewer.page_indicator', {
    current: formatInteger(locale, pageIndex + 1),
    total: formatInteger(locale, totalPages),
  });
  const displayProgressPct = scrubPercent ?? bookProgressPct;
  const bookProgressLabel = formatPercent(locale, displayProgressPct);

  // EPUB-02: auto-scroll reading; see useEpubAutoScroll for stop rules.
  const continuousChapters = view.continuousChapters;
  const bookHasFixedSpine = Boolean(
    book && (book.rendition_layout === 'pre-paginated'
      || book.spine.some((s) => s.properties.split(/\s+/).includes('rendition:layout-pre-paginated'))),
  );
  const canContinuous = Boolean(
    book && layout === 'scroll' && writingMode === 'horizontal' && !bookHasFixedSpine && !isFixedLayout,
  );
  const continuousActive = continuousChapters && canContinuous;
  const continuousSequence = useMemo(() => {
    if (!book) return [];
    const linear = book.spine.filter((s) => s.linear !== false).map((s) => s.index);
    const seq = linear.length > 0 ? linear : book.spine.map((s) => s.index);
    if (!seq.includes(spineIndex)) {
      // Explicitly targeted non-linear chapter: include it so it can be shown, without
      // letting ordinary scrolling enter other non-linear chapters.
      return [...seq, spineIndex].sort((a, b) => a - b);
    }
    return seq;
  }, [book, spineIndex]);
  const [continuousLocate, setContinuousLocate] = useState<EpubContinuousLocate | null>(null);
  // Resolve the visible entry after layout. Keep navigation targets and saved anchors independent.
  const chapterToc = useMemo(
    () => book?.toc.filter((item) => item.spine_index === spineIndex) ?? [],
    [book, spineIndex],
  );
  const [readingItem, setReadingItem] = useState<EpubTocItem | null>(null);
  useEffect(() => {
    if (chapterToc.length < 2) return;
    setReadingItem(resolveReadingTocItem(
      chapterToc, pos.contentRef.current, pos.stageRef.current, pos.activeFragment,
      writingMode, isPaginated, view.verticalDirection,
    ));
  }, [
    chapterToc, chapter, frameEpoch, continuousActive, continuousLocate, pos.layoutTick,
    pos.contentRef, pos.stageRef, pos.activeFragment, blockIndex, pageIndex, pos.scrollRatio,
    pos.stageSize, writingMode, isPaginated, view.verticalDirection,
  ]);
  const currentTocItem = chapterToc.length === 1
    ? chapterToc[0]
    : readingItem?.spine_index === spineIndex ? readingItem : null;
  // The engine falls back to the OPF item id when no heading is available.
  const fallbackTitle = chapterToc.length === 0 && chapter?.spine_index === spineIndex
    && chapter.title !== book?.spine[spineIndex]?.id ? chapter.title : '';
  const readingTitle = currentTocItem?.title || fallbackTitle;
  const liveLocationLabel = readingTitle || book?.title || '';

  const continuousLocateSeqRef = useRef(0);
  const passiveSpineRef = useRef<number | null>(null);
  const wasContinuousActiveRef = useRef(false);
  const requestContinuousLocate = useCallback((ratio?: number | null) => {
    continuousLocateSeqRef.current += 1;
    setContinuousLocate({
      seq: continuousLocateSeqRef.current,
      spineIndex: pos.spineIndex,
      ratio: ratio ?? pos.pendingRatioRef.current,
      blockIndex: pos.pendingBlockRef.current ?? pos.blockIndex,
      charOffset: pos.pendingCharOffsetRef.current ?? pos.charOffset,
      fragment: pos.pendingFragmentRef.current ?? pos.activeFragment,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pos.spineIndex, pos.blockIndex, pos.charOffset, pos.activeFragment]);
  // Entering continuous mode (toggle, restore, mode re-entry) lands on the current anchor.
  useEffect(() => {
    if (continuousActive && !wasContinuousActiveRef.current) {
      requestContinuousLocate(pos.scrollRatio);
    }
    wasContinuousActiveRef.current = continuousActive;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [continuousActive]);
  // External jumps (TOC/search/scrub/history/bookmark) reposition the stage; passive
  // scroll-driven chapter changes do not.
  const prevSpineForLocateRef = useRef(spineIndex);
  useEffect(() => {
    const prev = prevSpineForLocateRef.current;
    prevSpineForLocateRef.current = spineIndex;
    if (!continuousActive || prev === spineIndex) return;
    if (passiveSpineRef.current === spineIndex) {
      passiveSpineRef.current = null;
      return;
    }
    requestContinuousLocate();
  }, [spineIndex, continuousActive, requestContinuousLocate]);
  // Same-chapter jumps surface as layout ticks from the loader.
  const prevLayoutTickRef = useRef(pos.layoutTick);
  useEffect(() => {
    const prev = prevLayoutTickRef.current;
    prevLayoutTickRef.current = pos.layoutTick;
    if (continuousActive && pos.layoutTick !== prev) requestContinuousLocate();
  }, [pos.layoutTick, continuousActive, requestContinuousLocate]);
  const handleContinuousPosition = useCallback((p: EpubContinuousPosition) => {
    view.progress.accept();
    if (p.spineIndex !== pos.spineIndex) {
      passiveSpineRef.current = p.spineIndex;
      pos.setSpineIndex(p.spineIndex);
      pos.setActiveFragment(null);
    }
    if (p.blockIndex !== pos.blockIndex) pos.setBlockIndex(p.blockIndex);
    if (p.charOffset !== pos.charOffset) pos.setCharOffset(p.charOffset);
    pos.setScrollRatio(p.intraRatio);
    pos.stableAnchorRef.current = {
      spineIndex: p.spineIndex,
      blockIndex: p.blockIndex,
      charOffset: p.charOffset,
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pos.spineIndex, pos.blockIndex, pos.charOffset, view.progress]);
  // Auto-scroll only drives a vertically scrolling reflowable stage: paginated,
  // vertical-writing (horizontal scroll axis) and fixed-layout chapters have no
  // meaningful scrollTop progression. Continuous mode shares the stage and
  // crosses chapters, so only the book end stops it there.
  const canAutoScroll = layout === 'scroll' && writingMode === 'horizontal' && !isFixedLayout;
  const {
    active: autoScrollActive,
    speed: autoScrollSpeed,
    toggle: toggleAutoScroll,
    stop: stopAutoScroll,
    setSpeed: setAutoScrollSpeed,
  } = useEpubAutoScroll({
    stageRef: pos.stageRef,
    enabled: canAutoScroll,
    docId: tab.doc_id,
    spineIndex,
    stopOnSpineChange: !continuousActive,
  });

  // EPUB-05: SMIL narration. Only books declaring overlays show controls; starting
  // playback stops auto-scroll and leaves continuous mode (highlight targets the
  // single-chapter stage), and starting auto-scroll pauses narration.
  const hasMediaOverlay = Boolean(book?.spine.some((s) => s.has_media_overlay));
  const mediaOverlay = useEpubMediaOverlay({
    docId: tab.doc_id,
    spineIndex,
    contentRef: pos.contentRef,
    frameEpoch,
    onJumpToSegment: (targetSpine, fragment) => {
      void loadChapter(targetSpine, 0, fragment, 'start');
    },
    onPlaybackStart: () => {
      stopAutoScroll();
      if (continuousActive) view.setContinuousChapters(false);
    },
    onRevealElement: (el) => {
      const stage = pos.stageRef.current;
      const width = stage?.clientWidth || pos.stageSize.w;
      const pageStride =
        writingMode === 'horizontal'
          ? Math.max(240, width) + COLUMN_GAP
          : Math.max(200, width);
      layoutApi.focusElementInStage(el, Math.max(1, pos.totalPages), pageStride);
    },
  });

  // Excerpt cards point at the same positions as bookmarks and are shown the same way.
  const revealAnchorRef = useRef(marks.revealAnchor);
  revealAnchorRef.current = marks.revealAnchor;
  const chapterReady = Boolean(book && chapter);
  useEffect(() => {
    if (!chapterReady) return;
    const applyJump = (jump: ViewerJump | null) => { if (jump) revealAnchorRef.current(jump.anchor); };
    applyJump(consumePendingViewerJump(tab.uri, tab.doc_id));
    return subscribeViewerJump(tab.uri, applyJump, tab.doc_id);
  }, [chapterReady, tab.doc_id, tab.uri]);

  // EPUB-01: pointer drag only previews the target percent; the jump (and its single
  // history entry) commits on release, and Esc / pointercancel abandons it. Keyboard
  // adjustments commit immediately, coalescing held-key repeats into one history entry.
  const commitScrubProgress = useCallback(
    (percent: number, forcePushHistory: boolean) => {
      if (!book || !Number.isFinite(percent) || percent === bookProgressPct) return;
      stopAutoScroll();
      const target = resolveLinearBookRatio(book.spine, percent / 100);
      const now = Date.now();
      const shouldPushHistory =
        forcePushHistory || now - lastScrubHistoryPushTsRef.current > 800;
      if (shouldPushHistory) lastScrubHistoryPushTsRef.current = now;
      seekToChapterRatio(target.spineIndex, target.intraRatio, shouldPushHistory);
    },
    [book, bookProgressPct, seekToChapterRatio, stopAutoScroll],
  );

  return (
    <div
      ref={viewerRootRef}
      data-testid="epub-viewer-root"
      onContextMenu={e => {
        if (!e.defaultPrevented && !isFixedLayout && chapter) contributeContextMenuItems(LAYOUT_OPTIONS.map(option => ({
          id: 'layout-' + option.id, group: { id: 'layout', label: t('epub_viewer.section_layout') },
          label: t(option.key) + (layout === option.id ? ' ✓' : ''),
          run: () => nav.handleLayoutChange(option.id),
        })));
      }}
      className="relative flex min-h-0 flex-1 flex-col"
    >
      <EpubViewerMenu
        docId={tab.doc_id}
        view={view}
        nav={nav}
        book={book}
        chapter={chapter}
        spineIndex={spineIndex}
        isFixedLayout={isFixedLayout}
        isPaginated={isPaginated}
        loadChapter={loadChapter}
      />

      {chapter && book && (
        <div data-testid="epub-live-status" className="sr-only" aria-live="polite">
          {isPaginated
            ? t('epub_viewer.live_location_page', {
                location: liveLocationLabel,
                page: pageIndicatorLabel,
              })
            : liveLocationLabel}
        </div>
      )}

      {searchOpen && (
        <EpubSearchBar
          inputRef={search.searchInputRef}
          query={searchQuery}
          recentQueries={search.searchHistory}
          caseSensitive={search.searchCaseSensitive}
          wholeWord={search.searchWholeWord}
          useRegex={search.searchUseRegex}
          regexInvalid={search.searchRegexInvalid}
          scope={search.searchScope}
          searching={search.searching}
          searchProgress={search.searchProgress}
          hitCount={searchHits.length}
          totalCount={search.searchTotalHits}
          truncated={searchTruncated}
          activeIndex={activeSearchHitIndex}
          onQueryChange={searchApi.resetSearchCapAndQuery}
          onToggleCaseSensitive={() => {
            setSearchMaxHits(200);
            const next = !search.searchCaseSensitive;
            search.setSearchCaseSensitive(next);
            search.persistSearchPrefs({ caseSensitive: next });
          }}
          onToggleWholeWord={() => {
            setSearchMaxHits(200);
            const next = !search.searchWholeWord;
            search.setSearchWholeWord(next);
            search.persistSearchPrefs({ wholeWord: next });
          }}
          onToggleRegex={() => {
            setSearchMaxHits(200);
            const next = !search.searchUseRegex;
            search.setSearchUseRegex(next);
            search.persistSearchPrefs({ useRegex: next });
          }}
          onLoadMore={searchApi.handleLoadMoreSearch}
          onToggleScope={() => {
            setSearchMaxHits(200);
            const next = search.searchScope === 'book' ? 'chapter' : 'book';
            search.setSearchScope(next);
            search.persistSearchPrefs({ scope: next });
          }}
          onStepHit={(delta) => searchApi.jumpToSearchHit(activeSearchHitIndex + delta)}
          onOpenResultsSidebar={() => {
            setSidebarTab('search');
            setTocOpen(true);
          }}
          onClose={closeSearch}
        />
      )}

      {chapter && loadError && (
        <div
          data-testid="epub-load-error"
          role="alert"
          className="flex items-center justify-between gap-2 border-b border-[var(--ov-border)] bg-[var(--ov-surface)] px-3 py-1.5 text-xs"
        >
          <span className="min-w-0 flex-1 break-words text-[var(--ov-danger)]">
            {loadError.message}
          </span>
          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              data-testid="epub-load-retry"
              onClick={loadError.retry}
              className="rounded border border-[var(--ov-border)] bg-[var(--ov-bg)] px-2 py-0.5 text-[11px] font-medium text-[var(--ov-fg)] hover:border-[var(--ov-fg)]"
            >
              {t('app_shell.reload_file')}
            </button>
            <button
              type="button"
              data-testid="epub-load-error-dismiss"
              aria-label={t('epub_viewer.close')}
              onClick={() => loader.setLoadError(null)}
              className="ov-btn-ghost h-5 px-1.5 text-xs"
            >
              <IconClose size={12} />
            </button>
          </div>
        </div>
      )}

      {/* On-Demand Edge-Arrow Sidebar (Contents / Bookmarks / Search) + Reading Stage */}
      <div
        className="ov-md-stage relative flex min-h-0 flex-1 overflow-hidden"
        data-side={tocSide}
        data-open={!zenMode && tocOpen && hasSidebar}
        onKeyDown={(e) => {
          if (e.key === 'Escape' && tocPanelRef.current) {
            e.preventDefault();
            e.stopPropagation();
            closeToc();
          }
        }}
      >
        {!zenMode && hasSidebar && (
          <button
            ref={tocToggleRef}
            type="button"
            data-testid="epub-toc-toggle-btn"
            className="ov-md-toc-handle"
            aria-expanded={tocOpen}
            aria-controls={tocOpen ? `epub-toc-${tab.doc_id}` : undefined}
            aria-label={t(tocOpen ? 'epub_viewer.toc_close' : 'epub_viewer.toc_open')}
            title={t(tocOpen ? 'epub_viewer.toc_close' : 'epub_viewer.toc_open')}
             onClick={() => { view.progress.accept(); setTocOpen((o) => !o); }}
          >
            {(tocSide === 'left') !== tocOpen ? <IconChevronRight /> : <IconChevronLeft />}
          </button>
        )}

        {!zenMode && tocOpen && book && hasSidebar && (
          <EpubTocSidebar
            docId={tab.doc_id}
            book={book}
            fallbackTitle={tab.metadata.title}
            activeItem={currentTocItem}
            sidebarTab={sidebarTab}
            onChangeSidebarTab={setSidebarTab}
            bookmarks={bookmarks}
            onAddCurrentBookmark={marks.available ? marks.add : undefined}
            onSelectBookmark={marks.select}
            onDeleteBookmark={marks.remove}
            bookmarkReview={marks.review}
            searchHits={searchHits}
            searchTruncated={searchTruncated}
            onLoadMoreSearch={searchApi.handleLoadMoreSearch}
            activeSearchHitIndex={activeSearchHitIndex}
            onSelectSearchHit={(idx) => searchApi.jumpToSearchHit(idx)}
            chapterAnchors={chapterAnchors}
            onSelectChapterAnchor={(blk) => {
              navigateWithHistory(spineIndex, blk, null);
              closeTocWhenOverlay();
            }}
            panelRef={tocPanelRef}
            onSelectToc={handleTocClick}
          />
        )}

        <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
          onPointerDownCapture={() => chooseReadingPane(false)} onWheelCapture={() => chooseReadingPane(false)}
          onFocusCapture={() => chooseReadingPane(false)}>
          {pos.missingAnchorToast && (
            <div
              data-testid="epub-missing-anchor-toast"
              role="status"
              className="border-b border-[var(--ov-border-subtle)] bg-[var(--ov-surface)] px-4 py-1 text-[11px] text-[var(--ov-muted)]"
            >
              {t('epub_viewer.missing_anchor_hint')}
            </div>
          )}
          {pos.staleAnchorToast && (
            <div
              data-testid="epub-stale-anchor-toast"
              role="status"
              className="border-b border-[var(--ov-border-subtle)] bg-[var(--ov-surface)] px-4 py-1 text-[11px] text-[var(--ov-warn,var(--ov-muted))]"
            >
              {t('epub_viewer.stale_anchor_hint')}
            </div>
          )}
          {bookmarkFeedback && (
            <div
              data-testid="epub-bookmark-toast"
              role="status"
              className={`border-b border-[var(--ov-border-subtle)] bg-[var(--ov-surface)] px-4 py-1 text-[11px] ${
                bookmarkFeedback === 'failed' || bookmarkFeedback === 'jump_failed'
                  ? 'text-[var(--ov-danger,var(--ov-warn))]'
                  : 'text-[var(--ov-muted)]'
              }`}
            >
              {t(`epub_viewer.toast_bookmark_${bookmarkFeedback}`)}
            </div>
          )}
          {!zenMode && chapter && book && (
            <div
              data-testid="epub-running-header"
              className="ov-epub-header flex h-6 shrink-0 items-center justify-between gap-3 border-b border-[var(--ov-border-subtle)]/50 px-4 text-[11px] text-[var(--ov-muted)]"
            >
              <div className="flex min-w-0 items-center gap-2">
                <span className="truncate font-medium text-[var(--ov-fg)]/80">
                  {readingTitle && book.title && book.title !== readingTitle
                    ? t('epub_viewer.book_chapter_title', {
                        book: book.title,
                        chapter: readingTitle,
                      })
                    : liveLocationLabel}
                </span>
                {chapter.linear === false && (
                  <span
                    data-testid="epub-non-linear-badge"
                    className="shrink-0 rounded border border-[var(--ov-border-subtle)] bg-[var(--ov-surface)] px-1.5 text-[10px]"
                  >
                    {t('epub_viewer.non_linear_badge')}
                  </span>
                )}
              </div>
              <span className="ov-num shrink-0 font-mono text-[10px]">
                {isPaginated
                  ? t('epub_viewer.page_progress_compact', {
                      current: formatInteger(locale, pageIndex + 1),
                      total: formatInteger(locale, totalPages),
                      percent: bookProgressLabel,
                    })
                  : bookProgressLabel}
              </span>
            </div>
          )}

          {continuousActive && book ? (
            <EpubContinuousStage
              docId={tab.doc_id}
              book={book}
              activeSpineIndex={spineIndex}
              view={view}
              sequence={continuousSequence}
              locate={continuousLocate}
              onActiveChapterChange={() => {}}
              onReadingPosition={handleContinuousPosition}
              onChapterContent={loader.syncContinuousChapter}
              contentHandlers={content.contentHandlers}
              bookLanguage={book.language}
              onFrameReady={bumpFrameEpoch}
              stageRef={pos.stageRef}
              contentRef={pos.contentRef}
            />
          ) : (
            <EpubChapterStage
              docId={tab.doc_id}
              view={view}
              stageRef={pos.stageRef}
              contentRef={pos.contentRef}
              chapter={chapter}
              bookLanguage={book?.language}
              loadError={loadError}
              processedHtml={processedHtml}
              processedCss={processedCss}
              fxlPartnerChapter={loader.fxlPartnerChapter}
              fxlVisualOrder={loader.fxlSpreadSlot?.visualOrder ?? 'ltr'}
              isFixedLayout={isFixedLayout}
              isPaginated={isPaginated}
              hidePaginatedScrollbar={hidePaginatedScrollbar}
              stageSize={pos.stageSize}
              trackWidth={pos.trackWidth}
              contentHandlers={content.contentHandlers}
              onStageClick={nav.handleStageClick}
              onStagePointerDown={nav.handleStagePointerDown}
              onStagePointerMove={nav.handleStagePointerMove}
              onStagePointerUp={nav.handleStagePointerUp}
              onStagePointerCancel={nav.handleStagePointerCancel}
              onStageScroll={layoutApi.handleStageScroll}
              onStageWheel={nav.handleWheelPageTurn}
              onStageLoad={() => {
                if (isPaginated) pos.setLayoutTick((n) => n + 1);
              }}
              onFrameReady={bumpFrameEpoch}
              loadChapter={loadChapter}
            />
          )}
        </div>
        {view.splitOpen && book && !isFixedLayout && !continuousActive && (
          <EpubSplitPane
            bookmarkRef={splitSurface} onInteract={() => chooseReadingPane(true)}
            selectionHandlers={{onContextMenu:content.contentHandlers.onContextMenu, onKeyDown:content.contentHandlers.onKeyDown}}
            docId={tab.doc_id}
            book={book}
            splitSpineIndex={view.splitSpineIndex}
            splitFragment={view.splitFragment}
            mainSpineIndex={spineIndex}
            theme={theme}
            styleMode={styleMode}
            fontSize={view.fontSize}
            lineHeight={view.lineHeight}
            fontFamily={view.fontFamily}
            textAlign={view.textAlign}
            paragraphSpacing={view.paragraphSpacing}
            fontWeight={view.fontWeight}
            hyphens={view.hyphens}
            letterSpacing={view.letterSpacing}
            wordSpacing={view.wordSpacing}
            paragraphIndent={view.paragraphIndent}
            measureWidth={view.measureWidth}
            padPx={view.padPx}
            showRuby={view.showRuby}
            loadChapterForSplit={loader.loadChapterForSplit}
            onChangeSplitLocation={(idx, frag) => {
              view.setSplitSpineIndex(idx);
              view.setSplitFragment(frag);
            }}
            onSyncFromMain={() => {
              view.setSplitSpineIndex(spineIndex);
              view.setSplitFragment(pos.activeFragment);
            }}
            onJumpMainToSplit={() => {
              navigateWithHistory(view.splitSpineIndex, 0, view.splitFragment);
            }}
            onClose={() => { chooseReadingPane(false); view.setSplitOpen(false); }}
          />
        )}
      </div>

      {/* Bottom Interactive Book Progress Scrubber (EPUB-01) & Auto-Scroll Controls (EPUB-02) */}
      {book && (
        <div
          data-testid="epub-progress-bar"
          title={bookProgressLabel}
          className="flex shrink-0 items-center gap-2 border-t border-[var(--ov-border-subtle)]/50 bg-[var(--ov-chrome)] px-3 py-1 text-[11px] text-[var(--ov-muted)]"
        >
          <div className="relative flex min-w-0 flex-1 items-center">
            <div
              className="pointer-events-none absolute inset-x-0 h-[3px] rounded-full bg-[var(--ov-border-subtle)]/60"
              aria-hidden="true"
            >
              <div
                className="h-full rounded-full bg-[var(--ov-log-info)] transition-[width] duration-100"
                style={{ width: `${displayProgressPct}%` }}
              />
            </div>
            <input
              type="range"
              min={0}
              max={100}
              step={1}
              value={displayProgressPct}
              data-testid="epub-progress-slider"
              aria-label={t('epub_viewer.progress_slider_label')}
              aria-valuetext={bookProgressLabel}
              onPointerDown={() => {
                scrubPointerActiveRef.current = true;
                scrubCancelledRef.current = false;
              }}
              onChange={(e) => {
                const value = Number(e.target.value);
                if (scrubPointerActiveRef.current) {
                  if (!scrubCancelledRef.current) setScrubPercent(value);
                } else {
                  commitScrubProgress(value, false);
                }
              }}
              onPointerUp={(e) => {
                const cancelled = scrubCancelledRef.current;
                const preview = scrubPercent;
                scrubPointerActiveRef.current = false;
                scrubCancelledRef.current = false;
                setScrubPercent(null);
                if (!cancelled) {
                  commitScrubProgress(preview ?? Number(e.currentTarget.value), true);
                }
              }}
              onPointerCancel={() => {
                scrubPointerActiveRef.current = false;
                scrubCancelledRef.current = false;
                setScrubPercent(null);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Escape' && scrubPointerActiveRef.current) {
                  e.preventDefault();
                  e.stopPropagation();
                  scrubCancelledRef.current = true;
                  setScrubPercent(null);
                }
              }}
              className="relative z-10 h-3 w-full cursor-pointer opacity-0 focus-visible:opacity-100"
            />
          </div>
          <span className="ov-num shrink-0 font-mono text-[10px]">{bookProgressLabel}</span>
          {hasMediaOverlay && (
            <div className="flex shrink-0 items-center gap-1" data-testid="epub-media-overlay-controls">
              <button
                type="button"
                data-testid="epub-media-overlay-prev"
                aria-label={t('epub_viewer.media_overlay_prev')}
                onClick={(e) => {
                  e.stopPropagation();
                  mediaOverlay.step(-1);
                }}
                className="ov-btn-ghost px-1.5 py-0.5 text-[10px]"
              >
                {t('epub_viewer.media_overlay_prev')}
              </button>
              <button
                type="button"
                data-testid="epub-media-overlay-toggle"
                aria-pressed={mediaOverlay.status === 'playing'}
                onClick={(e) => {
                  e.stopPropagation();
                  mediaOverlay.toggle();
                }}
                className={`ov-btn-ghost px-1.5 py-0.5 text-[10px] ${mediaOverlay.status === 'playing' ? 'ov-btn-ghost-active' : ''}`}
              >
                {mediaOverlay.status === 'playing'
                  ? t('epub_viewer.media_overlay_pause')
                  : mediaOverlay.status === 'loading'
                    ? t('epub_viewer.media_overlay_loading')
                    : t('epub_viewer.media_overlay_play')}
              </button>
              <button
                type="button"
                data-testid="epub-media-overlay-next"
                aria-label={t('epub_viewer.media_overlay_next')}
                onClick={(e) => {
                  e.stopPropagation();
                  mediaOverlay.step(1);
                }}
                className="ov-btn-ghost px-1.5 py-0.5 text-[10px]"
              >
                {t('epub_viewer.media_overlay_next')}
              </button>
              <select
                data-testid="epub-media-overlay-rate"
                aria-label={t('epub_viewer.media_overlay_rate')}
                value={mediaOverlay.rate}
                onChange={(e) => mediaOverlay.setRate(Number(e.target.value))}
                className="rounded border border-[var(--ov-border-subtle)] bg-[var(--ov-bg)] px-1 py-0.5 font-mono text-[10px] text-[var(--ov-fg)]"
              >
                {EPUB_MEDIA_OVERLAY_RATES.map((r) => (
                  <option key={r} value={r}>{r}×</option>
                ))}
              </select>
              <span aria-live="polite" className="ov-num max-w-40 truncate font-mono text-[10px]">
                {mediaOverlay.status === 'error'
                  ? t('epub_viewer.media_overlay_unavailable')
                  : mediaOverlay.segmentCount > 0 && mediaOverlay.segmentIndex >= 0
                    ? t('epub_viewer.media_overlay_progress', {
                        current: mediaOverlay.segmentIndex + 1,
                        total: mediaOverlay.segmentCount,
                      })
                    : t('epub_viewer.media_overlay_badge')}
              </span>
            </div>
          )}
          {canAutoScroll && (
            <div className="flex shrink-0 items-center gap-1">
              <button
                type="button"
                data-testid="epub-autoscroll-toggle"
                aria-pressed={autoScrollActive}
                onClick={(e) => {
                  e.stopPropagation();
                  if (!autoScrollActive && mediaOverlay.status === 'playing') {
                    mediaOverlay.toggle();
                  }
                  toggleAutoScroll();
                }}
                className={`ov-btn-ghost px-1.5 py-0.5 text-[10px] ${autoScrollActive ? 'ov-btn-ghost-active' : ''}`}
              >
                {autoScrollActive ? t('epub_viewer.autoscroll_pause') : t('epub_viewer.autoscroll_toggle')}
              </button>
              <select
                data-testid="epub-autoscroll-speed"
                aria-label={t('epub_viewer.autoscroll_speed')}
                value={autoScrollSpeed}
                onChange={(e) => setAutoScrollSpeed(Number(e.target.value))}
                className="rounded border border-[var(--ov-border-subtle)] bg-[var(--ov-bg)] px-1 py-0.5 font-mono text-[10px] text-[var(--ov-fg)]"
              >
                {[1, 2, 3, 4, 5].map((sp) => (
                  <option key={sp} value={sp}>{sp}×</option>
                ))}
              </select>
              {canContinuous && (
                <button
                  type="button"
                  data-testid="epub-continuous-toggle"
                  aria-pressed={continuousChapters}
                  onClick={(e) => {
                    e.stopPropagation();
                    stopAutoScroll();
                    view.progress.accept();
                    if (!continuousChapters) view.setSplitOpen(false);
                    view.setContinuousChapters(!continuousChapters);
                  }}
                  className={`ov-btn-ghost px-1.5 py-0.5 text-[10px] ${continuousChapters ? 'ov-btn-ghost-active' : ''}`}
                >
                  {t('epub_viewer.continuous_chapters_toggle')}
                </button>
              )}
            </div>
          )}
        </div>
      )}

      {footnote && (
        <EpubFootnotePopover
          docId={tab.doc_id}
          footnote={footnote}
          boundsRef={viewerRootRef}
          readerFontSize={view.fontSize}
          readerLineHeight={view.lineHeight}
          readerFontFamily={view.fontFamily}
          readerTextAlign={view.textAlign}
          readerParagraphSpacing={view.paragraphSpacing}
          readerFontWeight={view.fontWeight}
          readerLetterSpacing={view.letterSpacing}
          readerWordSpacing={view.wordSpacing}
          readerParagraphIndent={view.paragraphIndent}
          onJumpToSource={() => {
            const targetSpine = footnote.targetSpine;
            const targetFragment = footnote.targetFragment;
            closeFootnote(false);
            navigateWithHistory(targetSpine, 0, targetFragment);
          }}
          onOpenInSplit={
            book && !isFixedLayout
              ? () => {
                  view.setSplitSpineIndex(footnote.targetSpine);
                  view.setSplitFragment(footnote.targetFragment);
                  view.setSplitOpen(true);
                  closeFootnote(false);
                }
              : undefined
          }
          onNavigateLink={(href, anchorEl) => {
            if (href.startsWith('#ov-epub-link:') && book) {
              const targetRaw = href.slice('#ov-epub-link:'.length);
              const [pathPart, fragPart] = targetRaw.split('#');
              const targetSpine = book.spine.findIndex(
                (s) => s.href.toLowerCase() === pathPart.toLowerCase(),
              );
              if (targetSpine >= 0) {
                if (fragPart) {
                  void content.tryOpenFootnote(anchorEl, targetSpine, fragPart).then((opened) => {
                    if (!opened) {
                      closeFootnote(false);
                      navigateWithHistory(targetSpine, 0, fragPart);
                    }
                  });
                } else {
                  closeFootnote(false);
                  navigateWithHistory(targetSpine, 0, null);
                }
              }
            } else if (href.startsWith('#') && href.length > 1) {
              const frag = href.slice(1);
              void content.tryOpenFootnote(anchorEl, footnote.targetSpine, frag).then((opened) => {
                if (!opened) {
                  closeFootnote(false);
                  navigateWithHistory(footnote.targetSpine, 0, frag);
                }
              });
            }
          }}
          onClose={() => closeFootnote(true)}
          onPointerEnter={
            footnote.trigger === 'hover' ? footnotes.cancelFootnoteHoverClose : undefined
          }
          onPointerLeave={
            footnote.trigger === 'hover' ? footnotes.scheduleFootnoteHoverClose : undefined
          }
        />
      )}

      {content.lightboxMedia && (
        <EpubImageLightbox
          docId={tab.doc_id}
          media={content.lightboxMedia}
          onClose={() => content.setLightboxMedia(null)}
        />
      )}

      {book && (
        <EpubPropertiesModal
          open={propertiesOpen}
          docId={tab.doc_id}
          book={book}
          fallbackTitle={tab.metadata.title}
          fileSizeBytes={tab.metadata.size_bytes}
          onClose={() => setPropertiesOpen(false)}
        />
      )}

      <EpubSelectionMenu
        menu={content.selectionMenu}
        onCopy={(txt) => void navigator.clipboard?.writeText(txt)}
        onCopyCitation={(m) => {
          const title = book?.title || tab.metadata.title;
          const cfi = m.bookmark?.anchor.kind === 'epub_cfi' ? m.bookmark.anchor.cfi : null;
          void navigator.clipboard?.writeText(
            t(cfi ? 'epub_viewer.citation_format' : 'epub_viewer.citation_without_location',
              { text: m.text, title, chapter: m.chapterTitle ?? '', cfi }),
          );
        }}
        onSearchSelection={(txt) => {
          setSearchOpen(true);
          setSearchQuery(txt);
        }}
        onAddBookmark={marks.available && content.selectionMenu?.bookmark ? m => {
          if (m.bookmark) marks.addSelection(m.bookmark, () => { setSidebarTab('bookmarks'); setTocOpen(true); });
        } : undefined}
        onExcerptToCanvas={(m) => {
          const clean = m.text.slice(0, 2000);
          if (!clean.trim()) return;
          void appendDocRefToCanvas({
            title: tab.metadata.title,
            ...excerptSource(tab),
            sourceUri: tab.uri,
            viewerKind: 'epub',
            excerpt: clean,
            lineHint: null,
            anchor: m.bookmark?.anchor ?? null,
            defaults: {
              defaultNotebookTitle: t('notes.default_notebook'),
              defaultSectionTitle: t('notes.default_section'),
              defaultPageTitle: t('notes.default_page'),
            },
          });
        }}
        onClose={() => content.setSelectionMenu(null)}
      />

      {/* Document-Specific Bottom Status Items (Shared Stepper + Progress) */}
      <ViewerStatusItems>
        {book && (
          <>
            {isPaginated || view.writingMode === 'vertical' ? (
              <>
                <ViewerStepper
                  prevLabel={t('epub_viewer.prev_page')}
                  nextLabel={t('epub_viewer.next_page')}
                  label={pageIndicatorLabel}
                  canPrev={Boolean(
                    (isPaginated && pageIndex > 0) ||
                      (chapter && chapter.prev_index !== null) ||
                      view.writingMode === 'vertical',
                  )}
                  canNext={Boolean(
                    (isPaginated && pageIndex < totalPages - 1) ||
                      (chapter && chapter.next_index !== null) ||
                      view.writingMode === 'vertical',
                  )}
                  onPrev={() => nav.stepPageOrChapter(-1)}
                  onNext={() => nav.stepPageOrChapter(1)}
                  prevTestId="epub-prev-page-btn"
                  nextTestId="epub-next-page-btn"
                />
                <span
                  data-testid="epub-current-chapter"
                  title={readingTitle}
                  className="min-w-0 max-w-56 truncate text-[11px]"
                >
                  {readingTitle}
                </span>
              </>
            ) : (
              <ViewerStepper
                prevLabel={t('epub_viewer.prev_chapter')}
                nextLabel={t('epub_viewer.next_chapter')}
                label={readingTitle}
                labelTitle={readingTitle}
                labelTestId="epub-current-chapter"
                canPrev={Boolean(chapter && chapter.prev_index !== null)}
                canNext={Boolean(chapter && chapter.next_index !== null)}
                onPrev={() =>
                  chapter?.prev_index !== null &&
                  chapter &&
                  void loadChapter(chapter.prev_index, 0, null, 'start')
                }
                onNext={() =>
                  chapter?.next_index !== null &&
                  chapter &&
                  void loadChapter(chapter.next_index, 0, null, 'start')
                }
                prevTestId="epub-prev-chapter-btn"
                nextTestId="epub-next-chapter-btn"
              />
            )}
            <span
              data-testid="epub-progress-percent"
              className="ov-num font-mono text-[11px] text-[var(--ov-muted)]"
            >
              {bookProgressLabel}
            </span>
            {currentPrintPage && (
              <span
                data-testid="epub-print-page"
                className="ov-num shrink-0 whitespace-nowrap font-mono text-[11px] text-[var(--ov-muted)]"
              >
                {t('epub_viewer.print_page_short', { page: currentPrintPage })}
              </span>
            )}
            {bookLocation && (
              <span
                data-testid="epub-book-location"
                className="ov-num shrink-0 whitespace-nowrap font-mono text-[11px] text-[var(--ov-muted)]"
              >
                {t('epub_viewer.book_location_short', {
                  current: formatInteger(locale, bookLocation.currentPage),
                  total: formatInteger(locale, bookLocation.totalPages),
                })}
              </span>
            )}
            {remainingMinutes !== null && (
              <span
                data-testid="epub-remaining-time"
                className="ov-num shrink-0 whitespace-nowrap font-mono text-[11px] text-[var(--ov-muted)]"
              >
                {remainingMinutes <= 0
                  ? t('epub_viewer.time_left_less_than_min')
                  : t('epub_viewer.time_left_minutes', { count: remainingMinutes })}
              </span>
            )}
          </>
        )}
      </ViewerStatusItems>
    </div>
  );
}
