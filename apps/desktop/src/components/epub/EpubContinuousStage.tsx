import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type RefObject,
} from 'react';
import { useTranslation } from 'react-i18next';
import { engineClient, nextEngineRequestId, rewriteEpubResourceUrls } from '../../services/engineClient';
import type { EpubBookInfo, EpubChapterContent } from '../../types/engine';
import { EpubFrame } from './EpubFrame';
import {
  CONTINUOUS_SLOT_EXTRA_HEIGHT,
  computeMountedChapterWindow,
  estimateChapterPlaceholderHeight,
  resolveActiveChapterFromOffsets,
} from './epubContinuousWindow';
import { wrapEpubChapterHtml } from './epubRoot';
import { computeFontStack, computeMeasureMaxWidth, epubReaderTextAttrs, locateCharRangeInBlock } from './epubPagination';
import type { EpubContentHandlers } from './useEpubContentInteractions';
import type { EpubViewState } from './useEpubViewState';

export interface EpubContinuousLocate {
  seq: number;
  spineIndex: number;
  ratio?: number | null;
  blockIndex?: number;
  charOffset?: number;
  fragment?: string | null;
}

export interface EpubContinuousPosition {
  spineIndex: number;
  intraRatio: number;
  blockIndex: number;
  charOffset: number;
}

interface EpubContinuousStageProps {
  docId: number;
  book: EpubBookInfo;
  activeSpineIndex: number;
  view: EpubViewState;
  /** Spine sequence scrolled through (linear chapters; defaults to the whole spine). */
  sequence?: number[];
  /** Explicit landing intent (enable, TOC/search/scrub/history jump, mode re-entry). */
  locate?: EpubContinuousLocate | null;
  onActiveChapterChange: (spineIndex: number) => void;
  onReadingPosition?: (pos: EpubContinuousPosition) => void;
  onChapterContent?: (chapter: EpubChapterContent) => void;
  contentHandlers?: EpubContentHandlers;
  bookLanguage?: string;
  onFrameReady?: () => void;
  /** Shared with the viewer so keyboard paging / auto-scroll drive this container. */
  stageRef?: RefObject<HTMLDivElement | null>;
  /** Receives the active chapter article (CFI, search highlight, decorations). */
  contentRef?: RefObject<HTMLElement | null>;
}

type ArticleStyle = CSSProperties & Record<string, string | number | undefined>;

/**
 * Bounded cross-chapter continuous EPUB reader (ADR-018):
 * - Strictly keeps ADR-006 sandboxed `iframe` isolation per chapter (never merges chapter HTML).
 * - Mounts at most 3 adjacent chapter iframes; off-window bodies are released and requests cancelled.
 * - Unmounted chapters keep their measured placeholder height to prevent scroll jumps.
 * - Explicit locate intents position the stage; scrolling reports the reading position back.
 */
export function EpubContinuousStage(props: EpubContinuousStageProps) {
  return <ContinuousBook key={props.docId} {...props} />;
}

function ContinuousBook({
  docId,
  book,
  activeSpineIndex,
  view,
  sequence,
  locate,
  onActiveChapterChange,
  onReadingPosition,
  onChapterContent,
  contentHandlers,
  bookLanguage,
  onFrameReady,
  stageRef: externalStageRef,
  contentRef,
}: EpubContinuousStageProps) {
  const { t } = useTranslation('common');
  const stageRef = useRef<HTMLDivElement | null>(null);
  const slotRefs = useRef<Map<number, HTMLDivElement>>(new Map());
  const articleRefs = useRef<Map<number, HTMLElement>>(new Map());
  const heightsRef = useRef<Map<number, number>>(new Map());
  const pending = useMemo(() => new Map<number, { id: number; controller: AbortController }>(), []);
  const [heightsVersion, setHeightsVersion] = useState(0);
  const [chaptersByIndex, setChaptersByIndex] = useState<Map<number, EpubChapterContent>>(
    () => new Map(),
  );
  const [frameDocs, setFrameDocs] = useState<Map<number, Document>>(() => new Map());
  const [errorsByIndex, setErrorsByIndex] = useState<Set<number>>(() => new Set());
  const [retryTick, setRetryTick] = useState(0);
  const activeRef = useRef(activeSpineIndex);
  activeRef.current = activeSpineIndex;
  const lastNotifiedRef = useRef<number | null>(null);
  const lastPositionRef = useRef<string>('');
  const programmaticScrollRef = useRef<{ top: number; until: number } | null>(null);
  const consumedLocateSeqRef = useRef<number>(-1);
  const initialLocateDoneRef = useRef(false);

  const seq = useMemo(
    () => sequence ?? book.spine.map((_, i) => i),
    [sequence, book.spine],
  );
  const mountedWindow = useMemo(
    () => computeMountedChapterWindow(seq, activeSpineIndex),
    [seq, activeSpineIndex],
  );
  const mountedSet = useMemo(() => new Set(mountedWindow), [mountedWindow]);

  const setStageNode = useCallback(
    (node: HTMLDivElement | null) => {
      stageRef.current = node;
      if (externalStageRef) externalStageRef.current = node;
    },
    [externalStageRef],
  );

  // Bound chapter bodies as well as frames. Retain overlapping requests across scrolls.
  useEffect(() => () => {
    for (const request of pending.values()) {
      request.controller.abort();
      void engineClient.requestCancel(request.id).catch(() => {});
    }
    pending.clear();
  }, [pending]);

  useEffect(() => {
    for (const [idx, request] of pending) {
      if (mountedSet.has(idx)) continue;
      pending.delete(idx);
      request.controller.abort();
      void engineClient.requestCancel(request.id).catch(() => {});
    }
    setChaptersByIndex(prev => {
      if ([...prev.keys()].every(idx => mountedSet.has(idx))) return prev;
      return new Map([...prev].filter(([idx]) => mountedSet.has(idx)));
    });
    setErrorsByIndex(prev => {
      if ([...prev].every(idx => mountedSet.has(idx))) return prev;
      return new Set([...prev].filter(idx => mountedSet.has(idx)));
    });
  }, [mountedSet, pending]);

  useEffect(() => {
    for (const idx of mountedWindow) {
      if (chaptersByIndex.has(idx) || pending.has(idx) || errorsByIndex.has(idx)) continue;
      const request = { id: nextEngineRequestId(), controller: new AbortController() };
      pending.set(idx, request);
      void engineClient.epubReadChapter(docId, idx, request.id, request.controller.signal)
        .then(ch => {
          if (pending.get(idx) !== request) return;
          setChaptersByIndex(prev => new Map(prev).set(idx, ch));
        })
        .catch(() => {
          if (pending.get(idx) !== request || request.controller.signal.aborted) return;
          setErrorsByIndex(prev => new Set(prev).add(idx));
        })
        .finally(() => {
          if (pending.get(idx) === request) pending.delete(idx);
        });
    }
  }, [chaptersByIndex, docId, mountedWindow, pending, errorsByIndex, retryTick]);

  // A prefetched neighbour can become active without completing another read.
  const activeChapter = chaptersByIndex.get(activeSpineIndex);
  useLayoutEffect(() => {
    if (contentRef) contentRef.current = articleRefs.current.get(activeSpineIndex) ?? null;
    if (activeChapter) onChapterContent?.(activeChapter);
  }, [activeChapter, activeSpineIndex, contentRef, onChapterContent]);

  // Evict detached frameDoc references so GC can reclaim unmounted chapter iframes promptly.
  useEffect(() => {
    setFrameDocs((prev) => {
      let changed = false;
      const next = new Map(prev);
      for (const key of next.keys()) {
        if (!mountedSet.has(key)) {
          next.delete(key);
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [mountedSet]);

  const recordHeight = useCallback((idx: number, height: number) => {
    if (!Number.isFinite(height) || height <= 0) return;
    const rounded = Math.round(height);
    const prev = heightsRef.current.get(idx);
    if (prev === rounded) return;
    heightsRef.current.set(idx, rounded);
    // Compensate scroll when a chapter above the viewport changes height (image/font load,
    // typography change) so the reading line does not jump.
    const stage = stageRef.current;
    const slot = slotRefs.current.get(idx);
    if (stage && slot && prev !== undefined) {
      const stageRect = stage.getBoundingClientRect();
      const slotTop = slot.getBoundingClientRect().top - stageRect.top + stage.scrollTop;
      if (slotTop + prev < stage.scrollTop) {
        stage.scrollTop += rounded - prev;
      }
    }
    setHeightsVersion((v) => v + 1);
  }, []);

  // Measure the article itself (body.scrollHeight can only grow inside a fixed-height frame)
  // and keep measuring as images/fonts/layout settle.
  useEffect(() => {
    const observers: ResizeObserver[] = [];
    for (const idx of mountedWindow) {
      const article = articleRefs.current.get(idx);
      if (!article) continue;
      recordHeight(idx, article.getBoundingClientRect().height);
      const RO = article.ownerDocument.defaultView?.ResizeObserver ?? globalThis.ResizeObserver;
      if (typeof RO === 'function') {
        const observer = new RO(() => {
          recordHeight(idx, article.getBoundingClientRect().height);
        });
        observer.observe(article);
        observers.push(observer);
      }
    }
    return () => observers.forEach((o) => o.disconnect());
  }, [frameDocs, mountedWindow, chaptersByIndex, recordHeight,
    view.fontSize, view.lineHeight, view.measureWidth, view.fontFamily, view.padPx, view.styleMode, view.letterSpacing, view.wordSpacing, view.paragraphIndent]);

  const slotBand = useCallback((idx: number) => {
    const stage = stageRef.current;
    const slot = slotRefs.current.get(idx);
    if (!stage || !slot) return null;
    const stageRect = stage.getBoundingClientRect();
    const rect = slot.getBoundingClientRect();
    return {
      spineIndex: idx,
      top: rect.top - stageRect.top + stage.scrollTop,
      height: rect.height || slot.offsetHeight,
    };
  }, []);

  const scrollStageTo = useCallback((top: number) => {
    const stage = stageRef.current;
    if (!stage) return;
    const clamped = Math.max(0, top);
    programmaticScrollRef.current = { top: clamped, until: Date.now() + 400 };
    stage.scrollTop = clamped;
  }, []);

  // Explicit locate: on mount (enable/restore) and on each new locate intent. Retries as the
  // target chapter loads/measures so block/fragment landings survive async heights.
  useLayoutEffect(() => {
    const target = locate ?? (initialLocateDoneRef.current
      ? null
      : { seq: -1, spineIndex: activeSpineIndex, ratio: null, blockIndex: 0, fragment: null });
    if (!target) return;
    if (target.seq >= 0 && consumedLocateSeqRef.current === target.seq) return;
    const band = slotBand(target.spineIndex);
    const stage = stageRef.current;
    if (!band || !stage) return;
    let offset = band.top;
    const article = articleRefs.current.get(target.spineIndex);
    let precise = false;
    const needsArticle = Boolean(target.fragment) || (target.blockIndex ?? 0) > 0 || (target.charOffset ?? 0) > 0;
    if (article && needsArticle) {
      const el = target.fragment
        ? article.ownerDocument.getElementById(target.fragment)
        : article.querySelector<HTMLElement>(`[data-ov-block="${target.blockIndex}"]`);
      if (el) {
        const stageRect = stage.getBoundingClientRect();
        const frameTop = article.ownerDocument.defaultView?.frameElement?.getBoundingClientRect().top ?? 0;
        const range = target.charOffset ? locateCharRangeInBlock(el, target.charOffset) : null;
        offset = stage.scrollTop + frameTop + (range?.getBoundingClientRect?.() ?? el.getBoundingClientRect()).top - stageRect.top
          - Math.max(24, stage.clientHeight * 0.25);
        precise = true;
      }
    } else if (!needsArticle && typeof target.ratio === 'number' && Number.isFinite(target.ratio)) {
      offset = band.top + Math.min(1, Math.max(0, target.ratio)) * band.height
        - stage.clientHeight * 0.25;
      precise = true;
    }
    scrollStageTo(offset);
    initialLocateDoneRef.current = true;
    if (target.seq >= 0 && (precise || article)) {
      consumedLocateSeqRef.current = target.seq;
    }
  }, [locate, activeSpineIndex, chaptersByIndex, frameDocs, heightsVersion, slotBand, scrollStageTo]);

  const handleScroll = useCallback(() => {
    const el = stageRef.current;
    if (!el) return;
    const programmatic = programmaticScrollRef.current;
    if (programmatic && Date.now() < programmatic.until
      && Math.abs(el.scrollTop - programmatic.top) <= 4) {
      return;
    }
    programmaticScrollRef.current = null;
    const bands = seq
      .map((idx) => slotBand(idx))
      .filter((b): b is NonNullable<typeof b> => b !== null);
    const nextIdx = resolveActiveChapterFromOffsets(
      bands,
      el.scrollTop,
      el.clientHeight,
      activeRef.current,
    );
    const band = bands.find((b) => b.spineIndex === nextIdx);
    const readingLine = el.scrollTop + Math.max(0, el.clientHeight) * 0.25;
    const intraRatio = band && band.height > 0
      ? Math.min(1, Math.max(0, (readingLine - band.top) / band.height))
      : 0;
    let blockIndex = 0;
    const article = articleRefs.current.get(nextIdx);
    if (article) {
      const stageRect = el.getBoundingClientRect();
      const frameTop = article.ownerDocument.defaultView?.frameElement?.getBoundingClientRect().top ?? 0;
      const lineViewportY = stageRect.top + Math.max(0, el.clientHeight) * 0.25 - frameTop;
      for (const block of article.querySelectorAll<HTMLElement>('[data-ov-block]')) {
        if (block.getBoundingClientRect().top <= lineViewportY) {
          const parsed = Number(block.getAttribute('data-ov-block'));
          if (Number.isFinite(parsed)) blockIndex = parsed;
        } else {
          break;
        }
      }
    }
    const positionKey = `${nextIdx}:${blockIndex}:${intraRatio.toFixed(3)}`;
    if (positionKey !== lastPositionRef.current) {
      lastPositionRef.current = positionKey;
      onReadingPosition?.({ spineIndex: nextIdx, intraRatio, blockIndex, charOffset: 0 });
    }
    if (nextIdx !== activeRef.current && lastNotifiedRef.current !== nextIdx) {
      lastNotifiedRef.current = nextIdx;
      onActiveChapterChange(nextIdx);
    }
    if (nextIdx === activeRef.current) {
      lastNotifiedRef.current = null;
    }
  }, [seq, slotBand, onActiveChapterChange, onReadingPosition]);

  const fontStack = computeFontStack(view.fontFamily);
  const measureMax = computeMeasureMaxWidth(view.measureWidth);
  const publisherClass = view.styleMode === 'publisher' ? 'ov-epub-publisher' : '';
  const contentDir = view.textDirection === 'rtl' ? 'rtl' : undefined;
  const readerTextAttrs = epubReaderTextAttrs({
    fontStack,
    footnoteDisplay: view.footnoteDisplay,
    textAlign: view.textAlign,
    hyphens: view.hyphens,
    measureWidth: view.measureWidth,
    paragraphSpacing: view.paragraphSpacing,
    fontWeight: view.fontWeight,
    showRuby: view.showRuby,
    letterSpacing: view.letterSpacing,
    wordSpacing: view.wordSpacing,
    paragraphIndent: view.paragraphIndent,
  });

  return (
    <div
      ref={setStageNode}
      data-testid="epub-continuous-stage"
      data-mounted-frames={mountedWindow.length}
      onScroll={handleScroll}
      className="relative flex min-h-0 flex-1 flex-col gap-4 overflow-auto px-4 py-3"
    >
      {seq.map((idx) => {
        const item = book.spine[idx];
        if (!item) return null;
        const isMounted = mountedSet.has(idx);
        const ch = chaptersByIndex.get(idx);
        const heightPx =
          heightsRef.current.get(idx) ?? estimateChapterPlaceholderHeight(item.byte_len);
        const placeholderStyle = {
          minHeight: `${(heightsVersion >= 0 ? heightPx : heightPx) + CONTINUOUS_SLOT_EXTRA_HEIGHT}px`,
        };
        const html = isMounted && ch ? rewriteEpubResourceUrls(ch.html, docId) : '';
        const publisherCss = isMounted && ch && view.styleMode === 'publisher' && ch.css
          ? rewriteEpubResourceUrls(ch.css, docId)
          : '';
        return (
          <div
            key={idx}
            ref={(node) => {
              if (node) slotRefs.current.set(idx, node);
              else slotRefs.current.delete(idx);
            }}
            data-testid={`epub-continuous-slot-${idx}`}
            data-mounted={isMounted ? 'true' : 'false'}
            style={placeholderStyle}
            className="w-full shrink-0 border-b border-[var(--ov-border-subtle)] pb-4"
          >
            {isMounted && ch ? (
              <EpubFrame
                docId={docId}
                variant="flow"
                title={t('epub_viewer.chapter_frame_title', {
                  index: idx + 1,
                })}
                testId={`epub-continuous-frame-${idx}`}
                className="block w-full border-0 bg-transparent"
                style={{ height: `${heightPx}px` }}
                publisherCss={publisherCss}
                publisherCssTestId={`epub-continuous-publisher-style-${idx}`}
                onDocument={(fdoc) => {
                  setFrameDocs((prev) => {
                    if (prev.get(idx) === fdoc) return prev;
                    const next = new Map(prev);
                    next.set(idx, fdoc);
                    return next;
                  });
                  onFrameReady?.();
                }}
              >
                <article
                  ref={(node) => {
                    if (node) {
                      articleRefs.current.set(idx, node);
                      if (idx === activeRef.current && contentRef) contentRef.current = node;
                    } else {
                      articleRefs.current.delete(idx);
                    }
                  }}
                  data-testid={`epub-continuous-article-${idx}`}
                  data-epub-spine={idx}
                  data-epub-title={ch.title}
                  lang={bookLanguage || undefined}
                  data-ov-dir={contentDir}
                  {...readerTextAttrs}
                  onClick={contentHandlers?.onClick}
                  onMouseOver={contentHandlers?.onMouseOver}
                  onMouseOut={contentHandlers?.onMouseOut}
                  onContextMenu={contentHandlers?.onContextMenu}
                  onKeyDown={contentHandlers?.onKeyDown}
                  className={`ov-epub-content ov-epub-scroll-article ${publisherClass}`}
                  style={{
                    fontSize: `${view.fontSize}px`,
                    lineHeight: view.lineHeight,
                    fontFamily: fontStack,
                    maxWidth: measureMax ?? 'none',
                    paddingBlock: `${view.padPx}px`,
                    paddingInline: `${view.padPx}px`,
                    '--ov-epub-fs': `${view.fontSize}px`,
                    '--ov-epub-lh': `${view.lineHeight}`,
                    '--ov-epub-ls': `${view.letterSpacing}em`,
                    '--ov-epub-ws': `${view.wordSpacing}em`,
                    ...(fontStack ? { '--ov-epub-font': fontStack } : {}),
                  } as ArticleStyle}
                  dangerouslySetInnerHTML={{
                    __html: wrapEpubChapterHtml(html, ch.root),
                  }}
                />
              </EpubFrame>
            ) : isMounted && errorsByIndex.has(idx) ? (
              <div
                role="alert"
                data-testid={`epub-continuous-error-${idx}`}
                className="flex h-full items-center justify-center gap-2 text-[11px] text-[var(--ov-muted)]"
              >
                <span>{idx + 1} / {book.spine.length}</span>
                <button
                  type="button"
                  data-testid={`epub-continuous-retry-${idx}`}
                  className="rounded border border-[var(--ov-border)] px-2 py-0.5"
                  onClick={() => {
                    setErrorsByIndex(prev => {
                      const next = new Set(prev);
                      next.delete(idx);
                      return next;
                    });
                    setRetryTick((n) => n + 1);
                  }}
                >
                  {t('app_shell.reload_file')}
                </button>
              </div>
            ) : (
              <div
                aria-hidden="true"
                className="flex h-full items-center justify-center text-[11px] text-[var(--ov-muted)]"
              >
                {idx + 1} / {book.spine.length}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
