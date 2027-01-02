import type { ReactNode } from 'react';
import { EditorState } from '@codemirror/state';
import { findBalancedMarkdownLinks } from './markdownHelpers';

export const RE_HAS_RICH_MARKDOWN =
  /(?:^[ \t]*(?:#{1,6}[ \t]+|[-*+][ \t]+\[[ xX]\][ \t]+|[-*+][ \t]+|\d+[.)][ \t]+|>[ \t]?|\|[^\n]+\|)|\*\*[^*\n]+\*\*|~~[^~\n]+~~|\[[^\]]+\]\([^)\s]+\))/m;

export function editorPhrases(t: (key: string) => string): Record<string, string> {
  return {
    Find: t('editor.cm_find'),
    Replace: t('editor.cm_replace'),
    next: t('editor.cm_next'),
    previous: t('editor.cm_previous'),
    all: t('editor.cm_all'),
    'match case': t('editor.cm_match_case'),
    'by word': t('editor.cm_by_word'),
    regexp: t('editor.cm_regexp'),
    replace: t('editor.cm_replace'),
    'replace all': t('editor.cm_replace_all'),
    close: t('editor.cm_close'),
    'current match': t('editor.cm_current_match'),
    'on line': t('editor.cm_on_line'),
    'replaced $ matches': t('editor.cm_replaced_matches'),
    'replaced match on line $': t('editor.cm_replaced_on_line'),
    'Go to line': t('editor.cm_goto_line'),
    go: t('editor.cm_go'),
  };
}

export function hasPhrases(state: EditorState, wanted: Record<string, string>): boolean {
  const current = state.facet(EditorState.phrases)[0];
  return Boolean(current) && Object.keys(wanted).every((key) => current![key] === wanted[key]);
}

function renderPrintInline(text: string): ReactNode {
  const links = findBalancedMarkdownLinks(text);
  if (links.length > 0) {
    const parts: ReactNode[] = [];
    let cursor = 0;
    links.forEach((link, idx) => {
      if (link.start > cursor) {
        parts.push(<span key={`t-${idx}`}>{renderPrintInline(text.slice(cursor, link.start))}</span>);
      }
      parts.push(
        <span key={`l-${idx}`} className="underline">
          {link.label}
        </span>,
      );
      cursor = link.end;
    });
    if (cursor < text.length) {
      parts.push(<span key="tail">{renderPrintInline(text.slice(cursor))}</span>);
    }
    return parts;
  }
  const re =
    /\*\*\*([^*\n]+)\*\*\*|\*\*([^*\n]+)\*\*|~~([^~\n]+)~~|(?<!\*)\*(?!\s)([^*\n]*?[^\s*])\*(?!\*)|`([^`\n]+)`/g;
  const out: ReactNode[] = [];
  let last = 0;
  let m: RegExpExecArray | null;
  let k = 0;
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) out.push(text.slice(last, m.index));
    if (m[1]) out.push(<strong key={k++}><em>{m[1]}</em></strong>);
    else if (m[2]) out.push(<strong key={k++}>{m[2]}</strong>);
    else if (m[3]) out.push(<del key={k++}>{m[3]}</del>);
    else if (m[4]) out.push(<em key={k++}>{m[4]}</em>);
    else if (m[5]) out.push(<code key={k++} className="rounded bg-black/5 px-1 font-mono">{m[5]}</code>);
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out.length === 1 ? out[0] : out;
}

export function renderFormattedPrintLines(lines: string[]): ReactNode[] {
  const nodes: ReactNode[] = [];
  const sepRe = /^\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$/;
  const splitCells = (row: string) =>
    row
      .trim()
      .replace(/^\|/, '')
      .replace(/(?<!\\)\|$/, '')
      .split(/(?<!\\)\|/)
      .map((c) => c.trim().replace(/\\\|/g, '|'));

  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    // GFM Table block
    if (i + 1 < lines.length && line.includes('|') && sepRe.test(lines[i + 1]!)) {
      const headers = splitCells(line);
      const bodyRows: string[][] = [];
      i += 2;
      while (i < lines.length && lines[i]!.includes('|') && lines[i]!.trim() !== '') {
        bodyRows.push(splitCells(lines[i]!));
        i += 1;
      }
      nodes.push(
        <table key={`tbl-${i}`} className="my-2 w-full border-collapse text-xs">
          <thead>
            <tr>
              {headers.map((h, ci) => (
                <th key={ci} className="border border-black/30 bg-black/5 px-2 py-1 text-start font-semibold">
                  {renderPrintInline(h)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {bodyRows.map((row, ri) => (
              <tr key={ri}>
                {headers.map((_, ci) => (
                  <td key={ci} className="border border-black/25 px-2 py-1">
                    {renderPrintInline(row[ci] ?? '')}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>,
      );
      continue;
    }

    const hMatch = /^[ \t]*(#{1,6})[ \t]+(.*)$/.exec(line);
    if (hMatch) {
      const lvl = hMatch[1]!.length;
      const cls =
        lvl === 1
          ? 'mt-3 mb-1 text-lg font-bold'
          : lvl === 2
            ? 'mt-2.5 mb-1 text-base font-bold'
            : 'mt-2 mb-0.5 text-sm font-semibold';
      nodes.push(<div key={`h-${i}`} className={cls}>{renderPrintInline(hMatch[2]!)}</div>);
      i += 1;
      continue;
    }

    const taskMatch = /^([ \t]*)[-*+][ \t]+\[([ xX])\][ \t]+(.*)$/.exec(line);
    if (taskMatch) {
      const done = taskMatch[2]!.toLowerCase() === 'x';
      nodes.push(
        <div key={`t-${i}`} className={done ? 'line-through opacity-70' : ''}>
          {done ? '☑ ' : '☐ '}
          {renderPrintInline(taskMatch[3]!)}
        </div>,
      );
      i += 1;
      continue;
    }

    const bulletMatch = /^([ \t]*)[-*+][ \t]+(.*)$/.exec(line);
    if (bulletMatch) {
      nodes.push(<div key={`b-${i}`}>• {renderPrintInline(bulletMatch[2]!)}</div>);
      i += 1;
      continue;
    }

    const quoteMatch = /^[ \t]*>[ \t]?(.*)$/.exec(line);
    if (quoteMatch) {
      nodes.push(
        <div key={`q-${i}`} className="border-s-2 border-black/40 ps-2 italic text-black/80">
          {renderPrintInline(quoteMatch[1]!)}
        </div>,
      );
      i += 1;
      continue;
    }

    nodes.push(
      <div key={`p-${i}`} className="min-h-[1.2em] whitespace-pre-wrap">
        {renderPrintInline(line)}
      </div>,
    );
    i += 1;
  }
  return nodes;
}
