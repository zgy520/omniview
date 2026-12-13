import { memo, useEffect, useMemo, useRef, useState, type WheelEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { IconSort } from '../Icons';
import {
  canUseThumbBlobCache,
  getCachedImageSiblings,
  getCachedThumbObjectUrl,
  loadCachedThumbObjectUrl,
  setCachedFilmstripScroll,
  thumbCacheKey,
} from './imageDirectoryCache';
import { buildImageAssetUrl } from '../../services/engineClient';
import type { ImageSiblingItem, ImageSiblingSortMode } from '../../types/image';

interface ImageFilmstripProps {
  docId: number;
  currentUri: string;
  siblings: ImageSiblingItem[];
  sortMode: ImageSiblingSortMode;
  onChangeSortMode: (mode: ImageSiblingSortMode) => void;
  onSelectUri: (uri: string) => void;
}

const ITEM_STRIDE_PX = 54; // 48px button (h-12 w-12) + 6px gap (gap-1.5)
const WINDOW_THRESHOLD = 40;
const WINDOW_OVERSCAN = 12;

function nextSortMode(cur: ImageSiblingSortMode): ImageSiblingSortMode {
  if (cur === 'name') return 'mtime_desc';
  if (cur === 'mtime_desc') return 'size_desc';
  return 'name';
}

function sortLabelKey(mode: ImageSiblingSortMode): string {
  if (mode === 'mtime_desc') return 'image_viewer.sort_mtime';
  if (mode === 'size_desc') return 'image_viewer.sort_size';
  return 'image_viewer.sort_name';
}

const FilmstripThumb = memo(function FilmstripThumb({
  docId,
  itemUri,
  displayName,
  sizeBytes,
  modifiedAt,
}: {
  docId: number;
  itemUri: string;
  displayName: string;
  sizeBytes: number | null;
  modifiedAt: number | null;
}) {
  const useBlobCache = canUseThumbBlobCache();
  const cacheKey = thumbCacheKey(itemUri, sizeBytes, modifiedAt);
  const rawUrl = buildImageAssetUrl(docId, `sibling-thumb?uri=${encodeURIComponent(itemUri)}`);
  const [blobSrc, setBlobSrc] = useState<string | null>(() =>
    useBlobCache ? getCachedThumbObjectUrl(cacheKey) : null,
  );

  useEffect(() => {
    if (!useBlobCache) return;
    const hit = getCachedThumbObjectUrl(cacheKey);
    if (hit) {
      setBlobSrc(hit);
      return;
    }
    setBlobSrc(null);
    const controller = new AbortController();
    void loadCachedThumbObjectUrl(cacheKey, rawUrl, controller.signal).then((resolved) => {
      if (!controller.signal.aborted && resolved) {
        setBlobSrc(resolved);
      }
    });
    return () => {
      controller.abort();
    };
  }, [useBlobCache, cacheKey, rawUrl]);

  const effectiveSrc = useBlobCache ? blobSrc : rawUrl;
  if (!effectiveSrc) {
    return <span className="block h-full w-full" aria-hidden="true" />;
  }
  return (
    <img
      src={effectiveSrc}
      alt={displayName}
      loading="lazy"
      decoding="async"
      draggable={false}
      className="h-full w-full object-contain"
    />
  );
});

export function ImageFilmstrip({
  docId,
  currentUri,
  siblings,
  sortMode,
  onChangeSortMode,
  onSelectUri,
}: ImageFilmstripProps) {
  const { t } = useTranslation('common');
  const stripRef = useRef<HTMLDivElement | null>(null);
  const activeBtnRef = useRef<HTMLButtonElement | null>(null);
  const [scrollLeft, setScrollLeft] = useState(
    () => getCachedImageSiblings(currentUri)?.scrollLeft ?? 0,
  );
  const [viewportWidth, setViewportWidth] = useState(800);

  const currentIndex = useMemo(
    () => siblings.findIndex((s) => s.uri === currentUri),
    [siblings, currentUri],
  );
  const isWindowed = siblings.length > WINDOW_THRESHOLD;

  useEffect(() => {
    const strip = stripRef.current;
    if (!strip) return;
    const savedScroll = getCachedImageSiblings(currentUri)?.scrollLeft;
    if (savedScroll && savedScroll > 0 && strip.scrollLeft === 0) {
      strip.scrollLeft = savedScroll;
      setScrollLeft(savedScroll);
    }
    const measure = () => {
      setViewportWidth(strip.clientWidth || 800);
    };
    measure();
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(measure);
      ro.observe(strip);
      return () => ro.disconnect();
    }
    return undefined;
  }, [currentUri]);

  useEffect(() => {
    const el = activeBtnRef.current;
    if (el && typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ block: 'nearest', inline: 'center', behavior: 'smooth' });
      return;
    }
    const strip = stripRef.current;
    if (strip && isWindowed && currentIndex >= 0) {
      const targetCenter = currentIndex * ITEM_STRIDE_PX - (strip.clientWidth || viewportWidth) / 2 + 24;
      const nextLeft = Math.max(0, targetCenter);
      if (typeof strip.scrollTo === 'function') {
        strip.scrollTo({ left: nextLeft, behavior: 'smooth' });
      } else {
        strip.scrollLeft = nextLeft;
      }
      setScrollLeft(nextLeft);
      setCachedFilmstripScroll(currentUri, nextLeft);
    }
  }, [currentUri, currentIndex, isWindowed, viewportWidth]);

  const visibleRange = useMemo(() => {
    if (!isWindowed) {
      return { start: 0, end: Math.max(0, siblings.length - 1) };
    }
    const absScroll = Math.abs(scrollLeft);
    const firstVisible = Math.floor(absScroll / ITEM_STRIDE_PX);
    const visibleCount = Math.ceil(Math.max(200, viewportWidth) / ITEM_STRIDE_PX);
    const start = Math.max(0, firstVisible - WINDOW_OVERSCAN);
    const end = Math.min(siblings.length - 1, firstVisible + visibleCount + WINDOW_OVERSCAN);
    return { start, end };
  }, [isWindowed, scrollLeft, viewportWidth, siblings.length]);

  if (siblings.length <= 1) return null;

  const leadingPad = isWindowed ? visibleRange.start * ITEM_STRIDE_PX : 0;
  const trailingPad = isWindowed
    ? Math.max(0, (siblings.length - 1 - visibleRange.end) * ITEM_STRIDE_PX)
    : 0;
  const visibleItems = isWindowed
    ? siblings.slice(visibleRange.start, visibleRange.end + 1)
    : siblings;

  function handleWheel(e: WheelEvent<HTMLDivElement>) {
    const strip = stripRef.current;
    if (!strip) return;
    if (Math.abs(e.deltaY) > Math.abs(e.deltaX) && e.deltaY !== 0) {
      e.preventDefault();
      e.stopPropagation();
      const delta = e.deltaY * (e.deltaMode === 1 ? 28 : 1);
      strip.scrollLeft += delta;
      setScrollLeft(strip.scrollLeft);
      setCachedFilmstripScroll(currentUri, strip.scrollLeft);
    }
  }

  const sortLabel = t(sortLabelKey(sortMode));

  return (
    <div
      data-testid="image-filmstrip"
      className="flex h-16 shrink-0 items-center border-t border-[var(--ov-border-subtle)] bg-[var(--ov-chrome)]"
    >
      <div className="flex h-full shrink-0 items-center border-e border-[var(--ov-border-subtle)] px-1.5">
        <button
          type="button"
          data-testid="image-filmstrip-sort"
          aria-label={sortLabel}
          title={sortLabel}
          onClick={() => onChangeSortMode(nextSortMode(sortMode))}
          className={`flex h-11 w-12 shrink-0 cursor-pointer flex-col items-center justify-center gap-0.5 rounded-md border border-transparent px-1 text-[9px] leading-tight text-[var(--ov-fg)] transition-colors hover:bg-[var(--ov-accent-soft)] ${
            sortMode !== 'name' ? 'bg-[var(--ov-accent-soft)] font-medium' : ''
          }`}
        >
          <IconSort size={12} />
          <span className="max-w-full truncate">{sortLabel}</span>
        </button>
      </div>

      <div
        ref={stripRef}
        data-testid="image-filmstrip-track"
        onScroll={(e) => {
          const next = e.currentTarget.scrollLeft;
          setScrollLeft(next);
          setCachedFilmstripScroll(currentUri, next);
        }}
        onWheel={handleWheel}
        className="flex h-full min-w-0 flex-1 items-center overflow-x-auto px-3 py-1.5"
      >
        <div
          className="flex shrink-0 items-center gap-1.5"
          style={
            isWindowed
              ? { paddingInlineStart: `${leadingPad}px`, paddingInlineEnd: `${trailingPad}px` }
              : undefined
          }
        >
          {visibleItems.map((item) => {
            const isCurrent = item.uri === currentUri;
            return (
              <button
                key={item.uri}
                ref={isCurrent ? activeBtnRef : undefined}
                type="button"
                title={item.display_name}
                aria-current={isCurrent ? 'true' : undefined}
                data-testid={isCurrent ? 'image-filmstrip-active' : 'image-filmstrip-item'}
                onClick={() => {
                  if (!isCurrent) onSelectUri(item.uri);
                }}
                className={`group relative flex h-12 w-12 shrink-0 items-center justify-center overflow-hidden rounded-md border bg-[var(--ov-img-stage-bg)] transition-all ${
                  isCurrent
                    ? 'border-[var(--ov-fg)] ring-2 ring-[var(--ov-fg)]/25'
                    : 'border-[var(--ov-border-subtle)] opacity-75 hover:border-[var(--ov-border)] hover:opacity-100'
                }`}
              >
                <FilmstripThumb
                  docId={docId}
                  itemUri={item.uri}
                  displayName={item.display_name}
                  sizeBytes={item.size_bytes}
                  modifiedAt={item.modified_at}
                />
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}
