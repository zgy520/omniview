import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { engineClient } from '../../services/engineClient';
import type { MdDocumentIndexResponse } from '../../types/text';
import { computeChunkWindow, EpochChunkCache } from '../../utils/docChunkWindow';

export interface MarkdownChunkedViewProps {
  docId: number;
  targetChunkBytes?: number;
  jumpToBlockId?: number | null;
  onIndexReady?: (index: MdDocumentIndexResponse) => void;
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
}: MarkdownChunkedViewProps) {
  const { t } = useTranslation('common');
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const [index, setIndex] = useState<MdDocumentIndexResponse | null>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportH, setViewportH] = useState(720);
  const [cacheVersion, setCacheVersion] = useState(0);
  const [loadError, setLoadError] = useState(false);
  const cacheRef = useRef<EpochChunkCache>(new EpochChunkCache(0));
  const inFlightRef = useRef<Set<number>>(new Set());

  useEffect(() => {
    let cancelled = false;
    setIndex(null);
    setLoadError(false);
    inFlightRef.current.clear();
    void engineClient
      .textMdIndex(docId, targetChunkBytes)
      .then((res) => {
        if (cancelled) return;
        cacheRef.current.resetEpoch(Number(res.render_epoch));
        setIndex(res);
        setCacheVersion((v) => v + 1);
        onIndexReady?.(res);
      })
      .catch(() => {
        if (!cancelled) setLoadError(true);
      });
    return () => {
      cancelled = true;
    };
  }, [docId, targetChunkBytes, onIndexReady]);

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

  useEffect(() => {
    if (jumpToBlockId === null || jumpToBlockId === undefined || !index) return;
    const el = scrollerRef.current;
    if (!el) return;
    let offset = 0;
    for (let i = 0; i < index.blocks.length; i++) {
      if (index.blocks[i].block_id === jumpToBlockId) {
        el.scrollTop = offset;
        setScrollTop(offset);
        break;
      }
      offset += Math.max(1, index.blocks[i].estimated_height_px);
    }
  }, [jumpToBlockId, index]);

  const windowRange = useMemo(
    () =>
      index
        ? computeChunkWindow(index.blocks, scrollTop, viewportH, 2)
        : { start: 0, end: 0, topSpacerPx: 0, bottomSpacerPx: 0 },
    [index, scrollTop, viewportH],
  );

  useEffect(() => {
    if (!index || windowRange.end <= windowRange.start) return;
    const epoch = Number(index.render_epoch);
    let cancelled = false;
    for (let i = windowRange.start; i < windowRange.end; i++) {
      const blockId = index.blocks[i].block_id;
      if (cacheRef.current.get(blockId, epoch) !== null) continue;
      if (inFlightRef.current.has(i)) continue;
      inFlightRef.current.add(i);
      void engineClient
        .textMdRenderChunk(docId, i, 1, epoch)
        .then((res) => {
          inFlightRef.current.delete(i);
          if (cancelled || Number(res.render_epoch) !== epoch) return;
          if (cacheRef.current.set(blockId, res.html, epoch)) {
            setCacheVersion((v) => v + 1);
          }
        })
        .catch(() => {
          inFlightRef.current.delete(i);
        });
    }
    return () => {
      cancelled = true;
    };
  }, [docId, index, windowRange.start, windowRange.end]);

  const handleScroll = useCallback((e: React.UIEvent<HTMLDivElement>) => {
    setScrollTop(e.currentTarget.scrollTop);
  }, []);

  if (loadError) {
    return (
      <div
        data-testid="md-chunk-error"
        className="p-4 text-xs text-[var(--ov-danger)]"
      >
        {t('text_viewer.md_large_notice')}
      </div>
    );
  }

  return (
    <div
      ref={scrollerRef}
      data-testid="md-chunked-scroller"
      onScroll={handleScroll}
      className="min-h-0 min-w-0 flex-1 overflow-auto p-6"
    >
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
          role="article"
          data-cache-version={cacheVersion}
          className="ov-md-body min-w-0"
        >
          {windowRange.topSpacerPx > 0 && (
            <div style={{ height: `${windowRange.topSpacerPx}px` }} aria-hidden="true" />
          )}
          {index.blocks.slice(windowRange.start, windowRange.end).map((block) => {
            const html = cacheRef.current.get(block.block_id, Number(index.render_epoch));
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
                data-testid={`md-chunk-${block.block_id}`}
                data-source-line={block.line_start}
                className="min-w-0"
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
