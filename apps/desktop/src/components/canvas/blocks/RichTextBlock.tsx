import type { ReactNode } from 'react';
import { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { IconCheckSquare } from '../../Icons';
import { parseTextPayload, type TextBlockPayload, type TextCardBg } from '../blockSchemas';

export interface RichTextBlockProps {
  payloadJson: string;
  editing: boolean;
  onChangePayload: (nextJson: string) => void;
  onExitEdit: () => void;
  onExportToFile?: (text: string) => void;
}

const BG_CLASSES: Record<TextCardBg, string> = {
  default: 'bg-transparent',
  yellow: 'bg-[var(--ov-hl-0-bg)]/35',
  blue: 'bg-[var(--ov-hl-1-bg)]/35',
  green: 'bg-[var(--ov-hl-3-bg)]/35',
  rose: 'bg-[var(--ov-hl-2-bg)]/35',
};

const BG_SWATCHES: { id: TextCardBg; className: string }[] = [
  { id: 'default', className: 'bg-[var(--ov-surface)]' },
  { id: 'yellow', className: 'bg-[var(--ov-hl-0-bg)]' },
  { id: 'blue', className: 'bg-[var(--ov-hl-1-bg)]' },
  { id: 'green', className: 'bg-[var(--ov-hl-3-bg)]' },
  { id: 'rose', className: 'bg-[var(--ov-hl-2-bg)]' },
];

const INLINE_TOKEN_RE = /(\*\*[^*]+\*\*|~~[^~]+~~|\*[^*]+\*|==[^=]+==|`[^`]+`)/g;

function renderInline(text: string, keyPrefix: string): ReactNode[] {
  const parts = text.split(INLINE_TOKEN_RE);
  return parts.map((part, idx) => {
    const key = `${keyPrefix}-${idx}`;
    if (part.startsWith('**') && part.endsWith('**') && part.length > 4) {
      return <strong key={key}>{part.slice(2, -2)}</strong>;
    }
    if (part.startsWith('~~') && part.endsWith('~~') && part.length > 4) {
      return <del key={key} className="text-[var(--ov-muted)]">{part.slice(2, -2)}</del>;
    }
    if (part.startsWith('*') && part.endsWith('*') && part.length > 2) {
      return <em key={key}>{part.slice(1, -1)}</em>;
    }
    if (part.startsWith('==') && part.endsWith('==') && part.length > 4) {
      return (
        <mark
          key={key}
          className="rounded-sm bg-[var(--ov-hl-0-bg)] px-0.5 text-[var(--ov-hl-0-fg)]"
        >
          {part.slice(2, -2)}
        </mark>
      );
    }
    if (part.startsWith('`') && part.endsWith('`') && part.length > 2) {
      return (
        <code
          key={key}
          className="rounded bg-[var(--ov-chrome)] px-1 font-mono text-[11px]"
        >
          {part.slice(1, -1)}
        </code>
      );
    }
    return <span key={key}>{part}</span>;
  });
}

function toggleChecklistLine(source: string, lineIndex: number): string {
  const lines = source.split('\n');
  const target = lines[lineIndex];
  if (typeof target !== 'string') return source;
  if (/^(\s*[-*]\s+)\[ \]/.test(target)) {
    lines[lineIndex] = target.replace(/^(\s*[-*]\s+)\[ \]/, '$1[x]');
  } else if (/^(\s*[-*]\s+)\[[xX]\]/.test(target)) {
    lines[lineIndex] = target.replace(/^(\s*[-*]\s+)\[[xX]\]/, '$1[ ]');
  }
  return lines.join('\n');
}

/**
 * Lightweight rich-text / WYSIWYG-ish Markdown block.
 * Non-editing mode renders safe React elements (ZERO `dangerouslySetInnerHTML`).
 */
export function RichTextBlock({
  payloadJson,
  editing,
  onChangePayload,
  onExitEdit,
  onExportToFile,
}: RichTextBlockProps) {
  const { t } = useTranslation('common');
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const localHistoryRef = useRef<{
    past: Array<{ text: string; start: number; end: number }>;
    future: Array<{ text: string; start: number; end: number }>;
    lastPushAt: number;
  }>({ past: [], future: [], lastPushAt: 0 });
  const payload = parseTextPayload(payloadJson);
  const bgClass = BG_CLASSES[payload.bg ?? 'default'];

  useEffect(() => {
    if (!editing) {
      localHistoryRef.current = { past: [], future: [], lastPushAt: 0 };
    }
  }, [editing]);

  const recordLocalSnapshot = (force = false) => {
    const now = Date.now();
    const hist = localHistoryRef.current;
    if (!force && hist.past.length > 0 && now - hist.lastPushAt < 400) {
      return;
    }
    const el = textareaRef.current;
    hist.past.push({
      text: payload.text,
      start: el?.selectionStart ?? payload.text.length,
      end: el?.selectionEnd ?? payload.text.length,
    });
    if (hist.past.length > 100) hist.past.shift();
    hist.future = [];
    hist.lastPushAt = now;
  };

  const applyTextUpdate = (nextText: string, forceSnapshot = false) => {
    if (nextText === payload.text) return;
    recordLocalSnapshot(forceSnapshot);
    onChangePayload(JSON.stringify({ ...payload, text: nextText }));
  };

  const update = (patch: Partial<TextBlockPayload>) => {
    if (patch.text !== undefined) {
      applyTextUpdate(patch.text, false);
      return;
    }
    onChangePayload(JSON.stringify({ ...payload, ...patch }));
  };

  const runLocalUndo = () => {
    const hist = localHistoryRef.current;
    const prev = hist.past.pop();
    if (!prev) return;
    const el = textareaRef.current;
    hist.future.push({
      text: payload.text,
      start: el?.selectionStart ?? payload.text.length,
      end: el?.selectionEnd ?? payload.text.length,
    });
    onChangePayload(JSON.stringify({ ...payload, text: prev.text }));
    window.requestAnimationFrame(() => {
      if (textareaRef.current) {
        textareaRef.current.focus();
        textareaRef.current.setSelectionRange(prev.start, prev.end);
      }
    });
  };

  const runLocalRedo = () => {
    const hist = localHistoryRef.current;
    const next = hist.future.pop();
    if (!next) return;
    const el = textareaRef.current;
    hist.past.push({
      text: payload.text,
      start: el?.selectionStart ?? payload.text.length,
      end: el?.selectionEnd ?? payload.text.length,
    });
    onChangePayload(JSON.stringify({ ...payload, text: next.text }));
    window.requestAnimationFrame(() => {
      if (textareaRef.current) {
        textareaRef.current.focus();
        textareaRef.current.setSelectionRange(next.start, next.end);
      }
    });
  };

  const wrapSelection = (before: string, after = '') => {
    const el = textareaRef.current;
    if (!el) return;
    const start = el.selectionStart ?? payload.text.length;
    const end = el.selectionEnd ?? payload.text.length;
    const selected = payload.text.slice(start, end);
    // Toggle off when selection is already wrapped with identical markers.
    if (after && selected.startsWith(before) && selected.endsWith(after) && selected.length >= before.length + after.length) {
      const unwrapped = selected.slice(before.length, selected.length - after.length);
      const next = payload.text.slice(0, start) + unwrapped + payload.text.slice(end);
      applyTextUpdate(next, true);
      window.requestAnimationFrame(() => {
        el.focus();
        el.setSelectionRange(start, start + unwrapped.length);
      });
      return;
    }
    if (
      after &&
      start >= before.length &&
      payload.text.slice(start - before.length, start) === before &&
      payload.text.slice(end, end + after.length) === after
    ) {
      const next =
        payload.text.slice(0, start - before.length) +
        selected +
        payload.text.slice(end + after.length);
      applyTextUpdate(next, true);
      window.requestAnimationFrame(() => {
        el.focus();
        el.setSelectionRange(start - before.length, end - before.length);
      });
      return;
    }
    const next =
      payload.text.slice(0, start) +
      before +
      selected +
      after +
      payload.text.slice(end);
    applyTextUpdate(next, true);
    window.requestAnimationFrame(() => {
      el.focus();
      if (after && selected.length > 0) {
        // Keep the inner text selected so a second click immediately toggles formatting off.
        el.setSelectionRange(start + before.length, start + before.length + selected.length);
      } else {
        const cursor = start + before.length + selected.length + after.length;
        el.setSelectionRange(cursor, cursor);
      }
    });
  };

  const toggleLinePrefix = (prefix: string) => {
    const el = textareaRef.current;
    if (!el) return;
    const start = el.selectionStart ?? 0;
    const lineStart = payload.text.lastIndexOf('\n', Math.max(0, start - 1)) + 1;
    const lineEndIdx = payload.text.indexOf('\n', start);
    const lineEnd = lineEndIdx < 0 ? payload.text.length : lineEndIdx;
    const line = payload.text.slice(lineStart, lineEnd);
    const nextLine = line.startsWith(prefix) ? line.slice(prefix.length) : `${prefix}${line}`;
    const delta = nextLine.length - line.length;
    const next = payload.text.slice(0, lineStart) + nextLine + payload.text.slice(lineEnd);
    applyTextUpdate(next, true);
    window.requestAnimationFrame(() => {
      el.focus();
      const pos = Math.max(lineStart, start + delta);
      el.setSelectionRange(pos, pos);
    });
  };

  if (editing) {
    return (
      <div className={`flex min-h-0 min-w-0 flex-1 flex-col ${bgClass}`}>
        <div
          onMouseDown={(ev) => {
            ev.preventDefault();
            ev.stopPropagation();
          }}
          className="flex shrink-0 flex-wrap items-center gap-1 border-b border-[var(--ov-border-subtle)] bg-[var(--ov-chrome)]/80 px-1.5 py-1 text-[10px]"
        >
          <button
            type="button"
            data-testid="richtext-fmt-heading"
            aria-label={t('notes.fmt_heading')}
            title={t('notes.fmt_heading')}
            onClick={() => toggleLinePrefix('## ')}
            className="ov-btn-ghost h-5 px-1 font-semibold"
          >
            H
          </button>
          <button
            type="button"
            data-testid="richtext-fmt-bold"
            aria-label={t('notes.fmt_bold')}
            title={`${t('notes.fmt_bold')} (Ctrl+B)`}
            onClick={() => wrapSelection('**', '**')}
            className="ov-btn-ghost h-5 px-1 font-bold"
          >
            B
          </button>
          <button
            type="button"
            aria-label={t('notes.fmt_italic')}
            title={`${t('notes.fmt_italic')} (Ctrl+I)`}
            onClick={() => wrapSelection('*', '*')}
            className="ov-btn-ghost h-5 px-1 italic"
          >
            I
          </button>
          <button
            type="button"
            data-testid="richtext-fmt-highlight"
            aria-label={t('notes.fmt_highlight')}
            title={t('notes.fmt_highlight')}
            onClick={() => wrapSelection('==', '==')}
            className="ov-btn-ghost h-5 px-1"
          >
            ==
          </button>
          <button
            type="button"
            data-testid="richtext-fmt-todo"
            aria-label={t('notes.fmt_todo')}
            title={t('notes.fmt_todo')}
            onClick={() => toggleLinePrefix('- [ ] ')}
            className="ov-btn-ghost inline-flex h-5 w-5 items-center justify-center px-0!"
          >
            <IconCheckSquare size={12} />
          </button>
          <button
            type="button"
            aria-label={t('notes.fmt_code')}
            title={t('notes.fmt_code')}
            onClick={() => wrapSelection('`', '`')}
            className="ov-btn-ghost h-5 px-1 font-mono"
          >
            {'</>'}
          </button>
          {onExportToFile && (
            <button
              type="button"
              data-testid="richtext-export-file-btn"
              aria-label={t('notes.export_to_file')}
              title={t('notes.export_to_file')}
              onClick={() => onExportToFile(payload.text)}
              className="ov-btn-ghost h-5 px-1.5 text-[10px]"
            >
              {t('notes.export_to_file')}
            </button>
          )}
          <div className="ms-auto flex shrink-0 items-center gap-1">
            {BG_SWATCHES.map((sw) => (
              <button
                key={sw.id}
                type="button"
                data-testid={`richtext-bg-${sw.id}`}
                aria-label={t(`notes.color_${sw.id}`)}
                title={t(`notes.color_${sw.id}`)}
                aria-pressed={(payload.bg ?? 'default') === sw.id}
                onClick={() => update({ bg: sw.id })}
                className={`h-3.5 w-3.5 rounded-full border ${sw.className} ${
                  (payload.bg ?? 'default') === sw.id
                    ? 'border-[var(--ov-fg)] ring-1 ring-[var(--ov-fg)]/40'
                    : 'border-[var(--ov-border)]'
                }`}
              />
            ))}
          </div>
        </div>
        <textarea
          ref={textareaRef}
          autoFocus
          aria-label={t('notes.text_placeholder')}
          data-testid="canvas-block-textarea"
          value={payload.text}
          placeholder={t('notes.text_placeholder')}
          onMouseDown={(ev) => ev.stopPropagation()}
          onChange={(ev) => applyTextUpdate(ev.target.value, false)}
          onBlur={onExitEdit}
          onKeyDown={(ev) => {
            if (ev.nativeEvent.isComposing) return;
            if (ev.key === 'Escape') {
              ev.stopPropagation();
              onExitEdit();
              return;
            }
            if ((ev.ctrlKey || ev.metaKey) && !ev.altKey) {
              const k = ev.key.toLowerCase();
              if (k === 'z') {
                ev.preventDefault();
                ev.stopPropagation();
                if (ev.shiftKey) runLocalRedo();
                else runLocalUndo();
                return;
              }
              if (k === 'y') {
                ev.preventDefault();
                ev.stopPropagation();
                runLocalRedo();
                return;
              }
            }
            if (ev.key === 'Enter' && !ev.shiftKey) {
              const el = textareaRef.current;
              if (el) {
                const pos = el.selectionStart ?? 0;
                const lineStart = payload.text.lastIndexOf('\n', Math.max(0, pos - 1)) + 1;
                const curLine = payload.text.slice(lineStart, pos);
                const emptyListMatch = /^(\s*(?:[-*]\s+\[[ xX]\]|[-*]|\d+\.)\s*)$/.exec(curLine);
                if (emptyListMatch) {
                  ev.preventDefault();
                  const next = `${payload.text.slice(0, lineStart)}${payload.text.slice(el.selectionEnd ?? pos)}`;
                  applyTextUpdate(next, true);
                  window.requestAnimationFrame(() => {
                    el.focus();
                    el.setSelectionRange(lineStart, lineStart);
                  });
                  return;
                }
                const listMatch = /^(\s*(?:[-*]\s+\[[ xX]\]\s+|[-*]\s+|\d+\.\s+))/.exec(curLine);
                if (listMatch) {
                  ev.preventDefault();
                  const prefix = listMatch[1]!.replace(/\[[xX]\]/, '[ ]');
                  const numMatch = /^(\s*)(\d+)\.\s+$/.exec(prefix);
                  const nextPrefix = numMatch ? `${numMatch[1]}${Number(numMatch[2]) + 1}. ` : prefix;
                  const next = `${payload.text.slice(0, pos)}\n${nextPrefix}${payload.text.slice(el.selectionEnd ?? pos)}`;
                  applyTextUpdate(next, true);
                  window.requestAnimationFrame(() => {
                    el.focus();
                    const caret = pos + 1 + nextPrefix.length;
                    el.setSelectionRange(caret, caret);
                  });
                  return;
                }
              }
            }
            if ((ev.ctrlKey || ev.metaKey) && !ev.altKey) {
              const k = ev.key.toLowerCase();
              if (k === 'b' && !ev.shiftKey) {
                ev.preventDefault();
                wrapSelection('**', '**');
              } else if (k === 'i' && !ev.shiftKey) {
                ev.preventDefault();
                wrapSelection('*', '*');
              } else if (k === 'h' && ev.shiftKey) {
                ev.preventDefault();
                wrapSelection('==', '==');
              }
            }
          }}
          className="min-h-0 min-w-0 flex-1 resize-none bg-transparent p-2.5 text-xs leading-relaxed text-[var(--ov-fg)] outline-none"
        />
      </div>
    );
  }

  if (!payload.text.trim()) {
    return (
      <div className={`min-h-0 min-w-0 flex-1 overflow-auto p-2.5 text-xs text-[var(--ov-muted)] ${bgClass}`}>
        {t('notes.text_placeholder')}
      </div>
    );
  }

  const lines = payload.text.split('\n');
  const nodes: ReactNode[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (line.startsWith('```')) {
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !lines[i]!.startsWith('```')) {
        codeLines.push(lines[i]!);
        i += 1;
      }
      nodes.push(
        <pre
          key={`code-${i}`}
          className="my-1 overflow-x-auto rounded bg-[var(--ov-chrome)] p-2 font-mono text-[11px] leading-snug text-[var(--ov-fg)]"
        >
          <code>{codeLines.join('\n')}</code>
        </pre>,
      );
      i += 1;
      continue;
    }

    const todoMatch = /^(\s*[-*]\s+)\[([ xX])\]\s*(.*)$/.exec(line);
    if (todoMatch) {
      const lineIdx = i;
      const checked = todoMatch[2]!.toLowerCase() === 'x';
      nodes.push(
        <label
          key={`todo-${lineIdx}`}
          onMouseDown={(ev) => ev.stopPropagation()}
          onClick={(ev) => ev.stopPropagation()}
          className="flex items-start gap-1.5 py-0.5 text-xs"
        >
          <input
            type="checkbox"
            checked={checked}
            onChange={() => update({ text: toggleChecklistLine(payload.text, lineIdx) })}
            className="mt-0.5 shrink-0 accent-[var(--ov-log-info)]"
          />
          <span className={`min-w-0 flex-1 wrap-anywhere ${checked ? 'line-through text-[var(--ov-muted)]' : ''}`}>
            {renderInline(todoMatch[3]!, `td-${lineIdx}`)}
          </span>
        </label>,
      );
      i += 1;
      continue;
    }

    if (line.startsWith('### ')) {
      nodes.push(
        <h3 key={`h3-${i}`} className="text-xs font-semibold wrap-anywhere text-[var(--ov-fg)]">
          {renderInline(line.slice(4), `h3-${i}`)}
        </h3>,
      );
    } else if (line.startsWith('## ')) {
      nodes.push(
        <h2 key={`h2-${i}`} className="text-sm font-semibold wrap-anywhere text-[var(--ov-fg)]">
          {renderInline(line.slice(3), `h2-${i}`)}
        </h2>,
      );
    } else if (line.startsWith('# ')) {
      nodes.push(
        <h1 key={`h1-${i}`} className="text-base font-bold wrap-anywhere text-[var(--ov-fg)]">
          {renderInline(line.slice(2), `h1-${i}`)}
        </h1>,
      );
    } else if (line.startsWith('> ')) {
      nodes.push(
        <blockquote key={`bq-${i}`} className="border-s-2 border-[var(--ov-border)] ps-2 text-xs italic text-[var(--ov-muted)] wrap-anywhere">
          {renderInline(line.slice(2), `bq-${i}`)}
        </blockquote>,
      );
    } else if (/^\s*\d+\.\s+/.test(line)) {
      const numMatch = /^(\s*\d+\.)\s+(.*)$/.exec(line)!;
      nodes.push(
        <div key={`ol-${i}`} className="flex items-start gap-1.5 ps-1 text-xs">
          <span className="ov-num shrink-0 text-[var(--ov-muted)]">{numMatch[1]}</span>
          <span className="min-w-0 flex-1 wrap-anywhere">
            {renderInline(numMatch[2]!, `ol-${i}`)}
          </span>
        </div>,
      );
    } else if (/^\s*[-*]\s+/.test(line)) {
      nodes.push(
        <div key={`li-${i}`} className="flex items-start gap-1.5 ps-1 text-xs">
          <span className="shrink-0 text-[var(--ov-muted)]">•</span>
          <span className="min-w-0 flex-1 wrap-anywhere">
            {renderInline(line.replace(/^\s*[-*]\s+/, ''), `li-${i}`)}
          </span>
        </div>,
      );
    } else if (line.trim() === '') {
      nodes.push(<div key={`sp-${i}`} className="h-1.5" />);
    } else {
      nodes.push(
        <p key={`p-${i}`} className="wrap-anywhere">
          {renderInline(line, `p-${i}`)}
        </p>,
      );
    }
    i += 1;
  }

  return (
    <div
      data-testid="canvas-richtext-rendered"
      className={`min-h-0 min-w-0 flex-1 overflow-auto p-2.5 text-xs leading-relaxed text-[var(--ov-fg)] ${bgClass}`}
    >
      {nodes}
    </div>
  );
}
