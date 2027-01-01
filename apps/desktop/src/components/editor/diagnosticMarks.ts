import { StateEffect, StateField, findClusterBreak, type Range, type Text } from '@codemirror/state';
import { Decoration, EditorView, type DecorationSet } from '@codemirror/view';
import type { EditorConfigKind, EditorDiagnostic } from '../../generated/core';
import { offsetFromByte } from '../../utils/textAnchor';

/** Position of a diagnostic. JSON columns count UTF-8 bytes, all others count characters. */
export function diagnosticPosition(
  doc: Text,
  { line, column }: Pick<EditorDiagnostic, 'line' | 'column'>,
  kind: EditorConfigKind | null,
): number {
  const { from, text } = doc.line(Math.max(1, Math.min(line, doc.lines)));
  const before = Math.max(0, column - 1);
  if (kind !== 'json') {
    return from + Array.from(text.slice(0, before * 2)).slice(0, before).join('').length;
  }
  // A column inside a character stands for that character.
  for (let byte = before; byte >= 0 && byte > before - 4; byte -= 1) {
    const offset = offsetFromByte(text, 'utf8', byte);
    if (offset !== null) return from + offset;
  }
  return from + text.length;
}

export interface DiagnosticMark {
  at: number;
  severity: EditorDiagnostic['severity'];
  title: string;
}

export const setDiagnosticMarks = StateEffect.define<readonly DiagnosticMark[]>();

function markRange(doc: Text, { at, severity, title }: DiagnosticMark): Range<Decoration> {
  const line = doc.lineAt(Math.min(at, doc.length));
  const attributes = { title };
  if (line.length === 0) {
    return Decoration.line({ class: `ov-cm-diag-line-${severity}`, attributes }).range(line.from);
  }
  // What is missing at the end of a line is marked on its last character.
  const start = Math.min(at - line.from, findClusterBreak(line.text, line.length, false));
  const word = /^[\p{L}\p{N}_]+/u.exec(line.text.slice(start));
  const end = word ? start + word[0].length : findClusterBreak(line.text, start);
  return Decoration.mark({ class: `ov-cm-diag-${severity}`, attributes })
    .range(line.from + start, line.from + end);
}

const field = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, tr) {
    let next = tr.docChanged ? value.map(tr.changes) : value;
    for (const effect of tr.effects) {
      if (effect.is(setDiagnosticMarks)) {
        next = Decoration.set(effect.value.map((mark) => markRange(tr.newDoc, mark)), true);
      }
    }
    return next;
  },
  provide: (f) => EditorView.decorations.from(f),
});

const underline = (color: string) => ({
  textDecoration: `underline wavy ${color}`,
  textDecorationSkipInk: 'none',
  textUnderlineOffset: '3px',
});

export const diagnosticMarks = [
  field,
  EditorView.theme({
    '.ov-cm-diag-error': underline('var(--ov-danger)'),
    '.ov-cm-diag-warning': underline('var(--ov-log-warn)'),
    '.ov-cm-diag-line-error': { boxShadow: 'inset 3px 0 var(--ov-danger)' },
    '.ov-cm-diag-line-warning': { boxShadow: 'inset 3px 0 var(--ov-log-warn)' },
  }),
];
