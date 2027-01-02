import { contributeContextMenuItems } from '../../utils/contextMenuContributions';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { engineClient, nextEngineRequestId } from '../../services/engineClient';
import { useAppStore } from '../../store/appStore';
import type { ContentWidthMode } from '../../types/core';
import type { DocxBlockDescriptor, OfficeDocumentInfo } from '../../types/office';
import { DocxChunkedView } from './DocxChunkedView';
import { printReaderArticle } from '../../utils/readerPrint';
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
  IconFitWidth,
  IconSearch,
  IconWidthCentered,
} from '../Icons';
import { ViewerStatusItems } from '../ShellSlots';
import { ViewerDocumentBar } from '../ViewerDocumentBar';
import {
  formatOfficeComplexNotice, readableText, rewriteOfficeMediaHtml, type OfficeExcerpt, type OfficeExcerptRef,
} from './officeHelpers';
import { smoothScrollBehavior } from '../../utils/motion';

const LONG_DOCX_HTML_CHARS = 256_000;
const DOCX_SEARCH_DEBOUNCE_MS = 150;

interface CachedParaNode {
  index: number;
  el: HTMLElement;
}

function collectParagraphNodes(article: HTMLElement | null): CachedParaNode[] {
  if (!article) return [];
  const raw = article.querySelectorAll<HTMLElement>('[id^="ov-p-"]');
  const out: CachedParaNode[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const el = raw[i];
    const parsed = Number(el.id.slice('ov-p-'.length));
    if (Number.isInteger(parsed) && parsed >= 0) {
      out.push({ index: parsed, el });
    }
  }
  return out;
}

function findTopVisibleParagraph(
  nodes: CachedParaNode[],
  containerTop: number,
  thresholdPx = 16,
): number | null {
  let lo = 0;
  let hi = nodes.length - 1;
  let best: number | null = null;

  while (lo <= hi) {
    let mid = (lo + hi) >> 1;
    let rect = nodes[mid].el.getBoundingClientRect();

    // Skip collapsed/unmeasured nodes by probing nearest visible sibling within [lo, hi].
    if (rect.height === 0 && rect.top === 0) {
      let probe = -1;
      for (let offset = 1; mid - offset >= lo || mid + offset <= hi; offset += 1) {
        if (mid - offset >= lo) {
          const r = nodes[mid - offset].el.getBoundingClientRect();
          if (!(r.height === 0 && r.top === 0)) {
            probe = mid - offset;
            rect = r;
            break;
          }
        }
        if (mid + offset <= hi) {
          const r = nodes[mid + offset].el.getBoundingClientRect();
          if (!(r.height === 0 && r.top === 0)) {
            probe = mid + offset;
            rect = r;
            break;
          }
        }
      }
      if (probe < 0) break;
      mid = probe;
    }

    if (rect.top - containerTop <= thresholdPx) {
      best = nodes[mid].index;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }

  return best;
}

export interface DocxReaderViewProps {
  docId: number;
  info: OfficeDocumentInfo;
  outlineOpen: boolean;
  onToggleOutline: (open?: boolean) => void;
  paragraphIndex: number;
  onSelectParagraph: (paragraphIndex: number) => void;
  initialScrollTop?: number;
  onScrollPositionChange?: (pos: { paragraphIndex: number; scrollTop: number }) => void;
  docxWidthMode: ContentWidthMode;
  onSetWidthMode: (mode: ContentWidthMode) => void;
  onCycleWidthMode: () => void;
  docxZoom: number;
  onZoomChange: (zoom: number) => void;
  onOpenProperties?: () => void;
  /** A paragraph to show. A new `seq` repeats the request. */
  jump?: { paragraph: number; seq: number } | null;
  excerptRef?: OfficeExcerptRef;
  onExcerpt?: (excerpt: OfficeExcerpt) => void;
}

export function DocxReaderView({
  docId,
  info,
  outlineOpen,
  onToggleOutline,
  paragraphIndex,
  onSelectParagraph,
  initialScrollTop,
  onScrollPositionChange,
  docxWidthMode,
  onSetWidthMode,
  onCycleWidthMode,
  docxZoom,
  onZoomChange,
  onOpenProperties,
  jump,
  excerptRef,
  onExcerpt,
}: DocxReaderViewProps) {
  const { t } = useTranslation('common');
  const tocSide = useAppStore((s) => s.tocSide);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const articleRef = useRef<HTMLElement | null>(null);
  const toggleRef = useRef<HTMLButtonElement | null>(null);
  const panelRef = useRef<HTMLElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  const [rawHtml, setRawHtml] = useState<string | null>(null);
  const [docxBlocks, setDocxBlocks] = useState<DocxBlockDescriptor[] | null>(null);
  const [jumpToPara, setJumpToPara] = useState<number | null>(null);
  const [jumpSequence, setJumpSequence] = useState(0);
  const [printPending, setPrintPending] = useState(false);
  const requestPrint = useCallback(() => {
    if (articleRef.current) printReaderArticle('office', window, docId);
    else setPrintPending(true);
  }, [docId]);

  useEffect(() => {
    if (rawHtml === null) return;
    const rafId = window.requestAnimationFrame(() => {
      recordViewerFirstContentPaint(docId);
    });
    return () => window.cancelAnimationFrame(rafId);
  }, [docId, rawHtml]);
  const [loadFailed, setLoadFailed] = useState<boolean>(false);
  const [loadRetryNonce, setLoadRetryNonce] = useState<number>(0);
  const [activePara, setActivePara] = useState<number>(paragraphIndex);
  const activeParaRef = useRef<number>(paragraphIndex);
  activeParaRef.current = activePara;
  useEffect(() => {
    if (!excerptRef) return;
    excerptRef.current = () => ({
      text: readableText(scrollRef.current?.querySelector<HTMLElement>(`#ov-p-${activeParaRef.current}`)),
      at: { paragraphIndex: activeParaRef.current },
    });
    return () => { excerptRef.current = null; };
  }, [excerptRef]);
  const paraNodesRef = useRef<CachedParaNode[]>([]);
  const scrollRafRef = useRef<number | null>(null);
  const pendingTrailingScrollRef = useRef<boolean>(false);
  const zoomRef = useRef<number>(docxZoom);
  zoomRef.current = docxZoom;

  const [searchOpen, setSearchOpen] = useState<boolean>(false);
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [debouncedSearchQuery, setDebouncedSearchQuery] = useState<string>('');
  const searchDebounceTimerRef = useRef<number | null>(null);
  const [matchRanges, setMatchRanges] = useState<Range[]>([]);
  const [activeHitIdx, setActiveHitIdx] = useState<number>(0);
  const pendingF3DeltaRef = useRef<number | null>(null);
  const lastActiveHitIdxRef = useRef<number>(0);
  const prevSearchQueryRef = useRef<string>('');
  if (searchQuery !== prevSearchQueryRef.current) {
    prevSearchQueryRef.current = searchQuery;
    lastActiveHitIdxRef.current = 0;
  }
  if (searchOpen) {
    lastActiveHitIdxRef.current = activeHitIdx;
  }

  const flushSearchQueryNow = useCallback((query: string) => {
    if (searchDebounceTimerRef.current !== null) {
      window.clearTimeout(searchDebounceTimerRef.current);
      searchDebounceTimerRef.current = null;
    }
    setDebouncedSearchQuery(query);
  }, []);

  useEffect(() => {
    if (searchDebounceTimerRef.current !== null) {
      window.clearTimeout(searchDebounceTimerRef.current);
      searchDebounceTimerRef.current = null;
    }
    if (!searchOpen || !searchQuery.trim() || pendingF3DeltaRef.current !== null) {
      setDebouncedSearchQuery(searchOpen ? searchQuery : '');
      return;
    }
    searchDebounceTimerRef.current = window.setTimeout(() => {
      searchDebounceTimerRef.current = null;
      setDebouncedSearchQuery(searchQuery);
    }, DOCX_SEARCH_DEBOUNCE_MS);
    return () => {
      if (searchDebounceTimerRef.current !== null) {
        window.clearTimeout(searchDebounceTimerRef.current);
        searchDebounceTimerRef.current = null;
      }
    };
  }, [searchOpen, searchQuery]);

  useEffect(() => {
    const controller = new AbortController();
    setRawHtml(null);
    setDocxBlocks(null);
    setJumpToPara(paragraphIndex > 0 ? paragraphIndex : null);
    setLoadFailed(false);
    // DOC-01: try single-pass block index first; multi-block docs render chunked lazily,
    // while small single-block docs (or fallback) reuse the direct full-HTML path.
    const fallbackFull = () =>
      engineClient
        .officeFetchDocxHtml(docId, { signal: controller.signal })
        .then((html) => {
          if (!controller.signal.aborted) {
            setDocxBlocks(null);
            setRawHtml(html);
          }
        })
        .catch(() => {
          if (!controller.signal.aborted) {
            setLoadFailed(true);
          }
        });
    const requestId = nextEngineRequestId();
    const blocksPromise =
      typeof engineClient.officeGetDocxBlocks === 'function'
        ? engineClient.officeGetDocxBlocks(docId, requestId).catch(() => null)
        : Promise.resolve(null);
    void blocksPromise.then((blocks) => {
      if (controller.signal.aborted) return;
      if (Array.isArray(blocks) && blocks.length > 1) {
        setDocxBlocks(blocks);
      } else {
        void fallbackFull();
      }
    });
    return () => {
      controller.abort();
      void engineClient.requestCancel(requestId).catch(() => {});
    };
  }, [docId, loadRetryNonce]);

  // Search and print require all paragraphs. Use the existing sanitized asset
  // only on explicit demand, never the partial DOM of the scrolling window.
  useEffect(() => {
    if (!docxBlocks || (!searchOpen && !printPending)) return;
    const controller = new AbortController();
    void engineClient.officeFetchDocxHtml(docId, { signal: controller.signal }).then((html) => {
      if (controller.signal.aborted) return;
      initialParagraphRef.current = activeParaRef.current;
      initialScrollTopRef.current = undefined;
      setRawHtml(html);
      setDocxBlocks(null);
    }).catch(() => {
      if (!controller.signal.aborted) {
        setPrintPending(false);
        setLoadFailed(true);
      }
    });
    return () => controller.abort();
  }, [docId, docxBlocks, searchOpen, printPending]);

  useEffect(() => {
    if (!printPending || !articleRef.current || rawHtml === null) return;
    setPrintPending(false);
    printReaderArticle('office', window, docId);
  }, [docId, printPending, rawHtml]);

  const docxHtmlWithMedia = useMemo(() => {
    if (!rawHtml) return '';
    return rewriteOfficeMediaHtml(rawHtml, docId);
  }, [rawHtml, docId]);

  const isLongDoc = (rawHtml?.length ?? 0) >= LONG_DOCX_HTML_CHARS;

  const restoredHtmlRef = useRef<string | null>(null);
  const initialParagraphRef = useRef<number>(paragraphIndex);
  const initialScrollTopRef = useRef<number | undefined>(initialScrollTop);
  const restoredTop = useRef<number | null>(null);
  const onScrollPositionChangeRef = useRef(onScrollPositionChange);
  onScrollPositionChangeRef.current = onScrollPositionChange;

  // Restore saved DOCX scroll offset / paragraph once formatted HTML is mounted.
  useEffect(() => {
    if (!rawHtml || restoredHtmlRef.current === rawHtml) return;
    restoredHtmlRef.current = rawHtml;
    const scroller = scrollRef.current;
    const targetScrollTop = initialScrollTopRef.current;
    const targetPara = initialParagraphRef.current;
    if (scroller && typeof targetScrollTop === 'number' && targetScrollTop > 0) {
      scroller.scrollTop = targetScrollTop;
      restoredTop.current = scroller.scrollTop;
      return;
    }
    if (targetPara > 0) {
      const el = stageRef.current?.querySelector(`#ov-p-${targetPara}`);
      if (el && typeof el.scrollIntoView === 'function') {
        el.scrollIntoView();
        restoredTop.current = scroller?.scrollTop ?? null;
      }
    }
  }, [rawHtml]);

  // Cache paragraph anchor nodes once per HTML update so scrolling avoids per-event querySelectorAll.
  useEffect(() => {
    paraNodesRef.current = collectParagraphNodes(articleRef.current);
  }, [docxHtmlWithMedia]);

  const showParagraph = (paragraph: number) => {
    setActivePara(paragraph);
    onSelectParagraph(paragraph);
    if (docxBlocks && docxBlocks.length > 1) {
      setJumpToPara(paragraph);
      setJumpSequence((n) => n + 1);
    } else {
      const target = scrollRef.current?.querySelector(`#ov-p-${paragraph}`);
      target?.scrollIntoView?.({ behavior: smoothScrollBehavior() });
    }
  };

  // Waits for the text, and runs after the saved position was restored above. A paragraph
  // beyond the end of a shortened document shows its last one.
  const shownJump = useRef(0);
  useEffect(() => {
    if (!jump || jump.seq === shownJump.current || (!docxBlocks && rawHtml === null)) return;
    shownJump.current = jump.seq;
    const last = docxBlocks
      ? (docxBlocks.at(-1)?.para_end ?? 1) - 1
      : (paraNodesRef.current.at(-1)?.index ?? jump.paragraph);
    showParagraph(Math.max(0, Math.min(jump.paragraph, last)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [jump, docxBlocks, rawHtml]);

  useEffect(() => {
    return () => {
      if (scrollRafRef.current !== null) {
        window.cancelAnimationFrame(scrollRafRef.current);
        scrollRafRef.current = null;
      }
    };
  }, []);

  const syncScrollPosition = useCallback(() => {
    const scroller = scrollRef.current;
    const article = articleRef.current;
    if (!scroller || !article) return;
    const scrollTop = Math.max(0, Math.round(scroller.scrollTop));
    const containerTop = scroller.getBoundingClientRect().top;
    if (paraNodesRef.current.length === 0) {
      paraNodesRef.current = collectParagraphNodes(article);
    }
    const detected = findTopVisibleParagraph(paraNodesRef.current, containerTop);
    const topPara = detected ?? activeParaRef.current;
    if (detected !== null && detected !== activeParaRef.current) {
      activeParaRef.current = detected;
      setActivePara(detected);
    }
    onScrollPositionChangeRef.current?.({ paragraphIndex: topPara, scrollTop });
  }, []);

  // Leading + trailing rAF throttle: updates immediately on the first scroll event (so instant
  // Ctrl+R / tab flush never loses the latest scrollTop) and coalesces any burst within a frame
  // to at most one binary-search measurement per animation frame.
  const handleArticleScroll = useCallback(() => {
    const top = restoredTop.current;
    restoredTop.current = null;
    if (top !== null && scrollRef.current?.scrollTop === top) return;
    if (scrollRafRef.current !== null) {
      pendingTrailingScrollRef.current = true;
      return;
    }
    syncScrollPosition();
    scrollRafRef.current = window.requestAnimationFrame(() => {
      scrollRafRef.current = null;
      if (pendingTrailingScrollRef.current) {
        pendingTrailingScrollRef.current = false;
        syncScrollPosition();
      }
    });
  }, [syncScrollPosition]);

  // Clear CSS highlights on unmount
  useEffect(() => {
    return () => {
      if (typeof CSS !== 'undefined' && 'highlights' in CSS) {
        CSS.highlights.delete('ov-office-hit');
        CSS.highlights.delete('ov-office-hit-active');
      }
    };
  }, []);

  // Recompute CSS Custom Highlights when debounced query or article HTML changes
  useEffect(() => {
    const article = articleRef.current;
    const q = debouncedSearchQuery.trim().toLowerCase();
    const clearHighlights = () => {
      if (typeof CSS !== 'undefined' && 'highlights' in CSS) {
        CSS.highlights.delete('ov-office-hit');
        CSS.highlights.delete('ov-office-hit-active');
      }
    };
    if (!searchOpen || !q || !article) {
      clearHighlights();
      setMatchRanges([]);
      setActiveHitIdx(0);
      return;
    }

    const ranges: Range[] = [];
    const walker = document.createTreeWalker(article, NodeFilter.SHOW_TEXT);
    let node: Node | null = walker.nextNode();
    while (node && ranges.length < 2000) {
      const txt = node.nodeValue ?? '';
      if (txt) {
        const lower = txt.toLowerCase();
        let pos = 0;
        while (pos <= lower.length - q.length && ranges.length < 2000) {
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
    const targetIdx =
      pendingF3DeltaRef.current !== null && ranges.length > 0
        ? (((lastActiveHitIdxRef.current + pendingF3DeltaRef.current) % ranges.length) + ranges.length) %
          ranges.length
        : 0;
    pendingF3DeltaRef.current = null;
    lastActiveHitIdxRef.current = targetIdx;
    setMatchRanges(ranges);
    setActiveHitIdx(targetIdx);

    if (typeof CSS !== 'undefined' && 'highlights' in CSS && typeof Highlight !== 'undefined') {
      if (ranges.length > 0) {
        CSS.highlights.set('ov-office-hit', new Highlight(...ranges));
        CSS.highlights.set('ov-office-hit-active', new Highlight(ranges[targetIdx]));
      } else {
        clearHighlights();
      }
    }
    if (ranges.length > 0 && targetIdx > 0) {
      const targetRange = ranges[targetIdx];
      const el =
        targetRange.startContainer.nodeType === Node.TEXT_NODE
          ? targetRange.startContainer.parentElement
          : (targetRange.startContainer as HTMLElement);
      el?.scrollIntoView?.({ block: 'center', behavior: smoothScrollBehavior() });
    }
  }, [searchOpen, debouncedSearchQuery, docxHtmlWithMedia]);

  const jumpToMatch = useCallback(
    (nextIdx: number) => {
      if (matchRanges.length === 0) return;
      const wrapped = ((nextIdx % matchRanges.length) + matchRanges.length) % matchRanges.length;
      setActiveHitIdx(wrapped);
      const targetRange = matchRanges[wrapped];
      if (typeof CSS !== 'undefined' && 'highlights' in CSS && typeof Highlight !== 'undefined') {
        CSS.highlights.set('ov-office-hit-active', new Highlight(targetRange));
      }
      const el =
        targetRange.startContainer.nodeType === Node.TEXT_NODE
          ? targetRange.startContainer.parentElement
          : (targetRange.startContainer as HTMLElement);
      el?.scrollIntoView?.({ block: 'center', behavior: smoothScrollBehavior() });
    },
    [matchRanges],
  );

  const f3StepRef = useRef<(delta: -1 | 1) => void>(() => {});
  f3StepRef.current = (delta) => {
    if (searchQuery.trim()) {
      if (!searchOpen) {
        pendingF3DeltaRef.current = delta;
        setSearchOpen(true);
      } else if (debouncedSearchQuery !== searchQuery) {
        pendingF3DeltaRef.current = delta;
        flushSearchQueryNow(searchQuery);
      } else if (matchRanges.length > 0) {
        jumpToMatch(activeHitIdx + delta);
      }
      return;
    }
    setSearchOpen(true);
    window.setTimeout(() => searchInputRef.current?.focus(), 0);
  };

  useEffect(() => {
    if (!searchOpen) return;
    return registerDismissible(DISMISS_PRIORITY.BAR, () => {
      setSearchOpen(false);
      return true;
    });
  }, [searchOpen]);

  const docxViewId = useAppStore(
    (s) => s.viewBindings[docId]?.viewId ?? `document:${docId}`,
  );
  const searchOpenRef = useRef(searchOpen);
  searchOpenRef.current = searchOpen;

  useEffect(() => {
    notifyFindCapabilityChanged();
  }, [searchOpen]);

  const shellCtrlRef = useRef({
    onSetWidthMode,
    docxWidthMode,
    onZoomChange,
  });
  shellCtrlRef.current = {
    onSetWidthMode,
    docxWidthMode,
    onZoomChange,
  };

  useLayoutEffect(() => {
    return registerFindCapability(docxViewId, {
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
  }, [docxViewId]);

  const printActionRef = useRef(requestPrint);
  printActionRef.current = requestPrint;

  useLayoutEffect(() => {
    return registerPrintCapability(docxViewId, {
      print: () => printActionRef.current(),
    });
  }, [docxViewId]);

  useLayoutEffect(() => {
    return registerZoomFitCapability(docxViewId, {
      fitLabelKeys: {
        fit_width: 'text_viewer.md_width_full',
        fit_page: 'text_viewer.md_width_wide',
        actual_size: 'text_viewer.md_width_standard',
      },
      fitWidth: () => shellCtrlRef.current.onSetWidthMode('full'),
      fitPage: () => shellCtrlRef.current.onSetWidthMode('wide'),
      actualSize: () => shellCtrlRef.current.onSetWidthMode('standard'),
      getActiveMode: () =>
        shellCtrlRef.current.docxWidthMode === 'full'
          ? 'fit_width'
          : shellCtrlRef.current.docxWidthMode === 'wide'
            ? 'fit_page'
            : 'actual_size',
      zoomIn: () => {
        const next = Math.min(2.0, Math.round((zoomRef.current + 0.1) * 10) / 10);
        zoomRef.current = next;
        shellCtrlRef.current.onZoomChange(next);
      },
      zoomOut: () => {
        const next = Math.max(0.7, Math.round((zoomRef.current - 0.1) * 10) / 10);
        zoomRef.current = next;
        shellCtrlRef.current.onZoomChange(next);
      },
      resetZoom: () => {
        zoomRef.current = 1;
        shellCtrlRef.current.onZoomChange(1);
      },
      getZoomLabel: () => `${Math.round(zoomRef.current * 100)}%`,
    });
  }, [docxViewId, docxWidthMode]);

  useLayoutEffect(() => {
    if (!onOpenProperties) return;
    return registerPropertiesCapability(docxViewId, {
      openProperties: onOpenProperties,
      propertiesLabelKey: 'menu.document_properties',
    });
  }, [docxViewId, onOpenProperties]);

  const docxCmdRef = useRef({
    outlineOpen,
    hasOutline: info.docx_outline.length > 0,
    docxWidthMode,
    onToggleOutline,
    onCycleWidthMode,
    t,
  });
  docxCmdRef.current = {
    outlineOpen,
    hasOutline: info.docx_outline.length > 0,
    docxWidthMode,
    onToggleOutline,
    onCycleWidthMode,
    t,
  };

  useEffect(() => {
    return registerViewerCommandProvider(docId, () => {
      const cur = docxCmdRef.current;
      const cmds: ViewerPaletteCommand[] = [];
      if (cur.hasOutline) {
        cmds.push({
          id: 'docx-outline',
          label: `${cur.t('office_viewer.outline_toggle')}${cur.outlineOpen ? ' ✓' : ''}`,
          keywords: 'docx outline toc headings sidebar',
          run: () => cur.onToggleOutline(),
        });
      }
      cmds.push({
        id: 'docx-width-cycle',
        label: cur.t(`text_viewer.md_width_${cur.docxWidthMode}`),
        keywords: 'docx width layout standard wide full page',
        run: () => cur.onCycleWidthMode(),
      });
      return cmds;
    });
  }, [docId]);

  // Keyboard shortcuts: Ctrl+F search, F3/Shift+F3 find step, Ctrl+P print, Ctrl++/-/0 zoom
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
      if (ctx.mod && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'p') {
        e.preventDefault();
        requestPrint();
        return true;
      }
      if (ctx.isEditable) return false;
      if (isZoomInShortcut(e)) {
        e.preventDefault();
        const next = Math.min(2.0, Math.round((zoomRef.current + 0.1) * 10) / 10);
        zoomRef.current = next;
        onZoomChange(next);
        emitZoomFeedback(`${Math.round(next * 100)}%`);
        return true;
      }
      if (isZoomOutShortcut(e)) {
        e.preventDefault();
        const next = Math.max(0.7, Math.round((zoomRef.current - 0.1) * 10) / 10);
        zoomRef.current = next;
        onZoomChange(next);
        emitZoomFeedback(`${Math.round(next * 100)}%`);
        return true;
      }
      if (isZoomResetShortcut(e)) {
        e.preventDefault();
        zoomRef.current = 1;
        onZoomChange(1);
        emitZoomFeedback('100%');
        return true;
      }
      return false;
    });
  }, [onZoomChange, requestPrint]);

  const closeToc = useCallback(() => {
    onToggleOutline(false);
    window.setTimeout(() => toggleRef.current?.focus(), 0);
  }, [onToggleOutline]);

  // Single-layer Escape (BAR, above zen/focus MODE): with the body focused and
  // the outline floating over it on a narrow stage, Escape closes only the
  // outline and returns focus to its handle. The search bar keeps priority.
  useEffect(() => {
    if (!outlineOpen || info.docx_outline.length === 0 || searchOpen) return;
    return registerDismissible(DISMISS_PRIORITY.BAR, () => {
      const st = useAppStore.getState();
      const focusedDocId =
        st.focusedPane === 'secondary' && st.secondaryDocId !== null
          ? st.secondaryDocId
          : st.activeDocId;
      if (st.secondaryDocId !== null && focusedDocId !== docId) return false;
      closeToc();
      return true;
    });
  }, [outlineOpen, info.docx_outline.length, searchOpen, closeToc, docId]);

  const hasOutline = info.docx_outline.length > 0;
  const pageLayout = info.docx_page_layout;

  const articleStyle = useMemo<React.CSSProperties>(() => {
    const baseFontPx = 14 * docxZoom;
    if (docxWidthMode === 'standard' && pageLayout) {
      const padHLeft = Math.max(24, Math.min(144, Math.round(pageLayout.margin_left_px)));
      const padHRight = Math.max(24, Math.min(144, Math.round(pageLayout.margin_right_px)));
      const padVTop = Math.max(24, Math.min(120, Math.round(pageLayout.margin_top_px * 0.85)));
      const padVBottom = Math.max(
        24,
        Math.min(120, Math.round(pageLayout.margin_bottom_px * 0.85)),
      );
      return {
        fontSize: `${baseFontPx}px`,
        maxWidth: `${Math.round(pageLayout.width_px)}px`,
        boxSizing: 'border-box',
        paddingTop: `${padVTop}px`,
        paddingBottom: `${padVBottom}px`,
        paddingInlineStart: `${padHLeft}px`,
        paddingInlineEnd: `${padHRight}px`,
      };
    }
    return { fontSize: `${baseFontPx}px` };
  }, [docxZoom, docxWidthMode, pageLayout]);

  const docxWidthClass =
    docxWidthMode === 'full'
      ? 'max-w-none'
      : docxWidthMode === 'wide'
        ? 'max-w-5xl'
        : 'max-w-3xl';

  return (
    <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
      <ViewerDocumentBar docId={docId}>
        <button
          type="button"
          data-testid="docx-width-btn"
          onClick={onCycleWidthMode}
          aria-label={t(`text_viewer.md_width_${docxWidthMode}`)}
          className={`ov-btn-ghost ov-md-tool ${docxWidthMode !== 'standard' ? 'ov-btn-ghost-active' : ''}`}
        >
          {docxWidthMode === 'full' ? <IconFitWidth size={14} /> : <IconWidthCentered size={14} />}
        </button>
      </ViewerDocumentBar>

      {searchOpen && (
        <div
          data-testid="office-search-bar"
          className="ov-searchbar flex shrink-0 items-center gap-2 border-b border-[var(--ov-border-subtle)] bg-[var(--ov-chrome)] px-3 py-1.5 text-xs"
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
                if (debouncedSearchQuery !== searchQuery) {
                  pendingF3DeltaRef.current = e.shiftKey ? -1 : 0;
                  flushSearchQueryNow(searchQuery);
                } else {
                  jumpToMatch(e.shiftKey ? activeHitIdx - 1 : activeHitIdx + 1);
                }
              } else if (e.key === 'Escape') {
                e.preventDefault();
                setSearchOpen(false);
              }
            }}
            placeholder={t('text_viewer.search_placeholder')}
            className="ov-input min-w-0 flex-1 rounded px-2 py-1 text-xs"
          />
          <span className="ov-num shrink-0 text-[11px] text-[var(--ov-muted)]">
            {matchRanges.length > 0 ? `${activeHitIdx + 1} / ${matchRanges.length}` : '0'}
          </span>
          <button
            type="button"
            disabled={matchRanges.length === 0}
            onClick={() => jumpToMatch(activeHitIdx - 1)}
            className="ov-btn-ghost disabled:opacity-40"
          >
            {t('text_viewer.search_prev')}
          </button>
          <button
            type="button"
            disabled={matchRanges.length === 0}
            onClick={() => jumpToMatch(activeHitIdx + 1)}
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
        ref={stageRef}
        className="ov-md-stage relative flex min-h-0 min-w-0 flex-1 overflow-hidden"
        data-side={tocSide}
        data-open={outlineOpen && hasOutline}
      >
        {hasOutline && (
          <button
            ref={toggleRef}
            type="button"
            data-testid="docx-toc-toggle-btn"
            className="ov-md-toc-handle"
            aria-expanded={outlineOpen}
            aria-label={t('office_viewer.outline_toggle')}
            title={t('office_viewer.outline_toggle')}
            onClick={() => onToggleOutline()}
          >
            {(tocSide === 'left') !== outlineOpen ? <IconChevronRight /> : <IconChevronLeft />}
          </button>
        )}

        {outlineOpen && hasOutline && (
          <aside
            ref={panelRef}
            data-testid="docx-outline-sidebar"
            className="ov-md-toc-panel flex min-h-0 shrink-0 flex-col overflow-auto bg-[var(--ov-bg)] p-3 text-xs"
          >
            <ul className="flex flex-col gap-0.5 pt-5">
              {info.docx_outline.map((item) => {
                const isCurrent = item.paragraph_index === activePara;
                return (
                  <li key={`${item.paragraph_index}-${item.title}`} className="ov-md-toc-item">
                    <button
                      type="button"
                      aria-current={isCurrent ? 'location' : undefined}
                      onClick={() => {
                        showParagraph(item.paragraph_index);
                        if (
                          panelRef.current &&
                          window.getComputedStyle(panelRef.current).position === 'absolute'
                        ) {
                          closeToc();
                        }
                      }}
                      style={{ paddingInlineStart: `${Math.max(1, item.level) * 8}px` }}
                      className="ov-md-toc-entry w-full rounded py-1 pe-2 text-start transition-colors"
                    >
                      {item.title}
                    </button>
                  </li>
                );
              })}
            </ul>
          </aside>
        )}

        <div
          ref={scrollRef}
          onScroll={handleArticleScroll}
          onContextMenu={event => {
            const selection = event.currentTarget.ownerDocument.getSelection();
            if (!selection?.rangeCount || selection.isCollapsed || !event.currentTarget.contains(selection.anchorNode) ||
                !event.currentTarget.contains(selection.focusNode) || !selection.getRangeAt(0).intersectsNode(event.target as Node)) return;
            const text = selection.toString();
            const { startContainer } = selection.getRangeAt(0);
            const start = (startContainer instanceof Element ? startContainer : startContainer.parentElement)
              ?.closest('[id^="ov-p-"]')?.id.slice('ov-p-'.length);
            contributeContextMenuItems([
              { id: 'docx-copy', objectOnly: true, label: t('text_viewer.md_ctx_copy'),
                run: () => void navigator.clipboard?.writeText(text).catch(() => {}) },
              ...(onExcerpt && text.trim() ? [{ id: 'excerpt-canvas', objectOnly: true, label: t('notes.excerpt_to_canvas'),
                run: () => onExcerpt({ text, at: { paragraphIndex: start === undefined ? activeParaRef.current : Number(start) } }) }] : []),
              { id: 'docx-find', objectOnly: true, label: t('text_viewer.md_ctx_find_selection'), run: () => {
                setSearchQuery(text.trim());
                setSearchOpen(true);
                window.setTimeout(() => searchInputRef.current?.focus(), 0);
              } },
            ]);
          }}
          className={'min-h-0 min-w-0 flex-1 bg-[var(--ov-surface)] p-6 ' + (docxBlocks ? 'flex flex-col overflow-hidden' : 'overflow-auto')}
        >
          {loadFailed ? (
            <div
              data-testid="office-docx-error"
              className="flex min-h-full flex-col items-center-safe justify-center-safe gap-3 p-6 text-sm text-[var(--ov-muted)]"
            >
              <span>{t('office_viewer.docx_load_failed')}</span>
              <button
                type="button"
                data-testid="office-docx-retry"
                className="ov-btn-ghost"
                onClick={() => setLoadRetryNonce((n) => n + 1)}
              >
                {t('office_viewer.retry')}
              </button>
            </div>
          ) : docxBlocks && docxBlocks.length > 1 ? (
            <DocxChunkedView
              docId={docId}
              blocks={docxBlocks}
              jumpToParagraph={jumpToPara}
              jumpSequence={jumpSequence}
              articleStyle={articleStyle}
              initialScrollTop={initialScrollTopRef.current}
              onPosition={(el, article) => {
                const para = findTopVisibleParagraph(collectParagraphNodes(article), el.getBoundingClientRect().top);
                if (para != null) setActivePara(para);
                onScrollPositionChangeRef.current?.({
                  paragraphIndex: para ?? activeParaRef.current, scrollTop: Math.max(0, Math.round(el.scrollTop)),
                });
              }}
              className={`ov-office-doc mx-auto ${docxWidthClass} rounded-sm border border-[var(--ov-border-subtle)] bg-[var(--ov-bg)] p-8 shadow-sm`}
            />
          ) : rawHtml === null ? (
            <div className="flex min-h-full items-center-safe justify-center-safe p-6 text-sm text-[var(--ov-muted)]">
              {t('office_viewer.loading')}
            </div>
          ) : (
            <article
              ref={articleRef}
              data-testid="docx-content-article"
              data-ov-print-root=""
              data-ov-print-doc={docId}
              style={articleStyle}
              className={`ov-office-doc mx-auto ${docxWidthClass}${isLongDoc ? ' ov-office-long' : ''} overflow-x-auto rounded-sm border border-[var(--ov-border-subtle)] bg-[var(--ov-bg)] p-8 shadow-sm`}
              dangerouslySetInnerHTML={{ __html: docxHtmlWithMedia }}
            />
          )}
        </div>
      </div>

      <ViewerStatusItems>
        {info.has_complex_elements && (
          <span
            data-testid="office-complex-notice"
            title={formatOfficeComplexNotice(info, t)}
            className="block max-w-[420px] break-words text-[11px]"
          >
            {formatOfficeComplexNotice(info, t)}
          </span>
        )}
      </ViewerStatusItems>
    </div>
  );
}
