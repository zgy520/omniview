import type { MutableRefObject, ReactNode } from 'react';
import { lazy, memo, Suspense, useCallback, useEffect, useMemo, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { buildNotesAssetUrl } from '../../../services/assets';
import { systemClient } from '../../../services/systemClient';
import { HEX_COLOR_RE, type TextAlignKind, type TextCardBg, type TextFontFamily, type TextVerticalAlignKind } from '../blockSchemas';
import { childrenOf, inlineText, isEmptyDoc, isSafeHttpUrl, toggleTodoAt, type DocMark, type DocNode, type NoteDoc } from '../noteDoc';
import { parseTextPayload, withDoc } from '../textPayload';
import { CodeText } from './CodeText';
import { noteLook } from './noteLook';

const loadEditor = () => import('./RichTextEditor');
const RichTextEditor = lazy(loadEditor);

/** Called as soon as someone presses a key or a button on a page, so that writing can begin at once. */
export function preloadNoteEditor(): void {
  void loadEditor().catch(() => {});
}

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
  /** Goes on writing with the selection as it was. */
  focus: () => void;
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
  onExportToFile?: (doc: NoteDoc) => void;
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

function withMark(mark: DocMark, children: ReactNode): ReactNode {
  const attrs = mark.attrs ?? {};
  switch (mark.type) {
    case 'bold': return <strong>{children}</strong>;
    case 'italic': return <em>{children}</em>;
    case 'underline': return <u>{children}</u>;
    case 'strike': return <del className="text-[var(--ov-muted)]">{children}</del>;
    case 'highlight':
      return <mark className="rounded-sm bg-[var(--ov-hl-0-bg)] px-0.5 text-[var(--ov-hl-0-fg)]">{children}</mark>;
    case 'code': return <code className="ov-inline-code">{children}</code>;
    case 'color': {
      const value = String(attrs.value);
      return (
        <span data-ov-color={value} style={HEX_COLOR_RE.test(value) ? { color: value } : undefined}>
          {children}
        </span>
      );
    }
    case 'link': {
      const href = String(attrs.href);
      if (!isSafeHttpUrl(href)) return children;
      return (
        <a
          href={href}
          rel="noopener noreferrer"
          onMouseDown={(ev) => ev.stopPropagation()}
          onClick={(ev) => {
            ev.preventDefault();
            ev.stopPropagation();
            void systemClient.openExternalUrl(href);
          }}
          className="text-[var(--ov-log-info)] underline decoration-[var(--ov-log-info)]/50 underline-offset-2 hover:decoration-[var(--ov-log-info)]"
        >
          {children}
        </a>
      );
    }
    default: return children;
  }
}

// Outermost first. Text with the same mark in a row shares one element.
const NESTING = ['link', 'color', 'highlight', 'bold', 'italic', 'underline', 'strike', 'code'];

function renderInline(nodes: DocNode[], level = 0): ReactNode {
  const type = NESTING[level];
  if (!type) return nodes.map((node, i) => (node.type === 'hardBreak' ? <br key={i} /> : inlineText(node)));
  const markOf = (node: DocNode) => (Array.isArray(node.marks) ? node.marks.find((mark) => mark?.type === type) : undefined);
  const out: ReactNode[] = [];
  for (let i = 0; i < nodes.length;) {
    const mark = markOf(nodes[i]!);
    const key = JSON.stringify(mark);
    let end = i + 1;
    while (end < nodes.length && JSON.stringify(markOf(nodes[end]!)) === key) end += 1;
    const children = renderInline(nodes.slice(i, end), level + 1);
    if (!mark && i === 0 && end === nodes.length) return children;
    out.push(<RunOf key={i}>{mark ? withMark(mark, children) : children}</RunOf>);
    i = end;
  }
  return out;
}

const RunOf = ({ children }: { children: ReactNode }) => <>{children}</>;

const LINE = 'wrap-anywhere whitespace-pre-wrap';
const HEADINGS: Record<number, ['h1' | 'h2' | 'h3', string]> = {
  1: ['h1', 'mb-1 text-[1.55em] font-bold tracking-tight leading-snug'],
  2: ['h2', 'mt-1 mb-0.5 text-[1.22em] font-semibold tracking-tight leading-snug'],
  3: ['h3', 'mt-0.5 text-[1.08em] font-semibold leading-snug'],
};

interface BlockContext {
  imageUrl: (attachmentId: string) => string;
  onOpenLightbox?: (url: string, caption: string) => void;
  onToggleTodo?: (index: number) => void;
}

function renderBlock(node: DocNode, index: number, ctx: BlockContext): ReactNode {
  const attrs = node.attrs ?? {};
  const align = attrs.align as TextAlignKind | undefined;
  const aligned = { 'data-ov-align': align, style: align ? { textAlign: align } : undefined };
  const content = childrenOf(node);
  const line = content.length > 0 ? renderInline(content) : <br />;
  switch (node.type) {
    case 'heading': {
      const [Tag, look] = HEADINGS[Number(attrs.level ?? 1)] ?? HEADINGS[3]!;
      return <Tag key={index} {...aligned} className={`${look} ${LINE} text-[var(--ov-fg)]`}>{line}</Tag>;
    }
    case 'quote':
      return (
        <blockquote
          key={index}
          {...aligned}
          className={`border-s-2 border-[var(--ov-border)] ps-2.5 italic leading-[1.65] text-[var(--ov-muted)] ${LINE}`}
        >
          {line}
        </blockquote>
      );
    case 'todo': {
      const checked = attrs.checked === true;
      return (
        <label
          key={index}
          {...aligned}
          onMouseDown={(ev) => ev.stopPropagation()}
          onClick={(ev) => ev.stopPropagation()}
          className="flex items-start gap-2 py-0.5 leading-[1.65]"
        >
          <input
            type="checkbox"
            checked={checked}
            disabled={!ctx.onToggleTodo}
            onChange={() => ctx.onToggleTodo?.(index)}
            className="mt-1 shrink-0 accent-[var(--ov-log-info)]"
          />
          <span className={`min-w-0 flex-1 ${LINE} ${checked ? 'line-through text-[var(--ov-muted)]' : ''}`}>{line}</span>
        </label>
      );
    }
    case 'codeBlock':
      return (
        <pre key={index} className="ov-note-codeblock">
          <code>
            <CodeText text={inlineText(node)} language={typeof attrs.language === 'string' ? attrs.language : ''} />
          </code>
        </pre>
      );
    case 'bulletList':
    case 'orderedList': {
      const Tag = node.type === 'orderedList' ? 'ol' : 'ul';
      const start = Number(attrs.start ?? 1);
      return (
        <Tag key={index} start={Tag === 'ol' && start > 1 ? start : undefined}>
          {content.map((item, i) => <li key={i}>{childrenOf(item).map((child, j) => renderBlock(child, j, ctx))}</li>)}
        </Tag>
      );
    }
    case 'divider': return <hr key={index} className="my-2 border-[var(--ov-border-subtle)]" />;
    case 'image': {
      const alt = typeof attrs.alt === 'string' ? attrs.alt : '';
      const src = ctx.imageUrl(String(attrs.attachmentId ?? ''));
      const place = align === 'center' ? 'mx-auto' : align === 'right' ? 'ms-auto' : '';
      return (
        <figure key={index} className={`my-2 w-fit max-w-full overflow-hidden rounded-lg ${place}`}>
          <img
            data-testid="canvas-inline-image"
            src={src}
            alt={alt}
            loading="lazy"
            draggable={false}
            onDoubleClick={(ev) => {
              ev.stopPropagation();
              ctx.onOpenLightbox?.(src, alt);
            }}
            className="block max-h-[420px] max-w-full rounded-lg object-contain"
          />
        </figure>
      );
    }
    // Also what a later version may have added: its text can still be read.
    default: return <p key={index} {...aligned} className={LINE}>{line}</p>;
  }
}

/** Shows a note without the editor. */
function NoteView({ pageId, payloadJson, onChangePayload, onAutoHeight, onOpenLightbox }: RichTextBlockProps) {
  const { t } = useTranslation('common');
  const containerRef = useRef<HTMLDivElement | null>(null);
  const payload = useMemo(() => parseTextPayload(payloadJson), [payloadJson]);
  const look = noteLook(payload);
  const onAutoHeightRef = useRef(onAutoHeight);
  onAutoHeightRef.current = onAutoHeight;

  // Follows the text both ways when its width or font changes.
  useEffect(() => {
    const el = containerRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      const outer = el.closest<HTMLElement>('[data-block-id]')?.offsetHeight ?? 0;
      const h = Math.max(el.offsetHeight, el.scrollHeight, outer);
      if (h > 0) onAutoHeightRef.current?.(Math.max(36, Math.ceil(h)));
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const latest = useRef({ payloadJson, onChangePayload });
  latest.current = { payloadJson, onChangePayload };
  const toggleTodo = useCallback((index: number) => {
    const { payloadJson: raw, onChangePayload: change } = latest.current;
    change(withDoc(raw, toggleTodoAt(parseTextPayload(raw).doc, index)));
  }, []);

  const empty = isEmptyDoc(payload.doc) && !payload.readOnly;
  const content = useMemo(() => payload.doc.content.map((node, index) => renderBlock(node, index, {
    imageUrl: (id) => buildNotesAssetUrl(pageId, id),
    onOpenLightbox,
    onToggleTodo: payload.readOnly ? undefined : toggleTodo,
  })), [onOpenLightbox, pageId, payload, toggleTodo]);

  return (
    <div
      ref={containerRef}
      data-testid={empty ? undefined : 'canvas-richtext-rendered'}
      style={{ ...look.text, ...look.box }}
      className={`ov-note-lists flex min-h-[32px] min-w-0 flex-1 select-none flex-col rounded-xl px-2.5 py-1.5 leading-[1.65] [tab-size:4] ${
        empty ? 'text-[var(--ov-muted)]/60' : 'text-[var(--ov-fg)]'
      } ${look.className}`}
    >
      {empty ? t('notes.text_placeholder') : content}
      {payload.readOnly && (
        <p data-testid="canvas-note-newer" className="mt-1 text-[11px] text-[var(--ov-muted)]">{t('notes.note_newer')}</p>
      )}
    </div>
  );
}

/** A text note: read without the editor, which is loaded when writing begins. */
export const RichTextBlock = memo(function RichTextBlock(props: RichTextBlockProps) {
  const { editing, payloadJson, onExitEdit } = props;
  const readOnly = editing && parseTextPayload(payloadJson).readOnly;
  useEffect(() => {
    if (readOnly) onExitEdit();
  }, [onExitEdit, readOnly]);
  if (!editing || readOnly) return <NoteView {...props} />;
  return (
    <Suspense fallback={<NoteView {...props} />}>
      <RichTextEditor {...props} />
    </Suspense>
  );
});
