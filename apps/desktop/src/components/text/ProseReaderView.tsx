import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { contributeContextMenuItems } from '../../utils/contextMenuContributions';
import { useStructuredSurface } from './structuredBookmarks';
import { useExcerptItem } from './textExcerpt';
import { selectionAt } from '../../utils/selectionAt';
import { registerDocumentKeyHandler } from '../../utils/shortcut';
import { parseProseDocument } from './utils/proseChapters';
import { advancePastZeroLengthMatch, compileUserRegex } from '../../utils/userRegex';
import type { MarkdownWidthMode } from '../../types/text';
import { smoothScrollBehavior } from '../../utils/motion';

import { IconClose } from '../Icons';

interface ProseReaderViewProps {
  docId?: number;
  rawText: string | null;
  loading: boolean;
  tooLarge: boolean;
  fontSize: number;
  searchQuery?: string;
  caseSensitive?: boolean;
  useRegex?: boolean;
  onSwitchToSource: () => void;
  onJumpToSourceLine: (lineNumber: number) => void;
}

function buildProseSearchRegex(
  query: string,
  caseSensitive: boolean,
  useRegex: boolean,
): RegExp | null {
  const q = query.trim();
  if (!q) return null;
  if (useRegex) {
    return compileUserRegex(`(${q})`, caseSensitive);
  }
  const escaped = q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return compileUserRegex(`(${escaped})`, caseSensitive);
}

function highlightProseText(text: string, re: RegExp | null) {
  if (!re) return text;
  const matcher = new RegExp(re.source, re.flags);
  const parts: Array<{ text: string; hit: boolean }> = [];
  let lastIndex = 0;
  let m: RegExpExecArray | null;
  let guard = 0;
  while ((m = matcher.exec(text)) !== null && guard < 2000) {
    guard += 1;
    if (m[0].length === 0) {
      advancePastZeroLengthMatch(matcher, text);
      continue;
    }
    if (m.index > lastIndex) {
      parts.push({ text: text.slice(lastIndex, m.index), hit: false });
    }
    parts.push({ text: m[0], hit: true });
    lastIndex = m.index + m[0].length;
  }
  if (parts.length === 0) return text;
  if (lastIndex < text.length) {
    parts.push({ text: text.slice(lastIndex), hit: false });
  }
  return parts.map((part, idx) =>
    part.hit ? (
      <mark key={idx} className="ov-md-hit">
        {part.text}
      </mark>
    ) : (
      <span key={idx}>{part.text}</span>
    ),
  );
}

export function ProseReaderView({
  docId,
  rawText,
  loading,
  tooLarge,
  fontSize,
  searchQuery = '',
  caseSensitive = false,
  useRegex = false,
  onSwitchToSource,
  onJumpToSourceLine,
}: ProseReaderViewProps) {
  const { t, i18n } = useTranslation('common');
  const excerptItem = useExcerptItem();
  const [fontFamily, setFontFamily] = useState<'sans' | 'serif'>('serif');
  const [widthMode, setWidthMode] = useState<MarkdownWidthMode>('standard');
  const [tocOpen, setTocOpen] = useState<boolean>(true);
  const [tocFilter, setTocFilter] = useState<string>('');
  const [progressPct, setProgressPct] = useState<number>(0);
  const [activeChapterId, setActiveChapterId] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const chapterRefs = useRef<Map<string, HTMLElement>>(new Map());

  // Allow immediate PageDown/PageUp/Arrow scrolling in Prose Reader even before clicking inside the article
  useEffect(() => {
    return registerDocumentKeyHandler(docId, (e, ctx) => {
      if (e.defaultPrevented || e.altKey || ctx.isEditable) return false;
      const el = scrollRef.current;
      if (!el) return false;
      const noMod = !ctx.mod && !e.shiftKey;
      if (noMod && e.key === 'PageDown') {
        e.preventDefault();
        el.scrollTop += Math.max(120, Math.round(el.clientHeight * 0.85));
        return true;
      }
      if (noMod && e.key === 'PageUp') {
        e.preventDefault();
        el.scrollTop -= Math.max(120, Math.round(el.clientHeight * 0.85));
        return true;
      }
      if (noMod && e.key === 'ArrowDown') {
        e.preventDefault();
        el.scrollTop += 48;
        return true;
      }
      if (noMod && e.key === 'ArrowUp') {
        e.preventDefault();
        el.scrollTop -= 48;
        return true;
      }
      if (ctx.mod && e.key === 'Home') {
        e.preventDefault();
        el.scrollTop = 0;
        return true;
      }
      if (ctx.mod && e.key === 'End') {
        e.preventDefault();
        el.scrollTop = el.scrollHeight;
        return true;
      }
      return false;
    });
  }, []);

  const model = useMemo(() => {
    if (rawText === null) return null;
    return parseProseDocument(rawText);
  }, [rawText]);

  useStructuredSurface(!tooLarge && !loading && !!model, ({line}) => {
    const blocks = model?.blocks;
    if (!blocks) return false;
    let lo = 0, hi = blocks.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (blocks[mid].lineNumber <= line) lo = mid + 1; else hi = mid;
    }
    const block = blocks[lo - 1];
    return block && line <= block.endLine ? block.lineNumber : false;
  }, {root:scrollRef});

  const searchRegex = useMemo(
    () => buildProseSearchRegex(searchQuery, caseSensitive, useRegex),
    [searchQuery, caseSensitive, useRegex],
  );

  const filteredChapters = useMemo(() => {
    if (!model) return [];
    const q = tocFilter.trim().toLowerCase();
    if (!q) return model.chapters;
    return model.chapters.filter((ch) => ch.title.toLowerCase().includes(q));
  }, [model, tocFilter]);

  if (tooLarge) {
    return (
      <div
        data-testid="prose-too-large"
        className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center text-sm text-[var(--ov-muted)]"
      >
        <p>{t('text_viewer.prose_too_large')}</p>
        <button
          type="button"
          onClick={onSwitchToSource}
          className="ov-btn-ghost border border-[var(--ov-border)] px-3 py-1 text-xs text-[var(--ov-fg)]"
        >
          {t('text_viewer.mode_source')}
        </button>
      </div>
    );
  }

  if (loading || !model) {
    return (
      <div className="flex flex-1 items-center justify-center p-8 text-xs text-[var(--ov-muted)]">
        {t('text_viewer.prose_loading')}
      </div>
    );
  }

  const widthClass =
    widthMode === 'full' ? 'max-w-none' : widthMode === 'wide' ? 'max-w-4xl' : 'max-w-2xl';
  const fontStack =
    fontFamily === 'serif'
      ? 'Georgia, "Songti SC", "Noto Serif CJK SC", "SimSun", serif'
      : 'system-ui, -apple-system, "Segoe UI", "Microsoft YaHei UI", sans-serif';

  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const max = Math.max(0, el.scrollHeight - el.clientHeight);
    setProgressPct(max > 0 ? Math.min(100, Math.round((el.scrollTop / max) * 100)) : 0);

    if (model.chapters.length === 0) return;
    const top = el.getBoundingClientRect().top;
    let current = model.chapters[0].id;
    for (const ch of model.chapters) {
      const node = chapterRefs.current.get(ch.id);
      if (!node) continue;
      if (node.getBoundingClientRect().top - top <= 60) current = ch.id;
      else break;
    }
    setActiveChapterId(current);
  };

  const handleJumpChapter = (id: string) => {
    setActiveChapterId(id);
    const node = chapterRefs.current.get(id);
    if (node && typeof node.scrollIntoView === 'function') {
      node.scrollIntoView({ behavior: smoothScrollBehavior(), block: 'start' });
    }
  };

  return (
    <div data-testid="prose-reader-view" className="flex min-h-0 flex-1 flex-col overflow-hidden">
      {/* Ultra-minimal Typography Control Strip */}
      <div className="flex flex-wrap items-center gap-2 border-b border-[var(--ov-border)] bg-[var(--ov-chrome)] px-3 py-1.5 text-xs">
        <span className="ov-num text-[11px] text-[var(--ov-muted)]">
          {t('text_viewer.prose_stats', {
            chars: new Intl.NumberFormat(i18n.language).format(model.charCount),
            minutes: model.estimatedReadMinutes,
          })}
        </span>
        <div className="ms-auto flex items-center gap-1.5">
          <button
            type="button"
            data-testid="prose-font-toggle"
            onClick={() => setFontFamily((f) => (f === 'serif' ? 'sans' : 'serif'))}
            className="ov-btn-ghost text-[11px]"
          >
            {fontFamily === 'serif'
              ? t('text_viewer.prose_font_serif')
              : t('text_viewer.prose_font_sans')}
          </button>
          <button
            type="button"
            data-testid="prose-width-toggle"
            onClick={() =>
              setWidthMode((m) => (m === 'standard' ? 'wide' : m === 'wide' ? 'full' : 'standard'))
            }
            className="ov-btn-ghost text-[11px]"
          >
            {t(`text_viewer.md_width_${widthMode}`)}
          </button>
          {model.chapters.length > 0 && (
            <button
              type="button"
              data-testid="prose-toc-toggle"
              onClick={() => setTocOpen((o) => !o)}
              className={`ov-btn-ghost text-[11px] ${tocOpen ? 'ov-btn-ghost-active' : ''}`}
            >
              {t('text_viewer.prose_chapters_toggle', { count: model.chapters.length })}
            </button>
          )}
        </div>
      </div>

      <div className="flex min-h-0 flex-1">
        <div
          ref={scrollRef}
          tabIndex={0}
          onScroll={handleScroll}
          onContextMenu={(e) => {
            const picked = selectionAt(e.currentTarget, e.target);
            const line = picked?.start?.closest<HTMLElement>('[data-bm-line]')?.dataset.bmLine;
            if (!picked || line === undefined) return;
            contributeContextMenuItems([
              { id: 'prose-copy', objectOnly: true, label: t('text_viewer.md_ctx_copy'),
                run: () => void navigator.clipboard?.writeText(picked.text).catch(() => {}) },
              ...excerptItem(picked.text, { line: Number(line) }, true),
            ]);
          }}
          className="min-h-0 flex-1 overflow-y-auto px-6 py-8 outline-none"
        >
          <article
            data-testid="prose-article"
            className={`mx-auto ${widthClass} text-[var(--ov-fg)]`}
            style={{
              fontFamily: fontStack,
              fontSize: `${Math.max(14, fontSize + 1)}px`,
              lineHeight: 1.85,
            }}
          >
            {model.blocks.map((block) =>
              block.kind === 'chapter' ? (
                <h2
                  key={block.id}
                  ref={(node) => {
                    if (node) chapterRefs.current.set(block.id, node);
                    else chapterRefs.current.delete(block.id);
                  }}
                  data-testid={`prose-chapter-${block.id}`}
                  data-bm-line={block.lineNumber}
                  onDoubleClick={() => onJumpToSourceLine(block.lineNumber)}
                  className="mb-4 mt-8 border-b border-[var(--ov-border-subtle)] pb-2 text-[1.25em] font-semibold tracking-tight text-[var(--ov-fg)] first:mt-0"
                >
                  {highlightProseText(block.text, searchRegex)}
                </h2>
              ) : (
                <p
                  key={block.id}
                  data-bm-line={block.lineNumber}
                  onDoubleClick={() => onJumpToSourceLine(block.lineNumber)}
                  className="mb-4 whitespace-pre-wrap break-words"
                >
                  {highlightProseText(block.text, searchRegex)}
                </p>
              ),
            )}
          </article>
        </div>

        {tocOpen && model.chapters.length > 0 && (
          <aside
            data-testid="prose-toc-panel"
            aria-label={t('text_viewer.prose_chapters_title')}
            className="flex w-60 shrink-0 flex-col border-s border-[var(--ov-border)] bg-[var(--ov-chrome)] text-xs"
          >
            <div className="flex items-center justify-between border-b border-[var(--ov-border-subtle)] px-3 py-2">
              <span className="font-semibold text-[var(--ov-fg)]">
                {t('text_viewer.prose_chapters_title')}
              </span>
              <button
                type="button"
                onClick={() => setTocOpen(false)}
                aria-label={t('text_viewer.search_close')}
                className="ov-btn-ghost px-1.5 text-sm leading-none"
              >
                <IconClose size={12} />
              </button>
            </div>
            {model.chapters.length >= 4 && (
              <div className="border-b border-[var(--ov-border-subtle)] px-2 py-1.5">
                <input
                  type="text"
                  data-testid="prose-toc-filter"
                  value={tocFilter}
                  onChange={(e) => setTocFilter(e.target.value)}
                  placeholder={t('text_viewer.md_toc_filter_placeholder')}
                  className="ov-input h-6 w-full text-[11px]"
                />
              </div>
            )}
            <nav className="min-h-0 flex-1 overflow-y-auto p-2">
              <ul className="flex flex-col gap-0.5">
                {filteredChapters.map((ch) => (
                  <li key={ch.id}>
                    <button
                      type="button"
                      data-testid={`prose-toc-item-${ch.id}`}
                      onClick={() => handleJumpChapter(ch.id)}
                      className={`w-full truncate rounded px-2 py-1 text-start text-[11px] transition-colors ${
                        activeChapterId === ch.id
                          ? 'bg-[var(--ov-accent-soft)] font-semibold text-[var(--ov-fg)]'
                          : 'text-[var(--ov-muted)] hover:bg-[var(--ov-surface)] hover:text-[var(--ov-fg)]'
                      }`}
                      title={ch.title}
                    >
                      {ch.title}
                    </button>
                  </li>
                ))}
              </ul>
            </nav>
          </aside>
        )}
      </div>

      {/* Bottom 2px Reading Progress Bar (physically separated from top tab strip) */}
      <div
        data-testid="prose-progress-bar"
        className="h-[2px] w-full shrink-0 bg-[var(--ov-border-subtle)]/40"
        title={`${progressPct}%`}
        aria-hidden="true"
      >
        <div
          className="h-full bg-[var(--ov-log-info)] transition-[width] duration-100"
          style={{ width: `${progressPct}%` }}
        />
      </div>
    </div>
  );
}
