import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
} from 'react';
import { useTranslation } from 'react-i18next';
import {
  buildMarkdownLocalImageUrl,
  engineClient,
  nextEngineRequestId,
} from '../../services/engineClient';
import type {
  MarkdownWidthMode,
  MdDocumentIndexResponse,
  MdSearchHit,
} from '../../types/text';
import { chunkOffsets } from '../../utils/docChunkWindow';
import { useChunkLayout, useChunkWindow } from '../../hooks/useChunkWindow';
import { useCtrlWheelZoom } from '../../hooks/useCtrlWheelZoom';
import { safeDecodeURIComponent } from '../../utils/resourceUri';
import { BLOCKED_MARKDOWN_HREF, resolveMarkdownAnchor } from './utils/markdownAnchors';
import { classifyMarkdownLink } from './utils/markdownLinks';
import {
  captureReaderAnchor,
  resolveTargetScrollTop,
  sameReaderAnchor,
  scrollTopOfElement,
  type MarkdownReaderAnchor,
  type MarkdownReaderTarget,
} from './utils/markdownPosition';
import { buildSourceBlockIndex, measureSourceBlocks } from './utils/blockIndex';
import { MD_READER_MAX_HITS, searchReader, type ReaderSearchHits } from './utils/readerSearch';

const TARGET_FLASH_CLASS = 'ov-md-target-flash';
const TARGET_FLASH_MS = 1600;
const POSITION_CAPTURE_DEBOUNCE_MS = 150;
const SEARCH_DEBOUNCE_MS = 120;
const GITHUB_ID_PREFIX = 'user-content-';
const AUTHOR_ID_PREFIX = 'ov-md-user-';

export interface ChunkedNavigationHandle {
  measureAnchor(): MarkdownReaderAnchor | null;
  navigateTo(target: MarkdownReaderTarget): boolean;
}

export interface MarkdownChunkedViewProps {
  docId: number;
  targetChunkBytes?: number;
  jumpToBlockId?: number | null;
  onIndexReady?: (index: MdDocumentIndexResponse) => void;
  /**
   * Content revision signal: bumped by the owner whenever the document content may
   * have changed (external edit, encoding switch), even when the capped preview HTML
   * is byte-identical. A change re-indexes, preserving the block anchor.
   */
  contentRevision?: number;
  fontSize?: number;
  widthMode?: MarkdownWidthMode;
  /** Localized GitHub alert titles (`data-md-alert-title` kind -> label), as in the preview. */
  alertTitles?: Readonly<Record<string, string>>;
  /** Resource URI of this document; relative links resolve against it. */
  docUri?: string;
  onOpenUri?: (uri: string, options?: { fragment?: string | null }) => void;
  onRevealUri?: (uri: string) => void;
  onAdjustFontSize?: (step: -1 | 1) => void;
  /** Rendered-chunk LRU byte budget (injectable for tests). */
  cacheBudgetBytes?: number;
  /** Imperative navigation/position handle for TOC, history, and tab-switch probes (`MD-03`). */
  navRef?: MutableRefObject<ChunkedNavigationHandle | null>;
  /** Initial target applied once the chunk index loads (`MD-03`). */
  initialTarget?: MarkdownReaderTarget | null;
  onReaderAnchorChange?: (anchor: MarkdownReaderAnchor) => void;
  onReaderScroll?: () => void;
  /** Called immediately before an in-document jump so history records the origin (`MD-03`). */
  onBeforeJump?: () => void;
  /** Live reading progress and active heading id synced to the parent pane (`MD-03`). */
  onScrollMetrics?: (metrics: { pct: number; activeHeadingId: string | null }) => void;
  /** Whole-document cross-chunk search parameters (`MD-03`). */
  searchQuery?: string;
  caseSensitive?: boolean;
  useRegex?: boolean;
  readerHitIndex?: number;
  onReaderSearchCountChange?: (count: number) => void;
  /** Engine rejected the search pattern; presented as the search error, not zero hits. */
  onReaderSearchInvalidChange?: (invalid: boolean) => void;
}

type IndexErrorKind = 'load' | 'stale';

type PendingChunkTarget =
  | { kind: 'fragment'; blockId: number; href: string; flash: boolean }
  | { kind: 'position'; blockId: number; target: Exclude<MarkdownReaderTarget, { kind: 'fragment' }> }
  | { kind: 'searchHit'; blockId: number; blockHitIndex: number; line: number };

/** A stale-epoch rejection from the engine, or our own epoch-mismatch fence. */
function isStaleEpochError(error: unknown): boolean {
  if (error instanceof Error && error.message === 'md_chunk_mismatch') return true;
  if (error === null || typeof error !== 'object') return false;
  const candidate = error as { params?: { detail?: unknown; reason?: unknown }; detail?: unknown; message?: unknown };
  return (
    candidate.params?.detail === 'markdown_stale_epoch' ||
    candidate.params?.reason === 'stale_epoch' ||
    candidate.detail === 'markdown_stale_epoch' ||
    (typeof candidate.message === 'string' && candidate.message.includes('markdown_stale_epoch'))
  );
}

/** Hydrates freshly mounted chunk DOM the way the preview does (idempotent). */
export function hydrateChunkDom(
  root: HTMLElement,
  docId: number,
  alertTitles: Readonly<Record<string, string>>,
): void {
  for (const img of Array.from(root.querySelectorAll('img'))) {
    const rawSrc = img.getAttribute('src') ?? '';
    if (rawSrc.startsWith('omniview-md-rel://')) {
      img.setAttribute('data-md-src', rawSrc.slice('omniview-md-rel://'.length));
      img.setAttribute('src', buildMarkdownLocalImageUrl(docId, rawSrc));
    }
  }
  for (const title of Array.from(root.querySelectorAll<HTMLElement>('[data-md-alert-title]'))) {
    const label = alertTitles[title.dataset.mdAlertTitle ?? ''];
    if (label && title.textContent !== label) title.textContent = label;
  }
  for (const table of Array.from(root.querySelectorAll('table'))) {
    if (table.parentElement?.classList.contains('ov-md-table-wrap')) continue;
    const wrap = document.createElement('div');
    wrap.className = 'ov-md-table-wrap';
    table.parentNode?.insertBefore(wrap, table);
    wrap.appendChild(table);
  }
}

function flashElement(el: Element | null): void {
  if (!(el instanceof HTMLElement)) return;
  el.classList.remove(TARGET_FLASH_CLASS);
  // Trigger reflow so repeating the same jump replays the highlight animation.
  void el.offsetWidth;
  el.classList.add(TARGET_FLASH_CLASS);
  window.setTimeout(() => el.classList.remove(TARGET_FLASH_CLASS), TARGET_FLASH_MS);
}

function blockIndexForLine(index: MdDocumentIndexResponse, line: number): number {
  const { blocks } = index;
  if (blocks.length === 0) return -1;
  let lo = 0;
  let hi = blocks.length - 1;
  let found = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (blocks[mid].line_start <= line) {
      found = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return found;
}

function resolveFragmentBlock(
  index: MdDocumentIndexResponse,
  href: string,
): { blockId: number; line: number } | null {
  if (!href.startsWith('#') || href === BLOCKED_MARKDOWN_HREF) return null;
  const raw = href.slice(1).trim();
  const decoded = safeDecodeURIComponent(raw).trim();
  if (!decoded) return null;

  const candidates = [decoded];
  if (raw !== decoded) candidates.push(raw);
  if (decoded.toLowerCase().startsWith(GITHUB_ID_PREFIX)) {
    candidates.push(decoded.slice(GITHUB_ID_PREFIX.length));
  }

  for (const candidate of candidates) {
    const hExact = index.headings.find(
      (h) => `ov-md-h-${h.heading_index}` === candidate || h.slug === candidate,
    );
    if (hExact) return { blockId: hExact.block_id, line: hExact.line };
    const authorId = AUTHOR_ID_PREFIX + candidate;
    const anchor = (index.anchors ?? []).find(
      (a) => a.id === candidate || a.id === authorId,
    );
    if (anchor) return { blockId: anchor.block_id, line: anchor.line };
  }
  for (const candidate of candidates) {
    const lower = candidate.toLowerCase();
    const hFold = index.headings.find((h) => h.slug.toLowerCase() === lower);
    if (hFold) return { blockId: hFold.block_id, line: hFold.line };
  }
  return null;
}

/**
 * Windowed chunked Markdown reader (`MD-02` / `MD-03` / ADR-014).
 * Requests only the visible CommonMark block window ± overscan, releases offscreen DOM
 * nodes back to lightweight spacers, fences stale `render_epoch` responses, supports
 * two-phase cross-chunk navigation, whole-document search highlighting, reflow-safe
 * anchor restoration, and surfaces explicit truncation notices at hard bounds.
 */
export function MarkdownChunkedView({
  docId,
  targetChunkBytes,
  jumpToBlockId,
  onIndexReady,
  contentRevision = 0,
  fontSize = 14,
  widthMode = 'standard',
  alertTitles = {},
  docUri = '',
  onOpenUri,
  onRevealUri,
  onAdjustFontSize,
  cacheBudgetBytes,
  navRef,
  initialTarget = null,
  onReaderAnchorChange,
  onReaderScroll,
  onBeforeJump,
  onScrollMetrics,
  searchQuery = '',
  caseSensitive = false,
  useRegex = false,
  readerHitIndex = 0,
  onReaderSearchCountChange,
  onReaderSearchInvalidChange,
}: MarkdownChunkedViewProps) {
  const { t } = useTranslation('common');
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const articleRef = useRef<HTMLDivElement | null>(null);
  const [index, setIndex] = useState<MdDocumentIndexResponse | null>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportH, setViewportH] = useState(720);
  const [indexLoading, setIndexLoading] = useState(true);
  const [indexError, setIndexError] = useState<IndexErrorKind | null>(null);
  const [indexRetryNonce, setIndexRetryNonce] = useState(0);
  const [layoutEpoch, setLayoutEpoch] = useState(0);
  const [searchHits, setSearchHits] = useState<MdSearchHit[]>([]);
  const [searchInvalid, setSearchInvalid] = useState(false);
  const searchHitsDomRef = useRef<ReaderSearchHits | null>(null);
  const searchSeqRef = useRef(0);
  const searchReqRef = useRef<number | null>(null);
  const captureTimerRef = useRef<number | null>(null);
  const lastReportedAnchorRef = useRef<MarkdownReaderAnchor | null>(null);
  const pendingTargetRef = useRef<PendingChunkTarget | null>(null);
  const [navSeq, setNavSeq] = useState(0);
  const initialTargetAppliedRef = useRef(false);
  const prevLayoutStyleRef = useRef<{ fontSize: number; widthMode: MarkdownWidthMode }>({
    fontSize,
    widthMode,
  });

  // A fresh array per index: re-indexing must retire the old chunk window state
  // (cache, failed/stale flags, measured heights) even if descriptors look alike.
  const blocks = useMemo(() => (index ? [...index.blocks] : []), [index]);

  const onIndexReadyRef = useRef(onIndexReady);
  onIndexReadyRef.current = onIndexReady;
  const onReaderAnchorChangeRef = useRef(onReaderAnchorChange);
  onReaderAnchorChangeRef.current = onReaderAnchorChange;
  const onReaderScrollRef = useRef(onReaderScroll);
  onReaderScrollRef.current = onReaderScroll;
  const onScrollMetricsRef = useRef(onScrollMetrics);
  onScrollMetricsRef.current = onScrollMetrics;
  const onBeforeJumpRef = useRef(onBeforeJump);
  onBeforeJumpRef.current = onBeforeJump;
  const onReaderSearchCountChangeRef = useRef(onReaderSearchCountChange);
  onReaderSearchCountChangeRef.current = onReaderSearchCountChange;
  const onReaderSearchInvalidChangeRef = useRef(onReaderSearchInvalidChange);
  onReaderSearchInvalidChangeRef.current = onReaderSearchInvalidChange;
  const indexRef = useRef(index);
  indexRef.current = index;
  const offsetsRef = useRef<number[]>([0]);
  const scrollTopRef = useRef(0);
  scrollTopRef.current = scrollTop;
  const pendingAnchorRef = useRef<{ lineStart: number; intraRatio: number; intraPx: number } | null>(
    null,
  );
  const staleGuardRef = useRef<{ revision: number; count: number }>({ revision: -1, count: 0 });
  const initialTargetRef = useRef(initialTarget);
  initialTargetRef.current = initialTarget;

  useCtrlWheelZoom(scrollerRef, onAdjustFontSize, [docId, onAdjustFontSize]);

  const measureAnchor = useCallback((): MarkdownReaderAnchor | null => {
    const idx = indexRef.current;
    const scroller = scrollerRef.current;
    if (!idx || idx.blocks.length === 0 || !scroller) return null;
    const top = scroller.scrollTop;
    const offsets = offsetsRef.current;
    let i = 0;
    while (i < idx.blocks.length - 1 && (offsets[i + 1] ?? Infinity) <= top) i += 1;
    const block = idx.blocks[i];
    const chunkEl = articleRef.current?.querySelector<HTMLElement>(
      `[data-chunk-id="${block.block_id}"]`,
    );
    if (chunkEl && chunkEl.getBoundingClientRect().height > 0) {
      const subBlocks = buildSourceBlockIndex(chunkEl);
      if (subBlocks.elements.length > 0) {
        const subAnchor = captureReaderAnchor(measureSourceBlocks(subBlocks, scroller), top);
        if (subAnchor) return subAnchor;
      }
    }
    const blockTop = offsets[i] ?? 0;
    const blockHeight = Math.max(1, (offsets[i + 1] ?? blockTop + block.estimated_height_px) - blockTop);
    const ratio = Math.min(1, Math.max(0, (top - blockTop) / blockHeight));
    const spanLines = Math.max(0, block.line_end - block.line_start);
    const topLine = block.line_start + Math.round(spanLines * ratio);
    return { line: block.line_start, nth: 0, ratio, topLine };
  }, []);

  const reportScrollMetrics = useCallback((idx: MdDocumentIndexResponse, top: number) => {
    const scroller = scrollerRef.current;
    const offsets = offsetsRef.current;
    const totalH = offsets[offsets.length - 1] ?? 0;
    const viewH = scroller?.clientHeight || viewportH;
    const maxScroll = Math.max(0, totalH - viewH);
    const pct = maxScroll > 0 ? Math.min(100, Math.round((top / maxScroll) * 100)) : 0;
    let bi = 0;
    while (bi < idx.blocks.length - 1 && (offsets[bi + 1] ?? Infinity) <= top + 48) bi += 1;
    const block = idx.blocks[bi];
    let activeHeadingId: string | null = null;
    if (block && idx.headings.length > 0) {
      const approxLine = block.line_start;
      for (const h of idx.headings) {
        if (h.line <= approxLine + 2) activeHeadingId = `ov-md-h-${h.heading_index}`;
        else break;
      }
      if (!activeHeadingId) activeHeadingId = `ov-md-h-${idx.headings[0].heading_index}`;
    }
    onScrollMetricsRef.current?.({ pct, activeHeadingId });
  }, [viewportH]);

  const flushPendingCapture = useCallback(() => {
    if (captureTimerRef.current === null) return;
    window.clearTimeout(captureTimerRef.current);
    captureTimerRef.current = null;
    const anchor = measureAnchor();
    if (anchor && !sameReaderAnchor(anchor, lastReportedAnchorRef.current)) {
      lastReportedAnchorRef.current = anchor;
      onReaderAnchorChangeRef.current?.(anchor);
    }
  }, [measureAnchor]);

  useLayoutEffect(() => flushPendingCapture, [flushPendingCapture]);

  useEffect(() => {
    let cancelled = false;
    setIndexLoading(true);
    setIndexError(null);
    const previous = indexRef.current;
    if (previous && previous.blocks.length > 0 && !pendingTargetRef.current) {
      const offsets = offsetsRef.current;
      const top = scrollTopRef.current;
      let i = 0;
      while (i < previous.blocks.length - 1 && offsets[i + 1] <= top) i += 1;
      const h = Math.max(1, (offsets[i + 1] ?? offsets[i] + previous.blocks[i].estimated_height_px) - offsets[i]);
      pendingAnchorRef.current = {
        lineStart: previous.blocks[i].line_start,
        intraRatio: Math.min(1, Math.max(0, (top - (offsets[i] ?? 0)) / h)),
        intraPx: Math.max(0, top - (offsets[i] ?? 0)),
      };
    }
    const id = nextEngineRequestId();
    let done = false;
    void engineClient
      .textMdIndex(docId, targetChunkBytes, id)
      .then((res) => {
        if (cancelled) return;
        done = true;
        setIndex({ ...res });
        setIndexLoading(false);
        onIndexReadyRef.current?.(res);
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setIndexLoading(false);
        setIndexError(isStaleEpochError(error) ? 'stale' : 'load');
      });
    return () => {
      cancelled = true;
      if (!done) void engineClient.requestCancel(id).catch(() => {});
    };
  }, [docId, targetChunkBytes, contentRevision, indexRetryNonce]);

  // A document switch starts from the top with no anchor or search state carried over.
  useEffect(() => {
    pendingAnchorRef.current = null;
    pendingTargetRef.current = null;
    lastReportedAnchorRef.current = null;
    initialTargetAppliedRef.current = false;
    staleGuardRef.current = { revision: -1, count: 0 };
    setIndex(null);
    setSearchHits([]);
    setScrollTop(0);
    if (scrollerRef.current) scrollerRef.current.scrollTop = 0;
  }, [docId]);

  // Preserve reading anchor across fontSize / widthMode reflows (`MD-03`).
  useLayoutEffect(() => {
    const prev = prevLayoutStyleRef.current;
    if (prev.fontSize === fontSize && prev.widthMode === widthMode) return;
    prevLayoutStyleRef.current = { fontSize, widthMode };
    const idx = indexRef.current;
    if (!idx || idx.blocks.length === 0) return;
    const offsets = offsetsRef.current;
    const top = scrollTopRef.current;
    let i = 0;
    while (i < idx.blocks.length - 1 && (offsets[i + 1] ?? Infinity) <= top) i += 1;
    const block = idx.blocks[i];
    const h = Math.max(1, (offsets[i + 1] ?? offsets[i] + block.estimated_height_px) - offsets[i]);
    pendingAnchorRef.current = {
      lineStart: block.line_start,
      intraRatio: Math.min(1, Math.max(0, (top - (offsets[i] ?? 0)) / h)),
      intraPx: Math.max(0, top - (offsets[i] ?? 0)),
    };
    setLayoutEpoch((n) => n + 1);
  }, [fontSize, widthMode]);

  useEffect(() => {
    const el = scrollerRef.current;
    if (!el) return;
    const sync = () => {
      if (el.clientHeight > 0) setViewportH(el.clientHeight);
    };
    sync();
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(sync);
      ro.observe(el);
      return () => ro.disconnect();
    }
    return undefined;
  }, []);

  const { offsets, measure, windowRange } = useChunkLayout(blocks, scrollTop, viewportH, layoutEpoch);
  offsetsRef.current = offsets;

  // Restore the pre-reindex or pre-reflow block anchor against the fresh layout.
  useLayoutEffect(() => {
    const anchor = pendingAnchorRef.current;
    if (!anchor || !index) return;
    pendingAnchorRef.current = null;
    if (index.blocks.length === 0) return;
    const i = blockIndexForLine(index, anchor.lineStart);
    if (i < 0) return;
    const freshOffsets = chunkOffsets(index.blocks);
    const blockTop = freshOffsets[i] ?? 0;
    const blockH = Math.max(
      1,
      (freshOffsets[i + 1] ?? blockTop + index.blocks[i].estimated_height_px) - blockTop,
    );
    const top = blockTop + (anchor.intraRatio > 0 ? Math.round(blockH * anchor.intraRatio) : anchor.intraPx);
    if (scrollerRef.current) scrollerRef.current.scrollTop = top;
    setScrollTop(top);
    reportScrollMetrics(index, top);
  }, [index, layoutEpoch, reportScrollMetrics]);

  const navigateTo = useCallback((target: MarkdownReaderTarget): boolean => {
    // Explicit navigation supersedes any pre-reindex scroll-spot anchor captured earlier in the same commit.
    pendingAnchorRef.current = null;
    pendingTargetRef.current = null;
    const idx = indexRef.current;
    const scroller = scrollerRef.current;
    if (!idx || idx.blocks.length === 0 || !scroller) {
      initialTargetRef.current = target;
      initialTargetAppliedRef.current = false;
      return false;
    }
    const curOffsets = offsetsRef.current;

    if (target.kind === 'fragment') {
      // Check currently mounted DOM first (e.g., footnote def rendered inside this chunk).
      const liveEl = articleRef.current
        ? resolveMarkdownAnchor(articleRef.current, target.href)
        : null;
      if (liveEl) {
        let destTop = Math.max(0, scrollTopOfElement(liveEl, scroller));
        if (
          liveEl.getBoundingClientRect().height === 0 &&
          scroller.getBoundingClientRect().height === 0
        ) {
          const ownerChunk = liveEl.closest<HTMLElement>('[data-chunk-id]');
          const ownerBlockId = ownerChunk ? Number(ownerChunk.dataset.chunkId) : NaN;
          if (Number.isFinite(ownerBlockId)) {
            const bi = idx.blocks.findIndex((b) => b.block_id === ownerBlockId);
            if (bi >= 0 && curOffsets[bi] !== undefined) destTop = curOffsets[bi];
          }
        }
        scroller.scrollTop = destTop;
        onReaderScrollRef.current?.();
        setScrollTop(destTop);
        reportScrollMetrics(idx, destTop);
        flashElement(liveEl);
        return true;
      }
      const loc = resolveFragmentBlock(idx, target.href);
      if (!loc) return false;
      const bi = idx.blocks.findIndex((b) => b.block_id === loc.blockId);
      if (bi < 0) return false;
      pendingTargetRef.current = {
        kind: 'fragment',
        blockId: loc.blockId,
        href: target.href,
        flash: true,
      };
      setNavSeq((n) => n + 1);
      const top = curOffsets[bi] ?? 0;
      scroller.scrollTop = top;
      onReaderScrollRef.current?.();
      setScrollTop(top);
      reportScrollMetrics(idx, top);
      return true;
    }

    const line = target.kind === 'anchor' ? target.anchor.topLine : target.line;
    const bi = blockIndexForLine(idx, line);
    if (bi < 0) return false;
    const block = idx.blocks[bi];
    pendingTargetRef.current = { kind: 'position', blockId: block.block_id, target };
    setNavSeq((n) => n + 1);
    const top = curOffsets[bi] ?? 0;
    scroller.scrollTop = top;
    onReaderScrollRef.current?.();
    setScrollTop(top);
    reportScrollMetrics(idx, top);
    return true;
  }, [reportScrollMetrics]);

  // Expose imperative navigation/measurement handle for TOC, history, and restore probes.
  useEffect(() => {
    if (!navRef) return undefined;
    const handle: ChunkedNavigationHandle = { measureAnchor, navigateTo };
    navRef.current = handle;
    return () => {
      if (navRef.current === handle) navRef.current = null;
    };
  }, [navRef, measureAnchor, navigateTo]);

  // Apply initial target once when entering chunked mode from a deep restore/jump.
  useEffect(() => {
    if (!index || initialTargetAppliedRef.current) return;
    initialTargetAppliedRef.current = true;
    if (initialTargetRef.current) {
      navigateTo(initialTargetRef.current);
    } else {
      reportScrollMetrics(index, scrollTopRef.current);
    }
  }, [index, navigateTo, reportScrollMetrics]);

  useEffect(() => {
    if (jumpToBlockId === null || jumpToBlockId === undefined || !index) return;
    const el = scrollerRef.current;
    if (!el) return;
    for (let i = 0; i < index.blocks.length; i += 1) {
      if (index.blocks[i].block_id === jumpToBlockId) {
        el.scrollTop = offsets[i];
        setScrollTop(offsets[i]);
        break;
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [jumpToBlockId, index]);

  const epoch = Number(index?.render_epoch ?? 0);
  const fetchBlock = useCallback(async (i: number, id: number) => {
    const res = await engineClient.textMdRenderChunk(docId, i, 1, epoch, id);
    if (Number(res.render_epoch) !== epoch || res.block_start !== i || res.block_count !== 1) {
      throw new Error('md_chunk_mismatch');
    }
    return res.html;
  }, [docId, epoch]);

  const handleStale = useCallback((staleEpoch: number) => {
    if (Number(indexRef.current?.render_epoch ?? -1) !== staleEpoch) return;
    const guard = staleGuardRef.current;
    if (guard.revision !== contentRevision) {
      guard.revision = contentRevision;
      guard.count = 0;
    }
    if (guard.count >= 3) {
      setIndexError('stale');
      return;
    }
    guard.count += 1;
    setIndexRetryNonce((n) => n + 1);
  }, [contentRevision]);

  const { cache, version, failed, retry } = useChunkWindow(
    blocks, epoch, windowRange.start, windowRange.end, fetchBlock,
    { cacheBudgetBytes, isStaleError: isStaleEpochError, onStale: handleStale },
  );

  // Hydrate blocks as they mount (and when labels change): local images, alert
  // titles and wide-table wrapping, mirroring the preview reader.
  const alertTitlesSignature = Object.values(alertTitles).join('\u0000');
  useEffect(() => {
    const article = articleRef.current;
    if (!article) return;
    hydrateChunkDom(article, docId, alertTitles);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [docId, version, windowRange.start, windowRange.end, index, alertTitlesSignature]);

  // Phase 2: once the target and the overscan above it have real heights,
  // align to the exact line. Earlier chunks can finish *after* the target;
  // replacing a placeholder then would move an already-aligned paragraph.
  useLayoutEffect(() => {
    const pending = pendingTargetRef.current;
    if (!pending) return;
    const scroller = scrollerRef.current;
    const article = articleRef.current;
    if (!scroller || !article) return;
    if (pending.kind === 'searchHit') {
      // Search hit activation is finalized by the highlight effect below.
      return;
    }
    const bi = blocks.findIndex((b) => b.block_id === pending.blockId);
    if (bi < 0) return;
    const fallbackTop = offsets[bi];
    if (bi < windowRange.start || bi >= windowRange.end) {
      scroller.scrollTop = fallbackTop;
      setScrollTop(scroller.scrollTop);
      return;
    }
    for (let i = windowRange.start; i <= bi; i++) {
      if (failed.has(blocks[i].block_id)) continue;
      const mounted = article.querySelector<HTMLElement>(`[data-chunk-id="${blocks[i].block_id}"]`);
      if (!mounted) return;
      // Until ResizeObserver publishes these heights, scrolling to the DOM
      // offset can evict the destination from the *estimated* window again.
      const height = mounted.getBoundingClientRect().height;
      if (typeof ResizeObserver !== 'undefined' && height > 0 &&
          Math.abs(height - (offsets[i + 1] - offsets[i])) > 1) return;
    }
    const chunkEl = article.querySelector<HTMLElement>(`[data-chunk-id="${pending.blockId}"]`);
    if (!chunkEl) return;
    const zeroLayout =
      chunkEl.getBoundingClientRect().height === 0 &&
      scroller.getBoundingClientRect().height === 0;

    pendingTargetRef.current = null;
    if (pending.kind === 'fragment') {
      const target =
        resolveMarkdownAnchor(chunkEl, pending.href) ??
        resolveMarkdownAnchor(article, pending.href) ??
        chunkEl;
      const top = zeroLayout ? fallbackTop : Math.max(0, scrollTopOfElement(target, scroller));
      scroller.scrollTop = top;
      setScrollTop(top);
      if (pending.flash) flashElement(target);
      return;
    }
    // Use the same source-line mapping in both readers: a line inside a
    // multi-line paragraph belongs to that paragraph, not the next one.
    let top = fallbackTop;
    if (!zeroLayout) {
      const chunkTop = scrollTopOfElement(chunkEl, scroller);
      const blocks = measureSourceBlocks(buildSourceBlockIndex(chunkEl), scroller);
      top = Math.max(0, chunkTop, resolveTargetScrollTop(blocks, pending.target) ?? chunkTop);
    }
    scroller.scrollTop = top;
    setScrollTop(top);
  }, [version, windowRange.start, windowRange.end, blocks, offsets, failed, navSeq]);

  // Whole-document cross-chunk search (`MD-03`).
  useEffect(() => {
    if (searchReqRef.current !== null) {
      void engineClient.requestCancel(searchReqRef.current).catch(() => {});
      searchReqRef.current = null;
    }
    const trimmed = searchQuery.trim();
    if (!index || !trimmed) {
      searchSeqRef.current += 1;
      setSearchHits([]);
      setSearchInvalid(false);
      onReaderSearchInvalidChangeRef.current?.(false);
      onReaderSearchCountChangeRef.current?.(0);
      return undefined;
    }
    const seq = searchSeqRef.current + 1;
    searchSeqRef.current = seq;
    const timer = window.setTimeout(() => {
      const reqId = nextEngineRequestId();
      searchReqRef.current = reqId;
      void engineClient
        .textMdSearch(docId, trimmed, caseSensitive, useRegex, epoch, reqId)
        .then((res) => {
          if (searchSeqRef.current !== seq) return;
          if (Number(res.render_epoch) !== epoch) {
            handleStale(epoch);
            return;
          }
          searchReqRef.current = null;
          setSearchInvalid(false);
          onReaderSearchInvalidChangeRef.current?.(false);
          setSearchHits(res.hits);
          onReaderSearchCountChangeRef.current?.(
            res.truncated ? Math.min(res.hits.length, MD_READER_MAX_HITS) : res.hits.length,
          );
        })
        .catch((err: unknown) => {
          if (searchSeqRef.current !== seq) return;
          searchReqRef.current = null;
          if (isStaleEpochError(err)) {
            handleStale(epoch);
            return;
          }
          // Clear stale hits and report invalid regex only when the engine
          // actually rejected the pattern syntax.
          const errDetail =
            typeof err === 'object' && err !== null && 'params' in err
              ? String((err as { params?: { detail?: unknown } }).params?.detail ?? '')
              : String(err ?? '');
          const isRegexError = errDetail.includes('INVALID_REGEX');
          setSearchHits([]);
          setSearchInvalid(isRegexError);
          onReaderSearchInvalidChangeRef.current?.(isRegexError);
          onReaderSearchCountChangeRef.current?.(0);
        });
    }, SEARCH_DEBOUNCE_MS);
    return () => {
      window.clearTimeout(timer);
      if (searchReqRef.current !== null) {
        void engineClient.requestCancel(searchReqRef.current).catch(() => {});
        searchReqRef.current = null;
      }
    };
  }, [docId, epoch, index, searchQuery, caseSensitive, useRegex, handleStale]);

  // Jump to the chunk owning the active cross-chunk search hit (`F3` / `Shift+F3`).
  useEffect(() => {
    if (!index || searchHits.length === 0) return;
    const wrapped = ((readerHitIndex % searchHits.length) + searchHits.length) % searchHits.length;
    const active = searchHits[wrapped];
    if (!active) return;
    const chunkMounted = Boolean(
      articleRef.current?.querySelector(`[data-chunk-id="${active.block_id}"]`),
    );
    pendingTargetRef.current = {
      kind: 'searchHit',
      blockId: active.block_id,
      blockHitIndex: active.block_hit_index,
      line: active.line,
    };
    if (!chunkMounted && scrollerRef.current) {
      const bi = index.blocks.findIndex((b) => b.block_id === active.block_id);
      if (bi >= 0) {
        const top = offsetsRef.current[bi] ?? 0;
        scrollerRef.current.scrollTop = top;
        setScrollTop(top);
      }
    }
  }, [index, searchHits, readerHitIndex]);

  // Highlight matches inside currently mounted chunks and activate the exact target hit.
  useEffect(() => {
    searchHitsDomRef.current?.clear();
    searchHitsDomRef.current = null;
    const article = articleRef.current;
    const trimmed = searchQuery.trim();
    // Count and jump targets come from the engine; when it rejected the
    // pattern, JS-side highlighting must not invent hits it did not count.
    if (!article || !trimmed || searchInvalid) return;
    const hits = searchReader(article, scrollerRef.current, trimmed, caseSensitive, useRegex);
    searchHitsDomRef.current = hits;
    if (searchHits.length > 0) {
      const wrapped = ((readerHitIndex % searchHits.length) + searchHits.length) % searchHits.length;
      const active = searchHits[wrapped];
      if (active && hits.activateInChunk(active.block_id, active.block_hit_index, true)) {
        if (
          pendingTargetRef.current?.kind === 'searchHit' &&
          pendingTargetRef.current.blockId === active.block_id
        ) {
          pendingTargetRef.current = null;
        }
      }
    }
  }, [searchQuery, caseSensitive, useRegex, searchHits, searchInvalid, readerHitIndex, version, windowRange.start, windowRange.end]);

  useEffect(
    () => () => {
      searchHitsDomRef.current?.clear();
      searchHitsDomRef.current = null;
    },
    [],
  );

  const handleScroll = useCallback((e: React.UIEvent<HTMLDivElement>) => {
    const top = e.currentTarget.scrollTop;
    setScrollTop(top);
    onReaderScroll?.();
    if (indexRef.current) reportScrollMetrics(indexRef.current, top);
    if (onReaderAnchorChangeRef.current) {
      if (captureTimerRef.current !== null) window.clearTimeout(captureTimerRef.current);
      captureTimerRef.current = window.setTimeout(flushPendingCapture, POSITION_CAPTURE_DEBOUNCE_MS);
    }
  }, [flushPendingCapture, onReaderScroll, reportScrollMetrics]);

  const retryIndex = useCallback(() => {
    staleGuardRef.current = { revision: -1, count: 0 };
    setIndexRetryNonce((n) => n + 1);
  }, []);

  // Link interception by delegation, so it covers blocks mounted later.
  const handleArticleClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if (e.type === 'auxclick' && e.button !== 1) return;
    const anchor = (e.target as Element | null)?.closest?.('a');
    if (!anchor || !articleRef.current?.contains(anchor)) return;
    e.preventDefault();
    const href = anchor.getAttribute('href') ?? '';
    const target = classifyMarkdownLink(href, docUri);
    switch (target.kind) {
      case 'external':
        break;
      case 'document':
        onOpenUri?.(target.uri, { fragment: target.fragment });
        break;
      case 'directory':
        onRevealUri?.(target.uri);
        break;
      case 'fragment': {
        onBeforeJumpRef.current?.();
        navigateTo({ kind: 'fragment', href: target.href });
        break;
      }
      default:
        break;
    }
  };

  const widthClass = widthMode === 'full' ? 'max-w-none' : 'max-w-3xl';
  const cancelPendingJump = () => {
    if (pendingTargetRef.current?.kind !== 'searchHit') pendingTargetRef.current = null;
  };
  const errorBanner = indexError && (
    <div
      data-testid="md-chunk-error"
      data-error-kind={indexError}
      role="alert"
      className="mb-4 flex flex-wrap items-center justify-between gap-2 rounded border border-[var(--ov-border)] bg-[var(--ov-surface)] px-3 py-2 text-xs text-[var(--ov-danger)]"
    >
      <span className="min-w-0 break-all">
        {t(indexError === 'stale' ? 'external_change.reload_failed' : 'text_viewer.md_chunk_load_failed')}
      </span>
      <button
        type="button"
        data-testid="md-chunk-error-retry-btn"
        className="ov-btn-ghost shrink-0 border border-[var(--ov-border)] px-2 text-[11px]"
        onClick={retryIndex}
      >
        {t('office_viewer.retry')}
      </button>
    </div>
  );

  return (
    <div
      ref={scrollerRef}
      data-testid="md-chunked-scroller"
      onScroll={handleScroll}
      onWheelCapture={cancelPendingJump}
      onPointerDownCapture={cancelPendingJump}
      className="min-h-0 min-w-0 flex-1 overflow-auto px-9 py-6"
    >
      {indexLoading && (
        <div
          data-testid="md-chunk-loading"
          role="status"
          className="mb-4 text-xs text-[var(--ov-muted)]"
        >
          {t('app.loading')}
        </div>
      )}
      {errorBanner}
      {index?.truncated && (
        <div
          data-testid="md-chunk-truncated"
          className="mb-4 rounded border border-[var(--ov-border)] bg-[var(--ov-surface)] px-3 py-2 text-xs text-[var(--ov-muted)]"
        >
          {t('text_viewer.md_large_notice')}
        </div>
      )}
      {index && (
        <div
          ref={articleRef}
          role="article"
          data-cache-version={version}
          className={`ov-markdown mx-auto min-w-0 ${widthClass}`}
          style={{ fontSize: `${fontSize}px` }}
          onClick={handleArticleClick}
          onAuxClick={handleArticleClick}
        >
          {windowRange.topSpacerPx > 0 && (
            <div style={{ height: `${windowRange.topSpacerPx}px` }} aria-hidden="true" />
          )}
          {index.blocks.slice(windowRange.start, windowRange.end).map((block) => {
            const html = cache.get(block.block_id);
            if (failed.has(block.block_id)) {
              return (
                <div
                  key={block.block_id}
                  data-testid={`md-chunk-failed-${block.block_id}`}
                  style={{ minHeight: `${block.estimated_height_px}px` }}
                  className="flex items-start rounded bg-[var(--ov-surface)]/40 p-2"
                >
                  <button
                    type="button"
                    className="ov-btn-ghost border border-[var(--ov-border)] px-2 text-[11px]"
                    onClick={() => retry(block.block_id)}
                  >
                    {t('office_viewer.retry')}
                  </button>
                </div>
              );
            }
            if (html === null) {
              return (
                <div
                  key={block.block_id}
                  data-testid={`md-chunk-placeholder-${block.block_id}`}
                  style={{ minHeight: `${block.estimated_height_px}px` }}
                  className="rounded bg-[var(--ov-surface)]/40"
                />
              );
            }
            return (
              <div
                key={block.block_id}
                ref={measure}
                data-chunk-id={block.block_id}
                data-testid={`md-chunk-${block.block_id}`}
                data-source-line={block.line_start}
                className="flow-root min-w-0"
                dangerouslySetInnerHTML={{ __html: html }}
              />
            );
          })}
          {windowRange.bottomSpacerPx > 0 && (
            <div style={{ height: `${windowRange.bottomSpacerPx}px` }} aria-hidden="true" />
          )}
        </div>
      )}
    </div>
  );
}
