import type { MutableRefObject, ReactNode } from 'react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { closeHistory, history, redo, redoDepth, undo, undoDepth } from 'prosemirror-history';
import { keydownHandler } from 'prosemirror-keymap';
import { EditorState, NodeSelection, Selection, TextSelection, type Command, type Transaction } from 'prosemirror-state';
import { EditorView, type NodeViewConstructor } from 'prosemirror-view';
import { buildNotesAssetUrl } from '../../../services/assets';
import { systemClient } from '../../../services/systemClient';
import { DISMISS_PRIORITY, registerDismissible } from '../../../utils/shortcut';
import { IconCheckSquare, IconImage, IconLink } from '../../Icons';
import {
  fitsCanvasPayload,
  isSafeExternalHttpUrl,
  MAX_CANVAS_PAYLOAD_BYTES,
  normalizeTextColorValue,
  safeJsonParse,
  TEXT_COLOR_KEYS,
  type TextAlignKind,
  type TextCardBg,
} from '../blockSchemas';
import { CANVAS_CLIP_MIME, copiedTable, pastedImages } from '../canvasClipboard';
import { resolveTextColorCss } from '../ColorSpectrumPicker';
import { looksLikeMarkdown, markdownToDoc } from '../markdownToDoc';
import { docToText, isEmptyDoc, isSafeHttpUrl, noteAttachmentIds } from '../noteDoc';
import { DEFAULT_TEXT_STYLE, parseTextPayload, rememberTextPayload, type TextBlockPayload, type TextBlockStyle } from '../textPayload';
import { htmlToDoc } from './htmlToDoc';
import {
  activeFormats as formatsOf,
  insertDivider,
  insertImage,
  markRange,
  noteKeys,
  ownStep,
  pasteDoc,
  pasteText,
  setAlign,
  setColor,
  setLineKind,
  toggleCode,
  toggleCodeBlock,
  toggleFormat,
  toggleHighlight,
  typedTrigger,
  withoutForeignImages,
  type LineKind,
} from './noteCommands';
import { editorDoc, noteSchema, storedDoc } from './noteSchema';
import { noteLook } from './noteLook';
import type { ActiveTextFormats, RichTextBlockProps, RichTextEditorHandle } from './RichTextBlock';

const { nodes, marks } = noteSchema;

/** The editor behind an element, for tests: they cannot press keys as a browser does. */
const views = new WeakMap<Element, EditorView>();
export const noteEditorOf = (el: Element): EditorView | undefined => views.get(el);

/**
 * While text is selected with the mouse nothing may lie between the pointer and the note: over a
 * toolbar the editor would find no text under the pointer.
 */
function selectPastOverlays(editor: HTMLElement): void {
  const root = editor.closest<HTMLElement>('.ov-canvas-stage-root');
  if (!root) return;
  root.dataset.selectingText = 'true';
  // Pressing on text that is already selected drags it, and then no mouseup follows.
  const ends = ['mouseup', 'dragstart', 'blur'];
  const done = () => {
    delete root.dataset.selectingText;
    for (const type of ends) window.removeEventListener(type, done, true);
  };
  for (const type of ends) window.addEventListener(type, done, true);
}

/**
 * The browser reports a moved caret a moment after it has moved. A command that follows at once
 * would still act on the former place.
 */
function takeSelection(view: EditorView): void {
  const sel = window.getSelection();
  const { selection, doc } = view.state;
  if (view.composing || !view.hasFocus() || !(selection instanceof TextSelection)) return;
  if (!sel?.anchorNode || !sel.focusNode || !view.dom.contains(sel.anchorNode) || !view.dom.contains(sel.focusNode)) return;
  const anchor = view.posAtDOM(sel.anchorNode, sel.anchorOffset);
  const head = view.posAtDOM(sel.focusNode, sel.focusOffset);
  if (anchor === selection.anchor && head === selection.head) return;
  const next = TextSelection.between(doc.resolve(anchor), doc.resolve(head));
  if (!next.eq(selection)) view.dispatch(view.state.tr.setSelection(next));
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

/**
 * Long lines of code scroll inside their block. The caret is brought into view there first, or
 * the page would move by the whole length of the line and leave the note behind.
 */
function caretInView(root: HTMLElement): { left: number; top: number; right: number; bottom: number } | null {
  let caret = caretRect(root);
  if (!caret || caret.height <= 0) return null;
  const at = window.getSelection()?.focusNode;
  const code = (at instanceof Element ? at : at?.parentElement)?.closest('pre');
  if (!code || !root.contains(code)) return caret;
  const box = code.getBoundingClientRect();
  // Scroll offsets ignore the zoom of the page, rectangles on screen include it.
  const zoom = code.offsetWidth > 0 && box.width > 0 ? box.width / code.offsetWidth : 1;
  const inset = 12 * zoom;
  const beyond = Math.max(0, caret.right - (box.right - inset)) || Math.min(0, caret.left - (box.left + inset));
  if (beyond) {
    code.scrollLeft += beyond / zoom;
    caret = caretRect(root) ?? caret;
  }
  const within = (x: number) => Math.min(box.right, Math.max(box.left, x));
  return { left: within(caret.left), top: caret.top, right: within(caret.right), bottom: caret.bottom };
}

const runKeys = keydownHandler(noteKeys);

const styleOf = (state: EditorState) => state.doc.attrs as TextBlockStyle;

interface SlashItem {
  id: string;
  labelKey: string;
  glyph: ReactNode;
  command?: Command;
  run?: () => void;
}

interface LinkPopover {
  url: string;
  label: string;
  shown: string;
  error: string | null;
  editing: boolean;
  from: number;
  to: number;
}

/** Writing in a note. Loaded when a note is first edited, never for reading a page. */
export default function RichTextEditor({
  pageId,
  payloadJson,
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
  const viewRef = useRef<EditorView | null>(null);
  const payload = useMemo(() => parseTextPayload(payloadJson), [payloadJson]);
  const [previewBg, setPreviewBg] = useState<TextCardBg | null>(null);
  const look = noteLook({ ...payload, bg: previewBg ?? payload.bg });

  const [bubblePos, setBubblePos] = useState<{ left: number; top: number } | null>(null);
  const [bubbleColorOpen, setBubbleColorOpen] = useState(false);
  const [activeFormats, setActiveFormats] = useState<ActiveTextFormats>({});
  const [slashOpen, setSlashOpen] = useState(false);
  const [slashAbove, setSlashAbove] = useState(false);
  const [slashIndex, setSlashIndex] = useState(0);
  const [linkPopover, setLinkPopover] = useState<LinkPopover | null>(null);
  const linkUrlInputRef = useRef<HTMLInputElement | null>(null);
  const linkPopoverRef = useRef<HTMLDivElement | null>(null);

  // Read by the editor, which is set up once.
  const props = useRef({
    isEphemeralEmpty, onActiveFormatsChange, onCanvasUndo, onCanvasRedo, onLocalHistoryChange, onChangePayload, onExitEdit,
    onExportToFile, onAutoHeight, onRevealCaret, onTextTooLarge, onPasteInlineImage, onInlineImageAfterEdit, onTrackImport,
  });
  props.current = {
    isEphemeralEmpty, onActiveFormatsChange, onCanvasUndo, onCanvasRedo, onLocalHistoryChange, onChangePayload, onExitEdit,
    onExportToFile, onAutoHeight, onRevealCaret, onTextTooLarge, onPasteInlineImage, onInlineImageAfterEdit, onTrackImport,
  };

  /** The stored note as it came in, and as this editor last wrote it. */
  const [first] = useState(() => receive(payloadJson));
  const received = useRef(first);
  const lastJson = useRef(payloadJson);
  /** The next change by typing starts an undo step of its own. */
  const sealed = useRef(false);
  const colorDrag = useRef<Transaction | null>(null);
  const formatsJson = useRef('');
  /** Pictures of this page. Others may be pasted as text only. */
  const ownImages = useRef(new Set(noteAttachmentIds(payloadJson)));
  /** Where pictures still being stored will go, kept up to date while the note changes. */
  const imageSpots = useRef(new Set<{ pos: number }>());

  const revealFrame = useRef<number | null>(null);
  // Not for the mouse, which only reaches what is in view, and not for scrolling away to look.
  const revealCaret = useCallback(() => {
    if (revealFrame.current !== null) return;
    revealFrame.current = window.requestAnimationFrame(() => {
      revealFrame.current = null;
      const caret = editorRef.current && caretInView(editorRef.current);
      if (caret) props.current.onRevealCaret?.(caret);
    });
  }, []);
  useEffect(() => () => {
    if (revealFrame.current !== null) window.cancelAnimationFrame(revealFrame.current);
  }, []);

  const measureHeight = useCallback(() => {
    const el = editorRef.current;
    if (!el) return;
    const outer = el.closest<HTMLElement>('[data-block-id]')?.offsetHeight ?? 0;
    const h = Math.max(el.offsetHeight, el.scrollHeight, outer);
    if (h <= 0) return;
    let next = Math.max(36, Math.ceil(h));
    // Keep manually resized middle/bottom-aligned cards from collapsing while editing.
    const state = viewRef.current?.state;
    const box = containerRef.current?.offsetHeight ?? 0;
    if (state && styleOf(state).verticalAlign !== 'top' && box > next) next = box;
    props.current.onAutoHeight?.(next);
  }, []);

  useEffect(() => {
    const el = containerRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => measureHeight());
    observer.observe(el);
    return () => observer.disconnect();
  }, [measureHeight]);

  const showFormats = useCallback((state: EditorState) => {
    const next = formatsOf(state);
    const json = JSON.stringify(next);
    if (json === formatsJson.current) return;
    formatsJson.current = json;
    setActiveFormats(next);
    props.current.onActiveFormatsChange?.(next);
  }, []);

  const showHistory = useCallback((state: EditorState) => {
    props.current.onLocalHistoryChange?.({ canUndo: undoDepth(state) > 0, canRedo: redoDepth(state) > 0 });
  }, []);

  /** What is stored for a state of the editor. */
  const payloadOf = useCallback((state: EditorState): { json: string; payload: TextBlockPayload } => {
    const { json: base, doc, rest, payload: before } = received.current;
    // Back at the start: exactly the bytes that came in, with nothing added.
    if (undoDepth(state) === 0 && state.doc.eq(doc)) return { json: base, payload: before };
    const style = Object.fromEntries(Object.keys(DEFAULT_TEXT_STYLE).map((key) => [key, state.doc.attrs[key] as unknown]));
    const written = storedDoc(state.doc);
    const json = `{"doc":${written.json},${JSON.stringify({ ...rest, ...style }).slice(1)}`;
    return { json, payload: { ...before, ...(style as unknown as TextBlockStyle), doc: written.doc, readOnly: false } };
  }, []);

  const dispatch = useCallback((tr: Transaction) => {
    const view = viewRef.current;
    if (!view) return;
    const fromHistory = Boolean(tr.getMeta('noteHistory'));
    const command = Boolean(tr.getMeta('noteCommand'));
    if (tr.docChanged && sealed.current && !fromHistory && !tr.getMeta('external')) closeHistory(tr);
    const state = view.state.apply(tr);
    if (tr.docChanged && !tr.getMeta('external')) {
      const next = payloadOf(state);
      // Formatting and JSON escaping can push an otherwise small paste over the limit.
      if (!fitsCanvasPayload(next.json)) {
        view.updateState(view.state);
        props.current.onTextTooLarge?.();
        return;
      }
      sealed.current = command;
      if (next.json !== lastJson.current) {
        lastJson.current = next.json;
        rememberTextPayload(next.json, next.payload);
        view.updateState(state);
        props.current.onChangePayload(next.json);
      } else view.updateState(state);
      for (const spot of imageSpots.current) spot.pos = tr.mapping.map(spot.pos);
      if (!command && !fromHistory) {
        const { $from, empty } = state.selection;
        const before = $from.parent.textBetween(0, $from.parentOffset, undefined, '\n');
        const asks = empty && $from.parent.type !== nodes.codeBlock && (before.trim() === '/' || before.endsWith(' /'));
        setSlashOpen(asks);
        if (asks) setSlashIndex(0);
      }
      measureHeight();
    } else view.updateState(state);
    showFormats(state);
    showHistory(state);
  }, [measureHeight, payloadOf, showFormats, showHistory]);

  const run = useCallback((command: Command): boolean => {
    const view = viewRef.current;
    if (!view) return false;
    colorDrag.current = null;
    takeSelection(view);
    return command(view.state, view.dispatch, view);
  }, []);

  const runHistory = useCallback((command: Command): boolean =>
    run((state, go, view) => command(state, go && ((tr) => go(tr.setMeta('noteHistory', true))), view)), [run]);

  const setStyle = useCallback((patch: Partial<TextBlockStyle>) => run((state, go) => {
    const tr = ownStep(state);
    for (const [key, value] of Object.entries(patch)) {
      if (state.doc.attrs[key] !== value) tr.setDocAttribute(key, value);
    }
    if (tr.docChanged) go?.(tr);
    return true;
  }), [run]);

  const applyColor = useCallback((raw: string, commit = true) => {
    const view = viewRef.current;
    const color = normalizeTextColorValue(raw);
    if (!view || !color) return;
    if (!colorDrag.current) takeSelection(view);
    const tr = setColor(view.state, color);
    if (!tr) return;
    // Every color passed while dragging belongs to the one undo step that began with the first.
    if (colorDrag.current) tr.setMeta('appendedTransaction', colorDrag.current);
    else {
      closeHistory(tr);
      colorDrag.current = tr;
    }
    view.dispatch(tr);
    if (commit) colorDrag.current = null;
  }, []);

  const openLinkPopover = useCallback(() => {
    const view = viewRef.current;
    if (view) takeSelection(view);
    if (!view || view.state.selection.$from.parent.type === nodes.codeBlock) return;
    const { selection, doc } = view.state;
    const found = markRange(selection.$from, marks.link!);
    const { from, to } = found && selection.to <= found.to ? found : selection;
    const editing = Boolean(found && selection.to <= found.to);
    const label = doc.textBetween(from, to, ' ', ' ');
    const href = editing ? doc.nodeAt(from)?.marks.find((mark) => mark.type === marks.link)?.attrs.href as string : '';
    setBubblePos(null);
    setSlashOpen(false);
    setLinkPopover({ url: href, label, shown: label, error: null, editing, from, to });
    window.requestAnimationFrame(() => linkUrlInputRef.current?.focus({ preventScroll: true }));
  }, []);

  const applyLink = () => {
    const view = viewRef.current;
    if (!view || !linkPopover) return;
    const raw = linkPopover.url.trim();
    const href = /^[a-z][a-z0-9+.-]*:/i.test(raw) ? raw : raw.includes('.') ? `https://${raw}` : raw;
    if (!isSafeHttpUrl(href)) {
      setLinkPopover({ ...linkPopover, error: t('notes.link_invalid_url') });
      return;
    }
    const size = view.state.doc.content.size;
    const from = Math.min(linkPopover.from, size);
    const to = Math.min(linkPopover.to, size);
    const label = linkPopover.label.trim() || href;
    const mark = marks.link!.create({ href });
    const tr = ownStep(view.state);
    if (to > from && linkPopover.label === linkPopover.shown) tr.removeMark(from, to, marks.link!).addMark(from, to, mark);
    else {
      const $from = tr.doc.resolve(from);
      const around = (to > from ? $from.marksAcross(tr.doc.resolve(to)) : view.state.storedMarks) ?? $from.marks();
      tr.replaceWith(from, to, noteSchema.text(label, mark.addToSet(marks.link!.removeFromSet(around))));
    }
    const end = tr.mapping.map(to);
    setLinkPopover(null);
    view.dispatch(tr.setSelection(TextSelection.near(tr.doc.resolve(end), -1)).removeStoredMark(marks.link!));
    view.focus();
  };

  const removeLink = () => {
    const view = viewRef.current;
    if (!view || !linkPopover) return;
    const { from, to } = linkPopover;
    setLinkPopover(null);
    view.dispatch(ownStep(view.state).removeMark(from, to, marks.link!));
    view.focus();
  };

  const clearSlash = () => run((state, go) => {
    const { $from } = state.selection;
    const before = $from.parent.textBetween(0, $from.parentOffset, undefined, '\n');
    if (!before.endsWith('/')) return false;
    // The space typed to ask for the menu goes too, unless it is the only thing on the line.
    const length = /\S \/$/.test(before) ? 2 : 1;
    go?.(ownStep(state).delete($from.pos - length, $from.pos));
    return true;
  });

  const slashItems: SlashItem[] = [
    { id: 'h1', labelKey: 'notes.fmt_h1', glyph: <span className="font-bold">H1</span>, command: setLineKind('h1', false) },
    { id: 'h2', labelKey: 'notes.fmt_h2', glyph: <span className="font-semibold">H2</span>, command: setLineKind('h2', false) },
    { id: 'todo', labelKey: 'notes.fmt_todo', glyph: <IconCheckSquare size={13} />, command: setLineKind('todo', false) },
    { id: 'bullet', labelKey: 'notes.fmt_bullet', glyph: <span>•</span>, command: setLineKind('bulletList', false) },
    {
      id: 'ordered', labelKey: 'notes.fmt_numbered',
      glyph: <span className="ov-num text-[10px] font-semibold">1.</span>, command: setLineKind('orderedList', false),
    },
    { id: 'quote', labelKey: 'notes.fmt_quote', glyph: <span>❝</span>, command: setLineKind('quote', false) },
    {
      id: 'code', labelKey: 'notes.fmt_code_block',
      glyph: <span className="font-mono text-[10px]">{'</>'}</span>, command: toggleCodeBlock,
    },
    { id: 'divider', labelKey: 'notes.fmt_divider', glyph: <span>—</span>, command: insertDivider },
    ...(onRequestInsertMedia
      ? [{ id: 'media', labelKey: 'notes.insert_media', glyph: <IconImage size={13} />, run: onRequestInsertMedia }]
      : []),
    ...(onRequestInsertLink
      ? [{ id: 'link', labelKey: 'notes.insert_link', glyph: <IconLink size={13} />, run: onRequestInsertLink }]
      : []),
  ];
  const pickSlash = (item: SlashItem | undefined) => {
    clearSlash();
    setSlashOpen(false);
    if (item?.command) run(item.command);
    item?.run?.();
  };

  const pasteImages = (images: File[], store: NonNullable<RichTextBlockProps['onPasteInlineImage']>) => {
    const view = viewRef.current;
    if (!view) return;
    const { $from } = view.state.selection;
    const spot = { pos: $from.depth > 0 ? $from.after(1) : view.state.selection.to };
    imageSpots.current.add(spot);
    const land = async () => {
      for (const image of images) {
        const bytes = new Uint8Array(await image.arrayBuffer());
        const res = await store(bytes, image.type || 'image/png', image.name || 'image.png');
        if (!res) break;
        const current = viewRef.current;
        if (!current) {
          // Clicking elsewhere ended the edit meanwhile. The block still gets its picture.
          props.current.onInlineImageAfterEdit?.(res.attachmentId);
          continue;
        }
        ownImages.current.add(res.attachmentId);
        // Mapping keeps the spot behind what is inserted at it, so that the next one follows.
        current.dispatch(insertImage(ownStep(current.state), res.attachmentId, spot.pos));
      }
      imageSpots.current.delete(spot);
    };
    const work = land();
    if (props.current.onTrackImport) props.current.onTrackImport(work);
    else void work;
  };

  const paste = (ev: ClipboardEvent): boolean => {
    const view = viewRef.current;
    const data = ev.clipboardData;
    if (!view || !data) return false;
    revealCaret();
    takeSelection(view);
    const blank = Boolean(props.current.isEphemeralEmpty);
    const consume = () => {
      ev.preventDefault();
      ev.stopPropagation();
    };
    const images = pastedImages(data);
    if (images.length > 0) {
      const store = props.current.onPasteInlineImage;
      // At an empty typing spot the page makes a picture block instead.
      if (!store || (blank && isEmptyDoc(storedDoc(view.state.doc).doc))) return true;
      consume();
      pasteImages(images, store);
      return true;
    }
    if (blank && Array.from(data.types ?? []).includes(CANVAS_CLIP_MIME)) return true;
    const plain = (data.getData('text/plain') ?? '').replace(/\r\n?/g, '\n');
    if (plain.length > MAX_CANVAS_PAYLOAD_BYTES) {
      consume();
      props.current.onTextTooLarge?.();
      return true;
    }
    // The page turns a single address or copied cells at an empty typing spot into a card or a table.
    if (blank && /^https?:\/\/\S+$/i.test(plain.trim()) && isSafeExternalHttpUrl(plain)) return true;
    const html = data.getData('text/html') ?? '';
    if (blank && copiedTable(html, plain)) return true;
    consume();
    const step = () => ownStep(view.state);
    const inCode = view.state.selection.$from.parent.type === nodes.codeBlock;
    if (!inCode && /data-pm-slice=/.test(html)) {
      sealed.current = true;
      view.pasteHTML(html, ev);
      sealed.current = true;
      return true;
    }
    const rich = inCode ? null : htmlToDoc(html);
    if (rich) view.dispatch(pasteDoc(step(), rich));
    else if (plain) {
      const { from } = view.state.selection;
      const unchanged = view.state;
      view.dispatch(pasteText(step(), plain));
      // Converted in a second step: one undo brings back what was copied.
      if (!inCode && view.state !== unchanged && looksLikeMarkdown(plain)) {
        const tr = step();
        tr.setSelection(TextSelection.between(tr.doc.resolve(from), view.state.selection.$to));
        view.dispatch(pasteDoc(tr, markdownToDoc(plain)));
      }
    }
    return true;
  };

  const handleKey = (view: EditorView, ev: KeyboardEvent): boolean => {
    if (ev.isComposing || ev.keyCode === 229 || ev.key === 'Process') return false;
    const mod = (ev.ctrlKey || ev.metaKey) && !ev.altKey;
    // Handled below or by the browser, but in place by the next frame either way.
    if (CARET_KEYS.has(ev.key) || (mod && /^Key[ZY]$/.test(ev.code))) revealCaret();
    const used = () => {
      ev.stopPropagation();
      return true;
    };
    if (slashOpen) {
      if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
        const by = ev.key === 'ArrowDown' ? 1 : slashItems.length - 1;
        setSlashIndex((idx) => (idx + by) % slashItems.length);
        return used();
      }
      if (ev.key === 'Enter') {
        pickSlash(slashItems[slashIndex]);
        return used();
      }
      if (ev.key === 'Escape' || ev.key === 'Tab') setSlashOpen(false);
      if (ev.key === 'Escape') return used();
    }
    if (ev.key === 'Escape') {
      ev.stopPropagation();
      props.current.onExitEdit();
      return true;
    }
    if (mod) {
      const key = ev.key.toLowerCase();
      const undoes = (key === 'z' || ev.code === 'KeyZ') && !ev.shiftKey;
      const redoes = key === 'y' || ev.code === 'KeyY' || ((key === 'z' || ev.code === 'KeyZ') && ev.shiftKey);
      if (undoes) {
        if (!runHistory(undo)) props.current.onCanvasUndo?.();
        return used();
      }
      if (redoes) {
        if (!runHistory(redo)) props.current.onCanvasRedo?.();
        return used();
      }
      const plainKeys: Record<string, () => unknown> = {
        b: actions.toggleBold, i: actions.toggleItalic, u: actions.toggleUnderline, k: openLinkPopover,
      };
      const shiftKeys: Record<string, () => unknown> = {
        h: actions.toggleHighlight,
        l: () => actions.setTextAlign('left'),
        e: () => actions.setTextAlign('center'),
        r: () => actions.setTextAlign('right'),
        j: () => actions.setTextAlign('justify'),
      };
      const digits: Record<string, () => unknown> = {
        Digit7: actions.toggleOrderedList, Digit8: actions.toggleBullet, Digit9: actions.toggleTodo,
      };
      const action = ev.shiftKey ? shiftKeys[key] ?? digits[ev.code] : plainKeys[key];
      if (action) {
        action();
        return used();
      }
    }
    return runKeys(view, ev) ? used() : false;
  };

  const lineKind = (kind: LineKind, toggle = true) => () => void run(setLineKind(kind, toggle));
  const actions: RichTextEditorHandle = {
    toggleHeading: lineKind('h2'),
    setHeadingLevel: (level) => void run(level === 0 ? setLineKind('paragraph', false) : setLineKind(`h${level}`)),
    toggleBold: () => void run(toggleFormat('bold')),
    toggleItalic: () => void run(toggleFormat('italic')),
    toggleUnderline: () => void run(toggleFormat('underline')),
    toggleStrike: () => void run(toggleFormat('strike')),
    toggleHighlight: () => void run(toggleHighlight),
    toggleTodo: lineKind('todo'),
    toggleQuote: lineKind('quote'),
    toggleBullet: lineKind('bulletList'),
    toggleOrderedList: lineKind('orderedList'),
    toggleCode: () => void run(toggleCode),
    toggleCodeBlock: () => void run(toggleCodeBlock),
    insertDivider: () => void run(insertDivider),
    previewBg: setPreviewBg,
    setBg: (bg) => {
      setPreviewBg(null);
      setStyle({ bg });
    },
    setTextColor: applyColor,
    setFontFamily: (fontFamily) => {
      setStyle({ fontFamily });
      window.requestAnimationFrame(() => measureHeight());
    },
    setFontSize: (fontSize) => {
      setStyle({ fontSize });
      window.requestAnimationFrame(() => measureHeight());
    },
    setTextAlign: (align: TextAlignKind) => void run(setAlign(align)),
    setVerticalAlign: (verticalAlign) => void setStyle({ verticalAlign }),
    focus: () => viewRef.current?.focus(),
    undo: () => runHistory(undo),
    redo: () => runHistory(redo),
    exportToFile: () => {
      const doc = viewRef.current ? storedDoc(viewRef.current.state.doc).doc : payload.doc;
      props.current.onExportToFile?.(doc);
    },
  };
  const live = useRef({ actions, handleKey, paste });
  live.current = { actions, handleKey, paste };

  useEffect(() => {
    if (!editorHandleRef) return;
    const proxy = Object.fromEntries(Object.keys(live.current.actions).map((name) => [
      name,
      (...args: unknown[]) => (live.current.actions[name as keyof RichTextEditorHandle] as (...a: unknown[]) => unknown)(...args),
    ])) as unknown as RichTextEditorHandle;
    (editorHandleRef as MutableRefObject<RichTextEditorHandle | null>).current = proxy;
    return () => {
      if (editorHandleRef.current === proxy) editorHandleRef.current = null;
    };
  }, [editorHandleRef]);

  const clickPoint = useRef(initialClickPoint);
  const labels = useRef({ remove: '' });
  labels.current.remove = t('notes.delete');

  useLayoutEffect(() => {
    const mount = editorRef.current;
    if (!mount) return;
    const image: NodeViewConstructor = (node, view, getPos) => {
      const dom = document.createElement('figure');
      const show = (next: typeof node) => {
        const { align, alt, attachmentId } = next.attrs as { align: string | null; alt: string; attachmentId: string };
        dom.dataset.ovImg = 'true';
        dom.dataset.attId = attachmentId;
        dom.dataset.alt = alt;
        if (align) dom.dataset.ovAlign = align;
        else delete dom.dataset.ovAlign;
        dom.style.textAlign = align ?? '';
      };
      show(node);
      dom.className = 'ov-inline-img-figure';
      const img = document.createElement('img');
      img.dataset.testid = 'canvas-inline-image';
      img.src = buildNotesAssetUrl(pageId, node.attrs.attachmentId as string);
      img.alt = node.attrs.alt as string;
      img.draggable = false;
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.dataset.ovImgRemove = 'true';
      remove.dataset.testid = 'canvas-inline-image-remove';
      remove.setAttribute('aria-label', labels.current.remove);
      remove.textContent = '×';
      remove.addEventListener('mousedown', (ev) => {
        ev.preventDefault();
        const pos = getPos();
        if (pos !== undefined) view.dispatch(ownStep(view.state).delete(pos, pos + 1));
      });
      dom.append(img, remove);
      return {
        dom,
        update: (next) => {
          if (next.type !== node.type || next.attrs.attachmentId !== node.attrs.attachmentId) return false;
          show(next);
          return true;
        },
        stopEvent: (ev) => ev.target instanceof Node && remove.contains(ev.target),
        ignoreMutation: () => true,
      };
    };

    const view: EditorView = new EditorView({ mount }, {
      state: EditorState.create({ doc: received.current.doc, plugins: [history({ newGroupDelay: 400 })] }),
      dispatchTransaction: dispatch,
      nodeViews: { image },
      attributes: (state): Record<string, string> => (
        state.doc.childCount === 1 && state.doc.firstChild!.type === nodes.paragraph && state.doc.firstChild!.content.size === 0
          ? { 'data-empty': 'true' }
          : {}),
      handleKeyDown: (current, ev) => live.current.handleKey(current, ev),
      handleTextInput: (current, from, to, text) => {
        if (current.composing) return false;
        const { $from } = current.state.selection;
        const line = $from.parent;
        if (from !== to && !(from >= $from.start() && to <= $from.end())) return false;
        const typed = line.textBetween(0, from - $from.start(), undefined, '\n') + text +
          line.textBetween(to - $from.start(), line.content.size, undefined, '\n');
        const tr = typedTrigger(current.state, typed.replace(/\u00a0/g, ' '));
        if (!tr) return false;
        current.dispatch(tr);
        return true;
      },
      handleDOMEvents: {
        paste: (_current, ev) => live.current.paste(ev),
        // Before the editor sees the key: right after getting the focus it would put a caret
        // that has moved to the start of the note back to where it was.
        keydown: (current, ev) => {
          if (!ev.isComposing && ev.keyCode !== 229) takeSelection(current);
          return false;
        },
        change: (current, ev) => {
          const box = ev.target;
          const row = box instanceof HTMLInputElement ? box.closest('[data-ov-todo]') : null;
          if (!row) return false;
          const inside = current.posAtDOM(row.querySelector('.ov-todo-text')!, 0);
          const $line = current.state.doc.resolve(inside);
          const tr = ownStep(current.state).setNodeAttribute($line.before(), 'checked', (box as HTMLInputElement).checked);
          current.dispatch(tr.setSelection(TextSelection.create(tr.doc, $line.end())));
          current.focus();
          return true;
        },
        compositionupdate: () => {
          measureHeight();
          revealCaret();
          return false;
        },
        compositionend: (current) => {
          // Some input methods write a trigger as a whole and send no text of their own for it.
          window.setTimeout(() => {
            if (current.isDestroyed || !current.state.selection.empty) return;
            const tr = typedTrigger(current.state, current.state.selection.$from.parent.textContent);
            if (tr) current.dispatch(tr);
          });
          return false;
        },
      },
      transformPasted: (slice) => withoutForeignImages(slice, ownImages.current),
      clipboardTextSerializer: (slice) => {
        const doc = nodes.doc!.createAndFill(null, slice.content);
        return doc && slice.content.firstChild?.isBlock
          ? docToText(storedDoc(doc).doc)
          : slice.content.textBetween(0, slice.content.size, '\n', '\n');
      },
      // The page moves itself to the caret. The browser would scroll the toolbars away.
      handleScrollToSelection: () => {
        revealCaret();
        return true;
      },
    });
    viewRef.current = view;
    views.set(mount, view);
    view.focus();
    const point = clickPoint.current;
    const at = point && typeof document.elementFromPoint === 'function'
      ? view.posAtCoords({ left: point.x, top: point.y })
      : null;
    view.dispatch(view.state.tr.setSelection(
      at ? Selection.near(view.state.doc.resolve(at.pos)) : Selection.atEnd(view.state.doc)));
    if (!at) revealCaret();
    measureHeight();
    return () => {
      viewRef.current = null;
      views.delete(mount);
      view.destroy();
      props.current.onActiveFormatsChange?.({});
      props.current.onLocalHistoryChange?.({ canUndo: false, canRedo: false });
    };
  }, [dispatch, measureHeight, pageId, revealCaret]);

  // Undo on the page, another window or a style chosen elsewhere changed the note.
  useLayoutEffect(() => {
    const view = viewRef.current;
    if (!view || payloadJson === lastJson.current || view.composing) return;
    received.current = receive(payloadJson);
    const { doc } = received.current;
    lastJson.current = payloadJson;
    for (const id of noteAttachmentIds(payloadJson)) ownImages.current.add(id);
    const tr = view.state.tr.setMeta('external', true).setMeta('addToHistory', false);
    if (!view.state.doc.content.eq(doc.content)) tr.replaceWith(0, tr.doc.content.size, doc.content);
    for (const [key, value] of Object.entries(doc.attrs)) {
      if (tr.doc.attrs[key] !== value) tr.setDocAttribute(key, value);
    }
    view.dispatch(tr);
    measureHeight();
  }, [measureHeight, payloadJson]);

  useEffect(() => {
    if (!linkPopover) return;
    const dismiss = registerDismissible(DISMISS_PRIORITY.POPOVER, () => {
      setLinkPopover(null);
      viewRef.current?.focus();
      return true;
    });
    const onOutsidePointerDown = (ev: PointerEvent) => {
      const target = ev.target as Node | null;
      if (target && linkPopoverRef.current?.contains(target)) return;
      setLinkPopover(null);
      if (target && !containerRef.current?.contains(target)) props.current.onExitEdit();
    };
    document.addEventListener('pointerdown', onOutsidePointerDown, true);
    return () => {
      dismiss();
      document.removeEventListener('pointerdown', onOutsidePointerDown, true);
    };
  }, [linkPopover]);

  // The small format bar follows the selected text.
  useEffect(() => {
    const onSelectionChange = () => {
      const el = editorRef.current;
      const wrap = containerRef.current;
      const sel = window.getSelection();
      if (!el || !wrap || !sel || sel.rangeCount === 0 || !el.contains(sel.anchorNode)) {
        setBubblePos(null);
        return;
      }
      if (sel.isCollapsed || !el.contains(sel.focusNode) || viewRef.current?.state.selection instanceof NodeSelection) {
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
  }, []);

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

  return (
    <div
      ref={containerRef}
      style={look.box}
      className={`relative flex min-h-[32px] min-w-0 flex-1 flex-col rounded-xl ${look.className}`}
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
            onClick={() => actions.setHeadingLevel(1)}
            className={`ov-btn-ghost h-6 px-1.5 font-bold ${activeFormats.h1 ? 'bg-[var(--ov-accent-soft)] text-[var(--ov-fg)]' : ''}`}
          >
            H1
          </button>
          <button
            type="button"
            aria-label={t('notes.fmt_h2')}
            title={t('notes.fmt_h2')}
            aria-pressed={Boolean(activeFormats.h2)}
            onClick={() => actions.setHeadingLevel(2)}
            className={`ov-btn-ghost h-6 px-1.5 font-semibold ${activeFormats.h2 ? 'bg-[var(--ov-accent-soft)] text-[var(--ov-fg)]' : ''}`}
          >
            H2
          </button>
          <button
            type="button"
            aria-label={t('notes.fmt_bold')}
            title={`${t('notes.fmt_bold')} (Ctrl+B)`}
            aria-pressed={Boolean(activeFormats.bold)}
            onClick={() => actions.toggleBold()}
            className={`ov-btn-ghost h-6 px-1.5 font-bold ${activeFormats.bold ? 'bg-[var(--ov-accent-soft)] text-[var(--ov-fg)]' : ''}`}
          >
            B
          </button>
          <button
            type="button"
            aria-label={t('notes.fmt_italic')}
            title={`${t('notes.fmt_italic')} (Ctrl+I)`}
            aria-pressed={Boolean(activeFormats.italic)}
            onClick={() => actions.toggleItalic()}
            className={`ov-btn-ghost h-6 px-1.5 italic ${activeFormats.italic ? 'bg-[var(--ov-accent-soft)] text-[var(--ov-fg)]' : ''}`}
          >
            I
          </button>
          <button
            type="button"
            aria-label={t('notes.fmt_underline')}
            title={`${t('notes.fmt_underline')} (Ctrl+U)`}
            aria-pressed={Boolean(activeFormats.underline)}
            onClick={() => actions.toggleUnderline()}
            className={`ov-btn-ghost h-6 px-1.5 underline ${activeFormats.underline ? 'bg-[var(--ov-accent-soft)] text-[var(--ov-fg)]' : ''}`}
          >
            U
          </button>
          <button
            type="button"
            aria-label={t('notes.fmt_strike')}
            title={t('notes.fmt_strike')}
            aria-pressed={Boolean(activeFormats.strike)}
            onClick={() => actions.toggleStrike()}
            className={`ov-btn-ghost h-6 px-1.5 line-through ${activeFormats.strike ? 'bg-[var(--ov-accent-soft)] text-[var(--ov-fg)]' : ''}`}
          >
            S
          </button>
          <button
            type="button"
            aria-label={t('notes.fmt_highlight')}
            title={t('notes.fmt_highlight')}
            aria-pressed={Boolean(activeFormats.highlight)}
            onClick={() => actions.toggleHighlight()}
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
            onClick={() => actions.toggleCode()}
            className={`ov-btn-ghost h-6 px-1.5 font-mono text-[10px] ${activeFormats.code ? 'bg-[var(--ov-accent-soft)] text-[var(--ov-fg)]' : ''}`}
          >
            {'</>'}
          </button>
          <button
            type="button"
            data-testid="bubble-link-btn"
            aria-label={t('notes.fmt_link')}
            title={`${t('notes.fmt_link')} (Ctrl+K)`}
            onClick={() => openLinkPopover()}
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
                    actions.setTextColor(colorKey, true);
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
        role="textbox"
        aria-multiline="true"
        aria-label={t('notes.text_placeholder')}
        data-testid="canvas-block-textarea"
        data-placeholder={suppressPlaceholder ? undefined : t('notes.text_placeholder')}
        onMouseDown={(ev) => {
          ev.stopPropagation();
          if (ev.button === 0) selectPastOverlays(ev.currentTarget);
        }}
        onClick={(ev) => {
          if (!(ev.ctrlKey || ev.metaKey)) return;
          const href = (ev.target as HTMLElement).closest('a[data-ov-link="true"]')?.getAttribute('href') ?? '';
          if (!isSafeExternalHttpUrl(href)) return;
          ev.preventDefault();
          ev.stopPropagation();
          void systemClient.openExternalUrl(href);
        }}
        onDoubleClick={(ev) => {
          const fig = (ev.target as HTMLElement).closest<HTMLElement>('[data-ov-img="true"]');
          if (!fig?.dataset.attId || !onOpenLightbox) return;
          ev.stopPropagation();
          onOpenLightbox(buildNotesAssetUrl(pageId, fig.dataset.attId), fig.dataset.alt ?? '');
        }}
        onBlur={(ev) => {
          const next = ev.relatedTarget as Node | null;
          if (next && containerRef.current?.contains(next)) return;
          if (next instanceof HTMLElement && next.closest('[data-ov-bg-picker]') &&
              ev.currentTarget.closest('.ov-canvas-stage-root')?.contains(next)) return;
          setSlashOpen(false);
          setBubblePos(null);
          onExitEdit();
        }}
        style={look.text}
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
              viewRef.current?.focus();
            } else if (ev.key === 'Enter' && !ev.nativeEvent.isComposing) {
              ev.preventDefault();
              ev.stopPropagation();
              applyLink();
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
            {linkPopover.editing && (
              <button
                type="button"
                data-testid="canvas-inline-link-remove"
                onClick={removeLink}
                className="ov-btn-ghost me-auto h-6 px-2 text-[11px] text-[var(--ov-danger)]"
              >
                {t('notes.link_remove')}
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                setLinkPopover(null);
                viewRef.current?.focus();
              }}
              className="ov-btn-ghost h-6 px-2 text-[11px]"
            >
              {t('editor.dirty_cancel')}
            </button>
            <button
              type="button"
              data-testid="canvas-inline-link-apply"
              onClick={applyLink}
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
              onClick={() => pickSlash(item)}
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

/** A stored note taken apart once, not on every key press. */
function receive(json: string) {
  const payload = parseTextPayload(json);
  // The text of the former format is not carried along.
  const { text: _former, doc: _doc, ...rest } = safeJsonParse<Record<string, unknown>>(json, {});
  return { json, payload, rest, doc: editorDoc(payload.doc, payload) };
}
