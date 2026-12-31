/** The formats of `noteDoc.ts` as the editor needs them. Both describe the same document (ADR-028). */

import { Schema, type Attrs, type DOMOutputSpec, type Node as PMNode } from 'prosemirror-model';
import { HEX_COLOR_RE, normalizeTextColorValue, TEXT_ALIGN_KINDS, type TextAlignKind } from '../blockSchemas';
import { isSafeHttpUrl, type DocMark, type DocNode, type NoteDoc } from '../noteDoc';
import { DEFAULT_TEXT_STYLE, type TextBlockStyle } from '../textPayload';

function alignAttrs(node: PMNode): Record<string, string> {
  const align = node.attrs.align as string | null;
  return align ? { 'data-ov-align': align, style: `text-align: ${align}` } : {};
}

function readAlign(el: HTMLElement): { align: string | null } {
  const align = el.getAttribute('data-ov-align') ?? '';
  return { align: TEXT_ALIGN_KINDS.includes(align as TextAlignKind) ? align : null };
}

const align = { align: { default: null } };

export const noteSchema = new Schema({
  nodes: {
    // The look of the whole block is part of the document while editing, so one undo covers both.
    doc: {
      content: '(paragraph | heading | quote | todo | codeBlock | bulletList | orderedList | divider | image)+',
      attrs: Object.fromEntries(Object.entries(DEFAULT_TEXT_STYLE).map(([key, value]) => [key, { default: value }])),
    },
    paragraph: {
      content: 'inline*',
      attrs: align,
      parseDOM: [{ tag: 'p', getAttrs: readAlign }, { tag: 'div', getAttrs: readAlign, priority: 10 }],
      toDOM: (node) => ['p', alignAttrs(node), 0],
    },
    heading: {
      content: 'inline*',
      attrs: { ...align, level: { default: 1 } },
      defining: true,
      parseDOM: [1, 2, 3, 4, 5, 6].map((n) => ({
        tag: `h${n}`, getAttrs: (el: HTMLElement) => ({ ...readAlign(el), level: Math.min(3, n) }),
      })),
      toDOM: (node) => [`h${node.attrs.level as number}`, alignAttrs(node), 0],
    },
    quote: {
      content: 'inline*',
      attrs: align,
      defining: true,
      parseDOM: [{ tag: 'blockquote', getAttrs: readAlign }],
      toDOM: (node) => ['blockquote', alignAttrs(node), 0],
    },
    todo: {
      content: 'inline*',
      attrs: { ...align, checked: { default: false } },
      defining: true,
      parseDOM: [{
        tag: 'div[data-ov-todo]',
        contentElement: '.ov-todo-text',
        getAttrs: (el: HTMLElement) => ({ ...readAlign(el), checked: el.getAttribute('data-checked') === 'true' }),
      }],
      toDOM: (node): DOMOutputSpec => {
        const checked = node.attrs.checked as boolean;
        return [
          'div',
          { ...alignAttrs(node), 'data-ov-todo': 'true', 'data-checked': String(checked) },
          ['input', { type: 'checkbox', contenteditable: 'false', ...(checked ? { checked: 'checked' } : {}) }],
          ['span', { class: 'ov-todo-text' }, 0],
        ];
      },
    },
    codeBlock: {
      content: 'text*',
      marks: '',
      code: true,
      defining: true,
      attrs: { language: { default: '' } },
      parseDOM: [{
        tag: 'pre',
        preserveWhitespace: 'full',
        getAttrs: (el: HTMLElement) => ({ language: el.getAttribute('data-lang') ?? '' }),
      }],
      toDOM: (node) => ['pre', node.attrs.language ? { 'data-lang': node.attrs.language as string } : {}, ['code', 0]],
    },
    bulletList: { content: 'listItem+', parseDOM: [{ tag: 'ul' }], toDOM: () => ['ul', 0] },
    orderedList: {
      content: 'listItem+',
      attrs: { start: { default: 1 } },
      parseDOM: [{
        tag: 'ol',
        getAttrs: (el: HTMLElement) => ({ start: Math.max(1, Number.parseInt(el.getAttribute('start') ?? '1', 10) || 1) }),
      }],
      toDOM: (node) => ['ol', (node.attrs.start as number) > 1 ? { start: node.attrs.start as number } : {}, 0],
    },
    listItem: {
      content: 'paragraph (bulletList | orderedList)*',
      defining: true,
      parseDOM: [{ tag: 'li' }],
      toDOM: () => ['li', 0],
    },
    divider: { parseDOM: [{ tag: 'hr' }], toDOM: () => ['hr'] },
    image: {
      attrs: { ...align, attachmentId: {}, alt: { default: '' } },
      draggable: true,
      parseDOM: [{
        tag: 'figure[data-att-id]',
        getAttrs: (el: HTMLElement) => ({
          ...readAlign(el), attachmentId: el.getAttribute('data-att-id'), alt: el.getAttribute('data-alt') ?? '',
        }),
      }],
      toDOM: (node) => ['figure', {
        ...alignAttrs(node), 'data-ov-img': 'true',
        'data-att-id': node.attrs.attachmentId as string, 'data-alt': node.attrs.alt as string,
      }],
    },
    text: { group: 'inline' },
    hardBreak: {
      group: 'inline', inline: true, selectable: false, linebreakReplacement: true,
      parseDOM: [{ tag: 'br' }],
      toDOM: () => ['br'],
    },
  },
  marks: {
    link: {
      attrs: { href: {} },
      inclusive: false,
      parseDOM: [{
        tag: 'a[href]',
        getAttrs: (el: HTMLElement) => {
          const href = el.getAttribute('href') ?? '';
          return isSafeHttpUrl(href) ? { href } : false;
        },
      }],
      toDOM: (mark) => ['a', { href: mark.attrs.href as string, 'data-ov-link': 'true', rel: 'noopener noreferrer' }, 0],
    },
    color: {
      attrs: { value: {} },
      parseDOM: [{
        tag: 'span[data-ov-color]',
        getAttrs: (el: HTMLElement) => {
          const value = normalizeTextColorValue(el.getAttribute('data-ov-color') ?? '');
          return value && value !== 'default' ? { value } : false;
        },
      }],
      toDOM: (mark) => {
        const value = mark.attrs.value as string;
        return ['span', { 'data-ov-color': value, ...(HEX_COLOR_RE.test(value) ? { style: `color: ${value}` } : {}) }, 0];
      },
    },
    highlight: { parseDOM: [{ tag: 'mark' }], toDOM: () => ['mark', 0] },
    bold: {
      parseDOM: [{ tag: 'strong' }, { tag: 'b' }],
      toDOM: () => ['strong', 0],
    },
    italic: { parseDOM: [{ tag: 'em' }, { tag: 'i' }], toDOM: () => ['em', 0] },
    underline: { parseDOM: [{ tag: 'u' }], toDOM: () => ['u', 0] },
    strike: { parseDOM: [{ tag: 's' }, { tag: 'del' }, { tag: 'strike' }], toDOM: () => ['s', 0] },
    code: { code: true, parseDOM: [{ tag: 'code' }], toDOM: () => ['code', 0] },
  },
});

/** Only what differs from the default is stored. */
function storedAttrs(attrs: Attrs, defaults: Attrs | null): Record<string, unknown> | undefined {
  const kept = Object.entries(attrs).filter(([key, value]) => value !== (defaults?.[key] ?? null) && value !== null);
  return kept.length > 0 ? Object.fromEntries(kept) : undefined;
}

const DEFAULT_ATTRS: Record<string, Attrs> = {
  heading: {}, todo: { checked: false }, codeBlock: { language: '' }, orderedList: { start: 1 }, image: { alt: '' },
};

function toStored(node: PMNode): DocNode {
  const attrs = storedAttrs(node.attrs, DEFAULT_ATTRS[node.type.name] ?? null);
  const marks = node.marks.map((mark): DocMark => {
    const own = storedAttrs(mark.attrs, null);
    return own ? { type: mark.type.name, attrs: own } : { type: mark.type.name };
  });
  const content: DocNode[] = [];
  node.forEach((child) => content.push(toStored(child)));
  return {
    type: node.type.name,
    ...(attrs ? { attrs } : {}),
    ...(content.length > 0 ? { content } : {}),
    ...(node.isText ? { text: node.text } : {}),
    ...(marks.length > 0 ? { marks } : {}),
  };
}

// Editor nodes never change, so every key press converts only the line it touched.
const stored = new WeakMap<PMNode, { node: DocNode; json: string }>();

export function storedDoc(doc: PMNode): { doc: NoteDoc; json: string } {
  const content: DocNode[] = [];
  const parts: string[] = [];
  doc.forEach((child) => {
    let entry = stored.get(child);
    if (!entry) {
      const node = toStored(child);
      entry = { node, json: JSON.stringify(node) };
      stored.set(child, entry);
    }
    content.push(entry.node);
    parts.push(entry.json);
  });
  // A note without any text is stored without the paragraph the editor needs for the caret.
  if (parts.length === 1 && parts[0] === '{"type":"paragraph"}') return { doc: { type: 'doc', content: [] }, json: '{"type":"doc","content":[]}' };
  return { doc: { type: 'doc', content }, json: `{"type":"doc","content":[${parts.join(',')}]}` };
}

export function editorDoc({ content }: NoteDoc, style: TextBlockStyle): PMNode {
  const { bg, fontFamily, fontSize, textAlign, verticalAlign } = style;
  return noteSchema.nodeFromJSON({
    type: 'doc',
    attrs: { bg, fontFamily, fontSize, textAlign, verticalAlign },
    content: content.length > 0 ? content : [{ type: 'paragraph' }],
  });
}
