import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { engineClient, nextEngineRequestId, rewriteEpubResourceUrls } from '../../services/engineClient';
import type { EpubBookInfo, EpubChapterContent } from '../../types/engine';
import { EpubFrame } from './EpubFrame';
import {
  DEFAULT_CHAPTER_PLACEHOLDER_HEIGHT,
  computeMountedChapterWindow,
  resolveActiveChapterFromOffsets,
} from './epubContinuousWindow';
import { wrapEpubChapterHtml } from './epubRoot';
import { computeFontStack, computeMeasureMaxWidth } from './epubPagination';
import type { EpubViewState } from './useEpubViewState';

interface EpubContinuousStageProps {
  docId: number;
  book: EpubBookInfo;
  activeSpineIndex: number;
  view: EpubViewState;
  onActiveChapterChange: (spineIndex: number) => void;
}

/**
 * Bounded cross-chapter continuous EPUB reader (ADR-018):
 * - Strictly keeps ADR-006 sandboxed `iframe` isolation per chapter (never merges chapter HTML).
 * - Mounts at most 3 adjacent chapter iframes (`active - 1`, `active`, `active + 1`).
 * - Unmounted chapters collapse to their last measured placeholder height to prevent scroll jumps.
 */
export function EpubContinuousStage(props: EpubContinuousStageProps) {
  return <ContinuousBook key={props.docId} {...props} />;
}

function ContinuousBook({
  docId,
  book,
  activeSpineIndex,
  view,
  onActiveChapterChange,
}: EpubContinuousStageProps) {
  const { t } = useTranslation('common');
  const stageRef = useRef<HTMLDivElement | null>(null);
  const slotRefs = useRef<Map<number, HTMLDivElement>>(new Map());
  const heightsRef = useRef<Map<number, number>>(new Map());
  const pending = useMemo(() => new Map<number, { id: number; controller: AbortController }>(), []);
  const [heightsVersion, setHeightsVersion] = useState(0);
  const [chaptersByIndex, setChaptersByIndex] = useState<Map<number, EpubChapterContent>>(
    () => new Map(),
  );
  const [frameDocs, setFrameDocs] = useState<Map<number, Document>>(() => new Map());
  const activeRef = useRef(activeSpineIndex);
  activeRef.current = activeSpineIndex;


  const spineCount = book.spine.length;
  const mountedWindow = useMemo(
    () => computeMountedChapterWindow(spineCount, activeSpineIndex),
    [spineCount, activeSpineIndex],
  );
  const mountedSet = useMemo(() => new Set(mountedWindow), [mountedWindow]);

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
  }, [mountedSet, pending]);

  useEffect(() => {
    for (const idx of mountedWindow) {
      if (chaptersByIndex.has(idx) || pending.has(idx)) continue;
      const request = { id: nextEngineRequestId(), controller: new AbortController() };
      pending.set(idx, request);
      void engineClient.epubReadChapter(docId, idx, request.id, request.controller.signal)
        .then(ch => {
          if (pending.get(idx) !== request) return;
          setChaptersByIndex(prev => new Map(prev).set(idx, ch));
        })
        .catch(() => request.controller.abort())
        .finally(() => {
          if (pending.get(idx) === request) pending.delete(idx);
        });
    }
  }, [chaptersByIndex, docId, mountedWindow, pending]);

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

  // Measure mounted chapter frame heights to keep placeholders accurate after unmount.
  useEffect(() => {
    let changed = false;
    for (const idx of mountedWindow) {
      const fdoc = frameDocs.get(idx);
      const h = fdoc?.body?.scrollHeight ?? 0;
      if (h > 40 && heightsRef.current.get(idx) !== h) {
        heightsRef.current.set(idx, h);
        changed = true;
      }
    }
    if (changed) {
      setHeightsVersion((v) => v + 1);
    }
  }, [frameDocs, mountedWindow, view.fontSize, view.lineHeight, view.measureWidth]);

  const handleScroll = useCallback(() => {
    const el = stageRef.current;
    if (!el) return;
    const bands: { spineIndex: number; top: number; height: number }[] = [];
    for (const idx of mountedWindow) {
      const slot = slotRefs.current.get(idx);
      if (!slot) continue;
      bands.push({ spineIndex: idx, top: slot.offsetTop, height: slot.offsetHeight });
    }
    const nextIdx = resolveActiveChapterFromOffsets(
      bands,
      el.scrollTop,
      el.clientHeight,
      activeRef.current,
    );
    if (nextIdx !== activeRef.current) {
      onActiveChapterChange(nextIdx);
    }
  }, [mountedWindow, onActiveChapterChange]);

  const fontStack = computeFontStack(view.fontFamily);
  const measureMax = computeMeasureMaxWidth(view.measureWidth);

  return (
    <div
      ref={stageRef}
      data-testid="epub-continuous-stage"
      data-mounted-frames={mountedWindow.length}
      onScroll={handleScroll}
      className="flex min-h-0 flex-1 flex-col gap-4 overflow-auto px-4 py-3"
    >
      {book.spine.map((item, idx) => {
        const isMounted = mountedSet.has(idx);
        const ch = chaptersByIndex.get(idx);
        const heightPx =
          heightsRef.current.get(idx) ?? DEFAULT_CHAPTER_PLACEHOLDER_HEIGHT;
        // Reference heightsVersion so placeholder heights stay in sync after measurement.
        const placeholderStyle = {
          minHeight: `${heightsVersion >= 0 ? heightPx : DEFAULT_CHAPTER_PLACEHOLDER_HEIGHT}px`,
        };
        const html = isMounted && ch ? rewriteEpubResourceUrls(ch.html, docId) : '';
        return (
          <div
            key={item.href || idx}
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
                onDocument={(fdoc) => {
                  setFrameDocs((prev) => {
                    if (prev.get(idx) === fdoc) return prev;
                    const next = new Map(prev);
                    next.set(idx, fdoc);
                    return next;
                  });
                }}
              >
                <article
                  className="ov-epub-article mx-auto"
                  style={{
                    fontSize: `${view.fontSize}px`,
                    lineHeight: view.lineHeight,
                    fontFamily: fontStack,
                    maxWidth: measureMax,
                    paddingInline: `${view.padPx}px`,
                  }}
                  dangerouslySetInnerHTML={{
                    __html: wrapEpubChapterHtml(html, ch.root),
                  }}
                />
              </EpubFrame>
            ) : (
              <div
                aria-hidden="true"
                className="flex h-full items-center justify-center text-[11px] text-[var(--ov-muted)]"
              >
                {idx + 1} / {spineCount}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
