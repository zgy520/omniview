import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type MouseEvent,
  type RefObject,
} from 'react';
import { useTranslation } from 'react-i18next';
import type {
  EpubChapterRoot,
  EpubFontFamily,
  EpubFontWeight,
  EpubParagraphIndent,
  EpubParagraphSpacing,
  EpubTextAlign,
} from '../../types/epub';
import { toTopClientRect } from '../../utils/frameGeometry';
import { DISMISS_PRIORITY, registerDismissible } from '../../utils/shortcut';
import { EpubFrame } from './EpubFrame';
import { isElementNode } from './epubDom';
import { computeFontStack, epubReaderTextAttrs } from './epubPagination';
import { wrapEpubChapterHtml } from './epubRoot';

import { IconClose } from '../Icons';

export interface EpubAnchorRect {
  top: number;
  bottom: number;
  left: number;
  right: number;
}

export interface EpubFootnoteData {
  label: string;
  html: string;
  targetSpine: number;
  targetFragment: string | null;
  mode?: 'footnote' | 'xref';
  /** How it opened: hover peeks close when the pointer leaves; clicks move focus into it. */
  trigger?: 'click' | 'hover' | 'search';
  /** Viewport rect (app coordinates) of the reference it belongs to; the pop-up is placed next to it. */
  anchorRect?: EpubAnchorRect | null;
  /** The note is hidden in the flow (pop-up footnotes), so there is no place to jump to. */
  targetHidden?: boolean;
  /** Root attributes of the chapter the note comes from, so publisher root rules apply. */
  root?: EpubChapterRoot | null;
  /** Publisher stylesheet of the chapter the note comes from (empty in clean mode). */
  css?: string;
}

interface EpubFootnotePopoverProps {
  /** Book the note belongs to (its frame may load that book's resources only). */
  docId: number;
  footnote: EpubFootnoteData;
  /** Positioned container the pop-up is laid out in (the viewer root). */
  boundsRef: RefObject<HTMLElement | null>;
  /** Current main reader font size, used to scale pop-up note text proportionally. */
  readerFontSize?: number;
  /** Reader typography the note follows (EPUB-06), like the split pane. */
  readerLineHeight?: number;
  readerFontFamily?: EpubFontFamily;
  readerTextAlign?: EpubTextAlign;
  readerParagraphSpacing?: EpubParagraphSpacing;
  readerFontWeight?: EpubFontWeight;
  readerLetterSpacing?: number;
  readerWordSpacing?: number;
  readerParagraphIndent?: EpubParagraphIndent;
  onJumpToSource: () => void;
  onOpenInSplit?: () => void;
  onNavigateLink?: (href: string, anchorEl: HTMLAnchorElement) => void;
  onClose: () => void;
  onPointerEnter?: () => void;
  onPointerLeave?: () => void;
}

interface PopoverPosition {
  top: number;
  inlineStart: number;
  width: number;
  placement: 'above' | 'below';
}

/** 36rem, the pop-up's widest size. */
const MAX_WIDTH_PX = 576;
const EDGE_MARGIN_PX = 8;
const ANCHOR_GAP_PX = 6;
/** 12rem: the note grows up to this height, then scrolls. */
const MAX_NOTE_HEIGHT_PX = 192;
/** Text size inside the pop-up; publisher sizes are scaled from it like in the reader. */
const NOTE_FONT_SIZE_PX = 13;
const NOTE_LINE_HEIGHT = 1.625; // fallback when no reader line height is passed

/** Rect of `el` in the app's viewport, also for elements inside a book frame. */
export function rectOfElement(el: Element): EpubAnchorRect {
  return toTopClientRect(el);
}

export function EpubFootnotePopover({
  docId,
  footnote,
  boundsRef,
  readerFontSize = 17,
  readerLineHeight,
  readerFontFamily = 'publisher',
  readerTextAlign = 'auto',
  readerParagraphSpacing = 'normal',
  readerFontWeight = 'normal',
  readerLetterSpacing = 0,
  readerWordSpacing = 0,
  readerParagraphIndent = 'publisher',
  onJumpToSource,
  onOpenInSplit,
  onNavigateLink,
  onClose,
  onPointerEnter,
  onPointerLeave,
}: EpubFootnotePopoverProps) {
  const { t } = useTranslation('common');
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const [position, setPosition] = useState<PopoverPosition | null>(null);
  const [noteDoc, setNoteDoc] = useState<Document | null>(null);
  const [noteHeight, setNoteHeight] = useState<number>(0);

  useEffect(() => {
    return registerDismissible(DISMISS_PRIORITY.POPOVER, () => {
      onClose();
      return true;
    });
  }, [onClose]);

  // The note lives in its own book frame: size the frame to the note, up to a cap.
  const measureNote = useCallback(() => {
    const body = noteDoc?.body;
    if (!body) return;
    const height = Math.min(MAX_NOTE_HEIGHT_PX, Math.ceil(body.scrollHeight));
    setNoteHeight((prev) => (prev === height ? prev : height));
  }, [noteDoc]);

  useLayoutEffect(() => {
    measureNote();
  }, [measureNote, footnote]);

  useEffect(() => {
    const body = noteDoc?.body;
    if (!body || typeof ResizeObserver === 'undefined') return undefined;
    const ro = new ResizeObserver(measureNote);
    ro.observe(body);
    return () => ro.disconnect();
  }, [noteDoc, measureNote]);

  // Next to the reference: below it, or above when there is more room there.
  useLayoutEffect(() => {
    const el = popoverRef.current;
    const bounds = boundsRef.current;
    const anchor = footnote.anchorRect;
    if (!el || !bounds || !anchor) {
      setPosition(null);
      return;
    }
    const box = bounds.getBoundingClientRect();
    if (box.width <= 0 || box.height <= 0) {
      setPosition(null);
      return;
    }
    const width = Math.max(0, Math.min(MAX_WIDTH_PX, box.width - EDGE_MARGIN_PX * 2));
    el.style.width = `${width}px`;
    const height = el.offsetHeight;
    const roomBelow = box.bottom - anchor.bottom - ANCHOR_GAP_PX - EDGE_MARGIN_PX;
    const roomAbove = anchor.top - box.top - ANCHOR_GAP_PX - EDGE_MARGIN_PX;
    const placement = roomBelow >= height || roomBelow >= roomAbove ? 'below' : 'above';
    const rawTop =
      placement === 'below'
        ? anchor.bottom - box.top + ANCHOR_GAP_PX
        : anchor.top - box.top - ANCHOR_GAP_PX - height;
    const top = Math.max(EDGE_MARGIN_PX, Math.min(rawTop, box.height - height - EDGE_MARGIN_PX));
    const center = (anchor.left + anchor.right) / 2 - box.left;
    const left = Math.max(
      EDGE_MARGIN_PX,
      Math.min(center - width / 2, box.width - width - EDGE_MARGIN_PX),
    );
    const rtl = getComputedStyle(bounds).direction === 'rtl';
    setPosition({ top, inlineStart: rtl ? box.width - left - width : left, width, placement });
  }, [footnote, boundsRef, noteHeight]);

  // A clicked reference hands keyboard focus to the pop-up; hover and search peeks do not.
  useEffect(() => {
    if (footnote.trigger === 'click') {
      popoverRef.current?.focus({ preventScroll: true });
    }
  }, [footnote]);

  const isXref = footnote.mode === 'xref';
  const noteLineHeight = readerLineHeight ?? NOTE_LINE_HEIGHT;
  const noteFontStack = computeFontStack(readerFontFamily);
  const noteFontSize = Math.max(
    12,
    Math.min(18, Math.round(readerFontSize * 0.82) || NOTE_FONT_SIZE_PX),
  );
  const titleText = t(isXref ? 'epub_viewer.xref_title' : 'epub_viewer.footnote_title');
  const jumpText = t(isXref ? 'epub_viewer.xref_jump' : 'epub_viewer.footnote_jump');

  return (
    <div
      ref={popoverRef}
      data-testid={isXref ? 'epub-xref-popover' : 'epub-footnote-popover'}
      data-ov-footnote-popover=""
      data-placement={position?.placement ?? 'docked'}
      role="dialog"
      aria-label={titleText}
      tabIndex={-1}
      onMouseEnter={onPointerEnter}
      onMouseLeave={onPointerLeave}
      className={`ov-popover absolute z-40 rounded-xl p-3.5 text-xs text-[var(--ov-popover-fg)] outline-none ${
        position ? '' : 'inset-x-4 bottom-4 mx-auto max-w-xl'
      }`}
      style={
        position
          ? {
              insetBlockStart: `${position.top}px`,
              insetInlineStart: `${position.inlineStart}px`,
              width: `${position.width}px`,
            }
          : undefined
      }
    >
      <div className="mb-2 flex items-center justify-between gap-2 border-b border-[var(--ov-border-subtle)] pb-1.5">
        <span className="min-w-0 truncate font-semibold text-[var(--ov-fg)]">
          {footnote.label
            ? t('epub_viewer.footnote_heading', { title: titleText, label: footnote.label })
            : titleText}
        </span>
        <div className="flex shrink-0 items-center gap-1.5">
          {onOpenInSplit && (
            <button
              type="button"
              data-testid="epub-peek-open-split-btn"
              onClick={onOpenInSplit}
              className="ov-btn-ghost h-6 border border-[var(--ov-border)] px-2 text-[11px]"
            >
              {t('epub_viewer.split_open_here')}
            </button>
          )}
          {!footnote.targetHidden && (
            <button
              type="button"
              data-testid={isXref ? 'epub-xref-jump-btn' : 'epub-footnote-jump-btn'}
              onClick={onJumpToSource}
              className="ov-btn-ghost h-6 border border-[var(--ov-border)] px-2 text-[11px]"
            >
              {jumpText}
            </button>
          )}
          <button
            type="button"
            aria-label={t('epub_viewer.close')}
            onClick={onClose}
            className="ov-btn-ghost h-6 px-2 text-[11px]"
          >
            <IconClose size={12} />
          </button>
        </div>
      </div>
      <EpubFrame
        docId={docId}
        variant="note"
        title={titleText}
        testId="epub-note-frame"
        className="block w-full"
        style={{ height: `${noteHeight}px` }}
        publisherCss={footnote.css}
        onDocument={setNoteDoc}
      >
        <div
          className="ov-epub-content ov-epub-publisher"
          {...epubReaderTextAttrs({
            fontStack: noteFontStack,
            textAlign: readerTextAlign,
            hyphens: false,
            measureWidth: 'normal',
            paragraphSpacing: readerParagraphSpacing,
            fontWeight: readerFontWeight,
            letterSpacing: readerLetterSpacing,
            wordSpacing: readerWordSpacing,
            paragraphIndent: readerParagraphIndent,
          })}
          style={
            {
              fontSize: `${noteFontSize}px`,
              lineHeight: `${noteLineHeight}`,
              fontFamily: noteFontStack,
              '--ov-epub-fs': `${noteFontSize}px`,
              '--ov-epub-lh': `${noteLineHeight}`,
              '--ov-epub-ls': `${readerLetterSpacing}em`,
              '--ov-epub-ws': `${readerWordSpacing}em`,
              ...(noteFontStack ? { '--ov-epub-font': noteFontStack } : {}),
            } as Record<string, string>
          }
          onClick={(e: MouseEvent<HTMLDivElement>) => {
            const anchor = isElementNode(e.target) ? e.target.closest('a') : null;
            if (!anchor) return;
            const href = anchor.getAttribute('href') ?? '';
            if (href.startsWith('#') && onNavigateLink) {
              e.preventDefault();
              onNavigateLink(href, anchor);
            }
          }}
          dangerouslySetInnerHTML={{ __html: wrapEpubChapterHtml(footnote.html, footnote.root) }}
        />
      </EpubFrame>
    </div>
  );
}
