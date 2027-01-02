import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type MutableRefObject,
} from 'react';
import { useTranslation } from 'react-i18next';
import {
  buildMarkdownLocalImageUrl,
  buildMarkdownRemoteImageProxyUrl,
  engineClient,
  nextEngineRequestId,
} from '../../services/engineClient';
import { useAppStore } from '../../store/appStore';
import { IconChevronLeft, IconChevronRight, IconClose } from '../Icons';
import { ViewerStatusItems } from '../ShellSlots';
import type { MarkdownWidthMode, MdDocumentIndexResponse } from '../../types/text';
import {
  contributeContextMenuItems,
  type ContextMenuContribution,
} from '../../utils/contextMenuContributions';
import {
  DISMISS_PRIORITY,
  registerDismissible,
  registerDocumentKeyHandler,
} from '../../utils/shortcut';
import { useExcerptItem } from './textExcerpt';
import { MarkdownTocPanel, type MarkdownTocItem } from './MarkdownTocPanel';
import { useCtrlWheelZoom } from '../../hooks/useCtrlWheelZoom';
import {
  hydrateChunkDom,
  MarkdownChunkedView,
  type ChunkedNavigationHandle,
} from './MarkdownChunkedView';
import { writeClipboardText } from '../../utils/clipboardText';
import { useModalFocusTrap } from '../../utils/focusTrap';
import { resolveMarkdownAnchor } from './utils/markdownAnchors';
import {
  classifyMarkdownLink,
  displayMarkdownLink,
  markdownLinkAddress,
} from './utils/markdownLinks';
import {
  captureReaderAnchor,
  resolveTargetScrollTop,
  sameReaderAnchor,
  scrollTopOfElement,
  type MarkdownReaderAnchor,
  type MarkdownReaderTarget,
} from './utils/markdownPosition';
import {
  buildHeadingIndex,
  buildSourceBlockIndex,
  findActiveHeading,
  measureSourceBlocks,
  type SourceBlockIndex,
} from './utils/blockIndex';
import { printMarkdownArticle } from './utils/markdownPrint';
import { smoothScrollBehavior } from '../../utils/motion';
import { printReaderArticle } from '../../utils/readerPrint';
import {
  REMOTE_IMAGE_ATTR,
  REMOTE_IMAGE_PLACEHOLDER_CLASS,
  REMOTE_IMAGE_STATE_ATTR,
  grantRemoteImageConsent,
  hasRemoteImageConsent,
  isLoadableRemoteImage,
  isRemoteImageHostAuthorized,
  markRemoteImageHostAuthorized,
  remoteImageHost,
  remoteImageHostname,
  type RemoteImageState,
} from './utils/remoteImages';
import { resolveFenceLanguage } from './utils/syntaxHighlight';
import {
  createCodeHighlighter,
  HIGHLIGHTED_ATTR,
  MAX_HIGHLIGHT_CODE_CHARS,
  type CodeHighlighter,
  type PendingCodeBlock,
} from './utils/codeHighlight';
import {
  notifyNavigationCapabilityChanged,
  registerNavigationCapability,
} from '../../viewers/navigationCapability';
import { InDocHistoryEngine } from '../../features/navigation/inDocHistory';
import { searchReader, type ReaderSearchHits } from './utils/readerSearch';
import { scrollAndSettle, scrollTopFor, type ScrollBlock } from './utils/settleScroll';

export type { MarkdownTocItem };

/** Dictionary keys for the GitHub alert kinds emitted by the Rust renderer (`data-md-alert-title`). */
const ALERT_TITLE_KEYS: Readonly<Record<string, string>> = {
  note: 'text_viewer.md_alert_note',
  tip: 'text_viewer.md_alert_tip',
  important: 'text_viewer.md_alert_important',
  warning: 'text_viewer.md_alert_warning',
  caution: 'text_viewer.md_alert_caution',
};

const TARGET_FLASH_CLASS = 'ov-md-target-flash';
const TARGET_FLASH_MS = 1600;
/** Reading position is reported once scrolling has settled for this long. */
const POSITION_CAPTURE_DEBOUNCE_MS = 150;
/** How long a restored position is re-applied while images and fonts change the layout. */
const RESTORE_PIN_MS = 3000;
/** Input that means the user takes over the scroll position. */
const USER_SCROLL_INTENT_EVENTS = ['wheel', 'pointerdown', 'touchstart'] as const;
/** Positions kept for jumping back within a document. */
const MAX_JUMP_HISTORY = 50;
/** A heading this close below the top of the viewport counts as the current section. */
const ACTIVE_HEADING_OFFSET_PX = 48;
/** In-reader search runs once typing pauses for this long. */
const READER_SEARCH_DEBOUNCE_MS = 120;
/**
 * Rendered HTML of at least this many characters makes a long document (`ov-md-long`, roughly
 * 100 KB of Markdown and up): blocks off screen skip layout and painting (see index.css), and
 * jumps are corrected while blocks around the destination take their real height
 * (settleScroll.ts). Measured on a 3.8 MB document: open 4.2 s → 0.7 s, a font size step
 * 7.3 s → 0.2 s.
 */
const LONG_DOCUMENT_HTML_CHARS = 256 * 1024;
export const MAX_MD_PRINT_BLOCKS = 512;
export const MAX_MD_PRINT_HTML_BYTES = 8 * 1024 * 1024;

/** Runs `callback` before the next frame (a timer stands in where frames are unavailable). */
function requestFrame(callback: () => void): number {
  return typeof window.requestAnimationFrame === 'function'
    ? window.requestAnimationFrame(callback)
    : window.setTimeout(callback, 16);
}

function cancelFrame(handle: number): void {
  if (typeof window.cancelAnimationFrame === 'function') window.cancelAnimationFrame(handle);
  else window.clearTimeout(handle);
}

/** Cached block and heading lists of one rendered article. */
interface ArticleIndex {
  article: HTMLElement;
  html: string;
  blocks: SourceBlockIndex;
  headings: HTMLElement[];
}

interface MarkdownViewerPaneProps {
  docId: number;
  viewId?: string;
  html: string;
  /**
   * Content revision signal (external edit / encoding switch), forwarded to the
   * chunked reader so it re-indexes even when the capped preview HTML is unchanged.
   */
  contentRevision?: number;
  fontSize: number;
  widthMode: MarkdownWidthMode;
  tocOpen: boolean;
  /** Controlled chunked-reader flag persisted in `TabViewState` (`MD-03`). */
  chunkedMode?: boolean;
  onChunkedModeChange?: (chunked: boolean) => void;
  /** Assigned the active print handler so toolbar/palette Print matches `Ctrl+P`. */
  printRef?: MutableRefObject<(() => void) | null>;
  /** Position applied after each render of `html` and whenever `restoreKey` changes. */
  restoreTarget?: MarkdownReaderTarget | null;
  restoreKey?: number;
  /** Called with the reading position after the user scrolls (debounced). */
  onReaderAnchorChange?: (anchor: MarkdownReaderAnchor) => void;
  onReaderScroll?: () => void;
  /** Receives a function measuring the live position (`null` while a restore is pinned). */
  readerProbeRef?: MutableRefObject<(() => MarkdownReaderAnchor | null) | null>;
  /** Explicit paragraph for F2, valid only until the reader moves. */
  bookmarkLineRef?: MutableRefObject<(() => number | null) | null>;
  /** Resource URI of this document; relative links resolve against it. */
  docUri?: string;
  /** Opens a linked local file in a tab, jumping to `fragment` once it is rendered. */
  onOpenUri?: (uri: string, options?: { fragment?: string | null }) => void;
  /** Shows a linked local folder in the file manager. */
  onRevealUri?: (uri: string) => void;
  /** Opens the find bar on the given text. */
  onFindText?: (text: string) => void;
  searchQuery?: string;
  caseSensitive?: boolean;
  useRegex?: boolean;
  readerHitIndex?: number;
  onTocChange: (open: boolean) => void;
  onAdjustFontSize: (step: -1 | 1) => void;
  onSwitchToSource?: () => void;
  onReaderSearchCountChange?: (count: number) => void;
  onReaderSearchInvalidChange?: (invalid: boolean) => void;
}

export function MarkdownViewerPane({
  docId,
  viewId,
  html,
  contentRevision = 0,
  fontSize,
  widthMode,
  tocOpen,
  chunkedMode: chunkedModeProp,
  onChunkedModeChange,
  printRef,
  restoreTarget = null,
  restoreKey = 0,
  onReaderAnchorChange,
  onReaderScroll,
  readerProbeRef,
  bookmarkLineRef,
  docUri = '',
  onOpenUri,
  onRevealUri,
  onFindText,
  searchQuery = '',
  caseSensitive = false,
  useRegex = false,
  readerHitIndex = 0,
  onTocChange,
  onAdjustFontSize,
  onSwitchToSource,
  onReaderSearchCountChange,
  onReaderSearchInvalidChange,
}: MarkdownViewerPaneProps) {
  const { t } = useTranslation('common');
  const tocSide = useAppStore((s) => s.tocSide);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLElement>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const articleRef = useRef<HTMLElement | null>(null);
  const searchHitsRef = useRef<ReaderSearchHits | null>(null);
  // True while a restored position is being held against layout changes.
  const pinningRef = useRef(false);
  const captureTimerRef = useRef<number | null>(null);
  const restoreTargetRef = useRef(restoreTarget);
  restoreTargetRef.current = restoreTarget;
  const onReaderAnchorChangeRef = useRef(onReaderAnchorChange);
  onReaderAnchorChangeRef.current = onReaderAnchorChange;
  const htmlRef = useRef(html);
  htmlRef.current = html;
  const longDocument = html.length >= LONG_DOCUMENT_HTML_CHARS;
  const longDocumentRef = useRef(longDocument);
  longDocumentRef.current = longDocument;
  // Corrections still pending for the last jump in a long document.
  const stopSettleRef = useRef<(() => void) | null>(null);
  const articleIndexRef = useRef<ArticleIndex | null>(null);
  const codeHighlighterRef = useRef<CodeHighlighter | null>(null);
  // Scroll indicators (progress, current outline entry) update at most once per frame.
  const scrollFrameRef = useRef(0);
  const progressBarRef = useRef<HTMLDivElement | null>(null);
  const progressFillRef = useRef<HTMLDivElement | null>(null);

  const [previewTocItems, setPreviewTocItems] = useState<MarkdownTocItem[]>([]);
  const [chunkIndex, setChunkIndex] = useState<MdDocumentIndexResponse | null>(null);
  const [internalChunkedMode, setInternalChunkedMode] = useState(false);
  const chunkedMode = chunkedModeProp ?? internalChunkedMode;
  const chunkedModeRef = useRef(chunkedMode);
  chunkedModeRef.current = chunkedMode;
  const onChunkedModeChangeRef = useRef(onChunkedModeChange);
  onChunkedModeChangeRef.current = onChunkedModeChange;
  const setChunkedMode = useCallback((next: boolean | ((prev: boolean) => boolean)) => {
    const resolved = typeof next === 'function' ? next(chunkedModeRef.current) : next;
    chunkedModeRef.current = resolved;
    setInternalChunkedMode(resolved);
    onChunkedModeChangeRef.current?.(resolved);
  }, []);
  const chunkNavRef = useRef<ChunkedNavigationHandle | null>(null);
  const [chunkInitialTarget, setChunkInitialTarget] = useState<MarkdownReaderTarget | null>(null);
  const [tocFilter, setTocFilter] = useState('');
  const [activeId, setActiveId] = useState<string | null>(null);
  const { isTruncatedLarge, previewLineCount } = useMemo(() => {
    if (!html || !html.includes('data-md-truncated="true"')) {
      return { isTruncatedLarge: false, previewLineCount: 2000 };
    }
    const m = /data-md-preview-lines="(\d+)"/.exec(html);
    const lines = m ? Number(m[1]) : NaN;
    return {
      isTruncatedLarge: true,
      previewLineCount: Number.isFinite(lines) && lines > 0 ? lines : 2000,
    };
  }, [html]);
  // Bounded full print assembly state (`MD-03`).
  const [printPreparing, setPrintPreparing] = useState<{ done: number; total: number } | null>(null);
  const [printError, setPrintError] = useState(false);
  const [chunkPrintState, setChunkPrintState] = useState<{
    html: string;
    truncated: boolean;
    printedLines: number;
    totalLines: number;
  } | null>(null);
  const chunkPrintRef = useRef<HTMLElement | null>(null);
  const printRunRef = useRef(0);
  const printReqIdRef = useRef<number | null>(null);
  const printTimerRef = useRef<number | null>(null);

  const cancelChunkedPrint = useCallback(() => {
    printRunRef.current += 1;
    if (printReqIdRef.current !== null) {
      void engineClient.requestCancel(printReqIdRef.current).catch(() => {});
      printReqIdRef.current = null;
    }
    if (printTimerRef.current !== null) {
      window.clearTimeout(printTimerRef.current);
      printTimerRef.current = null;
    }
    setPrintPreparing(null);
  }, []);

  const tocItems = useMemo<MarkdownTocItem[]>(() => {
    if (chunkedMode && chunkIndex) {
      return chunkIndex.headings.map((h) => ({
        id: `ov-md-h-${h.heading_index}`,
        level: h.level,
        text: h.title,
      }));
    }
    return previewTocItems;
  }, [chunkedMode, chunkIndex, previewTocItems]);
  const tocItemsRef = useRef(tocItems);
  tocItemsRef.current = tocItems;
  // Preview position captured when entering the chunked reader, restored on return
  // (the preview article unmounts while chunked, so its scroll offset is lost).
  const chunkReturnRef = useRef<{ anchor: MarkdownReaderAnchor | null; scrollTop: number } | null>(
    null,
  );

  useEffect(() => {
    cancelChunkedPrint();
    setChunkPrintState(null);
    setPrintError(false);
    setChunkIndex(null);
    setChunkInitialTarget(null);
    if (chunkedModeProp === undefined) setInternalChunkedMode(false);
    chunkReturnRef.current = null;
  }, [docId, chunkedModeProp, cancelChunkedPrint]);

  useEffect(() => cancelChunkedPrint, [cancelChunkedPrint]);

  useEffect(() => {
    if (!printPreparing) return undefined;
    return registerDismissible(DISMISS_PRIORITY.MODAL, () => {
      cancelChunkedPrint();
      return true;
    });
  }, [printPreparing, cancelChunkedPrint]);
  const [lightboxImg, setLightboxImg] = useState<{ src: string; alt: string } | null>(null);
  const lightboxRef = useRef<HTMLDivElement | null>(null);
  const lightboxCloseRef = useRef<HTMLButtonElement | null>(null);
  useModalFocusTrap(lightboxImg !== null, lightboxRef, lightboxCloseRef);
  const [remoteImageCount, setRemoteImageCount] = useState(0);
  const [blockedRemoteCount, setBlockedRemoteCount] = useState(0);
  const [blockedRemoteHosts, setBlockedRemoteHosts] = useState<string[]>([]);
  // Consent lives outside React (per document opening and host); this re-renders after granting it.
  const [remoteConsentTick, setRemoteConsentTick] = useState(0);
  // Hosts whose Rust authorization failed; shown in the banner, never recorded as consented.
  const [allowFailed, setAllowFailed] = useState<{ docId: number; hosts: string[] }>({
    docId: -1,
    hosts: [],
  });
  const allowFailedHosts = allowFailed.docId === docId ? allowFailed.hosts : [];
  // Hosts already auto-re-authorized for this doc_id (after reload/wake), to avoid IPC loops.
  const reauthAttemptedRef = useRef<Set<string>>(new Set());

  const copyLabel = t('text_viewer.md_copy_code');
  const copiedLabel = t('text_viewer.json_copied');
  const copyFailedLabel = t('text_viewer.inspector_copy_failed');
  const plainTextLabel = t('text_viewer.md_code_plain_text');
  const footnotesLabel = t('text_viewer.md_footnotes_title');
  const backrefLabel = t('text_viewer.md_footnote_backref');
  const mathErrorLabel = t('text_viewer.md_math_error_title');
  const alertTitles: Record<string, string> = Object.fromEntries(
    Object.entries(ALERT_TITLE_KEYS).map(([kind, key]) => [kind, t(key)]),
  );
  // Primitive dependency so hydration only re-runs when a resolved title actually changes.
  const alertTitlesSignature = Object.values(alertTitles).join('\u0000');

  const docUriRef = useRef(docUri);
  docUriRef.current = docUri;
  const onOpenUriRef = useRef(onOpenUri);
  onOpenUriRef.current = onOpenUri;
  const onRevealUriRef = useRef(onRevealUri);
  onRevealUriRef.current = onRevealUri;
  // In-document jump history for Alt+Left / Alt+Right and the mouse back / forward buttons.
  const historyRef = useRef<InDocHistoryEngine<MarkdownReaderAnchor> | null>(null);
  if (!historyRef.current) {
    historyRef.current = new InDocHistoryEngine<MarkdownReaderAnchor>({
      maxEntries: MAX_JUMP_HISTORY,
      equals: sameReaderAnchor,
    });
  }
  const prevDocIdRef = useRef(docId);
  if (prevDocIdRef.current !== docId) {
    prevDocIdRef.current = docId;
    historyRef.current.clear();
  }
  const [hoverHref, setHoverHref] = useState<string | null>(null);
  // Follows a link as a click would; set up with the article's link handling.
  const followLinkRef = useRef<(href: string) => void>(() => {});

  /**
   * Block and heading lists of the rendered article, built once per HTML (and again after a
   * `<details>` opens or closes, which hides or shows blocks).
   */
  const getArticleIndex = useCallback((): ArticleIndex | null => {
    const article = articleRef.current;
    if (!article) return null;
    const cached = articleIndexRef.current;
    if (cached && cached.article === article && cached.html === htmlRef.current) return cached;
    const next: ArticleIndex = {
      article,
      html: htmlRef.current,
      blocks: buildSourceBlockIndex(article),
      headings: buildHeadingIndex(article),
    };
    articleIndexRef.current = next;
    return next;
  }, []);

  /** Live reading position, or `null` when the article is not laid out. */
  const measureAnchor = useCallback((): MarkdownReaderAnchor | null => {
    if (chunkedModeRef.current) {
      return chunkNavRef.current?.measureAnchor() ?? null;
    }
    const scroller = scrollRef.current;
    const article = articleRef.current;
    const index = getArticleIndex();
    if (!scroller || !article || !article.isConnected || !index) return null;
    return captureReaderAnchor(measureSourceBlocks(index.blocks, scroller), scroller.scrollTop);
  }, [getArticleIndex]);

  /** Records the current position before an in-document jump, so it can be returned to. */
  const rememberPosition = useCallback(() => {
    const here = measureAnchor();
    if (!here) return;
    if (historyRef.current!.pushLocation(here)) {
      notifyNavigationCapabilityChanged();
    }
  }, [measureAnchor]);

  /**
   * Scrolls to `targetTop()`: at once, and in a long document corrected on the next frames
   * while the blocks around the destination take their real height.
   */
  const jumpTo = useCallback((targetTop: () => number | null) => {
    const scroller = scrollRef.current;
    stopSettleRef.current?.();
    stopSettleRef.current = null;
    if (!scroller) return;
    if (longDocumentRef.current) {
      stopSettleRef.current = scrollAndSettle(scroller, targetTop);
      return;
    }
    const top = targetTop();
    if (top !== null) scroller.scrollTop = top;
  }, []);

  /** Brings `el` into view: smoothly, or in a long document at once and corrected (see jumpTo). */
  const scrollToElement = useCallback(
    (el: Element, block: ScrollBlock) => {
      const scroller = scrollRef.current;
      if (scroller && longDocumentRef.current) {
        jumpTo(() => (el.isConnected ? scrollTopFor(el, scroller, block) : null));
      } else if (typeof el.scrollIntoView === 'function') {
        el.scrollIntoView({ behavior: smoothScrollBehavior(), block });
      }
    },
    [jumpTo],
  );

  /** Steps back (-1) or forward (1) through the jump history; false when there is nothing. */
  const stepHistory = useCallback(
    (direction: -1 | 1): boolean => {
      if (chunkedModeRef.current) {
        const nav = chunkNavRef.current;
        if (!nav) return false;
        const destination = historyRef.current!.step(direction, () => nav.measureAnchor());
        if (!destination) return false;
        notifyNavigationCapabilityChanged();
        return nav.navigateTo({ kind: 'anchor', anchor: destination });
      }
      const scroller = scrollRef.current;
      if (!scroller || !getArticleIndex()) return false;
      const destination = historyRef.current!.step(direction, measureAnchor);
      if (!destination) return false;
      notifyNavigationCapabilityChanged();
      jumpTo(() => {
        const index = getArticleIndex();
        return index
          ? resolveTargetScrollTop(measureSourceBlocks(index.blocks, scroller), {
              kind: 'anchor',
              anchor: destination,
            })
          : null;
      });
      return true;
    },
    [getArticleIndex, jumpTo, measureAnchor],
  );
  const stepHistoryRef = useRef(stepHistory);
  stepHistoryRef.current = stepHistory;
  const navViewId = viewId ?? `document:${docId}`;

  useLayoutEffect(() => {
    return registerNavigationCapability(navViewId, {
      canGoBack: () => historyRef.current?.canGoBack ?? false,
      canGoForward: () => historyRef.current?.canGoForward ?? false,
      goBack: () => {
        void stepHistoryRef.current(-1);
      },
      goForward: () => {
        void stepHistoryRef.current(1);
      },
    });
  }, [navViewId]);

  /** Reading progress bar, written directly: it changes on every scrolled frame. */
  const setProgress = useCallback((pct: number) => {
    if (progressBarRef.current) progressBarRef.current.title = `${pct}%`;
    if (progressFillRef.current) progressFillRef.current.style.transform = `scaleX(${pct / 100})`;
  }, []);

  /** Selects the article text only (not the outline, toolbar or the rest of the app). */
  const selectArticle = useCallback(() => {
    const article = articleRef.current;
    const selection = window.getSelection();
    if (!article || !selection) return;
    const range = document.createRange();
    range.selectNodeContents(article);
    selection.removeAllRanges();
    selection.addRange(range);
  }, []);

  // Ctrl+wheel zoom; re-attached whenever the preview viewport remounts
  // (returning from the chunked reader replaces the scroll element).
  useCtrlWheelZoom(scrollRef, onAdjustFontSize, [docId, onAdjustFontSize, chunkedMode]);

  // Dismiss image lightbox on Escape
  useEffect(() => {
    if (!lightboxImg) return;
    return registerDismissible(DISMISS_PRIORITY.MODAL, () => {
      setLightboxImg(null);
      return true;
    });
  }, [lightboxImg]);

  useEffect(() => {
    // The preview article is unmounted in chunked mode: keep the outline and banner
    // state as they are (an external edit must not clear them, and the banner is the
    // way back). Returning to the preview re-runs this hydration from scratch.
    if (chunkedMode) return;
    const article = articleRef.current;
    if (!article) {
      setPreviewTocItems([]);
      return;
    }

    // 1. Collect headings for TOC navigation. Raw HTML headings without an id (or repeating one)
    //    get their own `ov-md-rawh-*` id: the renderer numbers only Markdown headings
    //    (`ov-md-h-*`), so reusing that scheme here would give two headings the same id.
    const headings = Array.from(article.querySelectorAll('h1, h2, h3, h4, h5, h6'));
    const nextToc: MarkdownTocItem[] = [];
    const seenIds = new Set<string>();
    headings.forEach((el, idx) => {
      if (!el.id || seenIds.has(el.id)) el.id = `ov-md-rawh-${idx}`;
      const id = el.id;
      seenIds.add(id);
      const level = Number(el.tagName.slice(1)) || 1;
      const text = (el.textContent ?? '').trim();
      if (text) {
        nextToc.push({ id, level, text });
      }
    });
    setPreviewTocItems(nextToc);
    setActiveId(nextToc[0]?.id ?? null);
    setProgress(0);

    // Opening or closing a <details> shows or hides blocks: the cached lists are rebuilt.
    articleIndexRef.current = null;
    const onToggle = () => {
      articleIndexRef.current = null;
    };
    // `toggle` does not bubble.
    article.addEventListener('toggle', onToggle, true);

    const cleanups: Array<() => void> = [
      () => article.removeEventListener('toggle', onToggle, true),
    ];

    if (html) {
      // Opened as Markdown: the status bar shows the time from opening until the page with the
      // document (and its code block headers below) has been painted, i.e. the frame after next.
      const openedAt = useAppStore.getState().consumeDocStartPerf(docId);
      if (openedAt !== undefined) {
        let frame = requestFrame(() => {
          frame = requestFrame(() => {
            frame = 0;
            const ms = Math.max(1, Math.round(performance.now() - openedAt));
            useAppStore.getState().updateTabOpenMs(docId, ms);
          });
        });
        cleanups.push(() => {
          if (!frame) return;
          cancelFrame(frame);
          // Re-run before the paint (development double effects, a quick re-render): keep the
          // start time for the next run.
          useAppStore.getState().setDocStartPerf(docId, openedAt);
        });
      }
    }

    // 2. Hydrate local relative images & attach click-to-lightbox
    const imgs = Array.from(article.querySelectorAll('img'));
    for (const img of imgs) {
      const rawSrc = img.getAttribute('src') ?? '';
      if (rawSrc.startsWith('omniview-md-rel://')) {
        // Keep the path as written, so the image can be opened as a file of its own.
        img.setAttribute('data-md-src', rawSrc.slice('omniview-md-rel://'.length));
        img.setAttribute('src', buildMarkdownLocalImageUrl(docId, rawSrc));
      }
      const onImgClick = () => {
        const resolved = img.getAttribute('src') ?? '';
        if (resolved) {
          setLightboxImg({ src: resolved, alt: img.getAttribute('alt') ?? '' });
        }
      };
      img.addEventListener('click', onImgClick);
      cleanups.push(() => img.removeEventListener('click', onImgClick));
    }

    // 3. Wrap wide tables for clean horizontal scroll
    const tables = Array.from(article.querySelectorAll('table'));
    for (const table of tables) {
      if (table.parentElement?.classList.contains('ov-md-table-wrap')) continue;
      const wrap = document.createElement('div');
      wrap.className = 'ov-md-table-wrap';
      table.parentNode?.insertBefore(wrap, table);
      wrap.appendChild(table);
    }

    // 4. Enhance fenced code blocks with dedicated header bar (language badge + copy button) and
    //    syntax highlighting, which is done lazily as blocks come into view (see codeHighlight).
    //    A re-run (e.g. after a UI language change) keeps the existing header and only refreshes
    //    its labels.
    const toHighlight: PendingCodeBlock[] = [];
    const preBlocks = Array.from(article.querySelectorAll('pre'));
    for (const pre of preBlocks) {
      const code = pre.querySelector('code');
      if (!code) continue;

      const langClass = Array.from(code.classList).find((c) => c.startsWith('language-'));
      const langHint = langClass ? langClass.slice('language-'.length) : '';
      const synLang = langHint ? resolveFenceLanguage(langHint) : null;
      if (
        synLang &&
        !code.hasAttribute(HIGHLIGHTED_ATTR) &&
        (code.textContent ?? '').length <= MAX_HIGHLIGHT_CODE_CHARS
      ) {
        toHighlight.push({ pre, code, language: synLang });
      }

      const existingWrap = pre.parentElement?.classList.contains('ov-md-code-wrap')
        ? pre.parentElement
        : null;
      let header = existingWrap
        ? Array.from(existingWrap.children).find((el) =>
            el.classList.contains('ov-md-code-header'),
          ) ?? null
        : null;

      if (!header) {
        header = document.createElement('div');
        header.className = 'ov-md-code-header';

        const newBadge = document.createElement('span');
        newBadge.setAttribute('data-testid', 'md-code-lang-badge');
        newBadge.className = 'font-mono uppercase tracking-wider text-[10px]';

        const newBtn = document.createElement('button');
        newBtn.type = 'button';
        newBtn.setAttribute('data-testid', 'md-code-copy-btn');
        newBtn.className = 'ov-btn-ghost h-5 px-2 font-sans text-[10px] text-[var(--ov-fg)]';

        header.appendChild(newBadge);
        header.appendChild(newBtn);

        if (pre.parentNode) {
          const wrap = document.createElement('div');
          wrap.className = 'ov-md-code-wrap';
          pre.parentNode.insertBefore(wrap, pre);
          wrap.appendChild(header);
          wrap.appendChild(pre);
        }
      }

      const langBadge = header.querySelector('[data-testid="md-code-lang-badge"]');
      if (langBadge) langBadge.textContent = langHint || plainTextLabel;
      const btn = header.querySelector<HTMLButtonElement>('[data-testid="md-code-copy-btn"]');
      if (btn) btn.textContent = copyLabel;
    }
    // One listener for every copy button; the code is read when it is copied.
    const copyTimers = new Map<HTMLButtonElement, number>();
    let copyActive = true;
    const onCopyClick = (e: MouseEvent) => {
      const target = e.target instanceof Element ? e.target : null;
      const btn = target?.closest<HTMLButtonElement>('button[data-testid="md-code-copy-btn"]');
      if (!btn || !article.contains(btn)) return;
      const code = btn.closest('.ov-md-code-wrap')?.querySelector('pre code');
      void writeClipboardText(code?.textContent ?? '').then((ok) => {
        if (!copyActive) return;
        btn.textContent = ok ? copiedLabel : copyFailedLabel;
        const previous = copyTimers.get(btn);
        if (previous !== undefined) window.clearTimeout(previous);
        copyTimers.set(
          btn,
          window.setTimeout(() => {
            btn.textContent = copyLabel;
            copyTimers.delete(btn);
          }, 1200),
        );
      });
    };
    article.addEventListener('click', onCopyClick);
    cleanups.push(() => {
      copyActive = false;
      article.removeEventListener('click', onCopyClick);
      for (const timer of copyTimers.values()) window.clearTimeout(timer);
    });
    const highlighter = createCodeHighlighter(
      toHighlight,
      scrollRef.current,
      (pre) => searchHitsRef.current?.touches(pre) ?? false,
    );
    codeHighlighterRef.current = highlighter;
    // Printing shows every block: highlight the ones not scrolled to yet.
    const onBeforePrint = () => highlighter.highlightAll();
    window.addEventListener('beforeprint', onBeforePrint);
    cleanups.push(() => {
      window.removeEventListener('beforeprint', onBeforePrint);
      highlighter.dispose();
      if (codeHighlighterRef.current === highlighter) codeHighlighterRef.current = null;
    });

    // 5. Localize labels for structure-only renderer output (alert titles, footnote section and back-links)
    for (const title of Array.from(article.querySelectorAll<HTMLElement>('[data-md-alert-title]'))) {
      const label = alertTitles[title.dataset.mdAlertTitle ?? ''];
      if (label) title.textContent = label;
    }
    for (const section of Array.from(article.querySelectorAll('.ov-md-footnotes'))) {
      section.setAttribute('aria-label', footnotesLabel);
    }
    for (const backref of Array.from(article.querySelectorAll('[data-md-fn-backref]'))) {
      backref.setAttribute('aria-label', backrefLabel);
      backref.setAttribute('title', backrefLabel);
    }
    for (const failed of Array.from(article.querySelectorAll('[data-md-math-error]'))) {
      failed.setAttribute('title', mathErrorLabel);
    }

    // 6. Links. `#fragment` links (headings by id or GitHub slug, footnotes, back-links) scroll
    //    here and can be stepped back; links to local files open as tabs and folders in the file
    //    manager. No link ever changes the WebView location (the shell opens web links).
    let flashed: Element | null = null;
    let flashTimer: number | null = null;
    const clearFlash = () => {
      if (flashTimer !== null) window.clearTimeout(flashTimer);
      flashTimer = null;
      flashed?.classList.remove(TARGET_FLASH_CLASS);
      flashed = null;
    };
    const jumpToFragment = (href: string) => {
      const found = resolveMarkdownAnchor(article, href);
      if (!found) return;
      // An equation id sits on its number cell; show and flash the whole equation row.
      const dest: Element = (found.closest('math') ? found.closest('mtr') : null) ?? found;
      rememberPosition();
      const isHeading = /^H[1-6]$/.test(dest.tagName);
      if (isHeading) setActiveId(dest.id);
      scrollToElement(dest, isHeading ? 'start' : 'center');
      if (!isHeading) {
        // Footnotes often sit at the very bottom where scrolling cannot bring them to the top.
        clearFlash();
        dest.classList.add(TARGET_FLASH_CLASS);
        flashed = dest;
        flashTimer = window.setTimeout(clearFlash, TARGET_FLASH_MS);
      }
    };
    followLinkRef.current = (href: string) => {
      const target = classifyMarkdownLink(href, docUriRef.current);
      switch (target.kind) {
        case 'fragment':
          jumpToFragment(target.href);
          break;
        case 'document':
          onOpenUriRef.current?.(target.uri, { fragment: target.fragment });
          break;
        case 'directory':
          onRevealUriRef.current?.(target.uri);
          break;
        case 'external':
          void engineClient.openExternalUrl(target.url);
          break;
        default:
          break;
      }
    };
    const onArticleClick = (e: MouseEvent) => {
      // Middle-click follows a link too (a new tab is where it opens anyway).
      if (e.type === 'auxclick' && e.button !== 1) return;
      const target = e.target as Element | null;
      const anchor = target?.closest?.('a');
      if (!anchor || !article.contains(anchor)) return;
      e.preventDefault();
      const href = anchor.getAttribute('href') ?? '';
      // Web links were already opened by the app shell, which stops their propagation.
      if (classifyMarkdownLink(href, docUriRef.current).kind === 'external') return;
      followLinkRef.current(href);
    };
    article.addEventListener('click', onArticleClick);
    article.addEventListener('auxclick', onArticleClick);
    cleanups.push(() => {
      article.removeEventListener('click', onArticleClick);
      article.removeEventListener('auxclick', onArticleClick);
      clearFlash();
    });

    return () => {
      for (const fn of cleanups) fn();
    };
    // `alertTitles` is covered by `alertTitlesSignature`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    docId,
    html,
    copyLabel,
    copiedLabel,
    copyFailedLabel,
    plainTextLabel,
    footnotesLabel,
    backrefLabel,
    mathErrorLabel,
    alertTitlesSignature,
    rememberPosition,
    scrollToElement,
    setProgress,
    chunkedMode,
  ]);

  // Consent is recorded only after the Rust proxy confirms the allowlist entry; a failed
  // grant stays visible in the banner and the images stay blocked.
  const allowHostsForDoc = useCallback(
    async (hosts: string[]) => {
      const failed: string[] = [];
      for (const h of hosts) {
        try {
          await engineClient.remoteImageAllowHost(docId, h);
          markRemoteImageHostAuthorized(docId, h);
          grantRemoteImageConsent(docId, h);
        } catch {
          failed.push(h);
        }
      }
      setAllowFailed({ docId, hosts: failed });
      setRemoteConsentTick((n) => n + 1);
    },
    [docId],
  );

  // Remote images: a placeholder each until the reader opts in, then `https:` images load.
  useEffect(() => {
    // Chunked mode unmounts the preview article; keep the remote-image banner state
    // until the preview returns and this effect recounts on the fresh article.
    if (chunkedMode) return;
    const article = articleRef.current;
    if (!article) {
      setRemoteImageCount(0);
      return;
    }
    const images = Array.from(
      article.querySelectorAll<HTMLImageElement>(`img[${REMOTE_IMAGE_ATTR}]`),
    );
    setRemoteImageCount(images.length);
    let blockedCount = 0;
    const hostSet = new Set<string>();
    const reauthHosts = new Set<string>();
    const cleanups: Array<() => void> = [];
    for (const img of images) {
      const url = img.getAttribute(REMOTE_IMAGE_ATTR) ?? '';
      const host = remoteImageHost(url);
      const hostname = remoteImageHostname(url);
      const existing = img.previousElementSibling;
      const placeholder =
        existing instanceof HTMLElement && existing.classList.contains(REMOTE_IMAGE_PLACEHOLDER_CLASS)
          ? existing
          : document.createElement('span');
      if (placeholder !== existing) {
        placeholder.className = REMOTE_IMAGE_PLACEHOLDER_CLASS;
        placeholder.setAttribute('data-testid', 'md-remote-image');
        img.parentNode?.insertBefore(placeholder, img);
      }
      placeholder.textContent = img.getAttribute('alt') || host;
      const setState = (state: RemoteImageState) => {
        img.setAttribute(REMOTE_IMAGE_STATE_ATTR, state);
        placeholder.dataset.state = state;
        const titleKey =
          state === 'failed'
            ? 'text_viewer.md_remote_image_failed_title'
            : state === 'insecure'
              ? 'text_viewer.md_remote_image_insecure_title'
              : 'text_viewer.md_remote_image_blocked_title';
        placeholder.title = t(titleKey, { host });
      };

      const anyHostConsented = hasRemoteImageConsent(docId);
      if (!isLoadableRemoteImage(url)) {
        if (!anyHostConsented) {
          blockedCount += 1;
          setState('blocked');
        } else {
          setState('insecure');
        }
        continue;
      }
      const consented = hostname ? hasRemoteImageConsent(docId, hostname) : anyHostConsented;
      // The Rust allowlist is keyed by doc_id and revoked on close, so after a reload/wake
      // consent can exist without a live authorization; re-authorize before loading.
      const authorized = hostname ? isRemoteImageHostAuthorized(docId, hostname) : false;
      if (!consented || !authorized) {
        blockedCount += 1;
        if (hostname) {
          hostSet.add(hostname);
          if (consented && !authorized) {
            reauthHosts.add(hostname);
          }
        }
        setState('blocked');
        continue;
      }
      const previous = img.getAttribute(REMOTE_IMAGE_STATE_ATTR);
      if (previous === 'loaded' || previous === 'failed') {
        setState(previous);
        continue;
      }
      const onLoad = () => setState('loaded');
      const onError = () => {
        img.removeAttribute('src');
        setState('failed');
      };
      img.addEventListener('load', onLoad);
      img.addEventListener('error', onError);
      cleanups.push(() => {
        img.removeEventListener('load', onLoad);
        img.removeEventListener('error', onError);
      });
      const proxyUrl = buildMarkdownRemoteImageProxyUrl(docId, url);
      setState('loading');
      if (img.getAttribute('src') !== proxyUrl) {
        img.setAttribute('src', proxyUrl);
      } else if (img.complete) {
        // Finished while this effect was being re-run.
        setState(img.naturalWidth > 0 ? 'loaded' : 'failed');
      }
    }
    setBlockedRemoteCount(blockedCount);
    setBlockedRemoteHosts(Array.from(hostSet));
    const pendingReauth = Array.from(reauthHosts).filter((h) => {
      const key = `${docId}:${h}`;
      if (reauthAttemptedRef.current.has(key)) return false;
      reauthAttemptedRef.current.add(key);
      return true;
    });
    if (pendingReauth.length > 0) {
      void allowHostsForDoc(pendingReauth);
    }
    return () => {
      for (const fn of cleanups) fn();
    };
  }, [allowHostsForDoc, docId, html, remoteConsentTick, t, chunkedMode]);

  const handleLoadRemoteImages = useCallback(() => {
    if (blockedRemoteHosts.length > 0) {
      void allowHostsForDoc(blockedRemoteHosts);
      return;
    }
    grantRemoteImageConsent(docId);
    setRemoteConsentTick((n) => n + 1);
  }, [allowHostsForDoc, blockedRemoteHosts, docId]);

  const onReaderSearchCountChangeRef = useRef(onReaderSearchCountChange);
  onReaderSearchCountChangeRef.current = onReaderSearchCountChange;
  const readerHitIndexRef = useRef(readerHitIndex);
  readerHitIndexRef.current = readerHitIndex;
  const lastSearchedHtmlRef = useRef<string | null>(null);

  /** Makes search hit `index` (wrapping around) the current one, optionally scrolling to it. */
  const activateHit = useCallback((index: number, scroll: boolean) => {
    searchHitsRef.current?.activate(index, scroll);
  }, []);

  // In-reader search highlights: right away for new HTML, once typing pauses for a new query.
  useEffect(() => {
    if (chunkedMode) return;
    const article = articleRef.current;
    if (!article) return;
    const run = () => {
      searchHitsRef.current?.clear();
      const hits = searchReader(article, scrollRef.current, searchQuery, caseSensitive, useRegex, {
        settle: longDocumentRef.current,
      });
      searchHitsRef.current = hits;
      onReaderSearchCountChangeRef.current?.(hits.count);
      activateHit(readerHitIndexRef.current, true);
      codeHighlighterRef.current?.retryAfterSearch();
    };
    const htmlChanged = lastSearchedHtmlRef.current !== html;
    lastSearchedHtmlRef.current = html;
    if (htmlChanged) {
      run();
      return;
    }
    const timer = window.setTimeout(run, READER_SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [html, searchQuery, caseSensitive, useRegex, activateHit, chunkedMode]);

  // Highlights are registered for the whole page: they go with the reader, as do the corrections
  // of a jump still settling.
  useEffect(
    () => () => {
      searchHitsRef.current?.clear();
      searchHitsRef.current = null;
      stopSettleRef.current?.();
      stopSettleRef.current = null;
    },
    [],
  );

  // Stepping through hits (preview mode only; chunked mode handles its own hits).
  useEffect(() => {
    if (chunkedMode) return;
    activateHit(readerHitIndex, true);
  }, [readerHitIndex, activateHit, chunkedMode]);

  const flushPendingCapture = useCallback(() => {
    if (captureTimerRef.current === null) return;
    window.clearTimeout(captureTimerRef.current);
    captureTimerRef.current = null;
    const anchor = measureAnchor();
    if (anchor) onReaderAnchorChangeRef.current?.(anchor);
  }, [measureAnchor]);

  // A position still waiting for its debounce is measured before the DOM goes away.
  useLayoutEffect(() => flushPendingCapture, [flushPendingCapture]);

  useEffect(() => {
    if (!readerProbeRef) return;
    // While a restore is pinned the user has not moved: the restored target stays valid.
    const probe = () => (pinningRef.current ? null : measureAnchor());
    readerProbeRef.current = probe;
    return () => {
      if (readerProbeRef.current === probe) readerProbeRef.current = null;
    };
  }, [readerProbeRef, measureAnchor]);

  // Restore the reading position after each render and on request, and keep it while images,
  // fonts or the window change the layout, until the user takes over or RESTORE_PIN_MS pass.
  useEffect(() => {
    const scroller = scrollRef.current;
    const article = articleRef.current;
    if (!scroller || !article || !html) return;
    // Returning from the chunked reader restores the spot the preview was left at,
    // ahead of the (older) restore target from when the reader was entered.
    const chunkReturn = chunkedMode ? null : chunkReturnRef.current;
    if (chunkReturn) chunkReturnRef.current = null;
    if (chunkReturn && !chunkReturn.anchor) {
      if (chunkReturn.scrollTop > 0) scroller.scrollTop = chunkReturn.scrollTop;
      return;
    }
    const target: MarkdownReaderTarget | null = chunkReturn?.anchor
      ? { kind: 'anchor', anchor: chunkReturn.anchor }
      : restoreTargetRef.current;
    if (!target) return;

    if (target.kind === 'fragment' && isTruncatedLarge && !chunkedModeRef.current) {
      if (!resolveMarkdownAnchor(article, target.href)) {
        setChunkInitialTarget(target);
        setChunkedMode(true);
        return undefined;
      }
    }
    if (
      isTruncatedLarge &&
      !chunkedModeRef.current &&
      ((target.kind === 'line' && target.line >= previewLineCount) ||
        (target.kind === 'anchor' && target.anchor.topLine >= previewLineCount))
    ) {
      setChunkInitialTarget(target);
      setChunkedMode(true);
      return undefined;
    }

    let active = true;
    let appliedTop: number | null = null;
    let timer = 0;
    let observer: ResizeObserver | null = null;
    // Layout changes arrive in bursts (many images, one resize each): the first one in a frame
    // is applied right away, the rest once at the next frame.
    let frame = 0;
    let appliedThisFrame = false;
    let reported: MarkdownReaderAnchor | null = null;
    let fragmentDest: HTMLElement | null = null;
    const stage = stageRef.current;

    const apply = () => {
      const index = getArticleIndex();
      if (!index) return;
      let top: number | null;
      if (target.kind === 'fragment') {
        // Looked up once (each lookup scans the article); again only if it left the page.
        if (!fragmentDest?.isConnected) fragmentDest = resolveMarkdownAnchor(article, target.href);
        top = fragmentDest ? scrollTopOfElement(fragmentDest, scroller) : null;
      } else {
        top = resolveTargetScrollTop(measureSourceBlocks(index.blocks, scroller), target);
      }
      if (top === null) return;
      scroller.scrollTop = top;
      appliedTop = scroller.scrollTop;
      if (target.kind === 'fragment') {
        // Arriving at a linked spot is a navigation: it becomes the reading position.
        const reached = captureReaderAnchor(measureSourceBlocks(index.blocks, scroller), appliedTop);
        if (reached && !sameReaderAnchor(reached, reported)) {
          reported = reached;
          onReaderAnchorChangeRef.current?.(reached);
        }
      }
    };
    const stop = () => {
      if (!active) return;
      active = false;
      pinningRef.current = false;
      window.clearTimeout(timer);
      if (frame) cancelFrame(frame);
      observer?.disconnect();
      article.removeEventListener('load', reapply, true);
      for (const type of USER_SCROLL_INTENT_EVENTS) stage?.removeEventListener(type, stop, true);
      window.removeEventListener('keydown', stop, true);
    };
    const reapplyNow = () => {
      if (!active) return;
      // Something else moved the view (search hit, outline, scroll anchoring): leave it there. In
      // a long document the browser's scroll anchoring also moves it while blocks take their real
      // height; only the user's own input ends the pin there.
      if (
        !longDocumentRef.current &&
        appliedTop !== null &&
        Math.abs(scroller.scrollTop - appliedTop) > 2
      ) {
        stop();
        return;
      }
      apply();
    };
    function reapply() {
      if (!active) return;
      if (appliedThisFrame) {
        if (!frame) {
          frame = requestFrame(() => {
            frame = 0;
            appliedThisFrame = false;
            reapplyNow();
          });
        }
        return;
      }
      appliedThisFrame = true;
      reapplyNow();
      if (!frame) {
        frame = requestFrame(() => {
          frame = 0;
          appliedThisFrame = false;
        });
      }
    }

    pinningRef.current = true;
    apply();
    if (typeof ResizeObserver === 'function') {
      observer = new ResizeObserver(reapply);
      observer.observe(article);
    }
    // `load` does not bubble; images report it in the capture phase.
    article.addEventListener('load', reapply, true);
    for (const type of USER_SCROLL_INTENT_EVENTS) {
      stage?.addEventListener(type, stop, { capture: true, passive: true });
    }
    window.addEventListener('keydown', stop, true);
    timer = window.setTimeout(stop, RESTORE_PIN_MS);
    return stop;
  }, [html, restoreKey, getArticleIndex, chunkedMode, isTruncatedLarge, previewLineCount, setChunkedMode]);

  // Apply restoreTarget into chunked view when already in chunked mode (e.g. restart/jump).
  useEffect(() => {
    if (!chunkedMode || !restoreTarget) return;
    setChunkInitialTarget(restoreTarget);
    if (chunkNavRef.current) {
      chunkNavRef.current.navigateTo(restoreTarget);
    }
  }, [chunkedMode, restoreTarget, restoreKey]);

  const triggerPrint = useCallback(() => {
    if (!chunkedModeRef.current && !isTruncatedLarge) {
      printMarkdownArticle(window, docId);
      return;
    }
    cancelChunkedPrint();
    const runId = printRunRef.current;
    setPrintError(false);
    setChunkPrintState(null);
    void (async () => {
      try {
        let idx = chunkIndex;
        if (!idx) {
          const reqId = nextEngineRequestId();
          printReqIdRef.current = reqId;
          idx = await engineClient.textMdIndex(docId, undefined, reqId);
          printReqIdRef.current = null;
          if (printRunRef.current !== runId) return;
          setChunkIndex(idx);
        }
        const totalTarget = Math.min(idx.blocks.length, MAX_MD_PRINT_BLOCKS);
        setPrintPreparing({ done: 0, total: totalTarget });
        const parts: string[] = [];
        let bytes = 0;
        let renderedCount = 0;
        while (renderedCount < totalTarget && bytes < MAX_MD_PRINT_HTML_BYTES) {
          const reqId = nextEngineRequestId();
          printReqIdRef.current = reqId;
          const res = await engineClient.textMdRenderChunk(
            docId,
            renderedCount,
            1,
            Number(idx.render_epoch),
            reqId,
          );
          printReqIdRef.current = null;
          if (printRunRef.current !== runId) return;
          parts.push(res.html);
          bytes += res.html.length;
          renderedCount += 1;
          setPrintPreparing({ done: renderedCount, total: totalTarget });
        }
        if (printRunRef.current !== runId) return;
        const wasTruncated = idx.truncated || renderedCount < idx.blocks.length;
        const printedLines =
          renderedCount > 0 ? idx.blocks[renderedCount - 1].line_end + 1 : 0;
        setPrintPreparing(null);
        setChunkPrintState({
          html: parts.join('\n'),
          truncated: wasTruncated,
          printedLines,
          totalLines: idx.total_lines,
        });
        printTimerRef.current = window.setTimeout(() => {
          printTimerRef.current = null;
          if (printRunRef.current !== runId) return;
          if (chunkPrintRef.current) {
            hydrateChunkDom(chunkPrintRef.current, docId, alertTitles);
          }
          printReaderArticle('markdown', window, docId, () => {
            setChunkPrintState(null);
          });
        }, 0);
      } catch {
        if (printRunRef.current !== runId) return;
        printReqIdRef.current = null;
        setPrintPreparing(null);
        setPrintError(true);
      }
    })();
  }, [docId, chunkIndex, isTruncatedLarge, cancelChunkedPrint, alertTitles]);

  useEffect(() => {
    if (!printRef) return undefined;
    printRef.current = triggerPrint;
    return () => {
      if (printRef.current === triggerPrint) printRef.current = null;
    };
  }, [printRef, triggerPrint]);

  // Reader shortcuts: Alt+Left / Alt+Right step through jumps, Ctrl+A selects the article only
  // and Ctrl+P prints it. The mouse back / forward buttons step too. All of them are kept from
  // the WebView, whose defaults would navigate, select or print the whole app.
  useEffect(() => {
    const unregisterKeys = registerDocumentKeyHandler(docId, (e, ctx) => {
      if (ctx.isEditable) return false;
      if (e.altKey && !ctx.mod && !e.shiftKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
        e.preventDefault();
        stepHistory(e.key === 'ArrowLeft' ? -1 : 1);
        return true;
      }
      if (ctx.mod && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'a') {
        e.preventDefault();
        selectArticle();
        return true;
      }
      if (ctx.mod && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'p') {
        e.preventDefault();
        triggerPrint();
        return true;
      }
      return false;
    });
    const onMouseUp = (e: MouseEvent) => {
      if (e.button !== 3 && e.button !== 4) return;
      e.preventDefault();
      stepHistory(e.button === 3 ? -1 : 1);
    };
    // The browser would act on the button press itself as well.
    const swallowSideButton = (e: MouseEvent) => {
      if (e.button === 3 || e.button === 4) e.preventDefault();
    };
    window.addEventListener('mouseup', onMouseUp);
    window.addEventListener('mousedown', swallowSideButton);
    window.addEventListener('auxclick', swallowSideButton);
    return () => {
      unregisterKeys();
      window.removeEventListener('mouseup', onMouseUp);
      window.removeEventListener('mousedown', swallowSideButton);
      window.removeEventListener('auxclick', swallowSideButton);
    };
  }, [selectArticle, stepHistory, triggerPrint]);

  // Link target shown in the status bar while the pointer is over a link.
  const handleArticleMouseOver = (e: ReactMouseEvent<HTMLElement>) => {
    const anchor = (e.target as Element | null)?.closest?.('a[href]');
    const href = anchor?.getAttribute('href') ?? '';
    const target = href ? classifyMarkdownLink(href, docUri) : null;
    setHoverHref(target && target.kind !== 'unsupported' ? displayMarkdownLink(href) : null);
  };

  const excerptItem = useExcerptItem();
  // Reader entries for the shell's context menu, which lists them above its file actions.
  const handleReaderContextMenu = (e: ReactMouseEvent<HTMLElement>) => {
    const target = e.target as Element | null;
    const article = articleRef.current ?? target?.closest?.('.ov-markdown') ?? null;
    // In chunked mode the handler also covers the table of contents, which is not the article.
    if (!article) return;
    const range = window.getSelection();
    const selectedText = range?.anchorNode && range.focusNode && article?.contains(range.anchorNode) &&
      article.contains(range.focusNode) && target && range.rangeCount && range.getRangeAt(0).intersectsNode(target)
      ? range.toString() : '';
    const selection = selectedText.trim();
    const link = target?.closest?.('a[href]');
    const linkHref = link && article?.contains(link) ? link.getAttribute('href') : null;
    const followable =
      linkHref !== null && classifyMarkdownLink(linkHref, docUri).kind !== 'unsupported';
    const imageSrc = target?.closest?.('img[data-md-src]')?.getAttribute('data-md-src') ?? null;
    const formula = target?.closest?.('[data-md-tex]');
    const formulaTex = formula && article?.contains(formula) ? formula.getAttribute('data-md-tex') : null;
    const writeClipboard = (text: string) => void navigator.clipboard?.writeText(text);

    const items: ContextMenuContribution[] = [];
    if (selection) {
      items.push({ id: 'md-copy', label: t('text_viewer.md_ctx_copy'), run: () => writeClipboard(selectedText) });
      const start = range!.getRangeAt(0).startContainer;
      const block = (start instanceof Element ? start : start.parentElement)?.closest<HTMLElement>('[data-source-line]');
      items.push(...excerptItem(selection, { line: Number(block?.dataset.sourceLine ?? 0) }));
    }
    // Only the blocks on screen exist in chunked mode, so there is no whole article to select.
    if (articleRef.current) {
      items.push({ id: 'md-select-all', label: t('text_viewer.md_ctx_select_all'), run: selectArticle });
    }
    if (selection && onFindText) {
      items.push({
        id: 'md-find-selection',
        label: t('text_viewer.md_ctx_find_selection'),
        run: () => onFindText(selection),
      });
    }
    if (followable && linkHref !== null) {
      items.push({
        id: 'md-open-link',
        label: t('text_viewer.md_ctx_open_link'),
        run: () => followLinkRef.current(linkHref),
      });
      items.push({
        id: 'md-copy-link',
        label: t('text_viewer.md_ctx_copy_link'),
        run: () => {
          const address = markdownLinkAddress(linkHref, docUri);
          if (address) writeClipboard(address);
        },
      });
    }
    if (imageSrc && onOpenUri) {
      items.push({
        id: 'md-open-image',
        label: t('text_viewer.md_ctx_open_image'),
        run: () => openLocalImage(imageSrc),
      });
    }
    if (formulaTex) {
      // The rendered formula copies as loose Unicode symbols; its source is what users want.
      items.push({
        id: 'md-copy-latex',
        label: t('text_viewer.md_ctx_copy_latex'),
        run: () => writeClipboard(formulaTex),
      });
    }
    const code = target?.closest('pre')?.querySelector('code');
    if (code && !selection && !formulaTex) {
      items.push({ id: 'md-copy-code', label: t('menu.copy_code'), run: () => writeClipboard(code.textContent ?? '') });
    }
    const objectActions = items.filter(item => item.id !== 'md-select-all');
    contributeContextMenuItems(objectActions.length
      ? objectActions.map(item => ({ ...item, objectOnly: true }))
      : items);
  };

  const openLocalImage = (relPath: string) => {
    const target = classifyMarkdownLink(relPath, docUri);
    if (target.kind === 'document') onOpenUri?.(target.uri);
  };

  const minLevel = useMemo(
    () => (tocItems.length > 0 ? Math.min(...tocItems.map((i) => i.level)) : 1),
    [tocItems],
  );

  const filteredTocItems = useMemo(() => {
    const needle = tocFilter.trim().toLowerCase();
    if (!needle) return tocItems;
    return tocItems.filter((item) => item.text.toLowerCase().includes(needle));
  }, [tocItems, tocFilter]);

  /** Progress bar and current outline entry for the current scroll offset. */
  const updateScrollIndicators = useCallback(() => {
    const scroller = scrollRef.current;
    const index = getArticleIndex();
    if (!scroller || !index) return;
    // Every layout read comes before the writes: a write between two reads would make the second
    // one lay the page out again within the frame.
    const maxScroll = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
    const pct = maxScroll > 0 ? Math.min(100, Math.round((scroller.scrollTop / maxScroll) * 100)) : 0;
    let current: string | undefined;
    if (index.headings.length > 0) {
      const containerTop = scroller.getBoundingClientRect().top;
      const found = findActiveHeading(index.headings, containerTop, ACTIVE_HEADING_OFFSET_PX);
      current = found >= 0 ? index.headings[found].id : tocItemsRef.current[0]?.id;
    }
    setProgress(pct);
    if (current) setActiveId(current);
  }, [getArticleIndex, setProgress]);

  useEffect(
    () => () => {
      if (scrollFrameRef.current) cancelFrame(scrollFrameRef.current);
      scrollFrameRef.current = 0;
    },
    [],
  );

  const handleScroll = () => {
    // Scrolls caused by a pinned restore are not the user's position.
    if (!pinningRef.current && onReaderAnchorChangeRef.current) {
      onReaderScroll?.();
      if (captureTimerRef.current !== null) window.clearTimeout(captureTimerRef.current);
      captureTimerRef.current = window.setTimeout(flushPendingCapture, POSITION_CAPTURE_DEBOUNCE_MS);
    }
    if (scrollFrameRef.current) return;
    scrollFrameRef.current = requestFrame(() => {
      scrollFrameRef.current = 0;
      updateScrollIndicators();
    });
  };

  useEffect(() => {
    if (!chunkedMode) updateScrollIndicators();
  }, [chunkedMode, updateScrollIndicators]);

  const onTocChangeRef = useRef(onTocChange);
  onTocChangeRef.current = onTocChange;

  const closeToc = useCallback(() => {
    onTocChangeRef.current(false);
    toggleRef.current?.focus({ preventScroll: true });
  }, []);

  const handleJumpHeading = useCallback(
    (id: string) => {
      setActiveId(id);
      if (chunkedModeRef.current) {
        rememberPosition();
        chunkNavRef.current?.navigateTo({ kind: 'fragment', href: `#${id}` });
        if (panelRef.current && getComputedStyle(panelRef.current).position === 'absolute') {
          closeToc();
        }
        return;
      }
      const article = articleRef.current;
      if (!article) return;
      const target = article.querySelector(`[id="${id.replace(/["\\]/g, '\\$&')}"]`);
      if (target) {
        rememberPosition();
        scrollToElement(target, 'start');
      }
      if (panelRef.current && getComputedStyle(panelRef.current).position === 'absolute') {
        closeToc();
      }
    },
    [closeToc, rememberPosition, scrollToElement],
  );

  const widthClass = widthMode === 'full' ? 'max-w-none' : 'max-w-3xl';
  const clearBookmarkLine = useCallback(() => {
    if (bookmarkLineRef) bookmarkLineRef.current = null;
  }, [bookmarkLineRef]);
  useLayoutEffect(() => clearBookmarkLine, [clearBookmarkLine, docId, html, contentRevision, chunkedMode, restoreKey]);

  return (
    <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
      {printPreparing && (
        <div
          data-testid="md-print-preparing"
          role="status"
          className="flex items-center justify-between gap-2 border-b border-[var(--ov-border)] bg-[var(--ov-surface)] px-3 py-1.5 text-xs text-[var(--ov-fg)]"
        >
          <span className="min-w-0 truncate">
            {t('text_viewer.md_print_preparing', {
              done: printPreparing.done,
              total: printPreparing.total,
            })}
          </span>
          <button
            type="button"
            data-testid="md-print-cancel-btn"
            onClick={cancelChunkedPrint}
            className="ov-btn-ghost shrink-0 border border-[var(--ov-border)] px-2 text-[11px]"
          >
            {t('text_viewer.print_cancel')}
          </button>
        </div>
      )}
      {printError && (
        <div
          data-testid="md-print-error"
          role="alert"
          className="flex items-center justify-between gap-2 border-b border-[var(--ov-border)] bg-[var(--ov-surface)] px-3 py-1.5 text-xs text-[var(--ov-danger)]"
        >
          <span className="min-w-0 truncate">{t('text_viewer.md_print_failed')}</span>
          <button
            type="button"
            onClick={() => setPrintError(false)}
            className="ov-btn-ghost shrink-0 px-2 text-[11px]"
          >
            <IconClose size={12} />
          </button>
        </div>
      )}
      {isTruncatedLarge && (
        <div
          data-testid="md-truncated-banner"
          className="flex items-center justify-between gap-2 border-b border-[var(--ov-border)] bg-[var(--ov-surface)] px-3 py-1.5 text-xs text-[var(--ov-fg)]"
        >
          <span>{t('text_viewer.md_large_truncated_hint', { count: previewLineCount })}</span>
          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              data-testid="md-open-chunked-btn"
              aria-pressed={chunkedMode}
              onClick={() => {
                if (!chunkedMode) {
                  chunkReturnRef.current = {
                    anchor: measureAnchor(),
                    scrollTop: scrollRef.current?.scrollTop ?? 0,
                  };
                }
                setChunkedMode((prev) => !prev);
              }}
              className={`ov-btn-ghost border border-[var(--ov-border)] px-2 text-[11px] ${chunkedMode ? 'ov-btn-ghost-active' : ''}`}
            >
              {chunkedMode ? t('text_viewer.md_preview_mode') : t('text_viewer.md_chunked_mode')}
            </button>
            {onSwitchToSource && (
              <button
                type="button"
                data-testid="md-truncated-switch-source-btn"
                onClick={onSwitchToSource}
                className="ov-btn-ghost border border-[var(--ov-border)] px-2 text-[11px]"
              >
                {t('text_viewer.mode_source')}
              </button>
            )}
          </div>
        </div>
      )}
      {remoteImageCount > 0 && blockedRemoteCount > 0 && (
        <div
          data-testid="md-remote-images-banner"
          role="status"
          className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--ov-border)] bg-[var(--ov-surface)] px-3 py-1.5 text-xs text-[var(--ov-fg)]"
        >
          {allowFailedHosts.length > 0 && (
            <span
              role="alert"
              data-testid="md-remote-images-allow-error"
              className="min-w-0 basis-full break-all text-[var(--ov-danger)]"
            >
              {t('text_viewer.md_remote_images_allow_failed', {
                hosts: allowFailedHosts.join(', '),
              })}
            </span>
          )}
          <span className="min-w-0 break-all">
            {blockedRemoteHosts.length > 0
              ? t('text_viewer.md_remote_images_blocked_hosts', {
                  count: blockedRemoteCount,
                  hosts: blockedRemoteHosts.join(', '),
                })
              : t('text_viewer.md_remote_images_blocked', { count: blockedRemoteCount })}
          </span>
          <div className="flex flex-wrap items-center gap-1.5">
            {blockedRemoteHosts.length > 1 &&
              blockedRemoteHosts.map((host) => (
                <button
                  key={host}
                  type="button"
                  data-testid={`md-remote-host-allow-${host}`}
                  onClick={() => void allowHostsForDoc([host])}
                  className="ov-btn-ghost border border-[var(--ov-border)] px-2 text-[11px]"
                >
                  {host}
                </button>
              ))}
            <button
              type="button"
              data-testid="md-remote-images-load-btn"
              onClick={handleLoadRemoteImages}
              className="ov-btn-ghost border border-[var(--ov-border)] px-2 text-[11px]"
            >
              {t('text_viewer.md_remote_images_load')}
            </button>
          </div>
        </div>
      )}

      <div
        ref={stageRef}
        onClickCapture={(event) => {
          if (!bookmarkLineRef || !(event.target instanceof Element)) return;
          const block = event.target.closest<HTMLElement>('[data-source-line]');
          const scroller = block?.closest('.ov-markdown')?.parentElement;
          const line = Number(block?.dataset.sourceLine);
          clearBookmarkLine();
          if (block && scroller && Number.isSafeInteger(line) && line >= 0 && !event.target.closest('a,button')) {
            const top = scroller.scrollTop;
            // F2 can precede the scroll event after the viewport has already moved.
            bookmarkLineRef.current = () => block.isConnected && scroller.scrollTop === top ? line : null;
          }
        }}
        onScrollCapture={() => {
          // An earlier scroll event may be delivered after a new click.
          if (bookmarkLineRef?.current?.() == null) clearBookmarkLine();
        }}
        onWheelCapture={clearBookmarkLine}
        onContextMenu={chunkedMode ? handleReaderContextMenu : undefined}
        className="ov-md-stage relative flex min-h-0 min-w-0 flex-1"
        data-side={tocSide}
        data-open={tocOpen && tocItems.length > 0}
        onKeyDown={(e) => {
          if (e.key === 'Escape' && panelRef.current) {
            e.preventDefault();
            e.stopPropagation();
            closeToc();
          }
        }}
      >
        {tocItems.length > 0 && (
          <button
            ref={toggleRef}
            type="button"
            data-testid="md-toc-toggle-btn"
            className="ov-md-toc-handle"
            aria-expanded={tocOpen}
            aria-controls={tocOpen ? `md-toc-${docId}` : undefined}
            aria-label={t(tocOpen ? 'text_viewer.md_toc_close' : 'text_viewer.md_toc_open')}
            title={t(tocOpen ? 'text_viewer.md_toc_close' : 'text_viewer.md_toc_open')}
            onClick={() => onTocChange(!tocOpen)}
          >
            {(tocSide === 'left') !== tocOpen ? <IconChevronRight /> : <IconChevronLeft />}
          </button>
        )}
        {tocOpen && tocItems.length > 0 && (
          <MarkdownTocPanel
            panelRef={panelRef}
            docId={docId}
            totalCount={tocItems.length}
            items={filteredTocItems}
            minLevel={minLevel}
            activeId={activeId}
            filter={tocFilter}
            onFilterChange={setTocFilter}
            onJump={handleJumpHeading}
          />
        )}
        {chunkedMode ? (
          <MarkdownChunkedView
            docId={docId}
            contentRevision={contentRevision}
            fontSize={fontSize}
            widthMode={widthMode}
            alertTitles={alertTitles}
            docUri={docUri}
            onOpenUri={onOpenUri}
            onRevealUri={onRevealUri}
            onAdjustFontSize={onAdjustFontSize}
            navRef={chunkNavRef}
            initialTarget={chunkInitialTarget}
            onIndexReady={setChunkIndex}
            onReaderAnchorChange={onReaderAnchorChange}
            onReaderScroll={onReaderScroll}
            onBeforeJump={rememberPosition}
            onScrollMetrics={({ pct, activeHeadingId }) => {
              setProgress(pct);
              if (activeHeadingId) setActiveId(activeHeadingId);
            }}
            searchQuery={searchQuery}
            caseSensitive={caseSensitive}
            useRegex={useRegex}
            readerHitIndex={readerHitIndex}
            onReaderSearchCountChange={onReaderSearchCountChange}
            onReaderSearchInvalidChange={onReaderSearchInvalidChange}
          />
        ) : (
          <div
            ref={scrollRef}
            onScroll={handleScroll}
            onContextMenu={handleReaderContextMenu}
            className="min-h-0 min-w-0 flex-1 overflow-auto px-9 py-6"
          >
            <article
              ref={articleRef}
              data-testid="md-article"
              {...(chunkPrintState ? {} : { 'data-ov-print-root': '' })}
              data-ov-print-doc={docId}
              className={`ov-markdown mx-auto ${widthClass}${longDocument ? ' ov-md-long' : ''}`}
              style={{ fontSize: `${fontSize}px` }}
              onMouseOver={handleArticleMouseOver}
              onMouseLeave={() => setHoverHref(null)}
              dangerouslySetInnerHTML={{ __html: html }}
            />
          </div>
        )}
        {chunkPrintState && (
          <article
            ref={chunkPrintRef}
            data-testid="md-chunk-print-surface"
            data-ov-print-root=""
            data-ov-print-doc={docId}
            className={`hidden min-w-0 ov-markdown mx-auto print:block ${widthClass}`}
            style={{ fontSize: `${fontSize}px` }}
          >
            {chunkPrintState.truncated && (
              <div
                data-testid="md-print-truncated-banner"
                className="mb-3 border border-[var(--ov-border)] px-3 py-2 text-xs text-[var(--ov-muted)]"
              >
                {t('text_viewer.md_print_truncated_notice', {
                  printedLines: chunkPrintState.printedLines,
                  totalLines: chunkPrintState.totalLines,
                })}
              </div>
            )}
            <div dangerouslySetInnerHTML={{ __html: chunkPrintState.html }} />
          </article>
        )}
      </div>

      {/* Bottom 2px reading progress bar; written directly on scroll (see setProgress). */}
      <div
        ref={progressBarRef}
        data-testid="md-progress-bar"
        className="h-[2px] w-full shrink-0 bg-[var(--ov-border-subtle)]/40"
        title="0%"
        aria-hidden="true"
      >
        <div
          ref={progressFillRef}
          className="ov-md-progress-fill h-full bg-[var(--ov-log-info)]"
          style={{ transform: 'scaleX(0)' }}
        />
      </div>

      {hoverHref && (
        <ViewerStatusItems>
          <span
            data-testid="md-link-target"
            className="min-w-0 max-w-[60vw] truncate font-mono text-[11px] text-[var(--ov-muted)]"
            title={hoverHref}
          >
            {hoverHref}
          </span>
        </ViewerStatusItems>
      )}

      {/* Click-to-Zoom Image Lightbox (Dismiss on outside click or Escape) */}
      {lightboxImg && (
        <div
          ref={lightboxRef}
          data-testid="md-image-lightbox"
          role="dialog"
          aria-modal="true"
          aria-label={lightboxImg.alt || t('epub_viewer.lightbox_close')}
          tabIndex={-1}
          onClick={() => setLightboxImg(null)}
          className="fixed inset-0 z-50 flex flex-col items-center justify-center bg-black/80 p-6"
        >
          <button
            ref={lightboxCloseRef}
            type="button"
            data-testid="md-lightbox-close-btn"
            aria-label={t('epub_viewer.lightbox_close')}
            onClick={(e) => {
              e.stopPropagation();
              setLightboxImg(null);
            }}
            className="absolute end-4 top-4 rounded-md bg-black/60 px-2.5 py-1 text-xs text-white hover:bg-black/80"
          >
            <IconClose size={12} />
          </button>
          <img
            src={lightboxImg.src}
            alt={lightboxImg.alt}
            onClick={(e) => e.stopPropagation()}
            className="max-h-[85vh] max-w-[92vw] rounded-lg object-contain shadow-2xl"
          />
          {lightboxImg.alt && (
            <span className="mt-2 rounded bg-black/60 px-3 py-1 text-xs text-white/90">
              {lightboxImg.alt}
            </span>
          )}
        </div>
      )}
    </div>
  );
}
