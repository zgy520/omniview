import type { MutableRefObject, ReactNode } from 'react';
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { buildNotesAssetUrl } from '../../../services/assets';
import { systemClient } from '../../../services/systemClient';
import { DISMISS_PRIORITY, registerDismissible } from '../../../utils/shortcut';
import { IconCheckSquare, IconImage, IconLink } from '../../Icons';
import {
  HEX_COLOR_RE,
  MAX_CANVAS_PAYLOAD_BYTES,
  fitsCanvasPayload,
  isHexColor,
  isSafeExternalHttpUrl,
  normalizeTextColorValue,
  parseTextPayload,
  TEXT_COLOR_KEYS,
  TEXT_FONT_STACKS,
  type TextAlignKind,
  type TextBlockPayload,
  type TextCardBg,
  type TextCardBgPreset,
  type TextFontFamily,
  type TextVerticalAlignKind,
} from '../blockSchemas';
import { CANVAS_CLIP_MIME, copiedTable, pastedImages } from '../canvasClipboard';
import { CodeText } from './CodeText';
import { resolveTextColorCss } from '../ColorSpectrumPicker';
import { type InlineToken, parseInlineMarkdown } from '../inlineMarkdown';
import {
  createInlineImageFigure,
  createListItem,
  createMarkdownReader,
  createTodoRow,
  gatherLooseText,
  listText,
  type MarkdownList,
  type MarkdownReaderFn,
  markdownToSafeDom,
  normalizeMultilineAlignBlocks,
  parseAlignedLine,
  parseListRun,
  plainBlockText,
} from '../wysiwygMarkdown';
import { clipboardHtmlToMarkdown } from './htmlToRichMarkdown';
import { changeListLevel, enterListItem, listItemAt, mergeAdjacentLists, replaceListItem } from './richTextList';
import { insertPlainTextAtCaret, insertRichMarkdownAtCaret } from './richTextPaste';

export interface RichTextEditorHandle {
  toggleHeading: () => void;
  setHeadingLevel: (level: 0 | 1 | 2) => void;
  toggleBold: () => void;
  toggleItalic: () => void;
  toggleUnderline: () => void;
  toggleStrike: () => void;
  toggleHighlight: () => void;
  toggleTodo: () => void;
  toggleQuote: () => void;
  toggleBullet: () => void;
  toggleOrderedList: () => void;
  toggleCode: () => void;
  toggleCodeBlock: () => void;
  insertDivider: () => void;
  setBg: (bg: TextCardBg) => void;
  previewBg: (bg: TextCardBg | null) => void;
  setTextColor: (color: string, commit?: boolean) => void;
  setFontFamily: (family: TextFontFamily) => void;
  setFontSize: (size: number) => void;
  setTextAlign: (align: TextAlignKind) => void;
  setVerticalAlign: (vAlign: TextVerticalAlignKind) => void;
  undo: () => boolean;
  redo: () => boolean;
  exportToFile: () => void;
}

export interface ActiveTextFormats {
  h1?: boolean;
  h2?: boolean;
  h3?: boolean;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strike?: boolean;
  highlight?: boolean;
  todo?: boolean;
  ul?: boolean;
  ol?: boolean;
  code?: boolean;
  codeBlock?: boolean;
  quote?: boolean;
  textColor?: string;
  textAlign?: TextAlignKind;
}

export interface RichTextBlockProps {
  pageId: string;
  payloadJson: string;
  editing: boolean;
  isEphemeralEmpty?: boolean;
  suppressPlaceholder?: boolean;
  initialClickPoint?: { x: number; y: number } | null;
  onActiveFormatsChange?: (formats: ActiveTextFormats) => void;
  editorHandleRef?: MutableRefObject<RichTextEditorHandle | null>;
  onCanvasUndo?: () => void;
  onCanvasRedo?: () => void;
  onLocalHistoryChange?: (state: { canUndo: boolean; canRedo: boolean }) => void;
  onChangePayload: (nextJson: string) => void;
  onExitEdit: () => void;
  onExportToFile?: (text: string) => void;
  onAutoHeight?: (neededHeight: number) => void;
  onRevealCaret?: (caret: { left: number; top: number; right: number; bottom: number }) => void;
  onTextTooLarge?: () => void;
  onPasteInlineImage?: (
    bytes: Uint8Array,
    mime: string,
    title: string,
  ) => Promise<{ attachmentId: string } | null>;
  onInlineImageAfterEdit?: (attachmentId: string) => void;
  onTrackImport?: (work: Promise<void>) => void;
  onOpenLightbox?: (url: string, caption: string) => void;
  onRequestInsertMedia?: () => void;
  onRequestInsertLink?: () => void;
}

const BG_CLASSES: Record<TextCardBgPreset, string> = {
  default: 'bg-transparent',
  yellow: 'bg-[var(--ov-hl-0-bg)]/40',
  blue: 'bg-[var(--ov-hl-1-bg)]/40',
  green: 'bg-[var(--ov-hl-3-bg)]/40',
  rose: 'bg-[var(--ov-hl-2-bg)]/40',
};

const VALID_TEXT_COLORS = new Set<string>(['red', 'orange', 'amber', 'green', 'blue', 'purple', 'gray']);

function renderInline(text: string, keyPrefix: string): ReactNode[] {
  return renderTokens(parseInlineMarkdown(text), keyPrefix);
}

function renderTokens(tokens: readonly InlineToken[], keyPrefix: string): ReactNode[] {
  return tokens.map((token, idx) => {
    const key = `${keyPrefix}-${idx}`;
    if (token.kind === 'text') return <span key={key}>{token.text}</span>;
    if (token.kind === 'br') return <br key={key} />;
    if (token.kind === 'code') {
      return (
        <code key={key} className="ov-inline-code">
          {token.text}
        </code>
      );
    }
    const children = renderTokens(token.children, key);
    switch (token.kind) {
      case 'color':
        return (
          <span
            key={key}
            data-ov-color={token.color}
            style={HEX_COLOR_RE.test(token.color) ? { color: token.color } : undefined}
          >
            {children}
          </span>
        );
      case 'link':
        return (
          <a
            key={key}
            href={token.href}
            rel="noopener noreferrer"
            onMouseDown={(ev) => ev.stopPropagation()}
            onClick={(ev) => {
              ev.preventDefault();
              ev.stopPropagation();
              void systemClient.openExternalUrl(token.href);
            }}
            className="text-[var(--ov-log-info)] underline decoration-[var(--ov-log-info)]/50 underline-offset-2 hover:decoration-[var(--ov-log-info)]"
          >
            {children}
          </a>
        );
      case 'strong':
        return <strong key={key}>{children}</strong>;
      case 'em':
        return <em key={key}>{children}</em>;
      case 'underline':
        return <u key={key}>{children}</u>;
      case 'strike':
        return (
          <del key={key} className="text-[var(--ov-muted)]">
            {children}
          </del>
        );
      case 'mark':
        return (
          <mark
            key={key}
            className="rounded-sm bg-[var(--ov-hl-0-bg)] px-0.5 text-[var(--ov-hl-0-fg)]"
          >
            {children}
          </mark>
        );
    }
  });
}

function renderList(list: MarkdownList, key: string): ReactNode {
  const Tag = list.tag;
  return (
    <Tag key={key} start={list.start > 1 ? list.start : undefined}>
      {list.items.map(({ text, align, children }, i) => (
        <li key={i} data-ov-align={align ?? undefined} style={align ? { textAlign: align } : undefined}>
          <div className="ov-list-text">
            <span className="wrap-anywhere whitespace-pre-wrap">{text ? renderInline(text, `${key}-${i}`) : <br />}</span>
          </div>
          {children.map((child, j) => renderList(child, `${key}-${i}-${j}`))}
        </li>
      ))}
    </Tag>
  );
}

/**
 * Follows a text selection made with the mouse until it ends. Over any element outside the editor
 * the browser takes the pointer's place in that element for one in the note, and the selection
 * jumps to a far line. There it is extended to the nearest visible text instead.
 */
function selectPastOverlays(editor: HTMLElement): void {
  const root = editor.closest<HTMLElement>('.ov-canvas-stage-root');
  if (!root) return;
  root.dataset.selectingText = 'true';
  let frame = 0;
  const inEditor = (ev: Event) => ev.target instanceof Node && editor.contains(ev.target);
  const extendTo = (x: number, y: number) => {
    const text = editor.getBoundingClientRect();
    const view = (root.querySelector('[data-testid="notes-canvas-stage"]') ?? root).getBoundingClientRect();
    const clamp = (value: number, from: number, to: number) => Math.max(from, Math.min(to, value));
    const range = document.caretRangeFromPoint(
      clamp(x, Math.max(text.left, view.left) + 2, Math.min(text.right, view.right) - 2),
      clamp(y, Math.max(text.top, view.top) + 2, Math.min(text.bottom, view.bottom) - 2),
    );
    const selection = window.getSelection();
    if (range && editor.contains(range.startContainer) && selection && editor.contains(selection.anchorNode)) {
      selection.extend(range.startContainer, range.startOffset);
    }
  };
  const follow = (ev: MouseEvent) => {
    cancelAnimationFrame(frame);
    if (inEditor(ev) || !document.caretRangeFromPoint) return;
    // The browser moves the selection after this event; put it right before the next paint.
    frame = requestAnimationFrame(() => extendTo(ev.clientX, ev.clientY));
  };
  // Pressing on text that is already selected drags it, and then no mouseup follows.
  const ends = ['mouseup', 'dragstart', 'blur'];
  const done = (ev: Event) => {
    if (ev.type === 'mouseup' && frame) {
      cancelAnimationFrame(frame);
      const { clientX, clientY } = ev as MouseEvent;
      if (!inEditor(ev)) extendTo(clientX, clientY);
    }
    delete root.dataset.selectingText;
    window.removeEventListener('mousemove', follow, true);
    for (const type of ends) window.removeEventListener(type, done, true);
  };
  window.addEventListener('mousemove', follow, true);
  for (const type of ends) window.addEventListener(type, done, true);
}

function serializeTextPayload(p: TextBlockPayload, basePayloadJson?: string): string {
  let extras: Record<string, unknown> = {};
  if (basePayloadJson) {
    try {
      const parsed = JSON.parse(basePayloadJson) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        extras = { ...(parsed as Record<string, unknown>) };
      }
    } catch {
      // ignore malformed base JSON
    }
  }
  return JSON.stringify({
    ...extras,
    text: p.text,
    bg: p.bg ?? 'default',
    fontFamily: p.fontFamily ?? 'sans',
    fontSize: p.fontSize ?? 14,
    textAlign: p.textAlign ?? 'left',
    verticalAlign: p.verticalAlign ?? 'top',
  });
}

function toggleChecklistLine(source: string, lineIndex: number): string {
  const lines = normalizeMultilineAlignBlocks(source).split('\n');
  const target = lines[lineIndex];
  if (typeof target !== 'string') return source;
  const openRe = /^((?:<div data-ov-align="(?:left|center|right|justify)">)?\s*[-*]\s+)\[ \]/;
  const doneRe = /^((?:<div data-ov-align="(?:left|center|right|justify)">)?\s*[-*]\s+)\[[xX]\]/;
  if (openRe.test(target)) {
    lines[lineIndex] = target.replace(openRe, '$1[x]');
  } else if (doneRe.test(target)) {
    lines[lineIndex] = target.replace(doneRe, '$1[ ]');
  }
  return lines.join('\n');
}

function getCaretCharOffset(root: HTMLElement): number | null {
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0 || !root.contains(sel.anchorNode)) return null;
  try {
    const pre = document.createRange();
    pre.setStart(root, 0);
    pre.setEnd(sel.anchorNode!, sel.anchorOffset);
    return pre.toString().length;
  } catch {
    return null;
  }
}

function restoreCaretCharOffset(root: HTMLElement, targetOffset: number): boolean {
  const sel = window.getSelection();
  if (!sel) return false;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let remaining = Math.max(0, targetOffset);
  let lastText: Text | null = null;
  let node = walker.nextNode();
  while (node) {
    const txt = node as Text;
    lastText = txt;
    const len = txt.data.length;
    if (remaining <= len) {
      const range = document.createRange();
      range.setStart(txt, remaining);
      range.collapse(true);
      sel.removeAllRanges();
      sel.addRange(range);
      return true;
    }
    remaining -= len;
    node = walker.nextNode();
  }
  if (lastText) {
    const range = document.createRange();
    range.setStart(lastText, lastText.data.length);
    range.collapse(true);
    sel.removeAllRanges();
    sel.addRange(range);
    return true;
  }
  return false;
}

function findDirectBlock(root: HTMLElement, node: Node | null): HTMLElement | null {
  let cur: Node | null = node;
  while (cur && cur !== root) {
    if (cur.parentNode === root && cur.nodeType === 1) {
      return cur as HTMLElement;
    }
    cur = cur.parentNode;
  }
  return null;
}

function placeCaretAtStart(el: Node): void {
  const sel = window.getSelection();
  if (!sel) return;
  const range = document.createRange();
  range.selectNodeContents(el);
  range.collapse(true);
  sel.removeAllRanges();
  sel.addRange(range);
}

function placeCaretAtEnd(el: Node): void {
  const sel = window.getSelection();
  if (!sel) return;
  const range = document.createRange();
  // A caret after the last paragraph includes a virtual paragraph break in Chromium's
  // IME offsets. Commit can then leave the beginning of the composition in the note.
  const last = el.lastChild;
  const tail = el instanceof HTMLElement && el.contentEditable === 'true' &&
    last instanceof HTMLElement && last.matches('p,h1,h2,h3,blockquote,pre') ? last : el;
  range.selectNodeContents(tail.lastChild?.nodeType === Node.TEXT_NODE ? tail.lastChild : tail);
  range.collapse(false);
  sel.removeAllRanges();
  sel.addRange(range);
}

function placeCaretAfterNode(node: Node): void {
  const sel = window.getSelection();
  if (!sel || !node.parentNode) return;
  const range = document.createRange();
  range.setStartAfter(node);
  range.collapse(true);
  sel.removeAllRanges();
  sel.addRange(range);
}

function insertTabAtCaret(root: HTMLElement): void {
  let sel = window.getSelection();
  if (!sel || sel.rangeCount === 0 || !root.contains(sel.anchorNode)) {
    placeCaretAtEnd(root);
    sel = window.getSelection();
  }
  if (!sel || sel.rangeCount === 0) return;

  const range = sel.getRangeAt(0);
  if (!range.collapsed) {
    range.deleteContents();
  }

  const nextRange = document.createRange();
  if (range.startContainer.nodeType === 3) {
    const textNode = range.startContainer as Text;
    const offset = range.startOffset;
    textNode.insertData(offset, '\t');
    nextRange.setStart(textNode, offset + 1);
  } else {
    const tn = document.createTextNode('\t');
    range.insertNode(tn);
    nextRange.setStart(tn, 1);
  }
  nextRange.collapse(true);
  sel.removeAllRanges();
  sel.addRange(nextRange);
}

function outdentActiveLine(root: HTMLElement): boolean {
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0 || !root.contains(sel.anchorNode)) return false;

  const block = findDirectBlock(root, sel.anchorNode);
  let firstText: Text | null = null;
  if (block) {
    const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
    firstText = walker.nextNode() as Text | null;
  } else if (sel.anchorNode?.nodeType === 3) {
    firstText = sel.anchorNode as Text;
  }
  if (!firstText) return false;

  const removeLen = firstText.data.startsWith('\t')
    ? 1
    : (/^[ \u00a0]{1,4}/.exec(firstText.data)?.[0].length ?? 0);
  if (removeLen <= 0) return false;

  const caretInFirst = sel.anchorNode === firstText;
  const prevOffset = sel.anchorOffset;
  firstText.deleteData(0, removeLen);
  if (caretInFirst) {
    const nextRange = document.createRange();
    nextRange.setStart(firstText, Math.max(0, prevOffset - removeLen));
    nextRange.collapse(true);
    sel.removeAllRanges();
    sel.addRange(nextRange);
  }
  return true;
}

function findDirectChild(root: HTMLElement, node: Node | null): ChildNode | null {
  let cur: Node | null = node;
  while (cur && cur !== root) {
    if (cur.parentNode === root) {
      return cur as ChildNode;
    }
    cur = cur.parentNode;
  }
  return null;
}

function placeCaretAtPoint(root: HTMLElement, x: number, y: number): boolean {
  const sel = window.getSelection();
  if (!sel) return false;
  const docAny = document as Document & {
    caretRangeFromPoint?: (px: number, py: number) => Range | null;
    caretPositionFromPoint?: (
      px: number,
      py: number,
    ) => { offsetNode: Node; offset: number } | null;
  };
  let range: Range | null = null;
  if (typeof docAny.caretRangeFromPoint === 'function') {
    range = docAny.caretRangeFromPoint(x, y);
  } else if (typeof docAny.caretPositionFromPoint === 'function') {
    const pos = docAny.caretPositionFromPoint(x, y);
    if (pos) {
      range = document.createRange();
      range.setStart(pos.offsetNode, pos.offset);
      range.collapse(true);
    }
  }
  if (!range || !root.contains(range.startContainer)) return false;
  range.collapse(true);
  sel.removeAllRanges();
  sel.addRange(range);
  return true;
}

/** Keys that move the caret or change text without an input event of their own. */
const CARET_KEYS = new Set([
  'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown', 'Enter', 'Tab', 'Backspace', 'Delete',
]);

/** Where the moving end of the selection is on screen. */
function caretRect(root: HTMLElement): DOMRect | null {
  const sel = window.getSelection();
  const node = sel?.focusNode;
  if (!sel || !node || !root.contains(node)) return null;
  const range = document.createRange();
  range.setStart(node, sel.focusOffset);
  range.collapse(true);
  const box = range.getClientRects?.()[0];
  if (box) return box;
  // An empty line has no text to measure. Its `<br>` or the line itself does as well.
  const near = node.nodeType === 1
    ? node.childNodes[Math.min(sel.focusOffset, node.childNodes.length - 1)] ?? node
    : node.parentElement;
  return near instanceof Element && near !== root ? near.getBoundingClientRect() : null;
}

function isCaretAtStartOfElement(target: HTMLElement, sel: Selection): boolean {
  if (!sel.anchorNode || !target.contains(sel.anchorNode)) return false;
  const r = document.createRange();
  r.setStart(target, 0);
  r.setEnd(sel.anchorNode, sel.anchorOffset);
  return r.toString().length === 0;
}

function queryActiveFormats(root: HTMLElement): ActiveTextFormats {
  const out: ActiveTextFormats = {};
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0 || !sel.anchorNode || !root.contains(sel.anchorNode)) {
    return out;
  }
  let cur: Node | null = sel.anchorNode;
  while (cur && cur !== root) {
    if (cur.nodeType === 1) {
      const el = cur as HTMLElement;
      const tag = el.tagName.toLowerCase();
      if (tag === 'h1') out.h1 = true;
      else if (tag === 'h2') out.h2 = true;
      else if (tag === 'h3') out.h3 = true;
      else if (tag === 'strong' || tag === 'b') out.bold = true;
      else if (tag === 'em' || tag === 'i') out.italic = true;
      else if (tag === 'u') out.underline = true;
      else if (tag === 's' || tag === 'del' || tag === 'strike') out.strike = true;
      else if (tag === 'mark') out.highlight = true;
      else if (tag === 'pre') out.codeBlock = true;
      else if (tag === 'code') {
        if (el.parentElement?.tagName.toLowerCase() === 'pre') out.codeBlock = true;
        else out.code = true;
      }
      else if (tag === 'blockquote') out.quote = true;
      // Parent items may have different line alignment and list types.
      else if (tag === 'ol' || tag === 'ul') {
        out[tag] = true;
        break;
      }
      if (el.getAttribute('data-ov-todo') === 'true') out.todo = true;
      const ovAlign = el.getAttribute('data-ov-align');
      if (
        (ovAlign === 'left' || ovAlign === 'center' || ovAlign === 'right' || ovAlign === 'justify') &&
        !out.textAlign
      ) {
        out.textAlign = ovAlign;
      }
      const ovColor = el.getAttribute('data-ov-color');
      if (ovColor && (VALID_TEXT_COLORS.has(ovColor) || HEX_COLOR_RE.test(ovColor)) && !out.textColor) {
        out.textColor = HEX_COLOR_RE.test(ovColor) ? ovColor.toLowerCase() : ovColor;
      }
      const fw = el.style?.fontWeight ?? '';
      if (fw === 'bold' || fw === '700' || fw === '600') out.bold = true;
      if (el.style?.fontStyle === 'italic') out.italic = true;
      const td = `${el.style?.textDecoration ?? ''} ${el.style?.textDecorationLine ?? ''}`;
      if (td.includes('underline')) out.underline = true;
      if (td.includes('line-through')) out.strike = true;
    }
    cur = cur.parentNode;
  }
  return out;
}

function resolveBlockAtSelection(
  root: HTMLElement,
  node: Node | null,
  offset: number,
): HTMLElement | null {
  const direct = findDirectBlock(root, node);
  if (direct) return direct;
  if (node === root && root.childNodes.length > 0) {
    const idx = Math.max(0, Math.min(offset > 0 ? offset - 1 : 0, root.childNodes.length - 1));
    const candidate = root.childNodes[idx];
    if (candidate && candidate.nodeType === 1) {
      return candidate as HTMLElement;
    }
  }
  return null;
}

function copyAlignAttr(align: string | null | undefined, dest: HTMLElement): void {
  if (align === 'left' || align === 'center' || align === 'right' || align === 'justify') {
    dest.setAttribute('data-ov-align', align);
    dest.style.textAlign = align;
  }
}

function applyElementAlign(
  target: HTMLElement,
  align: TextAlignKind,
  containerDefaultAlign: TextAlignKind,
): void {
  if (align === 'left' && containerDefaultAlign === 'left') {
    target.removeAttribute('data-ov-align');
    target.style.removeProperty('text-align');
  } else {
    target.setAttribute('data-ov-align', align);
    target.style.textAlign = align;
  }
}

function collectAlignTargetsInRange(root: HTMLElement, range: Range): HTMLElement[] {
  const candidates = root.querySelectorAll(
    'p, div:not([data-ov-todo]), h1, h2, h3, blockquote, li, [data-ov-todo="true"], figure[data-ov-img="true"]',
  );
  const targets: HTMLElement[] = [];
  for (let i = 0; i < candidates.length; i += 1) {
    const cand = candidates[i] as HTMLElement;
    if (cand.tagName === 'LI' && listText(cand) !== cand) continue;
    if (
      cand.tagName === 'DIV' &&
      cand.querySelector('p, div, h1, h2, h3, blockquote, ul, ol, pre, figure')
    ) {
      continue;
    }
    if (!range.intersectsNode(cand)) continue;
    // Skip Chromium's triple-click / full-line drag ghost tail at (nextBlock, 0).
    if (
      range.endOffset === 0 &&
      (range.endContainer === cand ||
        (cand.contains(range.endContainer) &&
          (() => {
            const r = document.createRange();
            r.setStart(cand, 0);
            r.setEnd(range.endContainer, 0);
            return r.toString().length === 0;
          })()))
    ) {
      continue;
    }
    targets.push(cand.classList.contains('ov-list-text') ? cand.parentElement! : cand);
  }
  return targets;
}

function getInlineTargetForBlock(block: HTMLElement): HTMLElement | null {
  if (block.matches('ol,ul')) {
    const item = listItemAt(block, window.getSelection()?.anchorNode ?? null);
    return item ? listText(item) : null;
  }
  if (block.tagName === 'HR' || block.tagName === 'FIGURE' || block.tagName === 'PRE') {
    return null;
  }
  if (block.getAttribute('data-ov-todo') === 'true') {
    return block.querySelector('.ov-todo-text') as HTMLElement | null;
  }
  return block;
}

function collectTextTargetsInRange(root: HTMLElement, range: Range): HTMLElement[] {
  const candidates = root.querySelectorAll(
    'p, div:not([data-ov-todo]), h1, h2, h3, blockquote, li, [data-ov-todo="true"] > .ov-todo-text',
  );
  const targets: HTMLElement[] = [];
  for (let i = 0; i < candidates.length; i += 1) {
    const cand = candidates[i] as HTMLElement;
    if (cand.tagName === 'LI' && listText(cand) !== cand) continue;
    // Skip container divs that merely wrap child block elements.
    if (
      cand.tagName === 'DIV' &&
      cand.querySelector('p, div, h1, h2, h3, blockquote, ul, ol, pre')
    ) {
      continue;
    }
    if (!range.intersectsNode(cand)) continue;
    // Chromium triple-click & full-line drag place range.end at (nextBlock, 0) — skip that empty tail block.
    if (
      range.endOffset === 0 &&
      (range.endContainer === cand ||
        (cand.contains(range.endContainer) &&
          (() => {
            const r = document.createRange();
            r.setStart(cand, 0);
            r.setEnd(range.endContainer, 0);
            return r.toString().length === 0;
          })()))
    ) {
      continue;
    }
    if ((cand.textContent ?? '').length === 0) continue;
    targets.push(cand);
  }
  return targets;
}

/**
 * Turns the given lines into code. List items leave their list, whose other items stay. Whatever
 * lies between and is not a line of text, such as a picture, stays and separates two code blocks.
 * Returns the last `<code>`.
 */
function blocksToCode(targets: HTMLElement[]): HTMLElement {
  // A pasted quote or bare list item can hold paragraphs of its own: take those once, with it.
  let outer: HTMLElement | null = null;
  const lines = targets.filter((target) => {
    if (outer?.contains(target) && (outer.nodeName !== 'LI' || target.closest('li') === outer)) return false;
    outer = target;
    return true;
  });
  const blocks = lines.map((target) => {
    const row = target.closest<HTMLElement>('[data-ov-todo="true"]');
    const item = target.closest('li');
    if (!row && !item) return target;
    const line = document.createElement('p');
    line.append(...Array.from(target.childNodes).filter((node) => !node.nodeName.match(/^[OU]L$/)));
    if (row) row.replaceWith(line);
    else replaceListItem(item!, [line]);
    return line;
  });
  const isBlank = (node: ChildNode) =>
    node.nodeName === 'P' && !(node.textContent ?? '').trim() && !(node as HTMLElement).querySelector('img');

  let code!: HTMLElement;
  for (let i = 0; i < blocks.length;) {
    const run: ChildNode[] = [blocks[i]!];
    let length = 1;
    i += 1;
    for (let next = run[0]!.nextSibling; next && i < blocks.length; next = next.nextSibling) {
      if (next !== blocks[i] && !isBlank(next)) break;
      run.push(next);
      if (next !== blocks[i]) continue;
      i += 1;
      length = run.length;
    }
    // Blank lines that lead to nothing selected are not part of the code.
    run.length = length;
    const pre = document.createElement('pre');
    code = document.createElement('code');
    const text = run.map((node) => plainBlockText(node as HTMLElement)).join('\n');
    code.appendChild(text ? document.createTextNode(text) : document.createElement('br'));
    pre.appendChild(code);
    run[0]!.before(pre);
    for (const node of run) node.remove();
  }
  return code;
}

function colorBlockInlineContents(
  target: HTMLElement,
  color: string,
  applySpanStyle: (span: HTMLElement) => void,
): HTMLElement | null {
  unwrapColorSpans(target);
  if (color === 'default') {
    target.normalize();
    return null;
  }
  const nodes = Array.from(target.childNodes);
  // Keep Chromium's trailing sentinel `<br>` OUTSIDE the inline `<span>` so it never emits `\n`.
  let trailingBr: ChildNode | null = null;
  if (
    nodes.length > 0 &&
    nodes[nodes.length - 1]!.nodeType === 1 &&
    (nodes[nodes.length - 1] as HTMLElement).tagName.toLowerCase() === 'br'
  ) {
    trailingBr = nodes.pop()!;
  }
  if (nodes.length === 0 || nodes.every((n) => (n.textContent ?? '').length === 0 && n.nodeType === 3)) {
    target.normalize();
    return null;
  }
  const span = document.createElement('span');
  applySpanStyle(span);
  for (const n of nodes) {
    span.appendChild(n);
  }
  if (trailingBr) {
    target.insertBefore(span, trailingBr);
  } else {
    target.appendChild(span);
  }
  target.normalize();
  return span;
}

function moveInlineChildren(source: Node, dest: HTMLElement): void {
  if (source.nodeType === 3) {
    const txt = source.textContent ?? '';
    if (txt) dest.appendChild(document.createTextNode(txt));
    else dest.appendChild(document.createElement('br'));
    return;
  }
  const nodes = Array.from(source.childNodes);
  // Ignore a single trailing `<br>` sentinel when transferring inline content.
  if (
    nodes.length > 0 &&
    nodes[nodes.length - 1]!.nodeType === 1 &&
    (nodes[nodes.length - 1] as HTMLElement).tagName.toLowerCase() === 'br'
  ) {
    nodes.pop();
  }
  for (const n of nodes) {
    dest.appendChild(n);
  }
  if (!dest.hasChildNodes()) {
    dest.appendChild(document.createElement('br'));
  }
}

function unwrapTagSpans(root: Node, tag: string): void {
  const hits: HTMLElement[] = [];
  if (root.nodeType === 1) {
    (root as HTMLElement).querySelectorAll(tag).forEach((n) => hits.push(n as HTMLElement));
  } else if (root.nodeType === 11 /* DOCUMENT_FRAGMENT_NODE */) {
    (root as DocumentFragment).querySelectorAll(tag).forEach((n) => hits.push(n as HTMLElement));
  }
  for (const node of hits) {
    const parent = node.parentNode;
    if (!parent) continue;
    while (node.firstChild) {
      parent.insertBefore(node.firstChild, node);
    }
    parent.removeChild(node);
  }
}

function wrapBlockInlineWithTag(target: HTMLElement, tag: 'mark' | 'code'): HTMLElement | null {
  unwrapTagSpans(target, tag);
  const nodes = Array.from(target.childNodes);
  let trailingBr: ChildNode | null = null;
  if (
    nodes.length > 0 &&
    nodes[nodes.length - 1]!.nodeType === 1 &&
    (nodes[nodes.length - 1] as HTMLElement).tagName.toLowerCase() === 'br'
  ) {
    trailingBr = nodes.pop()!;
  }
  if (nodes.length === 0 || nodes.every((n) => (n.textContent ?? '').length === 0 && n.nodeType === 3)) {
    target.normalize();
    return null;
  }
  const wrapper = document.createElement(tag);
  for (const n of nodes) wrapper.appendChild(n);
  if (trailingBr) target.insertBefore(wrapper, trailingBr);
  else target.appendChild(wrapper);
  target.normalize();
  return wrapper;
}

function unwrapColorSpans(root: Node): void {
  const spans: HTMLElement[] = [];
  if (root.nodeType === 1) {
    (root as HTMLElement).querySelectorAll('[data-ov-color]').forEach((n) => spans.push(n as HTMLElement));
  } else if (root.nodeType === 11 /* DOCUMENT_FRAGMENT_NODE */) {
    (root as DocumentFragment).querySelectorAll('[data-ov-color]').forEach((n) => spans.push(n as HTMLElement));
  }
  for (const sp of spans) {
    const parent = sp.parentNode;
    if (!parent) continue;
    while (sp.firstChild) {
      parent.insertBefore(sp.firstChild, sp);
    }
    parent.removeChild(sp);
  }
}

function safeExecCommand(cmd: string, value?: string): void {
  try {
    if (typeof document.execCommand === 'function') {
      document.execCommand(cmd, false, value);
    }
  } catch {
    // ignore unsupported environments (e.g. jsdom)
  }
}

interface SlashItem {
  id: string;
  labelKey: string;
  glyph: ReactNode;
  run: () => void;
}

/**
 * True-WYSIWYG rich-text container for the infinite canvas (OneNote / Notion style).
 * Zero `dangerouslySetInnerHTML`, zero `innerHTML`, full CJK IME safety, live
 * Markdown triggers, Selection Mini Bubble Bar, and `/` Slash Quick-Insert Menu.
 */
export const RichTextBlock = memo(function RichTextBlock({
  pageId,
  payloadJson,
  editing,
  isEphemeralEmpty,
  suppressPlaceholder,
  initialClickPoint,
  onActiveFormatsChange,
  editorHandleRef,
  onCanvasUndo,
  onCanvasRedo,
  onLocalHistoryChange,
  onChangePayload,
  onExitEdit,
  onExportToFile,
  onAutoHeight,
  onRevealCaret,
  onTextTooLarge,
  onPasteInlineImage,
  onInlineImageAfterEdit,
  onTrackImport,
  onOpenLightbox,
  onRequestInsertMedia,
  onRequestInsertLink,
}: RichTextBlockProps) {
  const { t } = useTranslation('common');
  const containerRef = useRef<HTMLDivElement | null>(null);
  const editorRef = useRef<HTMLDivElement | null>(null);
  const markdownReaderRef = useRef<{ el: HTMLElement; read: MarkdownReaderFn } | null>(null);
  const composingRef = useRef(false);
  const payload = useMemo(() => parseTextPayload(payloadJson), [payloadJson]);
  const rawPayloadJsonRef = useRef<string>(payloadJson);
  rawPayloadJsonRef.current = payloadJson;
  const latestPayloadRef = useRef<TextBlockPayload>(payload);
  latestPayloadRef.current = payload;
  const lastSyncedTextRef = useRef<string>(payload.text);
  // The incoming bytes are already valid. Adding default fields to an undo snapshot
  // can make a block at the storage limit impossible to save again.
  const lastSyncedPayloadRef = useRef(payloadJson);
  const lastSyncedCaretRef = useRef<number | null>(null);
  const localHistoryRef = useRef<{
    past: Array<{ json: string; caret: number | null }>;
    future: Array<{ json: string; caret: number | null }>;
    lastPushAt: number;
  }>({ past: [], future: [], lastPushAt: 0 });
  const [previewBg, setPreviewBg] = useState<TextCardBg | null>(null);
  const bg = (editing && previewBg) || payload.bg || 'default';
  const bgClass = isHexColor(bg) ? '' : BG_CLASSES[bg];
  // Same 40% tint as the preset backgrounds, leaving the foreground fully opaque.
  const bgStyle = isHexColor(bg) ? { backgroundColor: `${bg}66` } : undefined;

  const [bubblePos, setBubblePos] = useState<{ left: number; top: number } | null>(null);
  const [bubbleColorOpen, setBubbleColorOpen] = useState(false);
  const [activeFormats, setActiveFormats] = useState<ActiveTextFormats>({});
  const [slashOpen, setSlashOpen] = useState(false);
  const [slashAbove, setSlashAbove] = useState(false);
  const [slashIndex, setSlashIndex] = useState(0);
  const [linkPopover, setLinkPopover] = useState<{
    url: string;
    label: string;
    error: string | null;
    editingAnchor: HTMLAnchorElement | null;
    savedRange: Range | null;
  } | null>(null);
  const linkUrlInputRef = useRef<HTMLInputElement | null>(null);
  const linkPopoverRef = useRef<HTMLDivElement | null>(null);

  const openInlineLinkPopover = useCallback(() => {
    const el = editorRef.current;
    if (!el) return;
    const sel = window.getSelection();
    let savedRange: Range | null = null;
    let editingAnchor: HTMLAnchorElement | null = null;
    let initialLabel = '';
    let initialUrl = '';
    if (sel && sel.rangeCount > 0 && el.contains(sel.anchorNode)) {
      savedRange = sel.getRangeAt(0).cloneRange();
      const anchorEl =
        sel.anchorNode?.nodeType === 1
          ? (sel.anchorNode as HTMLElement).closest('a[data-ov-link="true"]')
          : sel.anchorNode?.parentElement?.closest('a[data-ov-link="true"]');
      if (anchorEl && el.contains(anchorEl)) {
        editingAnchor = anchorEl as HTMLAnchorElement;
        initialUrl = editingAnchor.getAttribute('href') ?? '';
        initialLabel = editingAnchor.textContent ?? '';
      } else {
        initialLabel = savedRange.toString();
      }
    }
    setBubblePos(null);
    setSlashOpen(false);
    setLinkPopover({ url: initialUrl, label: initialLabel, error: null, editingAnchor, savedRange });
    window.requestAnimationFrame(() => linkUrlInputRef.current?.focus({ preventScroll: true }));
  }, []);

  const onAutoHeightRef = useRef(onAutoHeight);
  onAutoHeightRef.current = onAutoHeight;
  const onRevealCaretRef = useRef(onRevealCaret);
  onRevealCaretRef.current = onRevealCaret;
  const revealFrame = useRef<number | null>(null);
  // Not for the mouse, which only reaches what is in view, and not for scrolling away to look.
  const revealCaret = useCallback(() => {
    if (revealFrame.current !== null) return;
    revealFrame.current = window.requestAnimationFrame(() => {
      revealFrame.current = null;
      const caret = editorRef.current && caretRect(editorRef.current);
      if (caret && caret.height > 0) onRevealCaretRef.current?.(caret);
    });
  }, []);
  useEffect(() => () => {
    if (revealFrame.current !== null) window.cancelAnimationFrame(revealFrame.current);
  }, []);
  const onActiveFormatsChangeRef = useRef(onActiveFormatsChange);
  onActiveFormatsChangeRef.current = onActiveFormatsChange;
  const onCanvasUndoRef = useRef(onCanvasUndo);
  onCanvasUndoRef.current = onCanvasUndo;
  const onCanvasRedoRef = useRef(onCanvasRedo);
  onCanvasRedoRef.current = onCanvasRedo;
  const onLocalHistoryChangeRef = useRef(onLocalHistoryChange);
  onLocalHistoryChangeRef.current = onLocalHistoryChange;
  const initialClickPointRef = useRef(initialClickPoint);
  initialClickPointRef.current = initialClickPoint;

  const notifyLocalHistory = useCallback(() => {
    const hist = localHistoryRef.current;
    onLocalHistoryChangeRef.current?.({
      canUndo: hist.past.length > 0,
      canRedo: hist.future.length > 0,
    });
  }, []);

  const syncActiveFormats = useCallback(() => {
    const el = editorRef.current;
    const next = el ? queryActiveFormats(el) : {};
    setActiveFormats(next);
    onActiveFormatsChangeRef.current?.(next);
  }, []);

  const measureHeight = useCallback(() => {
    const el = editorRef.current ?? containerRef.current;
    if (!el) return;
    const contentH = Math.max(el.offsetHeight, el.scrollHeight);
    const outerEl = el.closest('[data-block-id]') as HTMLElement | null;
    const outerH = outerEl ? outerEl.offsetHeight : 0;
    const h = Math.max(contentH, outerH);
    if (h > 0) {
      let nextH = Math.max(36, Math.ceil(h));
      // Keep manually resized middle/bottom-aligned cards from collapsing while editing.
      if (
        editing &&
        (latestPayloadRef.current.verticalAlign ?? 'top') !== 'top' &&
        containerRef.current &&
        containerRef.current.offsetHeight > nextH
      ) {
        nextH = containerRef.current.offsetHeight;
      }
      onAutoHeightRef.current?.(nextH);
    }
  }, [editing]);

  // Bidirectional auto-height sync (grows AND shrinks on line edit, delete, or width resize).
  useEffect(() => {
    const el = containerRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => {
      measureHeight();
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [editing, measureHeight]);

  const recordLocalSnapshot = useCallback((prevPayloadJson: string, force = false) => {
    const now = Date.now();
    const hist = localHistoryRef.current;
    if (!force && !hist.future.length && hist.past.length > 0 && now - hist.lastPushAt < 400) {
      hist.lastPushAt = now;
      return;
    }
    if (hist.past[hist.past.length - 1]?.json === prevPayloadJson) {
      hist.future = [];
      hist.lastPushAt = now;
      return;
    }
    hist.past.push({ json: prevPayloadJson, caret: lastSyncedCaretRef.current });
    if (hist.past.length > 100) hist.past.shift();
    hist.future = [];
    hist.lastPushAt = now;
  }, []);

  const resolveImageUrl = useCallback(
    (attId: string) => buildNotesAssetUrl(pageId, attId),
    [pageId],
  );

  const syncDomToPayload = useCallback(
    (forceSnapshot = false) => {
      const el = editorRef.current;
      if (!el) return;
      if (markdownReaderRef.current?.el !== el) {
        markdownReaderRef.current = { el, read: createMarkdownReader(el) };
      }
      const nextMd = markdownReaderRef.current.read();
      if (nextMd !== lastSyncedTextRef.current) {
        const nextPayload: TextBlockPayload = { ...latestPayloadRef.current, text: nextMd };
        const nextJson = serializeTextPayload(nextPayload, rawPayloadJsonRef.current);
        // Formatting and JSON escaping can push an otherwise small paste over the limit.
        if (!fitsCanvasPayload(nextJson)) {
          el.replaceChildren(markdownToSafeDom(lastSyncedTextRef.current, document, resolveImageUrl, t('notes.delete')));
          if (el === document.activeElement) placeCaretAtEnd(el);
          onTextTooLarge?.();
          measureHeight();
          return;
        }
        recordLocalSnapshot(lastSyncedPayloadRef.current, forceSnapshot);
        rawPayloadJsonRef.current = nextJson;
        latestPayloadRef.current = nextPayload;
        lastSyncedTextRef.current = nextMd;
        lastSyncedPayloadRef.current = nextJson;
        onChangePayload(nextJson);
        notifyLocalHistory();
      }
      lastSyncedCaretRef.current = getCaretCharOffset(el);
      measureHeight();
    },
    [measureHeight, notifyLocalHistory, onChangePayload, onTextTooLarge, recordLocalSnapshot, resolveImageUrl, t],
  );

  function gatherAtCaret() {
    const el = editorRef.current;
    const block = el && findDirectBlock(el, window.getSelection()?.anchorNode ?? null);
    if (block) gatherLooseText(block);
  }

  function commitListChange() {
    syncDomToPayload(true);
    // Don't coalesce the first characters typed after Tab/Enter with the structure change.
    localHistoryRef.current.lastPushAt = 0;
    syncActiveFormats();
  }

  const update = useCallback(
    (patch: Partial<TextBlockPayload>) => {
      const nextPayload: TextBlockPayload = {
        ...latestPayloadRef.current,
        text: editing ? lastSyncedTextRef.current : latestPayloadRef.current.text,
        ...patch,
      };
      const nextJson = serializeTextPayload(nextPayload, rawPayloadJsonRef.current);
      if (!fitsCanvasPayload(nextJson)) {
        onTextTooLarge?.();
        return;
      }
      if (editing) {
        if (nextJson === lastSyncedPayloadRef.current) return;
        recordLocalSnapshot(lastSyncedPayloadRef.current, true);
        rawPayloadJsonRef.current = nextJson;
        latestPayloadRef.current = nextPayload;
        lastSyncedPayloadRef.current = nextJson;
        notifyLocalHistory();
      }
      onChangePayload(nextJson);
    },
    [editing, notifyLocalHistory, onChangePayload, onTextTooLarge, recordLocalSnapshot],
  );

  // Hydrate contentEditable DOM cleanly when entering edit mode or on external undo/redo.
  useLayoutEffect(() => {
    const cur = latestPayloadRef.current;
    if (!editing) {
      markdownReaderRef.current?.read.disconnect();
      markdownReaderRef.current = null;
      setPreviewBg(null);
      localHistoryRef.current = { past: [], future: [], lastPushAt: 0 };
      lastSyncedTextRef.current = cur.text;
      lastSyncedPayloadRef.current = payloadJson;
      setBubblePos(null);
      setActiveFormats((prev) => (Object.keys(prev).length === 0 ? prev : {}));
      onActiveFormatsChangeRef.current?.({});
      setSlashOpen(false);
      notifyLocalHistory();
      return;
    }
    const el = editorRef.current;
    if (!el) return;
    if (el.getAttribute('data-ov-hydrated') !== 'true') {
      el.replaceChildren(markdownToSafeDom(cur.text, document, resolveImageUrl, t('notes.delete')));
      el.setAttribute('data-ov-hydrated', 'true');
      lastSyncedTextRef.current = cur.text;
      lastSyncedPayloadRef.current = payloadJson;
      el.focus({ preventScroll: true });
      const pt = initialClickPointRef.current;
      const placed = pt ? placeCaretAtPoint(el, pt.x, pt.y) : false;
      if (!placed && cur.text.length > 0) {
        placeCaretAtEnd(el);
      }
      if (!placed) revealCaret();
      lastSyncedCaretRef.current = getCaretCharOffset(el);
      syncActiveFormats();
      measureHeight();
      notifyLocalHistory();
    } else if (payloadJson !== lastSyncedPayloadRef.current && !composingRef.current) {
      const textChanged = cur.text !== lastSyncedTextRef.current;
      lastSyncedPayloadRef.current = payloadJson;
      if (textChanged) {
        el.replaceChildren(markdownToSafeDom(cur.text, document, resolveImageUrl, t('notes.delete')));
        lastSyncedTextRef.current = cur.text;
      }
      syncActiveFormats();
      measureHeight();
    }
  }, [editing, measureHeight, notifyLocalHistory, payloadJson, resolveImageUrl, syncActiveFormats]);

  useEffect(() => {
    if (!editing) return;
    const el = editorRef.current;
    if (!el) return;
    const onCheckboxChange = (ev: Event) => {
      const target = ev.target as HTMLElement | null;
      if (!target || target.tagName !== 'INPUT' || (target as HTMLInputElement).type !== 'checkbox') return;
      const row = target.closest('[data-ov-todo="true"]') as HTMLElement | null;
      if (row) {
        row.setAttribute('data-checked', (target as HTMLInputElement).checked ? 'true' : 'false');
      }
      syncDomToPayload(true);
      el.focus({ preventScroll: true });
      const span = row?.querySelector('.ov-todo-text');
      if (span) placeCaretAtEnd(span);
    };
    el.addEventListener('change', onCheckboxChange);
    return () => el.removeEventListener('change', onCheckboxChange);
  }, [editing, syncDomToPayload]);

  useEffect(() => {
    if (!linkPopover) return;
    const dismiss = registerDismissible(DISMISS_PRIORITY.POPOVER, () => {
      setLinkPopover(null);
      editorRef.current?.focus({ preventScroll: true });
      return true;
    });
    const onOutsidePointerDown = (ev: PointerEvent) => {
      const target = ev.target as Node | null;
      if (target && linkPopoverRef.current?.contains(target)) return;
      setLinkPopover(null);
      if (target && !containerRef.current?.contains(target)) {
        syncDomToPayload(false);
        onExitEdit();
      }
    };
    document.addEventListener('pointerdown', onOutsidePointerDown, true);
    return () => {
      dismiss();
      document.removeEventListener('pointerdown', onOutsidePointerDown, true);
    };
  }, [linkPopover, onExitEdit, syncDomToPayload]);

  useEffect(() => {
    return () => {
      markdownReaderRef.current?.read.disconnect();
      markdownReaderRef.current = null;
    };
  }, []);

  // Selection Mini Bubble Bar + active format sync.
  useEffect(() => {
    if (!editing) return;
    const onSelectionChange = () => {
      const el = editorRef.current;
      const wrap = containerRef.current;
      const sel = window.getSelection();
      if (!el || !wrap || !sel || sel.rangeCount === 0 || !el.contains(sel.anchorNode)) {
        setBubblePos(null);
        return;
      }
      lastSyncedCaretRef.current = getCaretCharOffset(el);
      syncActiveFormats();
      if (sel.isCollapsed || !el.contains(sel.focusNode)) {
        setBubblePos(null);
        setBubbleColorOpen(false);
        return;
      }
      const range = sel.getRangeAt(0);
      const rect = range.getBoundingClientRect();
      const wrapRect = wrap.getBoundingClientRect();
      if (rect.width <= 0 && rect.height <= 0) {
        setBubblePos(null);
        return;
      }
      const scale = wrap.offsetWidth > 0 ? wrapRect.width / wrap.offsetWidth : 1;
      const safeScale = scale > 0.01 ? scale : 1;
      const localW = wrap.offsetWidth || wrapRect.width;
      const localLeft = (rect.left - wrapRect.left) / safeScale;
      const localTop = (rect.top - wrapRect.top) / safeScale;
      const localBottom = (rect.bottom - wrapRect.top) / safeScale;
      const stageRect = wrap
        .closest<HTMLElement>('[data-testid="notes-canvas-stage"]')
        ?.getBoundingClientRect();
      const bubbleLocalW = 280;
      const bubbleScreenH = 44 * safeScale;
      let left = Math.max(0, Math.min(Math.max(0, localW - bubbleLocalW), localLeft));
      if (stageRect && stageRect.width > 0) {
        const minLocalLeft = (stageRect.left + 8 - wrapRect.left) / safeScale;
        const maxLocalLeft = (stageRect.right - 8 - wrapRect.left) / safeScale - bubbleLocalW;
        if (maxLocalLeft >= minLocalLeft) {
          left = Math.max(minLocalLeft, Math.min(maxLocalLeft, left));
        } else {
          left = minLocalLeft;
        }
      }
      const topSafe = (stageRect ? stageRect.top : 140) + 8;
      const top = rect.top - bubbleScreenH < topSafe ? localBottom + 8 : localTop - 42;
      setBubblePos({ left, top });
    };
    document.addEventListener('selectionchange', onSelectionChange);
    return () => document.removeEventListener('selectionchange', onSelectionChange);
  }, [editing, syncActiveFormats]);

  const convertActiveBlock = useCallback(
    (kind: 'h1' | 'h2' | 'h3' | 'p' | 'blockquote' | 'todo' | 'ul' | 'ol' | 'code' | 'hr', stripPrefix = false, codeLanguage = '') => {
      const el = editorRef.current;
      if (!el) return;
      const sel = window.getSelection();

      // Multi-block list conversion (select multiple lines -> single merged list or toggle all OFF).
      if (
        !stripPrefix &&
        sel &&
        !sel.isCollapsed &&
        sel.rangeCount > 0 &&
        (kind === 'ul' || kind === 'ol' || kind === 'todo')
      ) {
        const range = sel.getRangeAt(0);
        const multiTargets = collectTextTargetsInRange(el, range).map(target =>
          target.classList.contains('ov-list-text') ? target.parentElement! : target,
        );
        if (multiTargets.length > 1) {
          const allMatch = multiTargets.every((tgt) => {
            if (kind === 'todo') {
              return (
                tgt.classList.contains('ov-todo-text') &&
                tgt.closest('[data-ov-todo="true"]') !== null
              );
            }
            return tgt.tagName === 'LI' && tgt.parentElement?.tagName.toLowerCase() === kind;
          });
          const replaceLeafBlock = (tgt: HTMLElement, replacement: Node): HTMLElement => {
            const todoRow = tgt.classList.contains('ov-todo-text')
              ? (tgt.closest('[data-ov-todo="true"]') as HTMLElement | null)
              : null;
            if (todoRow) {
              todoRow.replaceWith(replacement);
              return replacement as HTMLElement;
            }
            if (tgt.tagName === 'LI') {
              replaceListItem(tgt, [replacement]);
              return replacement as HTMLElement;
            }
            tgt.replaceWith(replacement);
            return replacement as HTMLElement;
          };

          let lastCaretEl: HTMLElement | null = null;
          for (const tgt of multiTargets) {
            const source = tgt.tagName === 'LI' ? listText(tgt) : tgt;
            const srcAlign =
              (tgt.classList.contains('ov-todo-text')
                ? tgt.closest('[data-ov-todo="true"]')
                : tgt
              )?.getAttribute('data-ov-align') ?? null;
            if (allMatch) {
              const nextP = document.createElement('p');
              moveInlineChildren(source, nextP);
              copyAlignAttr(srcAlign, nextP);
              lastCaretEl = replaceLeafBlock(tgt, nextP);
            } else if (kind === 'todo') {
              if (tgt.classList.contains('ov-todo-text') && tgt.closest('[data-ov-todo="true"]')) {
                lastCaretEl = tgt;
                continue;
              }
              const row = createTodoRow(document, false, '');
              const span = row.querySelector('.ov-todo-text') as HTMLElement | null;
              if (span) {
                span.replaceChildren();
                moveInlineChildren(source, span);
              }
              copyAlignAttr(srcAlign, row);
              replaceLeafBlock(tgt, row);
              lastCaretEl = span ?? row;
            } else {
              if (tgt.tagName === 'LI' && tgt.parentElement?.tagName.toLowerCase() === kind) {
                lastCaretEl = source;
                continue;
              }
              const list = document.createElement(kind);
              const li = createListItem(document);
              moveInlineChildren(source, listText(li));
              copyAlignAttr(srcAlign, li);
              list.appendChild(li);
              replaceLeafBlock(tgt, list);
              mergeAdjacentLists(list);
              lastCaretEl = listText(li);
            }
          }
          if (lastCaretEl) placeCaretAtEnd(lastCaretEl);
          syncDomToPayload(true);
          syncActiveFormats();
          return;
        }
      }

      const existing = resolveBlockAtSelection(el, sel?.anchorNode ?? null, sel?.anchorOffset ?? 0);
      const directNode = existing ?? findDirectChild(el, sel?.anchorNode ?? null);
      const isTodo = existing?.getAttribute('data-ov-todo') === 'true';
      const activeLi = listItemAt(el, sel?.anchorNode ?? null);
      const activeListTag = activeLi?.parentElement?.tagName.toLowerCase();

      // Helper to replace either a single <li> (splitting its parent list) or the direct node.
      const replaceTarget = (replacement: Node | Node[]) => {
        const arr = Array.isArray(replacement) ? replacement : [replacement];
        if (activeLi) {
          replaceListItem(activeLi, arr);
          return;
        }
        if (directNode) {
          directNode.replaceWith(...arr);
        } else {
          el.append(...arr);
        }
      };

      const contentSource: Node | null = isTodo
        ? (existing!.querySelector('.ov-todo-text') as HTMLElement | null)
        : activeLi ? listText(activeLi) : directNode;
      const sourceAlign =
        (activeLi ?? existing)?.getAttribute('data-ov-align') ?? null;

      if (kind === 'hr') {
        const hr = document.createElement('hr');
        const nextP = document.createElement('p');
        nextP.appendChild(document.createElement('br'));
        replaceTarget([hr, nextP]);
        placeCaretAtStart(nextP);
        syncDomToPayload(true);
        syncActiveFormats();
        return;
      }

      if (kind === 'todo') {
        if (!stripPrefix && isTodo) {
          const nextP = document.createElement('p');
          if (contentSource) moveInlineChildren(contentSource, nextP);
          else nextP.appendChild(document.createElement('br'));
          copyAlignAttr(sourceAlign, nextP);
          replaceTarget(nextP);
          placeCaretAtEnd(nextP);
          syncDomToPayload(true);
          syncActiveFormats();
          return;
        }
        const row = createTodoRow(document, false, '');
        const span = row.querySelector('.ov-todo-text') as HTMLElement | null;
        if (span) {
          span.replaceChildren();
          if (!stripPrefix && contentSource) moveInlineChildren(contentSource, span);
          else span.appendChild(document.createElement('br'));
        }
        copyAlignAttr(sourceAlign, row);
        replaceTarget(row);
        if (span) placeCaretAtEnd(span);
        syncDomToPayload(true);
        syncActiveFormats();
        return;
      }

      if (kind === 'ul' || kind === 'ol') {
        if (!stripPrefix && activeListTag === kind && activeLi) {
          const nextP = document.createElement('p');
          moveInlineChildren(listText(activeLi), nextP);
          copyAlignAttr(sourceAlign, nextP);
          replaceTarget(nextP);
          placeCaretAtEnd(nextP);
          syncDomToPayload(true);
          syncActiveFormats();
          return;
        }
        const list = document.createElement(kind);
        const li = createListItem(document);
        const body = listText(li);
        if (!stripPrefix && contentSource) moveInlineChildren(contentSource, body);
        else body.appendChild(document.createElement('br'));
        copyAlignAttr(sourceAlign, li);
        list.appendChild(li);
        replaceTarget(list);
        mergeAdjacentLists(list);
        placeCaretAtEnd(body);
        syncDomToPayload(true);
        syncActiveFormats();
        return;
      }

      if (kind === 'code') {
        const pre = document.createElement('pre');
        if (codeLanguage) pre.setAttribute('data-lang', codeLanguage);
        const code = document.createElement('code');
        const rawText = !stripPrefix && contentSource ? (contentSource.textContent ?? '') : '';
        if (rawText) code.appendChild(document.createTextNode(rawText));
        else code.appendChild(document.createElement('br'));
        pre.appendChild(code);
        replaceTarget(pre);
        placeCaretAtEnd(code);
        syncDomToPayload(true);
        syncActiveFormats();
        return;
      }

      const tag = existing?.tagName.toLowerCase();
      const targetTag = tag === kind && !stripPrefix ? 'p' : kind;
      const next = document.createElement(targetTag);
      if (!stripPrefix && contentSource) moveInlineChildren(contentSource, next);
      else next.appendChild(document.createElement('br'));
      copyAlignAttr(sourceAlign, next);
      replaceTarget(next);
      placeCaretAtEnd(next);
      syncDomToPayload(true);
      syncActiveFormats();
    },
    [syncActiveFormats, syncDomToPayload],
  );

  const toggleCodeBlock = useCallback(() => {
    const el = editorRef.current;
    const sel = window.getSelection();
    if (!el || !sel || sel.rangeCount === 0 || !el.contains(sel.anchorNode)) return;
    const range = sel.getRangeAt(0);
    const existingPre =
      sel.anchorNode?.nodeType === 1
        ? (sel.anchorNode as HTMLElement).closest('pre')
        : sel.anchorNode?.parentElement?.closest('pre');
    if (existingPre && el.contains(existingPre)) {
      const lines = plainBlockText(existingPre).split('\n');
      const frag = document.createDocumentFragment();
      let lastP: HTMLParagraphElement | null = null;
      for (const line of lines.length > 0 ? lines : ['']) {
        const p = document.createElement('p');
        if (line) p.appendChild(document.createTextNode(line));
        else p.appendChild(document.createElement('br'));
        frag.appendChild(p);
        lastP = p;
      }
      existingPre.replaceWith(frag);
      if (lastP) placeCaretAtEnd(lastP);
      syncDomToPayload(true);
      syncActiveFormats();
      return;
    }

    if (!range.collapsed) {
      const targets = collectTextTargetsInRange(el, range);
      if (targets.length > 0) {
        placeCaretAtEnd(blocksToCode(targets));
        syncDomToPayload(true);
        syncActiveFormats();
        return;
      }
    }

    // Pictures and dividers hold no text to turn into code.
    const block = resolveBlockAtSelection(el, sel.anchorNode, sel.anchorOffset);
    if (block?.matches('figure, hr')) return;
    convertActiveBlock('code', false);
    syncActiveFormats();
  }, [convertActiveBlock, syncActiveFormats, syncDomToPayload]);

  const toggleInlineElement = useCallback(
    (tag: 'mark' | 'code') => {
      const el = editorRef.current;
      const sel = window.getSelection();
      if (!el || !sel || sel.rangeCount === 0 || !el.contains(sel.anchorNode)) return;
      const range = sel.getRangeAt(0);
      if (tag === 'code') {
        const startPre =
          range.startContainer.nodeType === 1
            ? (range.startContainer as HTMLElement).closest('pre')
            : range.startContainer.parentElement?.closest('pre');
        const endPre =
          range.endContainer.nodeType === 1
            ? (range.endContainer as HTMLElement).closest('pre')
            : range.endContainer.parentElement?.closest('pre');
        if ((startPre && el.contains(startPre)) || (endPre && el.contains(endPre))) {
          return;
        }
        if (!range.collapsed && collectTextTargetsInRange(el, range).length > 1) {
          toggleCodeBlock();
          return;
        }
      }
      const ancestor =
        sel.anchorNode?.nodeType === 1
          ? (sel.anchorNode as HTMLElement).closest(tag)
          : sel.anchorNode?.parentElement?.closest(tag);
      const endAncestor =
        sel.focusNode?.nodeType === 1
          ? (sel.focusNode as HTMLElement).closest(tag)
          : sel.focusNode?.parentElement?.closest(tag);

      if (tag === 'code' && ancestor && el.contains(ancestor)) {
        const readClean = (r: Range) => r.toString().replace(/\u200b/g, '');
        if (!range.collapsed && ancestor === endAncestor) {
          const beforeR = document.createRange();
          beforeR.setStart(ancestor, 0);
          beforeR.setEnd(range.startContainer, range.startOffset);
          const afterR = document.createRange();
          afterR.setStart(range.endContainer, range.endOffset);
          afterR.setEnd(ancestor, ancestor.childNodes.length);
          const beforeText = readClean(beforeR);
          const afterText = readClean(afterR);
          const midText = readClean(range);
          if (beforeText !== '' || afterText !== '') {
            const parent = ancestor.parentNode;
            if (parent) {
              const frag = document.createDocumentFragment();
              if (beforeText) {
                const c1 = document.createElement('code');
                c1.appendChild(document.createTextNode(beforeText));
                frag.appendChild(c1);
              }
              const plain = document.createTextNode(midText);
              frag.appendChild(plain);
              if (afterText) {
                const c2 = document.createElement('code');
                c2.appendChild(document.createTextNode(afterText));
                frag.appendChild(c2);
              }
              parent.replaceChild(frag, ancestor);
              const nr = document.createRange();
              nr.selectNodeContents(plain);
              sel.removeAllRanges();
              sel.addRange(nr);
              parent.normalize();
            }
            syncDomToPayload(true);
            syncActiveFormats();
            return;
          }
        } else if (range.collapsed) {
          const beforeR = document.createRange();
          beforeR.setStart(ancestor, 0);
          beforeR.setEnd(range.startContainer, range.startOffset);
          const afterR = document.createRange();
          afterR.setStart(range.startContainer, range.startOffset);
          afterR.setEnd(ancestor, ancestor.childNodes.length);
          const beforeText = readClean(beforeR);
          const afterText = readClean(afterR);
          const parent = ancestor.parentNode;
          if (beforeText === '' && afterText === '') {
            if (parent) {
              const zw = document.createTextNode('');
              parent.insertBefore(zw, ancestor);
              parent.removeChild(ancestor);
              const nr = document.createRange();
              nr.setStart(zw, 0);
              nr.collapse(true);
              sel.removeAllRanges();
              sel.addRange(nr);
            }
            syncDomToPayload(true);
            syncActiveFormats();
            return;
          }
          if (afterText === '') {
            if (parent) {
              let nextNode = ancestor.nextSibling;
              if (!nextNode || nextNode.nodeType !== 3) {
                const zw = document.createTextNode('\u200b');
                parent.insertBefore(zw, nextNode);
                nextNode = zw;
              }
              const nr = document.createRange();
              nr.setStart(nextNode, (nextNode as Text).data.startsWith('\u200b') ? 1 : 0);
              nr.collapse(true);
              sel.removeAllRanges();
              sel.addRange(nr);
            }
            syncActiveFormats();
            return;
          }
          if (beforeText === '') {
            if (parent) {
              let prevNode = ancestor.previousSibling;
              if (!prevNode || prevNode.nodeType !== 3) {
                const zw = document.createTextNode('\u200b');
                parent.insertBefore(zw, ancestor);
                prevNode = zw;
              }
              const nr = document.createRange();
              nr.setStart(prevNode, 0);
              nr.collapse(true);
              sel.removeAllRanges();
              sel.addRange(nr);
            }
            syncActiveFormats();
            return;
          }
        }
      }

      // Toggle OFF cleanly preserving nested inline nodes (bold, color, links).
      if (
        ancestor &&
        el.contains(ancestor) &&
        (range.collapsed || (ancestor === endAncestor && range.toString() === (ancestor.textContent ?? '')))
      ) {
        const parent = ancestor.parentNode;
        if (parent) {
          const first = ancestor.firstChild;
          const last = ancestor.lastChild;
          while (ancestor.firstChild) {
            parent.insertBefore(ancestor.firstChild, ancestor);
          }
          parent.removeChild(ancestor);
          if (first && last) {
            const nr = document.createRange();
            if (range.collapsed) {
              nr.setStartAfter(last);
              nr.collapse(true);
            } else {
              nr.setStartBefore(first);
              nr.setEndAfter(last);
            }
            sel.removeAllRanges();
            sel.addRange(nr);
          }
          parent.normalize();
        }
        syncDomToPayload(true);
        syncActiveFormats();
        return;
      }

      if (!range.collapsed) {
        const startBlock = resolveBlockAtSelection(el, range.startContainer, range.startOffset);
        const endBlock = resolveBlockAtSelection(el, range.endContainer, range.endOffset);
        const singleTextBlock =
          startBlock &&
          startBlock === endBlock &&
          startBlock.tagName !== 'UL' &&
          startBlock.tagName !== 'OL' &&
          range.commonAncestorContainer !== el;

        if (singleTextBlock) {
          const target = getInlineTargetForBlock(startBlock);
          if (!target) return;
          if (range.toString() === (target.textContent ?? '')) {
            const wrapped = wrapBlockInlineWithTag(target, tag);
            if (wrapped) {
              const nr = document.createRange();
              nr.selectNodeContents(wrapped);
              sel.removeAllRanges();
              sel.addRange(nr);
            }
          } else {
            const frag = range.extractContents();
            unwrapTagSpans(frag, tag);
            let trailingBr: ChildNode | null = null;
            if (
              frag.lastChild &&
              frag.lastChild.nodeType === 1 &&
              (frag.lastChild as HTMLElement).tagName.toLowerCase() === 'br'
            ) {
              trailingBr = frag.lastChild;
              frag.removeChild(trailingBr);
            }
            const wrapper = document.createElement(tag);
            wrapper.appendChild(frag);
            if (trailingBr) range.insertNode(trailingBr);
            range.insertNode(wrapper);
            const nr = document.createRange();
            nr.selectNodeContents(wrapper);
            sel.removeAllRanges();
            sel.addRange(nr);
            target.normalize();
          }
          syncDomToPayload(true);
          syncActiveFormats();
          return;
        }

        // Multi-block or triple-click (p1,0)->(p2,0): wrap each leaf block's inline content.
        const targets = collectTextTargetsInRange(el, range);
        const wrappers: HTMLElement[] = [];
        for (let i = 0; i < targets.length; i += 1) {
          const target = targets[i]!;
          const isFirst = i === 0;
          const isLast = i === targets.length - 1;
          const startsInside = isFirst && target.contains(range.startContainer);
          const endsInside = isLast && target.contains(range.endContainer);

          if (startsInside || endsInside) {
            const sub = document.createRange();
            if (startsInside) sub.setStart(range.startContainer, range.startOffset);
            else sub.setStart(target, 0);
            if (endsInside) sub.setEnd(range.endContainer, range.endOffset);
            else sub.setEnd(target, target.childNodes.length);
            if (sub.toString() === (target.textContent ?? '') || sub.toString().length === 0) {
              const w = wrapBlockInlineWithTag(target, tag);
              if (w) wrappers.push(w);
            } else {
              const frag = sub.extractContents();
              unwrapTagSpans(frag, tag);
              const w = document.createElement(tag);
              w.appendChild(frag);
              sub.insertNode(w);
              target.normalize();
              wrappers.push(w);
            }
          } else {
            const w = wrapBlockInlineWithTag(target, tag);
            if (w) wrappers.push(w);
          }
        }
        if (wrappers.length === 1) {
          const nr = document.createRange();
          nr.selectNodeContents(wrappers[0]!);
          sel.removeAllRanges();
          sel.addRange(nr);
        } else if (targets.length > 0) {
          const nr = document.createRange();
          nr.setStart(targets[0]!, 0);
          const lastT = targets[targets.length - 1]!;
          nr.setEnd(lastT, lastT.childNodes.length);
          sel.removeAllRanges();
          sel.addRange(nr);
        }
        syncDomToPayload(true);
        syncActiveFormats();
        return;
      }

      // Collapsed caret outside tag: for inline code, insert an editable placeholder
      // right at the caret so empty lines work and existing sentences are not hijacked.
      if (tag === 'code') {
        let insertRange = range.cloneRange();
        const block = resolveBlockAtSelection(el, sel.anchorNode, sel.anchorOffset);
        if (!block) {
          const direct = findDirectChild(el, sel.anchorNode);
          if (!direct) {
            const p = document.createElement('p');
            el.appendChild(p);
            insertRange = document.createRange();
            insertRange.setStart(p, 0);
            insertRange.collapse(true);
          } else if (direct.nodeType === 3) {
            const offset = sel.anchorNode === direct ? sel.anchorOffset : 0;
            const p = document.createElement('p');
            direct.replaceWith(p);
            p.appendChild(direct);
            insertRange = document.createRange();
            insertRange.setStart(direct, offset);
            insertRange.collapse(true);
          }
        } else if (
          block.childNodes.length === 1 &&
          block.firstChild?.nodeType === 1 &&
          (block.firstChild as HTMLElement).tagName.toLowerCase() === 'br'
        ) {
          block.removeChild(block.firstChild);
          insertRange = document.createRange();
          insertRange.setStart(block, 0);
          insertRange.collapse(true);
        }
        const codeEl = document.createElement('code');
        const placeholder = document.createTextNode('\u200b');
        codeEl.appendChild(placeholder);
        insertRange.insertNode(codeEl);
        const nr = document.createRange();
        nr.setStart(placeholder, 1);
        nr.collapse(true);
        sel.removeAllRanges();
        sel.addRange(nr);
        syncDomToPayload(true);
        syncActiveFormats();
        return;
      }

      // Collapsed caret outside tag: wrap active line's inline content.
      const block = resolveBlockAtSelection(el, sel.anchorNode, sel.anchorOffset);
      let target: HTMLElement | null = null;
      if (block) {
        target = getInlineTargetForBlock(block);
      } else {
        const direct = findDirectChild(el, sel.anchorNode);
        if (direct && direct.nodeType === 3) {
          const p = document.createElement('p');
          direct.replaceWith(p);
          p.appendChild(direct);
          target = p;
        }
      }
      if (!target) return;
      const wrapped = wrapBlockInlineWithTag(target, tag);
      if (wrapped) placeCaretAtEnd(wrapped);
      syncDomToPayload(true);
      syncActiveFormats();
    },
    [syncActiveFormats, syncDomToPayload, toggleCodeBlock],
  );

  const clearSlashToken = useCallback(() => {
    const el = editorRef.current;
    const sel = window.getSelection();
    if (!el || !sel) return;
    const item = listItemAt(el, sel.anchorNode);
    const block = item ? listText(item) : resolveBlockAtSelection(el, sel.anchorNode, sel.anchorOffset);
    if (block && block.textContent?.trim() === '/') {
      block.replaceChildren(document.createElement('br'));
      placeCaretAtStart(block);
      return;
    }
    const direct = !block ? findDirectChild(el, sel.anchorNode) : null;
    if (direct && direct.nodeType === 3 && (direct.textContent ?? '').trim() === '/') {
      direct.textContent = '';
      const r = document.createRange();
      r.setStart(direct, 0);
      r.collapse(true);
      sel.removeAllRanges();
      sel.addRange(r);
      return;
    }
    if (sel.anchorNode?.nodeType === 3) {
      const txt = sel.anchorNode.textContent ?? '';
      const offset = sel.anchorOffset;
      if (offset > 0 && txt[offset - 1] === '/') {
        const cutStart = offset >= 2 && txt[offset - 2] === ' ' ? offset - 2 : offset - 1;
        sel.anchorNode.textContent = txt.slice(0, cutStart) + txt.slice(offset);
        const r = document.createRange();
        r.setStart(sel.anchorNode, cutStart);
        r.collapse(true);
        sel.removeAllRanges();
        sel.addRange(r);
      }
    }
  }, []);

  const slashItems: SlashItem[] = [
    {
      id: 'h1',
      labelKey: 'notes.fmt_h1',
      glyph: <span className="font-bold">H1</span>,
      run: () => {
        clearSlashToken();
        setSlashOpen(false);
        convertActiveBlock('h1', false);
      },
    },
    {
      id: 'h2',
      labelKey: 'notes.fmt_h2',
      glyph: <span className="font-semibold">H2</span>,
      run: () => {
        clearSlashToken();
        setSlashOpen(false);
        convertActiveBlock('h2', false);
      },
    },
    {
      id: 'todo',
      labelKey: 'notes.fmt_todo',
      glyph: <IconCheckSquare size={13} />,
      run: () => {
        clearSlashToken();
        setSlashOpen(false);
        convertActiveBlock('todo', false);
      },
    },
    {
      id: 'bullet',
      labelKey: 'notes.fmt_bullet',
      glyph: <span>•</span>,
      run: () => {
        clearSlashToken();
        setSlashOpen(false);
        convertActiveBlock('ul', false);
      },
    },
    {
      id: 'ordered',
      labelKey: 'notes.fmt_numbered',
      glyph: <span className="ov-num text-[10px] font-semibold">1.</span>,
      run: () => {
        clearSlashToken();
        setSlashOpen(false);
        convertActiveBlock('ol', false);
      },
    },
    {
      id: 'quote',
      labelKey: 'notes.fmt_quote',
      glyph: <span>❝</span>,
      run: () => {
        clearSlashToken();
        setSlashOpen(false);
        convertActiveBlock('blockquote', false);
      },
    },
    {
      id: 'code',
      labelKey: 'notes.fmt_code_block',
      glyph: <span className="font-mono text-[10px]">{'</>'}</span>,
      run: () => {
        clearSlashToken();
        setSlashOpen(false);
        convertActiveBlock('code', false);
      },
    },
    {
      id: 'divider',
      labelKey: 'notes.fmt_divider',
      glyph: <span>—</span>,
      run: () => {
        clearSlashToken();
        setSlashOpen(false);
        convertActiveBlock('hr', true);
      },
    },
    ...(onRequestInsertMedia
      ? [
          {
            id: 'media',
            labelKey: 'notes.insert_media',
            glyph: <IconImage size={13} />,
            run: () => {
              clearSlashToken();
              setSlashOpen(false);
              syncDomToPayload(true);
              onRequestInsertMedia();
            },
          },
        ]
      : []),
    ...(onRequestInsertLink
      ? [
          {
            id: 'link',
            labelKey: 'notes.insert_link',
            glyph: <IconLink size={13} />,
            run: () => {
              clearSlashToken();
              setSlashOpen(false);
              syncDomToPayload(true);
              onRequestInsertLink();
            },
          },
        ]
      : []),
  ];

  const runLiveMarkdownTrigger = useCallback((): boolean => {
    const el = editorRef.current;
    const sel = window.getSelection();
    if (!el || !sel || !sel.anchorNode) return false;
    const anchorEl =
      sel.anchorNode.nodeType === 1
        ? (sel.anchorNode as HTMLElement)
        : sel.anchorNode.parentElement;
    if (anchorEl?.closest('pre')) return false;
    const item = listItemAt(el, sel.anchorNode);
    const block = item ? listText(item) : findDirectBlock(el, sel.anchorNode);
    if (block?.tagName === 'PRE') return false;
    const text = (block ? block.textContent : el.textContent) ?? '';
    const trimmed = text.replace(/\u00a0/g, ' ');
    if (trimmed === '# ') {
      convertActiveBlock('h1', true);
      return true;
    }
    if (trimmed === '## ') {
      convertActiveBlock('h2', true);
      return true;
    }
    if (trimmed === '### ') {
      convertActiveBlock('h3', true);
      return true;
    }
    if (trimmed === '> ') {
      convertActiveBlock('blockquote', true);
      return true;
    }
    if (trimmed === '- ' || trimmed === '* ') {
      convertActiveBlock('ul', true);
      return true;
    }
    if (trimmed === '1. ' || trimmed === '1、' || trimmed === '1、 ') {
      convertActiveBlock('ol', true);
      return true;
    }
    if (trimmed === '[] ' || trimmed === '[ ] ' || trimmed === '- [ ] ' || trimmed === '【】 ' || trimmed === '【 】 ') {
      convertActiveBlock('todo', true);
      return true;
    }
    if (trimmed === '---') {
      convertActiveBlock('hr', true);
      return true;
    }
    const fence = /^```([\w+#.-]*) $/.exec(trimmed);
    if (fence && !item && block?.tagName !== 'PRE') {
      convertActiveBlock('code', true, fence[1]);
      return true;
    }
    return false;
  }, [convertActiveBlock]);

  const applyTextColor = useCallback(
    (rawColor: string, commit = true) => {
      const color = normalizeTextColorValue(rawColor);
      if (!color) return;
      const el = editorRef.current;
      const sel = window.getSelection();
      if (!el || !sel || sel.rangeCount === 0 || !el.contains(sel.anchorNode)) return;
      let range = sel.getRangeAt(0);

      // Promote any bare top-level `#text` or inline nodes directly under `el`
      // (e.g. fresh first-line typing before pressing Enter) into `<p>` while
      // preserving exact selection endpoints so color operations always find a block.
      const isTopLevelBlockEl = (node: ChildNode): boolean => {
        if (node.nodeType !== 1) return false;
        const tag = (node as HTMLElement).tagName;
        return (
          tag === 'P' ||
          tag === 'DIV' ||
          tag === 'H1' ||
          tag === 'H2' ||
          tag === 'H3' ||
          tag === 'BLOCKQUOTE' ||
          tag === 'UL' ||
          tag === 'OL' ||
          tag === 'PRE' ||
          tag === 'HR' ||
          tag === 'FIGURE'
        );
      };
      const hasBareTopInline = Array.from(el.childNodes).some((n) => !isTopLevelBlockEl(n));
      if (!range.collapsed && hasBareTopInline) {
        const resolveEndpoint = (container: Node, offset: number): { node: Node; offset: number } => {
          if (container !== el || el.childNodes.length === 0) return { node: container, offset };
          if (offset <= 0) return { node: el.childNodes[0]!, offset: 0 };
          const prev = el.childNodes[Math.min(offset - 1, el.childNodes.length - 1)]!;
          const endLen = prev.nodeType === 3 ? (prev.textContent ?? '').length : prev.childNodes.length;
          return { node: prev, offset: endLen };
        };
        const savedStart = resolveEndpoint(range.startContainer, range.startOffset);
        const savedEnd = resolveEndpoint(range.endContainer, range.endOffset);
        let cur: ChildNode | null = el.firstChild;
        while (cur) {
          if (isTopLevelBlockEl(cur)) {
            cur = cur.nextSibling;
            continue;
          }
          if (cur.nodeType === 1 && (cur as HTMLElement).tagName === 'BR') {
            const nextAfterBr = cur.nextSibling;
            const p = document.createElement('p');
            cur.replaceWith(p);
            p.appendChild(cur);
            cur = nextAfterBr;
            continue;
          }
          const p = document.createElement('p');
          el.insertBefore(p, cur);
          while (cur && !isTopLevelBlockEl(cur)) {
            const nextSiblingNode: ChildNode | null = cur.nextSibling;
            const isBr = cur.nodeType === 1 && (cur as HTMLElement).tagName === 'BR';
            p.appendChild(cur);
            cur = nextSiblingNode;
            if (isBr) break;
          }
        }
        const restored = document.createRange();
        restored.setStart(savedStart.node, savedStart.offset);
        restored.setEnd(savedEnd.node, savedEnd.offset);
        sel.removeAllRanges();
        sel.addRange(restored);
        range = restored;
      }

      const applyColorAttr = (span: HTMLElement, c: string) => {
        span.setAttribute('data-ov-color', c);
        if (HEX_COLOR_RE.test(c)) span.style.color = c;
        else span.style.removeProperty('color');
      };

      const applySpanStyle = (span: HTMLElement) => {
        applyColorAttr(span, color);
      };

      const applyInlineRange = (subRange: Range): HTMLElement | null => {
        const startSpan =
          subRange.startContainer.nodeType === 1
            ? (subRange.startContainer as HTMLElement).closest('[data-ov-color]')
            : subRange.startContainer.parentElement?.closest('[data-ov-color]');
        const endSpan =
          subRange.endContainer.nodeType === 1
            ? (subRange.endContainer as HTMLElement).closest('[data-ov-color]')
            : subRange.endContainer.parentElement?.closest('[data-ov-color]');

        // When the selection lies strictly inside a single existing `[data-ov-color]`
        // span, split that outer span into flat `[before][middle][after]` siblings so
        // nested `<span data-ov-color>` tags can NEVER be produced.
        if (startSpan && startSpan === endSpan && el.contains(startSpan)) {
          const outer = startSpan as HTMLElement;
          const outerColor = outer.getAttribute('data-ov-color') ?? 'default';
          if (color === outerColor) return outer;
          if (color !== 'default' && subRange.toString() === (outer.textContent ?? '')) {
            applySpanStyle(outer);
            return outer;
          }
          const outerParent = outer.parentNode;
          if (outerParent) {
            const beforeR = document.createRange();
            beforeR.setStart(outer, 0);
            beforeR.setEnd(subRange.startContainer, subRange.startOffset);
            const beforeFrag = beforeR.extractContents();
            unwrapColorSpans(beforeFrag);

            const midFrag = subRange.extractContents();
            unwrapColorSpans(midFrag);
            let trailingBr: ChildNode | null = null;
            if (
              midFrag.lastChild &&
              midFrag.lastChild.nodeType === 1 &&
              (midFrag.lastChild as HTMLElement).tagName.toLowerCase() === 'br'
            ) {
              trailingBr = midFrag.lastChild;
              midFrag.removeChild(trailingBr);
            }

            const afterR = document.createRange();
            afterR.selectNodeContents(outer);
            const afterFrag = afterR.extractContents();
            unwrapColorSpans(afterFrag);

            if ((beforeFrag.textContent ?? '').length > 0 || beforeFrag.querySelector('img')) {
              const bSpan = document.createElement('span');
              applyColorAttr(bSpan, outerColor);
              bSpan.appendChild(beforeFrag);
              outerParent.insertBefore(bSpan, outer);
            }

            let resultSpan: HTMLElement | null = null;
            let selFirst: ChildNode | null = null;
            let selLast: ChildNode | null = null;
            if (color === 'default') {
              selFirst = midFrag.firstChild;
              selLast = midFrag.lastChild;
              outerParent.insertBefore(midFrag, outer);
            } else {
              const mSpan = document.createElement('span');
              applySpanStyle(mSpan);
              mSpan.appendChild(midFrag);
              outerParent.insertBefore(mSpan, outer);
              resultSpan = mSpan;
            }

            if ((afterFrag.textContent ?? '').length > 0 || afterFrag.querySelector('img')) {
              const aSpan = document.createElement('span');
              applyColorAttr(aSpan, outerColor);
              aSpan.appendChild(afterFrag);
              outerParent.insertBefore(aSpan, outer);
            }
            if (trailingBr) {
              outerParent.insertBefore(trailingBr, outer);
            }
            outerParent.removeChild(outer);

            if (resultSpan) {
              const nextRange = document.createRange();
              nextRange.selectNodeContents(resultSpan);
              sel.removeAllRanges();
              sel.addRange(nextRange);
            } else if (selFirst && selLast) {
              const nextRange = document.createRange();
              nextRange.setStartBefore(selFirst);
              nextRange.setEndAfter(selLast);
              sel.removeAllRanges();
              sel.addRange(nextRange);
            }
            outerParent.normalize();
            return resultSpan;
          }
        }

        const frag = subRange.extractContents();
        unwrapColorSpans(frag);
        if (startSpan && el.contains(startSpan) && (startSpan.textContent ?? '').length === 0 && !startSpan.querySelector('img,br')) {
          startSpan.remove();
        }
        if (endSpan && endSpan !== startSpan && el.contains(endSpan) && (endSpan.textContent ?? '').length === 0 && !endSpan.querySelector('img,br')) {
          endSpan.remove();
        }
        // Never trap a trailing `<br>` sentinel inside an inline color span.
        let trailingBr: ChildNode | null = null;
        if (
          frag.lastChild &&
          frag.lastChild.nodeType === 1 &&
          (frag.lastChild as HTMLElement).tagName.toLowerCase() === 'br'
        ) {
          trailingBr = frag.lastChild;
          frag.removeChild(trailingBr);
        }
        const parentToNormalize =
          subRange.startContainer.nodeType === 1
            ? subRange.startContainer
            : subRange.startContainer.parentNode;

        if (color === 'default') {
          const first = frag.firstChild;
          const last = frag.lastChild;
          if (trailingBr) frag.appendChild(trailingBr);
          if (startSpan && el.contains(startSpan) && (startSpan.textContent ?? '').length === 0) {
            startSpan.replaceWith(frag);
          } else {
            subRange.insertNode(frag);
          }
          if (first && last) {
            const nextRange = document.createRange();
            nextRange.setStartBefore(first);
            nextRange.setEndAfter(last);
            sel.removeAllRanges();
            sel.addRange(nextRange);
          }
          parentToNormalize?.normalize();
          return null;
        }

        const span = document.createElement('span');
        applySpanStyle(span);
        span.appendChild(frag);
        if (trailingBr) subRange.insertNode(trailingBr);
        subRange.insertNode(span);
        const nextRange = document.createRange();
        nextRange.selectNodeContents(span);
        sel.removeAllRanges();
        sel.addRange(nextRange);
        parentToNormalize?.normalize();
        return span;
      };

      if (!range.collapsed) {
        const startBlock = resolveBlockAtSelection(el, range.startContainer, range.startOffset);
        const endBlock = resolveBlockAtSelection(el, range.endContainer, range.endOffset);
        const singleTextBlock =
          startBlock &&
          startBlock === endBlock &&
          startBlock.tagName !== 'UL' &&
          startBlock.tagName !== 'OL' &&
          range.commonAncestorContainer !== el;

        if (singleTextBlock) {
          const target = getInlineTargetForBlock(startBlock);
          if (!target) return;
          if (range.toString() === (target.textContent ?? '')) {
            const colored = colorBlockInlineContents(target, color, applySpanStyle);
            const nextRange = document.createRange();
            nextRange.selectNodeContents(colored ?? target);
            sel.removeAllRanges();
            sel.addRange(nextRange);
          } else {
            applyInlineRange(range);
          }
          if (commit) syncDomToPayload(true);
          syncActiveFormats();
          return;
        }

        // Multi-block, Ctrl+A, or Chromium triple-click selection ending at (nextBlock, 0):
        // color each leaf block's inline contents independently so NO block element is
        // ever wrapped in a <span> and NO ghost empty <p> is ever created.
        const targets = collectTextTargetsInRange(el, range);
        if (targets.length === 0) {
          const fallbackBlock = startBlock ? getInlineTargetForBlock(startBlock) : null;
          if (fallbackBlock) {
            colorBlockInlineContents(fallbackBlock, color, applySpanStyle);
            if (commit) syncDomToPayload(true);
            syncActiveFormats();
          }
          return;
        }
        const coloredSpans: HTMLElement[] = [];
        for (let i = 0; i < targets.length; i += 1) {
          const target = targets[i]!;
          const isFirst = i === 0;
          const isLast = i === targets.length - 1;
          const startsInside = isFirst && target.contains(range.startContainer);
          const endsInside = isLast && target.contains(range.endContainer);

          if (startsInside || endsInside) {
            const sub = document.createRange();
            if (startsInside) sub.setStart(range.startContainer, range.startOffset);
            else sub.setStart(target, 0);
            if (endsInside) sub.setEnd(range.endContainer, range.endOffset);
            else sub.setEnd(target, target.childNodes.length);

            if (sub.toString() === (target.textContent ?? '') || sub.toString().length === 0) {
              if ((target.textContent ?? '').length > 0) {
                const sp = colorBlockInlineContents(target, color, applySpanStyle);
                if (sp) coloredSpans.push(sp);
              }
            } else {
              const sp = applyInlineRange(sub);
              if (sp) coloredSpans.push(sp);
            }
          } else {
            const sp = colorBlockInlineContents(target, color, applySpanStyle);
            if (sp) coloredSpans.push(sp);
          }
        }
        if (targets.length === 1 && coloredSpans[0]) {
          const nr = document.createRange();
          nr.selectNodeContents(coloredSpans[0]);
          sel.removeAllRanges();
          sel.addRange(nr);
        } else if (targets.length > 0) {
          const nr = document.createRange();
          nr.setStart(targets[0]!, 0);
          const lastT = targets[targets.length - 1]!;
          nr.setEnd(lastT, lastT.childNodes.length);
          sel.removeAllRanges();
          sel.addRange(nr);
        }
        if (commit) syncDomToPayload(true);
        syncActiveFormats();
        return;
      }

      // Collapsed caret: update enclosing color span if present, else color the active line/paragraph.
      const ancestor =
        sel.anchorNode?.nodeType === 1
          ? (sel.anchorNode as HTMLElement).closest('[data-ov-color]')
          : sel.anchorNode?.parentElement?.closest('[data-ov-color]');
      if (ancestor && el.contains(ancestor)) {
        if (color === 'default') {
          const parent = ancestor.parentNode;
          if (parent) {
            let lastMoved: Node | null = null;
            while (ancestor.firstChild) {
              lastMoved = ancestor.firstChild;
              parent.insertBefore(lastMoved, ancestor);
            }
            parent.removeChild(ancestor);
            if (lastMoved) {
              const r = document.createRange();
              r.setStartAfter(lastMoved);
              r.collapse(true);
              sel.removeAllRanges();
              sel.addRange(r);
            }
            parent.normalize();
          }
        } else {
          applySpanStyle(ancestor as HTMLElement);
        }
        syncDomToPayload(commit);
        syncActiveFormats();
        return;
      }

      const block = resolveBlockAtSelection(el, sel.anchorNode, sel.anchorOffset);
      let target: HTMLElement | null = null;
      if (block) {
        target = getInlineTargetForBlock(block);
      } else {
        const direct = findDirectChild(el, sel.anchorNode);
        if (direct && direct.nodeType === 3) {
          const p = document.createElement('p');
          direct.replaceWith(p);
          p.appendChild(direct);
          target = p;
        }
      }
      if (!target) return;
      const colored = colorBlockInlineContents(target, color, applySpanStyle);
      if (colored) placeCaretAtEnd(colored);
      if (commit) syncDomToPayload(true);
      syncActiveFormats();
    },
    [syncActiveFormats, syncDomToPayload],
  );

  const applyTextAlign = useCallback(
    (align: TextAlignKind) => {
      const el = editorRef.current;
      if (!el) return;
      const containerDefaultAlign = latestPayloadRef.current.textAlign ?? 'left';
      const sel = window.getSelection();

      if (sel && !sel.isCollapsed && sel.rangeCount > 0 && el.contains(sel.anchorNode)) {
        const range = sel.getRangeAt(0);
        // Wrap any bare direct #text children intersecting the range into <p> blocks.
        const bareTexts: Text[] = [];
        for (let i = 0; i < el.childNodes.length; i += 1) {
          const child = el.childNodes[i]!;
          if (child.nodeType === 3 && range.intersectsNode(child)) {
            bareTexts.push(child as Text);
          }
        }
        if (bareTexts.length > 0) {
          for (const tn of bareTexts) {
            const p = document.createElement('p');
            tn.replaceWith(p);
            p.appendChild(tn);
          }
        }
        const targets = collectAlignTargetsInRange(el, sel.getRangeAt(0));
        for (const tgt of targets) {
          applyElementAlign(tgt, align, containerDefaultAlign);
        }
        syncDomToPayload(true);
        syncActiveFormats();
        return;
      }

      let target: HTMLElement | null = null;
      if (sel && sel.rangeCount > 0 && el.contains(sel.anchorNode)) {
        const anchorEl =
          sel.anchorNode?.nodeType === 1
            ? (sel.anchorNode as HTMLElement)
            : sel.anchorNode?.parentElement;
        const li = anchorEl?.closest('li') as HTMLElement | null;
        if (li && el.contains(li)) {
          target = li;
        } else {
          const todoRow = anchorEl?.closest('[data-ov-todo="true"]') as HTMLElement | null;
          if (todoRow && el.contains(todoRow)) {
            target = todoRow;
          } else {
            const block = resolveBlockAtSelection(el, sel.anchorNode, sel.anchorOffset);
            if (block) {
              target = block;
            } else {
              const direct = findDirectChild(el, sel.anchorNode);
              if (direct && direct.nodeType === 3) {
                const caretOff = sel.anchorNode === direct ? sel.anchorOffset : 0;
                const p = document.createElement('p');
                direct.replaceWith(p);
                p.appendChild(direct);
                const r = document.createRange();
                r.setStart(direct, Math.min(caretOff, (direct.textContent ?? '').length));
                r.collapse(true);
                sel.removeAllRanges();
                sel.addRange(r);
                target = p;
              }
            }
          }
        }
      }

      if (!target) {
        if (el.childNodes.length === 0) {
          const p = document.createElement('p');
          p.appendChild(document.createElement('br'));
          el.appendChild(p);
          placeCaretAtStart(p);
          target = p;
        } else {
          const firstEl = Array.from(el.childNodes).find((n) => n.nodeType === 1) as
            | HTMLElement
            | undefined;
          if (firstEl) {
            target = firstEl;
          } else if (el.firstChild && el.firstChild.nodeType === 3) {
            const p = document.createElement('p');
            const tn = el.firstChild;
            tn.replaceWith(p);
            p.appendChild(tn);
            placeCaretAtEnd(tn);
            target = p;
          }
        }
      }

      if (!target || target.tagName === 'HR' || target.tagName === 'PRE') return;
      applyElementAlign(target, align, containerDefaultAlign);
      syncDomToPayload(true);
      syncActiveFormats();
    },
    [syncActiveFormats, syncDomToPayload],
  );

  useLayoutEffect(() => {
    if (!slashOpen) {
      setSlashAbove(false);
      return;
    }
    const wrap = containerRef.current;
    const stage = wrap?.closest<HTMLElement>('[data-testid="notes-canvas-stage"]');
    if (!wrap || !stage) return;
    const wrapRect = wrap.getBoundingClientRect();
    const stageRect = stage.getBoundingClientRect();
    const below = stageRect.bottom - wrapRect.bottom;
    const above = wrapRect.top - stageRect.top;
    setSlashAbove(below < 280 && above > below);
  }, [slashOpen]);

  const runLocalUndo = useCallback(
    (allowCanvasFallback = true): boolean => {
      const prevEntry = localHistoryRef.current.past.pop();
      if (prevEntry === undefined) {
        if (allowCanvasFallback) onCanvasUndoRef.current?.();
        return false;
      }
      const curCaret = editorRef.current ? getCaretCharOffset(editorRef.current) : lastSyncedCaretRef.current;
      localHistoryRef.current.future.push({ json: lastSyncedPayloadRef.current, caret: curCaret });
      localHistoryRef.current.lastPushAt = 0;
      const prevJson = prevEntry.json;
      const prevPayload = parseTextPayload(prevJson);
      const textChanged = prevPayload.text !== lastSyncedTextRef.current;
      rawPayloadJsonRef.current = prevJson;
      latestPayloadRef.current = prevPayload;
      lastSyncedPayloadRef.current = prevJson;
      lastSyncedTextRef.current = prevPayload.text;
      if (textChanged && editorRef.current) {
        editorRef.current.replaceChildren(markdownToSafeDom(prevPayload.text, document, resolveImageUrl, t('notes.delete')));
        if (prevEntry.caret === null || !restoreCaretCharOffset(editorRef.current, prevEntry.caret)) {
          placeCaretAtEnd(editorRef.current);
        }
        lastSyncedCaretRef.current = getCaretCharOffset(editorRef.current);
      }
      onChangePayload(prevJson);
      syncActiveFormats();
      measureHeight();
      notifyLocalHistory();
      return true;
    },
    [measureHeight, notifyLocalHistory, onChangePayload, resolveImageUrl, syncActiveFormats, t],
  );

  const runLocalRedo = useCallback(
    (allowCanvasFallback = true): boolean => {
      const nextEntry = localHistoryRef.current.future.pop();
      if (nextEntry === undefined) {
        if (allowCanvasFallback) onCanvasRedoRef.current?.();
        return false;
      }
      const curCaret = editorRef.current ? getCaretCharOffset(editorRef.current) : lastSyncedCaretRef.current;
      localHistoryRef.current.past.push({ json: lastSyncedPayloadRef.current, caret: curCaret });
      localHistoryRef.current.lastPushAt = 0;
      const nextJson = nextEntry.json;
      const nextPayload = parseTextPayload(nextJson);
      const textChanged = nextPayload.text !== lastSyncedTextRef.current;
      rawPayloadJsonRef.current = nextJson;
      latestPayloadRef.current = nextPayload;
      lastSyncedPayloadRef.current = nextJson;
      lastSyncedTextRef.current = nextPayload.text;
      if (textChanged && editorRef.current) {
        editorRef.current.replaceChildren(markdownToSafeDom(nextPayload.text, document, resolveImageUrl, t('notes.delete')));
        if (nextEntry.caret === null || !restoreCaretCharOffset(editorRef.current, nextEntry.caret)) {
          placeCaretAtEnd(editorRef.current);
        }
        lastSyncedCaretRef.current = getCaretCharOffset(editorRef.current);
      }
      onChangePayload(nextJson);
      syncActiveFormats();
      measureHeight();
      notifyLocalHistory();
      return true;
    },
    [measureHeight, notifyLocalHistory, onChangePayload, resolveImageUrl, syncActiveFormats, t],
  );

  const actionsRef = useRef<RichTextEditorHandle>({
    toggleHeading: () => {},
    setHeadingLevel: () => {},
    toggleBold: () => {},
    toggleItalic: () => {},
    toggleUnderline: () => {},
    toggleStrike: () => {},
    toggleHighlight: () => {},
    toggleTodo: () => {},
    toggleQuote: () => {},
    toggleBullet: () => {},
    toggleOrderedList: () => {},
    toggleCode: () => {},
    toggleCodeBlock: () => {},
    insertDivider: () => {},
    setBg: () => {},
    previewBg: () => {},
    setTextColor: () => {},
    setFontFamily: () => {},
    setFontSize: () => {},
    setTextAlign: () => {},
    setVerticalAlign: () => {},
    undo: () => false,
    redo: () => false,
    exportToFile: () => {},
  });
  actionsRef.current = {
    toggleHeading: () => {
      convertActiveBlock('h2');
      syncActiveFormats();
    },
    setHeadingLevel: (lvl) => {
      convertActiveBlock(lvl === 1 ? 'h1' : lvl === 2 ? 'h2' : 'p');
      syncActiveFormats();
    },
    toggleBold: () => {
      safeExecCommand('bold');
      syncDomToPayload(true);
      syncActiveFormats();
    },
    toggleItalic: () => {
      safeExecCommand('italic');
      syncDomToPayload(true);
      syncActiveFormats();
    },
    toggleUnderline: () => {
      safeExecCommand('underline');
      syncDomToPayload(true);
      syncActiveFormats();
    },
    toggleStrike: () => {
      safeExecCommand('strikeThrough');
      syncDomToPayload(true);
      syncActiveFormats();
    },
    toggleHighlight: () => {
      toggleInlineElement('mark');
      syncActiveFormats();
    },
    toggleTodo: () => {
      convertActiveBlock('todo');
      syncActiveFormats();
    },
    toggleQuote: () => {
      convertActiveBlock('blockquote');
      syncActiveFormats();
    },
    toggleBullet: () => {
      convertActiveBlock('ul');
      syncActiveFormats();
    },
    toggleOrderedList: () => {
      convertActiveBlock('ol');
      syncActiveFormats();
    },
    toggleCode: () => {
      toggleInlineElement('code');
      syncActiveFormats();
    },
    toggleCodeBlock: () => {
      toggleCodeBlock();
    },
    insertDivider: () => convertActiveBlock('hr', true),
    previewBg: setPreviewBg,
    setBg: (bg) => {
      setPreviewBg(null);
      update({ bg });
      localHistoryRef.current.lastPushAt = 0;
    },
    setTextColor: (color, commit) => applyTextColor(color, commit),
    setFontFamily: (fontFamily) => {
      update({ fontFamily });
      window.requestAnimationFrame(() => measureHeight());
    },
    setFontSize: (fontSize) => {
      update({ fontSize });
      window.requestAnimationFrame(() => measureHeight());
    },
    setTextAlign: (align) => applyTextAlign(align),
    setVerticalAlign: (verticalAlign) => update({ verticalAlign }),
    undo: () => runLocalUndo(false),
    redo: () => runLocalRedo(false),
    exportToFile: () => onExportToFile?.(lastSyncedTextRef.current || payload.text),
  };

  useEffect(() => {
    if (!editing || !editorHandleRef) return;
    const proxy: RichTextEditorHandle = {
      toggleHeading: () => actionsRef.current.toggleHeading(),
      setHeadingLevel: (lvl) => actionsRef.current.setHeadingLevel(lvl),
      toggleBold: () => actionsRef.current.toggleBold(),
      toggleItalic: () => actionsRef.current.toggleItalic(),
      toggleUnderline: () => actionsRef.current.toggleUnderline(),
      toggleStrike: () => actionsRef.current.toggleStrike(),
      toggleHighlight: () => actionsRef.current.toggleHighlight(),
      toggleTodo: () => actionsRef.current.toggleTodo(),
      toggleQuote: () => actionsRef.current.toggleQuote(),
      toggleBullet: () => actionsRef.current.toggleBullet(),
      toggleOrderedList: () => actionsRef.current.toggleOrderedList(),
      toggleCode: () => actionsRef.current.toggleCode(),
      toggleCodeBlock: () => actionsRef.current.toggleCodeBlock(),
      insertDivider: () => actionsRef.current.insertDivider(),
      setBg: (bg) => actionsRef.current.setBg(bg),
      previewBg: (bg) => actionsRef.current.previewBg(bg),
      setTextColor: (color, commit) => actionsRef.current.setTextColor(color, commit),
      setFontFamily: (family) => actionsRef.current.setFontFamily(family),
      setFontSize: (size) => actionsRef.current.setFontSize(size),
      setTextAlign: (align) => actionsRef.current.setTextAlign(align),
      setVerticalAlign: (vAlign) => actionsRef.current.setVerticalAlign(vAlign),
      undo: () => actionsRef.current.undo(),
      redo: () => actionsRef.current.redo(),
      exportToFile: () => actionsRef.current.exportToFile(),
    };
    editorHandleRef.current = proxy;
    return () => {
      if (editorHandleRef.current === proxy) editorHandleRef.current = null;
    };
  }, [editing, editorHandleRef]);

  const typographyStyle = {
    fontFamily: TEXT_FONT_STACKS[payload.fontFamily ?? 'sans'],
    fontSize: `${payload.fontSize ?? 14}px`,
    textAlign: payload.textAlign ?? 'left',
    '--ov-note-align': payload.textAlign ?? 'left',
  };
  const vAlignClass =
    payload.verticalAlign === 'middle'
      ? 'justify-center'
      : payload.verticalAlign === 'bottom'
        ? 'justify-end'
        : 'justify-start';

  const renderedNodes = useMemo(() => {
    if (editing || !payload.text.trim()) return [];
    const lines = normalizeMultilineAlignBlocks(payload.text).split('\n');
    const nodes: ReactNode[] = [];
    let i = 0;
    while (i < lines.length) {
      const line = lines[i]!;
      const openFence = /^(`{3,})(.*)$/.exec(line);
      if (openFence) {
        const fenceLen = openFence[1]!.length;
        const fenceLang = openFence[2]!.trim();
        const closeRe = new RegExp(`^\`{${fenceLen},}\\s*$`);
        const codeLines: string[] = [];
        i += 1;
        while (i < lines.length && !closeRe.test(lines[i]!)) {
          codeLines.push(lines[i]!);
          i += 1;
        }
        nodes.push(
          <pre
            key={`code-${i}`}
            className="ov-note-codeblock"
          >
            <code>
              <CodeText text={codeLines.join('\n')} language={fenceLang} />
            </code>
          </pre>,
        );
        i += 1;
        continue;
      }

      const { align: lineAlign, inner: lineContent } = parseAlignedLine(line);
      const lineAlignStyle = lineAlign ? { textAlign: lineAlign } : undefined;

      if (/^\s*---+\s*$/.test(lineContent)) {
        nodes.push(<hr key={`hr-${i}`} className="my-2 border-[var(--ov-border-subtle)]" />);
        i += 1;
        continue;
      }

      const inlineImgMatch = /^!\[([^\]]*)\]\(ov-att:\/\/([A-Za-z0-9_-]+)\)\s*$/.exec(lineContent);
      if (inlineImgMatch) {
        const alt = inlineImgMatch[1] ?? '';
        const attId = inlineImgMatch[2]!;
        const src = resolveImageUrl(attId);
        const figAlignClass =
          lineAlign === 'center' ? 'mx-auto' : lineAlign === 'right' ? 'ms-auto' : '';
        nodes.push(
          <figure key={`img-${i}`} className={`my-2 w-fit max-w-full overflow-hidden rounded-lg ${figAlignClass}`}>
            <img
              data-testid="canvas-inline-image"
              src={src}
              alt={alt}
              loading="lazy"
              draggable={false}
              onDoubleClick={(ev) => {
                ev.stopPropagation();
                onOpenLightbox?.(src, alt);
              }}
              className="block max-h-[420px] max-w-full rounded-lg object-contain"
            />
          </figure>,
        );
        i += 1;
        continue;
      }

      const todoMatch = /^(\s*[-*]\s+)\[([ xX])\] ?(.*)$/.exec(lineContent);
      if (todoMatch) {
        const lineIdx = i;
        const checked = todoMatch[2]!.toLowerCase() === 'x';
        nodes.push(
          <label
            key={`todo-${lineIdx}`}
            data-ov-align={lineAlign ?? undefined}
            style={lineAlignStyle}
            onMouseDown={(ev) => ev.stopPropagation()}
            onClick={(ev) => ev.stopPropagation()}
            className="flex items-start gap-2 py-0.5 leading-[1.65]"
          >
            <input
              type="checkbox"
              checked={checked}
              onChange={() => update({ text: toggleChecklistLine(payload.text, lineIdx) })}
              className="mt-1 shrink-0 accent-[var(--ov-log-info)]"
            />
            <span
              className={`min-w-0 flex-1 wrap-anywhere whitespace-pre-wrap ${checked ? 'line-through text-[var(--ov-muted)]' : ''}`}
            >
              {renderInline(todoMatch[3]!, `td-${lineIdx}`)}
            </span>
          </label>,
        );
        i += 1;
        continue;
      }

      const run = parseListRun(lines, i);
      if (run.lists.length) {
        run.lists.forEach((list, j) => nodes.push(renderList(list, `list-${i}-${j}`)));
        i = run.next;
        continue;
      }
      if (lineContent.startsWith('### ')) {
        nodes.push(
          <h3
            key={`h3-${i}`}
            data-ov-align={lineAlign ?? undefined}
            style={lineAlignStyle}
            className="mt-0.5 text-[1.08em] font-semibold leading-snug wrap-anywhere whitespace-pre-wrap text-[var(--ov-fg)]"
          >
            {renderInline(lineContent.slice(4), `h3-${i}`)}
          </h3>,
        );
      } else if (lineContent.startsWith('## ')) {
        nodes.push(
          <h2
            key={`h2-${i}`}
            data-ov-align={lineAlign ?? undefined}
            style={lineAlignStyle}
            className="mt-1 mb-0.5 text-[1.22em] font-semibold tracking-tight leading-snug wrap-anywhere whitespace-pre-wrap text-[var(--ov-fg)]"
          >
            {renderInline(lineContent.slice(3), `h2-${i}`)}
          </h2>,
        );
      } else if (lineContent.startsWith('# ')) {
        nodes.push(
          <h1
            key={`h1-${i}`}
            data-ov-align={lineAlign ?? undefined}
            style={lineAlignStyle}
            className="mb-1 text-[1.55em] font-bold tracking-tight leading-snug wrap-anywhere whitespace-pre-wrap text-[var(--ov-fg)]"
          >
            {renderInline(lineContent.slice(2), `h1-${i}`)}
          </h1>,
        );
      } else if (lineContent.startsWith('> ')) {
        nodes.push(
          <blockquote
            key={`bq-${i}`}
            data-ov-align={lineAlign ?? undefined}
            style={lineAlignStyle}
            className="border-s-2 border-[var(--ov-border)] ps-2.5 italic leading-[1.65] text-[var(--ov-muted)] wrap-anywhere whitespace-pre-wrap"
          >
            {renderInline(lineContent.slice(2), `bq-${i}`)}
          </blockquote>,
        );
      } else if (lineContent.trim() === '') {
        nodes.push(
          <div
            key={`sp-${i}`}
            data-ov-align={lineAlign ?? undefined}
            style={lineAlignStyle}
            className="min-h-[1.65em]"
            aria-hidden="true"
          />,
        );
      } else {
        nodes.push(
          <p
            key={`p-${i}`}
            data-ov-align={lineAlign ?? undefined}
            style={lineAlignStyle}
            className="wrap-anywhere whitespace-pre-wrap"
          >
            {renderInline(lineContent, `p-${i}`)}
          </p>,
        );
      }
      i += 1;
    }
    return nodes;
  }, [editing, onOpenLightbox, payload.text, resolveImageUrl, update]);

  if (editing) {
    return (
      <div
        ref={containerRef}
        style={bgStyle}
        className={`relative flex min-h-[32px] min-w-0 flex-1 flex-col rounded-xl ${vAlignClass} ${bgClass}`}
      >
        {bubblePos && (
          <div
            data-testid="canvas-selection-bubble"
            style={{ left: bubblePos.left, top: bubblePos.top }}
            onMouseDown={(ev) => {
              ev.preventDefault();
              ev.stopPropagation();
            }}
            className="absolute z-30 flex flex-col gap-1 rounded-xl border border-[var(--ov-border)] bg-[var(--ov-popover-bg)]/95 p-1 text-[11px] shadow-lg backdrop-blur-md"
          >
            <div className="flex items-center gap-0.5">
            <button
              type="button"
              aria-label={t('notes.fmt_h1')}
              title={t('notes.fmt_h1')}
              aria-pressed={Boolean(activeFormats.h1)}
              onClick={() => actionsRef.current.setHeadingLevel(1)}
              className={`ov-btn-ghost h-6 px-1.5 font-bold ${activeFormats.h1 ? 'bg-[var(--ov-accent-soft)] text-[var(--ov-fg)]' : ''}`}
            >
              H1
            </button>
            <button
              type="button"
              aria-label={t('notes.fmt_h2')}
              title={t('notes.fmt_h2')}
              aria-pressed={Boolean(activeFormats.h2)}
              onClick={() => actionsRef.current.setHeadingLevel(2)}
              className={`ov-btn-ghost h-6 px-1.5 font-semibold ${activeFormats.h2 ? 'bg-[var(--ov-accent-soft)] text-[var(--ov-fg)]' : ''}`}
            >
              H2
            </button>
            <button
              type="button"
              aria-label={t('notes.fmt_bold')}
              title={`${t('notes.fmt_bold')} (Ctrl+B)`}
              aria-pressed={Boolean(activeFormats.bold)}
              onClick={() => actionsRef.current.toggleBold()}
              className={`ov-btn-ghost h-6 px-1.5 font-bold ${activeFormats.bold ? 'bg-[var(--ov-accent-soft)] text-[var(--ov-fg)]' : ''}`}
            >
              B
            </button>
            <button
              type="button"
              aria-label={t('notes.fmt_italic')}
              title={`${t('notes.fmt_italic')} (Ctrl+I)`}
              aria-pressed={Boolean(activeFormats.italic)}
              onClick={() => actionsRef.current.toggleItalic()}
              className={`ov-btn-ghost h-6 px-1.5 italic ${activeFormats.italic ? 'bg-[var(--ov-accent-soft)] text-[var(--ov-fg)]' : ''}`}
            >
              I
            </button>
            <button
              type="button"
              aria-label={t('notes.fmt_underline')}
              title={`${t('notes.fmt_underline')} (Ctrl+U)`}
              aria-pressed={Boolean(activeFormats.underline)}
              onClick={() => actionsRef.current.toggleUnderline()}
              className={`ov-btn-ghost h-6 px-1.5 underline ${activeFormats.underline ? 'bg-[var(--ov-accent-soft)] text-[var(--ov-fg)]' : ''}`}
            >
              U
            </button>
            <button
              type="button"
              aria-label={t('notes.fmt_strike')}
              title={t('notes.fmt_strike')}
              aria-pressed={Boolean(activeFormats.strike)}
              onClick={() => actionsRef.current.toggleStrike()}
              className={`ov-btn-ghost h-6 px-1.5 line-through ${activeFormats.strike ? 'bg-[var(--ov-accent-soft)] text-[var(--ov-fg)]' : ''}`}
            >
              S
            </button>
            <button
              type="button"
              aria-label={t('notes.fmt_highlight')}
              title={t('notes.fmt_highlight')}
              aria-pressed={Boolean(activeFormats.highlight)}
              onClick={() => actionsRef.current.toggleHighlight()}
              className={`ov-btn-ghost h-6 px-1.5 ${activeFormats.highlight ? 'bg-[var(--ov-accent-soft)] text-[var(--ov-fg)]' : ''}`}
            >
              <mark className="rounded-sm bg-[var(--ov-hl-0-bg)] px-0.5 text-[var(--ov-hl-0-fg)]">A</mark>
            </button>
            <button
              type="button"
              data-testid="bubble-text-color-btn"
              aria-label={t('notes.fmt_text_color')}
              title={t('notes.fmt_text_color')}
              aria-expanded={bubbleColorOpen}
              onClick={() => setBubbleColorOpen((v) => !v)}
              className="ov-btn-ghost h-6 px-1.5"
            >
              <span className="flex flex-col items-center justify-center leading-none">
                <span className="text-[11px] font-semibold">A</span>
                <span
                  aria-hidden="true"
                  className="mt-[1px] h-[2px] w-3 rounded-full"
                  style={{
                    backgroundColor: resolveTextColorCss(activeFormats.textColor),
                  }}
                />
              </span>
            </button>
            <button
              type="button"
              aria-label={t('notes.fmt_code')}
              title={t('notes.fmt_code')}
              aria-pressed={Boolean(activeFormats.code)}
              onClick={() => actionsRef.current.toggleCode()}
              className={`ov-btn-ghost h-6 px-1.5 font-mono text-[10px] ${activeFormats.code ? 'bg-[var(--ov-accent-soft)] text-[var(--ov-fg)]' : ''}`}
            >
              {'</>'}
            </button>
            <button
              type="button"
              data-testid="bubble-link-btn"
              aria-label={t('notes.fmt_link')}
              title={`${t('notes.fmt_link')} (Ctrl+K)`}
              onClick={() => openInlineLinkPopover()}
              className="ov-btn-ghost inline-flex h-6 items-center justify-center px-1.5"
            >
              <IconLink size={12} />
            </button>
            </div>
            {bubbleColorOpen && (
              <div
                data-testid="bubble-text-color-swatches"
                className="flex items-center justify-between gap-1 border-t border-[var(--ov-border-subtle)] pt-1"
              >
                {TEXT_COLOR_KEYS.map((colorKey) => (
                  <button
                    key={colorKey}
                    type="button"
                    aria-label={t(`notes.text_color_${colorKey}`)}
                    title={t(`notes.text_color_${colorKey}`)}
                    aria-pressed={(activeFormats.textColor ?? 'default') === colorKey}
                    onClick={() => {
                      actionsRef.current.setTextColor(colorKey, true);
                      setBubbleColorOpen(false);
                    }}
                    className={`h-4 w-4 shrink-0 rounded-full border ${
                      (activeFormats.textColor ?? 'default') === colorKey
                        ? 'border-[var(--ov-fg)] ring-1 ring-[var(--ov-fg)]/40'
                        : 'border-[var(--ov-border)]'
                    }`}
                    style={{ backgroundColor: resolveTextColorCss(colorKey) }}
                  />
                ))}
              </div>
            )}
          </div>
        )}

        <div
          ref={editorRef}
          contentEditable
          suppressContentEditableWarning
          role="textbox"
          aria-multiline="true"
          aria-label={t('notes.text_placeholder')}
          data-testid="canvas-block-textarea"
          data-placeholder={suppressPlaceholder ? undefined : t('notes.text_placeholder')}
          onMouseDown={(ev) => {
            ev.stopPropagation();
            if (ev.button === 0) selectPastOverlays(ev.currentTarget);
            const target = ev.target as HTMLElement | null;
            if (target?.closest?.('[data-ov-img-remove="true"]')) {
              ev.preventDefault();
              const fig = target.closest('[data-ov-img="true"]');
              if (fig) {
                fig.remove();
                syncDomToPayload(true);
              }
              return;
            }
          }}
          onClick={(ev) => {
            if (!(ev.ctrlKey || ev.metaKey)) return;
            const anchor = (ev.target as HTMLElement | null)?.closest?.('a[data-ov-link="true"]') as HTMLAnchorElement | null;
            const href = anchor?.getAttribute('href') ?? '';
            if (href && isSafeExternalHttpUrl(href)) {
              ev.preventDefault();
              ev.stopPropagation();
              void systemClient.openExternalUrl(href);
            }
          }}
          onDoubleClick={(ev) => {
            const target = ev.target as HTMLElement | null;
            if (target?.tagName === 'IMG') {
              const fig = target.closest('[data-ov-img="true"]');
              const attId = fig?.getAttribute('data-att-id');
              if (attId && onOpenLightbox) {
                ev.stopPropagation();
                onOpenLightbox(resolveImageUrl(attId), fig?.getAttribute('data-alt') ?? '');
              }
            }
          }}
          onCompositionStart={() => {
            composingRef.current = true;
          }}
          onCompositionUpdate={() => {
            measureHeight();
            revealCaret();
          }}
          onCompositionEnd={() => {
            composingRef.current = false;
            gatherAtCaret();
            if (runLiveMarkdownTrigger()) return;
            syncDomToPayload(false);
          }}
          onInput={() => {
            revealCaret();
            if (composingRef.current) return;
            gatherAtCaret();
            if (runLiveMarkdownTrigger()) return;

            const el = editorRef.current;
            const sel = window.getSelection();
            const anchorEl =
              sel?.anchorNode?.nodeType === 1
                ? (sel.anchorNode as HTMLElement)
                : sel?.anchorNode?.parentElement;
            const inPre = Boolean(anchorEl?.closest('pre'));
            const item = el && sel && listItemAt(el, sel.anchorNode);
            const block = item ? listText(item) : el && sel ? findDirectBlock(el, sel.anchorNode) : null;
            const text = (block ? block.textContent : el?.textContent) ?? '';
            if (!inPre && block?.tagName !== 'PRE' && (text.trim() === '/' || text.endsWith(' /'))) {
              setSlashOpen(true);
              setSlashIndex(0);
            } else if (slashOpen) {
              setSlashOpen(false);
            }

            syncDomToPayload(false);
          }}
          onPaste={(ev) => {
            revealCaret();
            const images = pastedImages(ev.clipboardData);
            if (images.length > 0) {
              const hasText = lastSyncedTextRef.current.trim().length > 0 || (editorRef.current?.textContent ?? '').trim().length > 0;
              if ((!isEphemeralEmpty || hasText) && onPasteInlineImage) {
                ev.preventDefault();
                ev.stopPropagation();
                const el = editorRef.current;
                const sel = window.getSelection();
                let after: ChildNode | null =
                  el && sel ? (findDirectChild(el, sel.anchorNode) as ChildNode | null) : null;
                const land = async () => {
                  for (const image of images) {
                    const bytes = new Uint8Array(await image.arrayBuffer());
                    const res = await onPasteInlineImage(
                      bytes,
                      image.type || 'image/png',
                      image.name || 'image.png',
                    );
                    if (!res) return;
                    const targetRoot = editorRef.current;
                    if (!targetRoot) {
                      // Clicking elsewhere ended the edit meanwhile. The block still gets its picture.
                      onInlineImageAfterEdit?.(res.attachmentId);
                      continue;
                    }
                    const fig = createInlineImageFigure(
                      document,
                      res.attachmentId,
                      '',
                      resolveImageUrl(res.attachmentId),
                      () => measureHeight(),
                    );
                    const nextP = document.createElement('p');
                    nextP.appendChild(document.createElement('br'));
                    if (after && targetRoot.contains(after)) {
                      after.after(fig, nextP);
                    } else {
                      targetRoot.appendChild(fig);
                      targetRoot.appendChild(nextP);
                    }
                    after = nextP;
                    placeCaretAtStart(nextP);
                    syncDomToPayload(true);
                  }
                };
                const work = land();
                if (onTrackImport) onTrackImport(work);
                else void work;
                return;
              }
              return; // Empty ephemeral spot: let CanvasViewportStage create a standalone image block.
            }
            if (isEphemeralEmpty && Array.from(ev.clipboardData?.types ?? []).includes(CANVAS_CLIP_MIME)) {
              return; // Copied canvas blocks take the place of the empty typing spot.
            }
            const plain = (ev.clipboardData?.getData('text/plain') ?? '').replace(/\r\n?/g, '\n');
            if (plain.length > MAX_CANVAS_PAYLOAD_BYTES || !fitsCanvasPayload(JSON.stringify(plain))) {
              ev.preventDefault();
              ev.stopPropagation();
              onTextTooLarge?.();
              return;
            }
            if (isEphemeralEmpty && /^https?:\/\/\S+$/i.test(plain.trim()) && isSafeExternalHttpUrl(plain)) {
              return; // The stage turns a single address at an empty typing spot into a card.
            }
            const html = ev.clipboardData?.getData('text/html') ?? '';
            if (isEphemeralEmpty && copiedTable(html, plain)) {
              return; // Copied cells become a table block there.
            }
            ev.preventDefault();
            ev.stopPropagation();
            const el = editorRef.current;
            if (!el) return;
            const sel = window.getSelection();
            const anchorEl =
              sel?.anchorNode?.nodeType === 1
                ? (sel.anchorNode as HTMLElement)
                : sel?.anchorNode?.parentElement;
            const inPre = Boolean(anchorEl?.closest('pre'));
            if (!inPre && html) {
              const richMd = clipboardHtmlToMarkdown(html);
              if (
                richMd &&
                richMd.length <= MAX_CANVAS_PAYLOAD_BYTES &&
                fitsCanvasPayload(JSON.stringify(richMd))
              ) {
                insertRichMarkdownAtCaret(el, richMd);
                syncDomToPayload(true);
                return;
              }
            }
            if (plain) {
              insertPlainTextAtCaret(el, plain);
              syncDomToPayload(true);
            }
          }}
          onBlur={(ev) => {
            const next = ev.relatedTarget as Node | null;
            if (next && containerRef.current?.contains(next)) return;
            if (next instanceof HTMLElement && next.closest('[data-ov-bg-picker]') &&
                ev.currentTarget.closest('.ov-canvas-stage-root')?.contains(next)) return;
            setSlashOpen(false);
            setBubblePos(null);
            syncDomToPayload(false);
            onExitEdit();
          }}
          onKeyDown={(ev) => {
            if (
              ev.nativeEvent.isComposing ||
              ev.nativeEvent.keyCode === 229 ||
              ev.key === 'Process' ||
              composingRef.current
            ) {
              return;
            }
            // Handled below or by the browser, but in place by the next frame either way.
            if (CARET_KEYS.has(ev.key) || ((ev.ctrlKey || ev.metaKey) && /^Key[ZY]$/.test(ev.code))) revealCaret();
            if (
              ev.key === 'ArrowRight' &&
              !ev.shiftKey &&
              !ev.ctrlKey &&
              !ev.metaKey &&
              !ev.altKey
            ) {
              const el = editorRef.current;
              const sel = window.getSelection();
              if (el && sel && sel.rangeCount > 0 && sel.isCollapsed && el.contains(sel.anchorNode)) {
                const codeEl =
                  sel.anchorNode?.nodeType === 1
                    ? (sel.anchorNode as HTMLElement).closest('code')
                    : sel.anchorNode?.parentElement?.closest('code');
                if (
                  codeEl &&
                  el.contains(codeEl) &&
                  codeEl.parentElement?.tagName.toLowerCase() !== 'pre'
                ) {
                  const afterR = document.createRange();
                  afterR.setStart(sel.anchorNode!, sel.anchorOffset);
                  afterR.setEnd(codeEl, codeEl.childNodes.length);
                  const remaining = afterR.toString().replace(/\u200b/g, '');
                  const nextSib = codeEl.nextSibling;
                  const atTrailingEdge =
                    !nextSib ||
                    (nextSib.nodeType === 1 &&
                      (nextSib as HTMLElement).tagName.toLowerCase() === 'br' &&
                      !nextSib.nextSibling);
                  if (remaining === '' && atTrailingEdge && codeEl.parentNode) {
                    ev.preventDefault();
                    const zw = document.createTextNode('\u200b');
                    codeEl.parentNode.insertBefore(zw, nextSib);
                    const nr = document.createRange();
                    nr.setStart(zw, 1);
                    nr.collapse(true);
                    sel.removeAllRanges();
                    sel.addRange(nr);
                    syncActiveFormats();
                    return;
                  }
                }
              }
            }
            if (ev.key === 'Tab' && !ev.ctrlKey && !ev.metaKey && !ev.altKey) {
              ev.preventDefault();
              ev.stopPropagation();
              if (slashOpen) setSlashOpen(false);
              if (editorRef.current) {
                const sel = window.getSelection();
                if (sel && changeListLevel(editorRef.current, sel, ev.shiftKey)) {
                  commitListChange();
                } else if (ev.shiftKey) {
                  if (outdentActiveLine(editorRef.current)) syncDomToPayload(true);
                } else {
                  insertTabAtCaret(editorRef.current);
                  syncDomToPayload(true);
                }
              }
              return;
            }
            if (slashOpen) {
              if (ev.key === 'ArrowDown') {
                ev.preventDefault();
                ev.stopPropagation();
                setSlashIndex((idx) => (idx + 1) % slashItems.length);
                return;
              }
              if (ev.key === 'ArrowUp') {
                ev.preventDefault();
                ev.stopPropagation();
                setSlashIndex((idx) => (idx - 1 + slashItems.length) % slashItems.length);
                return;
              }
              if (ev.key === 'Enter') {
                ev.preventDefault();
                ev.stopPropagation();
                slashItems[slashIndex]?.run();
                return;
              }
              if (ev.key === 'Escape') {
                ev.preventDefault();
                ev.stopPropagation();
                setSlashOpen(false);
                return;
              }
            }
            if (ev.key === 'Enter' && !ev.shiftKey && !ev.ctrlKey && !ev.metaKey && !ev.altKey) {
              const el = editorRef.current;
              const sel = window.getSelection();
              const block = el && sel && sel.rangeCount > 0 ? findDirectBlock(el, sel.anchorNode) : null;
              if (el && sel && block) {
                if (block.getAttribute('data-ov-todo') === 'true') {
                  ev.preventDefault();
                  ev.stopPropagation();
                  const span = block.querySelector('.ov-todo-text') as HTMLElement | null;
                  if ((span?.textContent ?? '').trim() === '') {
                    const nextP = document.createElement('p');
                    nextP.appendChild(document.createElement('br'));
                    block.replaceWith(nextP);
                    placeCaretAtStart(nextP);
                  } else {
                    const nextRow = createTodoRow(document, false, '');
                    const nextSpan = nextRow.querySelector('.ov-todo-text') as HTMLElement | null;
                    if (span && sel.anchorNode && span.contains(sel.anchorNode) && sel.rangeCount > 0) {
                      const curRange = sel.getRangeAt(0);
                      if (!curRange.collapsed) curRange.deleteContents();
                      const tailRange = document.createRange();
                      tailRange.setStart(curRange.startContainer, curRange.startOffset);
                      tailRange.setEnd(span, span.childNodes.length);
                      const tailFrag = tailRange.extractContents();
                      // Splitting at an edge leaves an empty text node. Without a `<br>` the
                      // browser then types beside the span instead of in it.
                      if (!span.textContent) span.replaceChildren(document.createElement('br'));
                      if (nextSpan && tailFrag.textContent) nextSpan.replaceChildren(tailFrag);
                    }
                    block.after(nextRow);
                    if (nextSpan) placeCaretAtStart(nextSpan);
                  }
                  syncDomToPayload(true);
                  syncActiveFormats();
                  return;
                }
                if (block.tagName === 'H1' || block.tagName === 'H2' || block.tagName === 'H3') {
                  if (sel.anchorNode && block.contains(sel.anchorNode)) {
                    ev.preventDefault();
                    ev.stopPropagation();
                    const curRange = sel.getRangeAt(0);
                    if (!curRange.collapsed) curRange.deleteContents();
                    const beforeRange = document.createRange();
                    beforeRange.setStart(block, 0);
                    beforeRange.setEnd(curRange.startContainer, curRange.startOffset);
                    const atStart = beforeRange.toString().length === 0;
                    const hasContent = (block.textContent ?? '').length > 0;
                    if (atStart && hasContent) {
                      const emptyP = document.createElement('p');
                      emptyP.appendChild(document.createElement('br'));
                      block.before(emptyP);
                      placeCaretAtStart(block);
                    } else {
                      const tailRange = document.createRange();
                      tailRange.setStart(curRange.startContainer, curRange.startOffset);
                      tailRange.setEnd(block, block.childNodes.length);
                      const tailFrag = tailRange.extractContents();
                      if (!block.hasChildNodes()) block.appendChild(document.createElement('br'));
                      const nextP = document.createElement('p');
                      nextP.appendChild(tailFrag);
                      if (!nextP.hasChildNodes() || (nextP.textContent ?? '').length === 0 && !nextP.querySelector('br')) {
                        nextP.appendChild(document.createElement('br'));
                      }
                      block.after(nextP);
                      placeCaretAtStart(nextP);
                    }
                    syncDomToPayload(true);
                    syncActiveFormats();
                    return;
                  }
                }
                if (block.tagName === 'BLOCKQUOTE' && (block.textContent ?? '').trim() === '') {
                  ev.preventDefault();
                  ev.stopPropagation();
                  const nextP = document.createElement('p');
                  nextP.appendChild(document.createElement('br'));
                  block.replaceWith(nextP);
                  placeCaretAtStart(nextP);
                  syncDomToPayload(true);
                  syncActiveFormats();
                  return;
                }
                if (block.matches('ul,ol') && enterListItem(el, sel)) {
                  ev.preventDefault();
                  ev.stopPropagation();
                  commitListChange();
                  return;
                }
                if (block.tagName === 'PRE') {
                  ev.preventDefault();
                  ev.stopPropagation();
                  const codeEl = (block.querySelector('code') as HTMLElement | null) ?? block;
                  const curRange = sel.getRangeAt(0);
                  if (!curRange.collapsed) curRange.deleteContents();
                  const beforeRange = document.createRange();
                  beforeRange.setStart(codeEl, 0);
                  beforeRange.setEnd(curRange.startContainer, curRange.startOffset);
                  const afterRange = document.createRange();
                  afterRange.setStart(curRange.startContainer, curRange.startOffset);
                  afterRange.setEnd(codeEl, codeEl.childNodes.length);
                  const beforeCode = beforeRange.toString();
                  const afterCode = afterRange.toString();
                  if (afterCode.length === 0 && /\n[\t ]*$/.test(beforeCode)) {
                    const trimmed = beforeCode.replace(/\n[\t ]*$/, '');
                    codeEl.textContent = trimmed;
                    if (!trimmed) codeEl.appendChild(document.createElement('br'));
                    const nextP = document.createElement('p');
                    nextP.appendChild(document.createElement('br'));
                    block.after(nextP);
                    placeCaretAtStart(nextP);
                  } else {
                    const lastNl = beforeCode.lastIndexOf('\n');
                    const curLineBefore = beforeCode.slice(lastNl + 1);
                    const codeIndent = /^[\t ]+/.exec(curLineBefore)?.[0] ?? '';
                    const insertStr = `\n${codeIndent}`;
                    const nextRange = document.createRange();
                    if (curRange.startContainer.nodeType === 3) {
                      const tn = curRange.startContainer as Text;
                      const off = curRange.startOffset;
                      tn.insertData(off, insertStr);
                      nextRange.setStart(tn, off + insertStr.length);
                    } else {
                      const tn = document.createTextNode(insertStr);
                      curRange.insertNode(tn);
                      nextRange.setStart(tn, tn.length);
                    }
                    // Ensure Chromium displays a trailing empty line immediately on Enter.
                    if (afterCode.length === 0 && codeIndent.length === 0 && !codeEl.querySelector('br:last-child')) {
                      codeEl.appendChild(document.createElement('br'));
                    }
                    nextRange.collapse(true);
                    sel.removeAllRanges();
                    sel.addRange(nextRange);
                  }
                  syncDomToPayload(true);
                  syncActiveFormats();
                  return;
                }
                if (
                  (block.tagName === 'P' || block.tagName === 'DIV') &&
                  block.getAttribute('data-ov-todo') !== 'true'
                ) {
                  const fullText = (block.textContent ?? '').replace(/\u00a0/g, ' ');
                  const fullIndent = /^[\t ]+/.exec(fullText)?.[0] ?? '';
                  if (fullIndent.length > 0) {
                    if (fullText.trim() === '') {
                      // Second Enter on whitespace-only indented line exits back to column 0.
                      ev.preventDefault();
                      ev.stopPropagation();
                      block.replaceChildren(document.createElement('br'));
                      placeCaretAtStart(block);
                      syncDomToPayload(true);
                      syncActiveFormats();
                      return;
                    }
                    const curRange = sel.getRangeAt(0);
                    const beforeRange = document.createRange();
                    beforeRange.setStart(block, 0);
                    beforeRange.setEnd(curRange.startContainer, curRange.startOffset);
                    const beforeText = beforeRange.toString().replace(/\u00a0/g, ' ');
                    const beforeIndent = /^[\t ]+/.exec(beforeText)?.[0] ?? '';
                    if (beforeText.trim().length > 0 && beforeIndent.length > 0) {
                      ev.preventDefault();
                      ev.stopPropagation();
                      if (!curRange.collapsed) curRange.deleteContents();
                      const tailRange = document.createRange();
                      tailRange.setStart(curRange.startContainer, curRange.startOffset);
                      tailRange.setEnd(block, block.childNodes.length);
                      const tailFrag = tailRange.extractContents();
                      if (!block.hasChildNodes()) block.appendChild(document.createElement('br'));
                      const nextP = document.createElement('p');
                      const indentNode = document.createTextNode(beforeIndent);
                      nextP.appendChild(indentNode);
                      nextP.appendChild(tailFrag);
                      if ((nextP.textContent ?? '') === beforeIndent) {
                        nextP.appendChild(document.createElement('br'));
                      }
                      block.after(nextP);
                      const nextRange = document.createRange();
                      nextRange.setStart(indentNode, beforeIndent.length);
                      nextRange.collapse(true);
                      sel.removeAllRanges();
                      sel.addRange(nextRange);
                      syncDomToPayload(true);
                      syncActiveFormats();
                      return;
                    }
                  }
                }
              } else if (el && sel && sel.rangeCount > 0 && !block) {
                const directNode = findDirectChild(el, sel.anchorNode);
                if (directNode && directNode.nodeType === 3) {
                  const raw = directNode.textContent ?? '';
                  const beforeText = raw.slice(0, sel.anchorOffset).replace(/\u00a0/g, ' ');
                  const afterText = raw.slice(sel.anchorOffset);
                  const beforeIndent = /^[\t ]+/.exec(beforeText)?.[0] ?? '';
                  if (beforeText.trim().length > 0 && beforeIndent.length > 0) {
                    ev.preventDefault();
                    ev.stopPropagation();
                    const firstP = document.createElement('p');
                    firstP.appendChild(document.createTextNode(beforeText));
                    const nextP = document.createElement('p');
                    const indentNode = document.createTextNode(beforeIndent);
                    nextP.appendChild(indentNode);
                    if (afterText) nextP.appendChild(document.createTextNode(afterText));
                    else nextP.appendChild(document.createElement('br'));
                    directNode.replaceWith(firstP, nextP);
                    const nextRange = document.createRange();
                    nextRange.setStart(indentNode, beforeIndent.length);
                    nextRange.collapse(true);
                    sel.removeAllRanges();
                    sel.addRange(nextRange);
                    syncDomToPayload(true);
                    syncActiveFormats();
                    return;
                  }
                }
              }
            }
            if (ev.key === 'Backspace' && !ev.ctrlKey && !ev.metaKey && !ev.altKey) {
              const el = editorRef.current;
              const sel = window.getSelection();
              const block =
                el && sel && sel.rangeCount > 0 && sel.isCollapsed
                  ? findDirectBlock(el, sel.anchorNode)
                  : null;
              if (el && sel && block) {
                const isTodo = block.getAttribute('data-ov-todo') === 'true';
                const isUnwrappable =
                  isTodo ||
                  block.tagName === 'H1' ||
                  block.tagName === 'H2' ||
                  block.tagName === 'H3' ||
                  block.tagName === 'BLOCKQUOTE';
                if (isUnwrappable) {
                  const textContainer = (isTodo ? block.querySelector('.ov-todo-text') : block) as HTMLElement | null;
                  if (textContainer && isCaretAtStartOfElement(textContainer, sel)) {
                    ev.preventDefault();
                    ev.stopPropagation();
                    const nextP = document.createElement('p');
                    while (textContainer.firstChild) {
                      nextP.appendChild(textContainer.firstChild);
                    }
                    if (!nextP.hasChildNodes()) nextP.appendChild(document.createElement('br'));
                    block.replaceWith(nextP);
                    placeCaretAtStart(nextP);
                    syncDomToPayload(true);
                    syncActiveFormats();
                    return;
                  }
                } else if (block.tagName === 'UL' || block.tagName === 'OL') {
                  const li = listItemAt(el, sel.anchorNode);
                  if (li && isCaretAtStartOfElement(li, sel)) {
                    ev.preventDefault();
                    ev.stopPropagation();
                    changeListLevel(el, sel, true);
                    commitListChange();
                    return;
                  }
                } else if (block.tagName === 'PRE' && (block.textContent ?? '').trim() === '') {
                  ev.preventDefault();
                  ev.stopPropagation();
                  const nextP = document.createElement('p');
                  nextP.appendChild(document.createElement('br'));
                  block.replaceWith(nextP);
                  placeCaretAtStart(nextP);
                  syncDomToPayload(true);
                  syncActiveFormats();
                  return;
                }
              }
            }
            if (ev.key === 'Escape') {
              ev.stopPropagation();
              syncDomToPayload(false);
              onExitEdit();
              return;
            }
            if ((ev.ctrlKey || ev.metaKey) && !ev.altKey) {
              const k = ev.key.toLowerCase();
              if (k === 'z' || ev.code === 'KeyZ') {
                ev.preventDefault();
                ev.stopPropagation();
                if (ev.shiftKey) runLocalRedo(true);
                else runLocalUndo(true);
                return;
              }
              if (k === 'y' || ev.code === 'KeyY') {
                ev.preventDefault();
                ev.stopPropagation();
                runLocalRedo(true);
                return;
              }
              if (k === 'b' && !ev.shiftKey) {
                ev.preventDefault();
                actionsRef.current.toggleBold();
                return;
              }
              if (k === 'i' && !ev.shiftKey) {
                ev.preventDefault();
                actionsRef.current.toggleItalic();
                return;
              }
              if (k === 'u' && !ev.shiftKey) {
                ev.preventDefault();
                actionsRef.current.toggleUnderline();
                return;
              }
              if (k === 'h' && ev.shiftKey) {
                ev.preventDefault();
                actionsRef.current.toggleHighlight();
                return;
              }
              if (k === 'k' && !ev.shiftKey) {
                ev.preventDefault();
                ev.stopPropagation();
                openInlineLinkPopover();
                return;
              }
              if (ev.shiftKey) {
                if (ev.code === 'Digit7') {
                  ev.preventDefault();
                  actionsRef.current.toggleOrderedList();
                  return;
                }
                if (ev.code === 'Digit8') {
                  ev.preventDefault();
                  actionsRef.current.toggleBullet();
                  return;
                }
                if (ev.code === 'Digit9') {
                  ev.preventDefault();
                  actionsRef.current.toggleTodo();
                  return;
                }
                if (k === 'l') {
                  ev.preventDefault();
                  actionsRef.current.setTextAlign('left');
                  return;
                }
                if (k === 'e') {
                  ev.preventDefault();
                  actionsRef.current.setTextAlign('center');
                  return;
                }
                if (k === 'r') {
                  ev.preventDefault();
                  actionsRef.current.setTextAlign('right');
                  return;
                }
                if (k === 'j') {
                  ev.preventDefault();
                  actionsRef.current.setTextAlign('justify');
                  return;
                }
              }
            }
          }}
          style={typographyStyle}
          className="ov-canvas-bare-input ov-wysiwyg-editor ov-note-lists min-h-[32px] w-full bg-transparent px-2.5 py-1.5 leading-[1.65] text-[var(--ov-fg)] outline-none"
        />

        {linkPopover && (
          <div
            ref={linkPopoverRef}
            role="dialog"
            aria-label={t('notes.link_popover_title')}
            data-testid="canvas-inline-link-popover"
            onMouseDown={(ev) => ev.stopPropagation()}
            onKeyDown={(ev) => {
              if (ev.key === 'Escape') {
                ev.preventDefault();
                ev.stopPropagation();
                setLinkPopover(null);
                editorRef.current?.focus({ preventScroll: true });
              } else if (ev.key === 'Enter' && !ev.nativeEvent.isComposing) {
                ev.preventDefault();
                ev.stopPropagation();
                const rawUrl = linkPopover.url.trim();
                const normalized = /^[a-z][a-z0-9+.-]*:/i.test(rawUrl)
                  ? rawUrl
                  : rawUrl.includes('.')
                    ? `https://${rawUrl}`
                    : rawUrl;
                let safe = false;
                try {
                  const parsed = new URL(normalized);
                  safe = parsed.protocol === 'http:' || parsed.protocol === 'https:';
                } catch {
                  safe = false;
                }
                if (!safe) {
                  setLinkPopover((prev) =>
                    prev ? { ...prev, error: t('notes.link_invalid_url') } : null,
                  );
                  return;
                }
                const el = editorRef.current;
                if (!el) return;
                const displayText = linkPopover.label.trim() || normalized;
                if (linkPopover.editingAnchor && el.contains(linkPopover.editingAnchor)) {
                  linkPopover.editingAnchor.setAttribute('href', normalized);
                  linkPopover.editingAnchor.textContent = displayText;
                  placeCaretAfterNode(linkPopover.editingAnchor);
                } else {
                  const a = document.createElement('a');
                  a.setAttribute('data-ov-link', 'true');
                  a.setAttribute('href', normalized);
                  a.setAttribute('rel', 'noopener noreferrer');
                  a.textContent = displayText;
                  const sel = window.getSelection();
                  if (linkPopover.savedRange && el.contains(linkPopover.savedRange.commonAncestorContainer)) {
                    sel?.removeAllRanges();
                    sel?.addRange(linkPopover.savedRange);
                    linkPopover.savedRange.deleteContents();
                    linkPopover.savedRange.insertNode(a);
                  } else {
                    el.appendChild(a);
                  }
                  placeCaretAfterNode(a);
                }
                setLinkPopover(null);
                syncDomToPayload(true);
                el.focus({ preventScroll: true });
              }
            }}
            className="ov-popover absolute start-2 top-full z-40 mt-1 flex w-64 max-w-[calc(100vw-2rem)] flex-col gap-2 rounded-xl p-2.5 text-xs shadow-xl"
          >
            <input
              ref={linkUrlInputRef}
              type="text"
              data-testid="canvas-inline-link-url"
              aria-label={t('notes.link_url_label')}
              placeholder={t('notes.link_url_placeholder')}
              value={linkPopover.url}
              onChange={(ev) =>
                setLinkPopover((prev) =>
                  prev ? { ...prev, url: ev.target.value, error: null } : null,
                )
              }
              className="min-w-0 rounded-md border border-[var(--ov-border)] bg-[var(--ov-bg)] px-2 py-1 text-xs text-[var(--ov-fg)] outline-none focus:border-[var(--ov-log-info)]"
            />
            <input
              type="text"
              data-testid="canvas-inline-link-label"
              aria-label={t('notes.link_text_label')}
              placeholder={t('notes.link_text_placeholder')}
              value={linkPopover.label}
              onChange={(ev) =>
                setLinkPopover((prev) => (prev ? { ...prev, label: ev.target.value } : null))
              }
              className="min-w-0 rounded-md border border-[var(--ov-border)] bg-[var(--ov-bg)] px-2 py-1 text-xs text-[var(--ov-fg)] outline-none focus:border-[var(--ov-log-info)]"
            />
            {linkPopover.error && (
              <p role="alert" className="text-[11px] text-[var(--ov-danger)]">
                {linkPopover.error}
              </p>
            )}
            <div className="flex flex-wrap items-center justify-end gap-1.5">
              {linkPopover.editingAnchor && (
                <button
                  type="button"
                  data-testid="canvas-inline-link-remove"
                  onClick={() => {
                    const el = editorRef.current;
                    if (linkPopover.editingAnchor && el?.contains(linkPopover.editingAnchor)) {
                      const txt = document.createTextNode(linkPopover.editingAnchor.textContent ?? '');
                      linkPopover.editingAnchor.replaceWith(txt);
                      placeCaretAfterNode(txt);
                      syncDomToPayload(true);
                    }
                    setLinkPopover(null);
                    el?.focus({ preventScroll: true });
                  }}
                  className="ov-btn-ghost me-auto h-6 px-2 text-[11px] text-[var(--ov-danger)]"
                >
                  {t('notes.link_remove')}
                </button>
              )}
              <button
                type="button"
                onClick={() => {
                  setLinkPopover(null);
                  editorRef.current?.focus({ preventScroll: true });
                }}
                className="ov-btn-ghost h-6 px-2 text-[11px]"
              >
                {t('editor.dirty_cancel')}
              </button>
              <button
                type="button"
                data-testid="canvas-inline-link-apply"
                onClick={() => {
                  const rawUrl = linkPopover.url.trim();
                  const normalized = /^[a-z][a-z0-9+.-]*:/i.test(rawUrl)
                    ? rawUrl
                    : rawUrl.includes('.')
                      ? `https://${rawUrl}`
                      : rawUrl;
                  let safe = false;
                  try {
                    const parsed = new URL(normalized);
                    safe = parsed.protocol === 'http:' || parsed.protocol === 'https:';
                  } catch {
                    safe = false;
                  }
                  if (!safe) {
                    setLinkPopover((prev) =>
                      prev ? { ...prev, error: t('notes.link_invalid_url') } : null,
                    );
                    return;
                  }
                  const el = editorRef.current;
                  if (!el) return;
                  const displayText = linkPopover.label.trim() || normalized;
                  if (linkPopover.editingAnchor && el.contains(linkPopover.editingAnchor)) {
                    linkPopover.editingAnchor.setAttribute('href', normalized);
                    linkPopover.editingAnchor.textContent = displayText;
                    placeCaretAfterNode(linkPopover.editingAnchor);
                  } else {
                    const a = document.createElement('a');
                    a.setAttribute('data-ov-link', 'true');
                    a.setAttribute('href', normalized);
                    a.setAttribute('rel', 'noopener noreferrer');
                    a.textContent = displayText;
                    const sel = window.getSelection();
                    if (linkPopover.savedRange && el.contains(linkPopover.savedRange.commonAncestorContainer)) {
                      sel?.removeAllRanges();
                      sel?.addRange(linkPopover.savedRange);
                      linkPopover.savedRange.deleteContents();
                      linkPopover.savedRange.insertNode(a);
                    } else {
                      el.appendChild(a);
                    }
                    placeCaretAfterNode(a);
                  }
                  setLinkPopover(null);
                  syncDomToPayload(true);
                  el.focus({ preventScroll: true });
                }}
                className="h-6 rounded-md bg-[var(--ov-fg)] px-2.5 text-[11px] font-medium text-[var(--ov-bg)]"
              >
                {t('notes.link_apply')}
              </button>
            </div>
          </div>
        )}

        {slashOpen && (
          <div
            role="menu"
            aria-label={t('notes.slash_placeholder')}
            data-testid="canvas-slash-menu"
            onMouseDown={(ev) => {
              ev.preventDefault();
              ev.stopPropagation();
            }}
            className={`ov-popover absolute start-2 z-30 flex max-h-64 w-48 flex-col overflow-y-auto rounded-xl p-1 text-xs shadow-xl ${
              slashAbove ? 'bottom-full mb-1' : 'top-full mt-1'
            }`}
          >
            <div className="px-2 py-1 text-[10px] font-semibold uppercase tracking-wider text-[var(--ov-muted)]">
              {t('notes.slash_placeholder')}
            </div>
            {slashItems.map((item, idx) => (
              <button
                key={item.id}
                type="button"
                role="menuitem"
                data-testid={`canvas-slash-item-${item.id}`}
                onClick={item.run}
                className={`ov-menu-item gap-2.5 rounded-lg py-1.5 ${
                  idx === slashIndex ? 'bg-[var(--ov-popover-hover)]' : ''
                }`}
              >
                <span className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded bg-[var(--ov-surface)] text-[11px] text-[var(--ov-muted)]">
                  {item.glyph}
                </span>
                <span className="min-w-0 truncate">{t(item.labelKey)}</span>
              </button>
            ))}
          </div>
        )}
      </div>
    );
  }

  if (!payload.text.trim()) {
    return (
      <div
        ref={containerRef}
        style={{ ...typographyStyle, ...bgStyle }}
        className={`flex min-h-[32px] min-w-0 flex-1 select-none flex-col rounded-xl px-2.5 py-1.5 leading-[1.65] text-[var(--ov-muted)]/60 ${vAlignClass} ${bgClass}`}
      >
        {t('notes.text_placeholder')}
      </div>
    );
  }

  return (
    <div
      ref={containerRef}
      data-testid="canvas-richtext-rendered"
      style={{ ...typographyStyle, ...bgStyle }}
      className={`ov-note-lists flex min-h-[32px] min-w-0 flex-1 select-none flex-col rounded-xl px-2.5 py-1.5 leading-[1.65] text-[var(--ov-fg)] [tab-size:4] ${vAlignClass} ${bgClass}`}
    >
      {renderedNodes}
    </div>
  );
});
