import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  buildMarkdownLocalImageUrl,
  engineClient,
  nextEngineRequestId,
} from '../../services/engineClient';
import type { MarkdownWidthMode, MdDocumentIndexResponse } from '../../types/text';
import { chunkOffsets } from '../../utils/docChunkWindow';
import { useChunkLayout, useChunkWindow } from '../../hooks/useChunkWindow';
import { useCtrlWheelZoom } from '../../hooks/useCtrlWheelZoom';
import { classifyMarkdownLink } from './utils/markdownLinks';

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
}

type IndexErrorKind = 'load' | 'stale';

/** A stale-epoch rejection from the engine, or our own epoch-mismatch fence. */
function isStaleEpochError(error: unknown): boolean {
  if (error instanceof Error && error.message === 'md_chunk_mismatch') return true;
  if (error === null || typeof error !== 'object') return false;
  const candidate = error as { params?: { detail?: unknown }; detail?: unknown; message?: unknown };
  return (
    candidate.params?.detail === 'markdown_stale_epoch' ||
    candidate.detail === 'markdown_stale_epoch' ||
    (typeof candidate.message === 'string' && candidate.message.includes('markdown_stale_epoch'))
  );
}

/** Hydrates freshly mounted chunk DOM the way the preview does (idempotent). */
function hydrateChunkDom(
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

/**
 * Windowed chunked Markdown reader (`MD-02` / ADR-014).
 * Requests only the visible CommonMark block window ± overscan, releases offscreen DOM
 * nodes back to lightweight spacers, fences stale `render_epoch` responses, and surfaces
 * explicit truncation notices when the index hits hard bounds.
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
  // A fresh array per index: re-indexing must retire the old chunk window state
  // (cache, failed/stale flags, measured heights) even if descriptors look alike.
  const blocks = useMemo(() => (index ? [...index.blocks] : []), [index]);

  const onIndexReadyRef = useRef(onIndexReady);
  onIndexReadyRef.current = onIndexReady;
  const indexRef = useRef(index);
  indexRef.current = index;
  const offsetsRef = useRef<number[]>([0]);
  const scrollTopRef = useRef(0);
  scrollTopRef.current = scrollTop;
  // Block anchor captured before a re-index, applied to the fresh index.
  const pendingAnchorRef = useRef<{ lineStart: number; intraPx: number } | null>(null);
  // Consecutive stale-triggered auto re-indexes within one content revision: capped
  // so a persistently stale epoch surfaces an error instead of looping forever.
  const staleGuardRef = useRef<{ revision: number; count: number }>({ revision: -1, count: 0 });

  useCtrlWheelZoom(scrollerRef, onAdjustFontSize, [docId, onAdjustFontSize]);

  useEffect(() => {
    let cancelled = false;
    // Keep the previous index (and its mounted blocks) while re-indexing: the reader
    // stays where it was, and only the loading indicator shows the refresh.
    setIndexLoading(true);
    setIndexError(null);
    const previous = indexRef.current;
    if (previous && previous.blocks.length > 0) {
      const offsets = offsetsRef.current;
      const top = scrollTopRef.current;
      let i = 0;
      while (i < previous.blocks.length - 1 && offsets[i + 1] <= top) i += 1;
      pendingAnchorRef.current = {
        lineStart: previous.blocks[i].line_start,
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
        // Always a fresh object so a re-index replaces the window state even when
        // the response is otherwise identical to the previous one.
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

  // A document switch starts from the top with no anchor carried over.
  useEffect(() => {
    pendingAnchorRef.current = null;
    staleGuardRef.current = { revision: -1, count: 0 };
    setIndex(null);
    setScrollTop(0);
    if (scrollerRef.current) scrollerRef.current.scrollTop = 0;
  }, [docId]);

  // Restore the pre-reindex block anchor against the fresh index (estimated heights;
  // measured heights refine it as blocks mount).
  useLayoutEffect(() => {
    const anchor = pendingAnchorRef.current;
    if (!anchor || !index) return;
    pendingAnchorRef.current = null;
    if (index.blocks.length === 0) return;
    let i = 0;
    while (i < index.blocks.length - 1 && index.blocks[i + 1].line_start <= anchor.lineStart) {
      i += 1;
    }
    const top = chunkOffsets(index.blocks)[i] + anchor.intraPx;
    if (scrollerRef.current) scrollerRef.current.scrollTop = top;
    setScrollTop(top);
  }, [index]);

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

  const { offsets, measure, windowRange } = useChunkLayout(blocks, scrollTop, viewportH);
  offsetsRef.current = offsets;

  useEffect(() => {
    if (jumpToBlockId === null || jumpToBlockId === undefined || !index) return;
    const el = scrollerRef.current;
    if (!el) return;
    for (let i = 0; i < index.blocks.length; i++) {
      if (index.blocks[i].block_id === jumpToBlockId) {
        el.scrollTop = offsets[i];
        setScrollTop(offsets[i]);
        break;
      }
    }
    // `offsets` is read for the jump target only; re-running on measured heights
    // would yank the scroll position back.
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
    // A stale report from a superseded index needs no action: its replacement is
    // already loading or mounted.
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
    // `alertTitles` is covered by `alertTitlesSignature`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [docId, version, windowRange.start, windowRange.end, index, alertTitlesSignature]);

  const handleScroll = useCallback((e: React.UIEvent<HTMLDivElement>) => {
    setScrollTop(e.currentTarget.scrollTop);
  }, []);

  const retryIndex = useCallback(() => {
    staleGuardRef.current = { revision: -1, count: 0 };
    setIndexRetryNonce((n) => n + 1);
  }, []);

  // Link interception by delegation, so it covers blocks mounted later: no link ever
  // changes the WebView location (the shell opens web links, as in the preview).
  const handleArticleClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if (e.type === 'auxclick' && e.button !== 1) return;
    const anchor = (e.target as Element | null)?.closest?.('a');
    if (!anchor || !articleRef.current?.contains(anchor)) return;
    e.preventDefault();
    const href = anchor.getAttribute('href') ?? '';
    const target = classifyMarkdownLink(href, docUri);
    switch (target.kind) {
      case 'external':
        // Already opened by the app shell, which stops their propagation.
        break;
      case 'document':
        onOpenUri?.(target.uri, { fragment: target.fragment });
        break;
      case 'directory':
        onRevealUri?.(target.uri);
        break;
      case 'fragment': {
        const slug = target.href.slice(1);
        let decoded = slug;
        try {
          decoded = decodeURIComponent(slug);
        } catch {
          // Keep the raw slug.
        }
        const heading = index?.headings.find(
          (h) => h.slug === decoded || `ov-md-h-${h.heading_index}` === decoded,
        );
        if (heading) {
          const i = index?.blocks.findIndex((b) => b.block_id === heading.block_id) ?? -1;
          if (i >= 0 && scrollerRef.current) {
            scrollerRef.current.scrollTop = offsets[i];
            setScrollTop(offsets[i]);
          }
        } else {
          const dest = articleRef.current?.querySelector(`[id="${decoded.replace(/["\\]/g, '\\$&')}"]`);
          dest?.scrollIntoView?.({ block: 'start' });
        }
        break;
      }
      default:
        break;
    }
  };

  const widthClass = widthMode === 'full' ? 'max-w-none' : 'max-w-3xl';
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
