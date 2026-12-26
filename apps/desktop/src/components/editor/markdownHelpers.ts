import type { EditorView } from '@codemirror/view';

export interface MarkdownHeadingItem {
  line: number;
  level: number;
  text: string;
}

/**
 * Wraps or unwraps the active selection (or inserts paired markers around the
 * caret when empty) for lightweight Markdown formatting (`**`, `*`, `` ` ``).
 */
export function toggleMarkdownWrap(view: EditorView, marker: string): boolean {
  const { state } = view;
  const mLen = marker.length;
  const doc = state.doc;
  const changes: Array<{ from: number; to: number; insert: string }> = [];
  let primaryAnchor = state.selection.main.from;
  let primaryHead = state.selection.main.to;

  const { from, to } = state.selection.main;
  const selected = doc.sliceString(from, to);

  // Case 1: selection itself starts and ends with marker
  if (selected.length >= mLen * 2 && selected.startsWith(marker) && selected.endsWith(marker)) {
    const inner = selected.slice(mLen, selected.length - mLen);
    changes.push({ from, to, insert: inner });
    primaryAnchor = from;
    primaryHead = from + inner.length;
  } else if (
    from >= mLen &&
    to + mLen <= doc.length &&
    doc.sliceString(from - mLen, from) === marker &&
    doc.sliceString(to, to + mLen) === marker
  ) {
    // Case 2: markers immediately surround the selection
    changes.push({ from: from - mLen, to: from, insert: '' });
    changes.push({ from: to, to: to + mLen, insert: '' });
    primaryAnchor = from - mLen;
    primaryHead = to - mLen;
  } else if (from === to) {
    // Case 3: empty caret -> insert paired markers and place caret inside
    changes.push({ from, to, insert: `${marker}${marker}` });
    primaryAnchor = from + mLen;
    primaryHead = from + mLen;
  } else {
    // Case 4: wrap selected text
    changes.push({ from, to, insert: `${marker}${selected}${marker}` });
    primaryAnchor = from + mLen;
    primaryHead = to + mLen;
  }

  view.dispatch({
    changes,
    selection: { anchor: primaryAnchor, head: primaryHead },
    scrollIntoView: true,
  });
  return true;
}

/**
 * Inserts a Markdown inline link skeleton `[text](url)` and selects `url`
 * (or places the caret inside `[]` when nothing is selected).
 */
export function insertMarkdownLink(view: EditorView): boolean {
  const { from, to } = view.state.selection.main;
  const selected = view.state.doc.sliceString(from, to);
  if (selected.length > 0) {
    const insert = `[${selected}](url)`;
    const urlStart = from + selected.length + 3;
    view.dispatch({
      changes: { from, to, insert },
      selection: { anchor: urlStart, head: urlStart + 3 },
      scrollIntoView: true,
    });
  } else {
    const insert = '[](url)';
    view.dispatch({
      changes: { from, to, insert },
      selection: { anchor: from + 1, head: from + 1 },
      scrollIntoView: true,
    });
  }
  return true;
}

/**
 * Extracts ATX Markdown headings (`#`–`######`) with 1-based line numbers
 * while skipping fenced code blocks (```` ``` ```` and `~~~`).
 */
export function extractMarkdownHeadings(content: string): MarkdownHeadingItem[] {
  const lines = content.replace(/\r\n/g, '\n').split('\n');
  const out: MarkdownHeadingItem[] = [];
  let fenceChar: '`' | '~' | null = null;
  let fenceLen = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i]!;
    const trimmed = raw.trimStart();
    const fenceMatch = /^(`{3,}|~{3,})/.exec(trimmed);
    if (fenceMatch) {
      const marker = fenceMatch[1]!;
      const ch = marker[0] as '`' | '~';
      if (fenceChar === null) {
        fenceChar = ch;
        fenceLen = marker.length;
      } else if (fenceChar === ch && marker.length >= fenceLen && trimmed.slice(marker.length).trim() === '') {
        fenceChar = null;
        fenceLen = 0;
      }
      continue;
    }
    if (fenceChar !== null) continue;

    const headingMatch = /^ {0,3}(#{1,6})[ \t]+(.*?)[ \t]*#*[ \t]*$/.exec(raw);
    if (headingMatch) {
      const text = headingMatch[2]!.trim();
      if (text.length > 0) {
        out.push({
          line: i + 1,
          level: headingMatch[1]!.length,
          text,
        });
      }
    }
  }
  return out;
}
