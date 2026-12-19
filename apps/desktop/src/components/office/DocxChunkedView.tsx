import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { engineClient } from '../../services/engineClient';
import type { DocxBlockDescriptor } from '../../types/office';
import { useChunkLayout, useChunkWindow } from '../../hooks/useChunkWindow';
import { rewriteOfficeMediaHtml } from './officeHelpers';

export interface DocxChunkedViewProps {
  docId: number;
  blocks: readonly DocxBlockDescriptor[];
  jumpToParagraph?: number | null;
  className?: string;
  articleStyle?: React.CSSProperties;
  initialScrollTop?: number;
  jumpSequence?: number;
  onPosition?: (scroller: HTMLElement, article: HTMLElement) => void;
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
  className = '', articleStyle, initialScrollTop, jumpSequence, onPosition,
}: DocxChunkedViewProps) {
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const article = useRef<HTMLDivElement | null>(null);
  const pendingPara = useRef<number | null>(null);
  const [scrollTop, setScrollTop] = useState(initialScrollTop ?? 0);
  useEffect(() => {
    if (initialScrollTop && scrollerRef.current) scrollerRef.current.scrollTop = initialScrollTop;
  }, [initialScrollTop]);
  const [viewportH, setViewportH] = useState(720);

  const { t } = useTranslation('common');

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
    pendingPara.current = null;
    if (jumpToParagraph === null || jumpToParagraph === undefined || blocks.length === 0) return;
    const el = scrollerRef.current;
    if (!el) return;
    for (let i = 0; i < blocks.length; i++) {
      if (jumpToParagraph >= blocks[i].para_start && jumpToParagraph < blocks[i].para_end) {
        pendingPara.current = jumpToParagraph;
        el.scrollTop = offsets[i];
        setScrollTop(offsets[i]);
        break;
      }
    }
  }, [jumpToParagraph, blocks, jumpSequence]);

  const epoch = docId;
  const fetchBlock = useCallback(async (i: number, id: number) => {
    const res = await engineClient.officeRenderDocxChunk(docId, i, 1, id);
    if (res.block_start !== i || res.block_count !== 1) throw new Error('docx_chunk_mismatch');
    return rewriteOfficeMediaHtml(res.html, docId);
  }, [docId]);
  const { cache, version, failed, retry } = useChunkWindow(
    blocks, epoch, windowRange.start, windowRange.end, fetchBlock,
  );

  useEffect(() => {
    const para = pendingPara.current;
    if (para == null) return;
    const target = article.current?.querySelector<HTMLElement>('#ov-p-' + para);
    if (!target) return;
    pendingPara.current = null;
    target.scrollIntoView?.({ block: 'start' });
  }, [version, jumpToParagraph, jumpSequence, blocks, windowRange.start, windowRange.end]);

  const handleScroll = useCallback((e: React.UIEvent<HTMLDivElement>) => {
    setScrollTop(e.currentTarget.scrollTop);
    if (article.current) onPosition?.(e.currentTarget, article.current);
  }, [onPosition]);

  return (
    <div
      ref={scrollerRef}
      data-testid="docx-chunked-scroller"
      onScroll={handleScroll}
      className="min-h-0 min-w-0 flex-1 overflow-auto"
    >
      <div ref={article} role="article" style={articleStyle} data-cache-version={version} className={'ov-docx-article min-w-0 ' + className}>
        {windowRange.topSpacerPx > 0 && (
          <div style={{ height: `${windowRange.topSpacerPx}px` }} aria-hidden="true" />
        )}
        {blocks.slice(windowRange.start, windowRange.end).map((block) => {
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
                data-testid={`docx-chunk-placeholder-${block.block_id}`}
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
              data-testid={`docx-chunk-${block.block_id}`}
              className="flow-root min-w-0"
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
