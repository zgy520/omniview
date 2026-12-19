import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { engineClient } from '../../services/engineClient';
import type { DocxBlockDescriptor } from '../../types/office';
import { computeChunkWindow, EpochChunkCache } from '../../utils/docChunkWindow';
import { rewriteOfficeMediaHtml } from './officeHelpers';

export interface DocxChunkedViewProps {
  docId: number;
  blocks: readonly DocxBlockDescriptor[];
  jumpToParagraph?: number | null;
  className?: string;
}

/**
 * Windowed chunked DOCX body view (`DOC-01` / ADR-014).
 * Mounts only the visible body block window ± overscan via `office.docx_render_chunk`,
 * keeping offscreen DOM lightweight while preserving outline paragraph anchors.
 */
export function DocxChunkedView({
  docId,
  blocks,
  jumpToParagraph,
  className = '',
}: DocxChunkedViewProps) {
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportH, setViewportH] = useState(720);
  const [cacheVersion, setCacheVersion] = useState(0);
  const cacheRef = useRef<EpochChunkCache>(new EpochChunkCache(0));
  const inFlightRef = useRef<Set<number>>(new Set());

  useEffect(() => {
    cacheRef.current.resetEpoch(docId);
    inFlightRef.current.clear();
    setCacheVersion((v) => v + 1);
  }, [docId]);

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
    if (jumpToParagraph === null || jumpToParagraph === undefined || blocks.length === 0) return;
    const el = scrollerRef.current;
    if (!el) return;
    let offset = 0;
    for (let i = 0; i < blocks.length; i++) {
      if (jumpToParagraph >= blocks[i].para_start && jumpToParagraph < blocks[i].para_end) {
        el.scrollTop = offset;
        setScrollTop(offset);
        break;
      }
      offset += Math.max(1, blocks[i].estimated_height_px);
    }
  }, [jumpToParagraph, blocks]);

  const windowRange = useMemo(
    () => computeChunkWindow(blocks, scrollTop, viewportH, 2),
    [blocks, scrollTop, viewportH],
  );

  useEffect(() => {
    if (windowRange.end <= windowRange.start) return;
    let cancelled = false;
    for (let i = windowRange.start; i < windowRange.end; i++) {
      const blockId = blocks[i].block_id;
      if (cacheRef.current.get(blockId, docId) !== null) continue;
      if (inFlightRef.current.has(i)) continue;
      inFlightRef.current.add(i);
      void engineClient
        .officeRenderDocxChunk(docId, i, 1)
        .then((res) => {
          inFlightRef.current.delete(i);
          if (cancelled) return;
          const rewritten = rewriteOfficeMediaHtml(res.html, docId);
          if (cacheRef.current.set(blockId, rewritten, docId)) {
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
  }, [docId, blocks, windowRange.start, windowRange.end]);

  const handleScroll = useCallback((e: React.UIEvent<HTMLDivElement>) => {
    setScrollTop(e.currentTarget.scrollTop);
  }, []);

  return (
    <div
      ref={scrollerRef}
      data-testid="docx-chunked-scroller"
      onScroll={handleScroll}
      className={`min-h-0 min-w-0 flex-1 overflow-auto ${className}`}
    >
      <div role="article" data-cache-version={cacheVersion} className="ov-docx-article min-w-0">
        {windowRange.topSpacerPx > 0 && (
          <div style={{ height: `${windowRange.topSpacerPx}px` }} aria-hidden="true" />
        )}
        {blocks.slice(windowRange.start, windowRange.end).map((block) => {
          const html = cacheRef.current.get(block.block_id, docId);
          if (html === null) {
            return (
              <div
                key={block.block_id}
                data-testid={`docx-chunk-placeholder-${block.block_id}`}
                style={{ minHeight: `${block.estimated_height_px}px` }}
                className="rounded bg-[var(--ov-surface)]/40"
              />
            );
          }
          return (
            <div
              key={block.block_id}
              data-testid={`docx-chunk-${block.block_id}`}
              className="min-w-0"
              dangerouslySetInnerHTML={{ __html: html }}
            />
          );
        })}
        {windowRange.bottomSpacerPx > 0 && (
          <div style={{ height: `${windowRange.bottomSpacerPx}px` }} aria-hidden="true" />
        )}
      </div>
    </div>
  );
}
