import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { rewriteEpubResourceUrls } from '../../services/engineClient';
import type { ThemeId } from '../../store/appStore';
import type {
  EpubBookInfo,
  EpubChapterContent,
  EpubFontFamily,
  EpubFontWeight,
  EpubMeasureWidth,
  EpubParagraphIndent,
  EpubParagraphSpacing,
  EpubResolvedLocation,
  EpubStyleMode,
  EpubTextAlign,
} from '../../types/epub';
import { IconWinClose } from '../Icons';
import { applyEpubThemeContrastGuard } from './epubContrast';
import { isElementNode } from './epubDom';
import { formatInteger } from './epubFormat';
import { EpubFrame } from './EpubFrame';
import { captureVisibleAnchor, computeFontStack, computeMeasureMaxWidth, epubReaderTextAttrs, locateCharRangeInBlock } from './epubPagination';
import type { EpubMarkLocation } from './useEpubBookmarks';
import type { EpubContentHandlers } from './useEpubContentInteractions';
import { wrapEpubChapterHtml } from './epubRoot';
import { resolveBookLayout } from './epubWritingMode';

export interface SplitBookmarkSurface {
  capture(): EpubMarkLocation | null;
  reveal(loc: EpubResolvedLocation, valid: () => boolean): Promise<boolean>;
}
export interface EpubSplitPaneProps {
  bookmarkRef?: RefObject<SplitBookmarkSurface | null>;
  onInteract?: () => void;
  selectionHandlers?: Pick<EpubContentHandlers, 'onContextMenu' | 'onKeyDown'>;
  docId: number;
  book: EpubBookInfo;
  splitSpineIndex: number;
  splitFragment: string | null;
  mainSpineIndex: number;
  theme: ThemeId;
  styleMode: EpubStyleMode;
  fontSize: number;
  lineHeight: number;
  fontFamily: EpubFontFamily;
  textAlign: EpubTextAlign;
  paragraphSpacing: EpubParagraphSpacing;
  fontWeight: EpubFontWeight;
  hyphens?: boolean;
  letterSpacing?: number;
  wordSpacing?: number;
  paragraphIndent?: EpubParagraphIndent;
  measureWidth?: EpubMeasureWidth;
  padPx?: number;
  showRuby?: boolean;
  loadChapterForSplit: (spineIndex: number) => Promise<EpubChapterContent | null>;
  onChangeSplitLocation: (spineIndex: number, fragment: string | null) => void;
  onSyncFromMain: () => void;
  onJumpMainToSplit: () => void;
  onClose: () => void;
}

export function EpubSplitPane({
  bookmarkRef, onInteract, selectionHandlers,
  docId,
  book,
  splitSpineIndex,
  splitFragment,
  mainSpineIndex,
  theme,
  styleMode,
  fontSize,
  lineHeight,
  fontFamily,
  textAlign,
  paragraphSpacing,
  fontWeight,
  hyphens = false,
  letterSpacing = 0,
  wordSpacing = 0,
  paragraphIndent = 'publisher',
  measureWidth = 'normal',
  padPx = 20,
  showRuby = true,
  loadChapterForSplit,
  onChangeSplitLocation,
  onSyncFromMain,
  onJumpMainToSplit,
  onClose,
}: EpubSplitPaneProps) {
  const { t, i18n } = useTranslation('common');
  const stageRef = useRef<HTMLDivElement | null>(null);
  const articleRef = useRef<HTMLElement | null>(null);
  const [splitChapter, setSplitChapter] = useState<EpubChapterContent | null>(null);
  const [loading, setLoading] = useState<boolean>(false);
  // The pane shows its chapter in a book frame of its own (ADR-006); effects that work on the
  // chapter DOM wait for the frame document.
  const [frameDoc, setFrameDoc] = useState<Document | null>(null);

  const landing = useRef<{loc:EpubResolvedLocation; valid:() => boolean; finish:(ok:boolean) => void} | null>(null);
  const [landingSeq, markLanding] = useState(0);
  useLayoutEffect(() => () => { landing.current?.finish(false); landing.current = null; }, []);
  useLayoutEffect(() => {
    if (!bookmarkRef) return;
    bookmarkRef.current = {
      capture() {
        const article = articleRef.current, stage = stageRef.current;
        if (!article || !stage || splitChapter?.spine_index !== splitSpineIndex) return null;
        return {article, spineIndex:splitSpineIndex, chapterTitle:splitChapter.title,
          ...captureVisibleAnchor(stage, article, 'horizontal', false, 0)};
      },
      async reveal(loc, valid) {
        const chapter = loc.spine_index === splitChapter?.spine_index ? splitChapter : await loadChapterForSplit(loc.spine_index);
        if (!valid()) return false;
        if (!chapter) throw Error('bookmark_chapter_unavailable');
        return new Promise(resolve => {
          landing.current?.finish(false);
          landing.current = {loc, valid, finish:resolve};
          setSplitChapter(chapter);
          onChangeSplitLocation(loc.spine_index, loc.fragment ?? null);
          markLanding(n => n + 1);
        });
      },
    };
    return () => { bookmarkRef.current = null; };
  }, [bookmarkRef, splitChapter, splitSpineIndex, loadChapterForSplit, onChangeSplitLocation]);

  useEffect(() => {
    // reveal already obtained this chapter before changing the controlled index.
    // Reading again can replace an uncacheable chapter after its landing was consumed.
    if (splitChapter?.spine_index === splitSpineIndex) { setLoading(false); return; }
    let cancelled = false;
    setLoading(true);
    void loadChapterForSplit(splitSpineIndex)
      .then((ch) => {
        if (!cancelled) setSplitChapter(ch);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [splitSpineIndex, splitChapter?.spine_index, loadChapterForSplit]);

  const processedHtml = useMemo(() => {
    if (!splitChapter) return '';
    return wrapEpubChapterHtml(rewriteEpubResourceUrls(splitChapter.html, docId), splitChapter.root);
  }, [splitChapter, docId]);

  const processedCss = useMemo(() => {
    if (!splitChapter?.css || styleMode !== 'publisher') return '';
    return rewriteEpubResourceUrls(splitChapter.css, docId);
  }, [splitChapter?.css, styleMode, docId]);

  useEffect(() => {
    const article = articleRef.current;
    if (!article || !processedHtml) return;
    applyEpubThemeContrastGuard(article, theme, styleMode);
  }, [processedHtml, theme, styleMode, frameDoc]);

  useEffect(() => {
    const stage = stageRef.current;
    const article = articleRef.current;
    if (!stage || !article || !splitChapter) return;
    const target = landing.current;
    if (target) {
      landing.current = null;
      const {loc, valid, finish} = target;
      if (!valid() || loc.spine_index !== splitChapter.spine_index) { finish(false); return; }
      const block = article.querySelector<HTMLElement>(`[data-ov-block="${loc.block_index}"]`) ??
        (loc.fragment ? article.ownerDocument.getElementById(loc.fragment) : null);
      if (!block && loc.block_index !== 0) { finish(false); return; }
      const rect = block && loc.char_offset ? locateCharRangeInBlock(block, loc.char_offset)?.getBoundingClientRect?.() : null;
      stage.scrollTop = block ? stage.scrollTop + (rect ?? block.getBoundingClientRect()).top - stage.getBoundingClientRect().top : 0;
      finish(true);
      return;
    }
    if (splitFragment) {
      const target = article.querySelector<HTMLElement>(`[id="${CSS.escape(splitFragment)}"]`);
      if (target) {
        target.scrollIntoView?.({ block: 'start' });
        return;
      }
    }
    stage.scrollTop = 0;
  }, [splitChapter, splitFragment, frameDoc, landingSeq]);

  const chapterTitles = useMemo(() => {
    const map = new Map<number, string>();
    for (const toc of book.toc) {
      if (!map.has(toc.spine_index)) {
        map.set(toc.spine_index, toc.title);
      }
    }
    return map;
  }, [book.toc]);

  const fontStack = computeFontStack(fontFamily);
  const publisherClass = styleMode === 'publisher' ? 'ov-epub-publisher' : '';
  // The split pane always scrolls horizontally, so it follows the book's own text direction.
  const contentDir = useMemo(
    () => (resolveBookLayout(book).direction === 'rtl' ? 'rtl' : undefined),
    [book],
  );

  return (
    <section
      data-testid="epub-split-pane"
      onPointerDownCapture={onInteract} onFocusCapture={onInteract} onWheelCapture={onInteract}
      aria-label={t('epub_viewer.split_toggle')}
      className="flex min-h-0 min-w-0 flex-1 flex-col border-s border-[var(--ov-border-subtle)] bg-[var(--ov-surface)]"
    >
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-1.5 border-b border-[var(--ov-border-subtle)] bg-[var(--ov-chrome)] px-2.5 py-1 text-xs">
        <div className="flex min-w-0 flex-1 items-center gap-1">
          <button
            type="button"
            data-testid="epub-split-prev"
            disabled={splitSpineIndex <= 0}
            onClick={() => onChangeSplitLocation(Math.max(0, splitSpineIndex - 1), null)}
            aria-label={t('epub_viewer.prev_chapter')}
            className="rounded px-1.5 py-0.5 text-[var(--ov-muted)] hover:bg-[var(--ov-surface-hover)] hover:text-[var(--ov-fg)] disabled:opacity-40"
          >
            <span className="ov-dir-glyph" aria-hidden="true">‹</span>
          </button>
          <select
            data-testid="epub-split-chapter-select"
            value={splitSpineIndex}
            onChange={(e) => onChangeSplitLocation(Number(e.target.value), null)}
            aria-label={t('epub_viewer.split_toggle')}
            className="ov-input h-6 min-w-0 max-w-52 flex-1 truncate text-[11px]"
          >
            {book.spine.map((sp) => (
              <option key={sp.index} value={sp.index}>
                {chapterTitles.get(sp.index) ??
                  t('epub_viewer.split_chapter_fallback', {
                    index: formatInteger(i18n.language, sp.index + 1),
                    id: sp.id,
                  })}
              </option>
            ))}
          </select>
          <button
            type="button"
            data-testid="epub-split-next"
            disabled={splitSpineIndex + 1 >= book.spine.length}
            onClick={() =>
              onChangeSplitLocation(Math.min(book.spine.length - 1, splitSpineIndex + 1), null)
            }
            aria-label={t('epub_viewer.next_chapter')}
            className="rounded px-1.5 py-0.5 text-[var(--ov-muted)] hover:bg-[var(--ov-surface-hover)] hover:text-[var(--ov-fg)] disabled:opacity-40"
          >
            <span className="ov-dir-glyph" aria-hidden="true">›</span>
          </button>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            data-testid="epub-split-sync-main"
            disabled={splitSpineIndex === mainSpineIndex}
            onClick={onSyncFromMain}
            className="rounded px-1.5 py-0.5 text-[11px] text-[var(--ov-muted)] hover:bg-[var(--ov-surface-hover)] hover:text-[var(--ov-fg)] disabled:opacity-40"
          >
            {t('epub_viewer.split_sync_main')}
          </button>
          <button
            type="button"
            data-testid="epub-split-send-main"
            onClick={onJumpMainToSplit}
            className="rounded px-1.5 py-0.5 text-[11px] text-[var(--ov-muted)] hover:bg-[var(--ov-surface-hover)] hover:text-[var(--ov-fg)]"
          >
            {t('epub_viewer.split_jump_main')}
          </button>
          <button
            type="button"
            data-testid="epub-split-close"
            onClick={onClose}
            aria-label={t('epub_viewer.split_close')}
            title={t('epub_viewer.split_close')}
            className="ms-1 rounded p-1 text-[var(--ov-muted)] hover:bg-[var(--ov-surface-hover)] hover:text-[var(--ov-fg)]"
          >
            <IconWinClose size={11} />
          </button>
        </div>
      </div>

      {loading && !splitChapter && (
        <div className="flex min-h-0 flex-1 items-center justify-center bg-[var(--ov-bg)] text-xs text-[var(--ov-muted)]">
          {t('epub_viewer.loading')}
        </div>
      )}
      <EpubFrame
        docId={docId}
        variant="stage"
        title={chapterTitles.get(splitSpineIndex) ?? t('epub_viewer.book_frame')}
        hidden={loading && !splitChapter}
        testId="epub-split-frame"
        className="block min-h-0 min-w-0 flex-1"
        publisherCss={processedCss}
        publisherCssTestId="epub-split-publisher-style"
        onDocument={setFrameDoc}
      >
        <div
          ref={stageRef}
          data-testid="epub-split-stage"
          className="ov-epub-stage ov-epub-split-stage overflow-y-auto overflow-x-hidden"
          style={{ padding: 0 }}
        >
          {splitChapter && (
            <article
              ref={articleRef}
              data-testid="epub-split-article"
              data-epub-spine={splitChapter.spine_index}
              data-epub-title={splitChapter.title}
              {...selectionHandlers}
              lang={book.language || undefined}
              data-ov-dir={contentDir}
              {...epubReaderTextAttrs({
                fontStack,
                textAlign,
                hyphens,
                measureWidth,
                paragraphSpacing,
                fontWeight,
                showRuby,
                letterSpacing,
                wordSpacing,
                paragraphIndent,
              })}
              onClick={(e) => {
                const anchor = isElementNode(e.target) ? e.target.closest('a') : null;
                if (!anchor) return;
                const href = anchor.getAttribute('href') ?? '';
                if (href.startsWith('#ov-epub-link:')) {
                  e.preventDefault();
                  const [pathPart, frag] = href.slice('#ov-epub-link:'.length).split('#');
                  const targetIdx = book.spine.findIndex(
                    (s) => s.href.toLowerCase() === pathPart.toLowerCase(),
                  );
                  if (targetIdx >= 0) {
                    onChangeSplitLocation(targetIdx, frag ?? null);
                  }
                } else if (href.startsWith('#') && href.length > 1) {
                  e.preventDefault();
                  onChangeSplitLocation(splitSpineIndex, href.slice(1));
                }
              }}
              className={`ov-epub-content ${publisherClass}`}
              style={
                {
                  fontSize: `${fontSize}px`,
                  lineHeight: `${lineHeight}`,
                  fontFamily: fontStack,
                  maxWidth: computeMeasureMaxWidth(measureWidth) ?? 'none',
                  marginInline: 'auto',
                  paddingInline: `${padPx}px`,
                  paddingBlock: `${padPx}px`,
                  '--ov-epub-fs': `${fontSize}px`,
                  '--ov-epub-lh': `${lineHeight}`,
                  '--ov-epub-ls': `${letterSpacing}em`,
                  '--ov-epub-ws': `${wordSpacing}em`,
                  ...(fontStack ? { '--ov-epub-font': fontStack } : {}),
                } as CSSProperties
              }
              dangerouslySetInnerHTML={{ __html: processedHtml }}
            />
          )}
        </div>
      </EpubFrame>
    </section>
  );
}
