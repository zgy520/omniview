import { useEffect, useMemo, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { buildMarkdownLocalImageUrl } from '../../services/assets';

export interface MarkdownSplitPreviewProps {
  html: string;
  activeLine: number;
  docId?: number;
  loading?: boolean;
}

const EXTERNAL_OR_DATA_SRC = /^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i;

function rewriteRelativeImageUrls(html: string, docId?: number): string {
  if (!html || !docId || docId <= 0 || !html.includes('<img')) return html;
  return html.replace(
    /(<img\b[^>]*?\bsrc\s*=\s*)(["'])([^"']+)\2/gi,
    (full, prefix: string, quote: string, rawSrc: string) => {
      const trimmed = rawSrc.trim();
      if (!trimmed || EXTERNAL_OR_DATA_SRC.test(trimmed)) return full;
      const assetUrl = buildMarkdownLocalImageUrl(docId, trimmed);
      return `${prefix}${quote}${assetUrl}${quote}`;
    },
  );
}

/**
 * Renders ammonia-sanitized Markdown preview HTML using the shared `.ov-markdown`
 * stylesheet and scrolls the nearest `[data-source-line]` block into view as the
 * editor cursor moves.
 */
export function MarkdownSplitPreview({
  html,
  activeLine,
  docId,
  loading = false,
}: MarkdownSplitPreviewProps) {
  const { t } = useTranslation('common');
  const containerRef = useRef<HTMLDivElement | null>(null);
  const resolvedHtml = useMemo(() => rewriteRelativeImageUrls(html, docId), [docId, html]);

  useEffect(() => {
    const root = containerRef.current;
    if (!root || !resolvedHtml) return;
    const blocks = root.querySelectorAll<HTMLElement>('[data-source-line]');
    if (blocks.length === 0) return;

    let best: HTMLElement | null = null;
    let bestLine = -1;
    for (const el of blocks) {
      const lineAttr = Number.parseInt(el.dataset.sourceLine ?? '', 10);
      if (!Number.isFinite(lineAttr)) continue;
      if (lineAttr <= activeLine && lineAttr >= bestLine) {
        best = el;
        bestLine = lineAttr;
      }
    }
    const target = best ?? blocks[0];
    if (target && typeof target.scrollIntoView === 'function') {
      target.scrollIntoView({ block: 'nearest' });
    }
  }, [activeLine, resolvedHtml]);

  return (
    <div
      data-testid="editor-md-preview"
      className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden border-s border-[var(--ov-border-subtle)] bg-[var(--ov-bg)]"
    >
      <div className="flex shrink-0 items-center justify-between border-b border-[var(--ov-border-subtle)] bg-[var(--ov-chrome)] px-3 py-1 text-[11px] text-[var(--ov-muted)]">
        <span className="truncate font-medium">{t('editor.md_preview')}</span>
        {loading && <span className="shrink-0 opacity-75">…</span>}
      </div>
      <div
        ref={containerRef}
        className="min-h-0 min-w-0 flex-1 overflow-auto px-5 py-4 text-sm"
      >
        {resolvedHtml.trim().length > 0 ? (
          <div
            className="ov-markdown"
            // HTML is strictly sanitized server-side via Rust `ammonia`.
            dangerouslySetInnerHTML={{ __html: resolvedHtml }}
          />
        ) : (
          <div className="text-xs text-[var(--ov-muted)]">{t('editor.md_preview_empty')}</div>
        )}
      </div>
    </div>
  );
}
