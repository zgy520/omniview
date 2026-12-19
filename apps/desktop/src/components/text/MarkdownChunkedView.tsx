import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { engineClient, nextEngineRequestId } from '../../services/engineClient';
import type { MdDocumentIndexResponse } from '../../types/text';
import { useChunkLayout, useChunkWindow } from '../../hooks/useChunkWindow';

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

  const [loadError, setLoadError] = useState(false);
  const blocks = useMemo(() => index?.blocks ?? [], [index]);

  useEffect(() => {
    let cancelled = false;
    setIndex(null);
    setLoadError(false);
    const id = nextEngineRequestId();
    let done = false;
    void engineClient
      .textMdIndex(docId, targetChunkBytes, id)
      .then((res) => {
        if (cancelled) return;
        done = true;
        setIndex(res);
        onIndexReady?.(res);
      })
      .catch(() => {
        if (!cancelled) setLoadError(true);
      });
    return () => {
      cancelled = true;
      if (!done) void engineClient.requestCancel(id).catch(() => {});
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

  const { offsets, measure, windowRange } = useChunkLayout(blocks, scrollTop, viewportH);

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
  }, [jumpToBlockId, index]);

  const epoch = Number(index?.render_epoch ?? 0);
  const fetchBlock = useCallback(async (i: number, id: number) => {
    const res = await engineClient.textMdRenderChunk(docId, i, 1, epoch, id);
    if (Number(res.render_epoch) !== epoch || res.block_start !== i || res.block_count !== 1) {
      throw new Error('md_chunk_mismatch');
    }
    return res.html;
  }, [docId, epoch]);
  const { cache, version, failed, retry } = useChunkWindow(
    blocks, epoch, windowRange.start, windowRange.end, fetchBlock,
  );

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
          data-cache-version={version}
          className="ov-md-body min-w-0"
        >
          {windowRange.topSpacerPx > 0 && (
            <div style={{ height: `${windowRange.topSpacerPx}px` }} aria-hidden="true" />
          )}
          {index.blocks.slice(windowRange.start, windowRange.end).map((block) => {
            const html = cache.get(block.block_id);
            if (failed.has(block.block_id)) {
              return (
                <button key={block.block_id} type="button" className="ov-btn-ghost" onClick={() => retry(block.block_id)}>
                  {t('office_viewer.retry')}
                </button>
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
