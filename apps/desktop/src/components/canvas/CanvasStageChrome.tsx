import type { RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { IconChevronDown, IconClose, IconSearch } from '../Icons';
import { isLineShape, type ShapeKind } from './blockSchemas';
import type { drawnShape } from './canvasTransform';
import type { ConflictChoice } from './canvasConflict';

export interface CanvasNoticeBannersProps {
  noticeInfo: string | null;
  activeError: string | null;
  conflict: boolean;
  onDismissInfo: () => void;
  onDismissError: () => void;
  onResolveConflict: (choice: ConflictChoice) => void;
}

export function CanvasNoticeBanners({
  noticeInfo,
  activeError,
  conflict,
  onDismissInfo,
  onDismissError,
  onResolveConflict,
}: CanvasNoticeBannersProps) {
  const { t } = useTranslation('common');
  return (
    <>
      {noticeInfo && !activeError && (
        <div
          role="status"
          data-testid="canvas-notice-info"
          className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--ov-border-subtle)] bg-[var(--ov-accent-soft)] px-3 py-1 text-xs text-[var(--ov-fg)]"
        >
          <span className="min-w-0 wrap-anywhere">{noticeInfo}</span>
          <button type="button" onClick={onDismissInfo} className="ov-btn-ghost h-5 px-1.5">
            {t('entitlement.close')}
          </button>
        </div>
      )}

      {activeError && (
        <div
          role="alert"
          data-testid="canvas-notice-error"
          className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--ov-border-subtle)] bg-[var(--ov-log-error-bg)] px-3 py-1 text-xs text-[var(--ov-danger)]"
        >
          <span className="min-w-0 wrap-anywhere">{activeError}</span>
          <button type="button" onClick={onDismissError} className="ov-btn-ghost h-5 px-1.5">
            {t('entitlement.close')}
          </button>
        </div>
      )}

      {conflict && (
        <div
          role="alert"
          data-testid="canvas-conflict"
          className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--ov-border-subtle)] bg-[var(--ov-log-error-bg)] px-3 py-1.5 text-xs text-[var(--ov-danger)]"
        >
          <span className="min-w-0 flex-1 basis-60 wrap-anywhere">{t('notes.conflict_notice')}</span>
          <div className="flex min-w-0 flex-wrap gap-1.5">
            <button
              type="button"
              data-testid="canvas-conflict-mine"
              onClick={() => onResolveConflict('mine')}
              className="ov-btn-ghost min-w-0 px-2 py-0.5"
            >
              {t('notes.conflict_keep_mine')}
            </button>
            <button
              type="button"
              data-testid="canvas-conflict-theirs"
              onClick={() => onResolveConflict('theirs')}
              className="ov-btn-ghost min-w-0 px-2 py-0.5"
            >
              {t('notes.conflict_use_theirs')}
            </button>
          </div>
        </div>
      )}
    </>
  );
}

export interface CanvasSearchBarProps {
  searchInputRef: RefObject<HTMLInputElement | null>;
  searchQuery: string;
  normalizedSearchQuery: string;
  matchCount: number;
  searchIndex: number;
  onChangeQuery: (query: string) => void;
  onStep: (index: number) => void;
  onClose: () => void;
}

export function CanvasSearchBar({
  searchInputRef,
  searchQuery,
  normalizedSearchQuery,
  matchCount,
  searchIndex,
  onChangeQuery,
  onStep,
  onClose,
}: CanvasSearchBarProps) {
  const { t } = useTranslation('common');
  return (
    <div
      role="search"
      aria-label={t('notes.search_canvas')}
      data-testid="canvas-search-bar"
      data-canvas-ui-overlay="true"
      onMouseDown={(ev) => ev.stopPropagation()}
      onDoubleClick={(ev) => ev.stopPropagation()}
      onWheel={(ev) => ev.stopPropagation()}
      className="ov-popover absolute end-3 top-3 z-30 flex min-w-0 max-w-[calc(100%-1.5rem)] items-center gap-1 rounded-lg px-2 py-1.5 text-xs shadow-lg"
    >
      <IconSearch size={13} className="shrink-0 text-[var(--ov-muted)]" />
      <input
        ref={searchInputRef}
        type="text"
        data-testid="canvas-search-input"
        aria-label={t('notes.search_placeholder')}
        placeholder={t('notes.search_placeholder')}
        value={searchQuery}
        onChange={(ev) => onChangeQuery(ev.target.value)}
        onKeyDown={(ev) => {
          if (ev.nativeEvent.isComposing) return;
          if (ev.key === 'Enter') {
            ev.preventDefault();
            onStep(ev.shiftKey ? searchIndex - 1 : searchIndex + 1);
          } else if (ev.key === 'Escape') {
            ev.preventDefault();
            ev.stopPropagation();
            onClose();
          }
        }}
        className="ov-input h-6 w-44 min-w-0 px-1.5 text-xs"
      />
      <span
        data-testid="canvas-search-count"
        aria-live="polite"
        className="ov-num min-w-0 truncate px-1 text-[11px] text-[var(--ov-muted)]"
      >
        {normalizedSearchQuery && matchCount === 0
          ? t('notes.search_no_match')
          : matchCount > 0
            ? `${(searchIndex % matchCount) + 1} / ${matchCount}`
            : '0 / 0'}
      </span>
      <button
        type="button"
        data-testid="canvas-search-prev"
        aria-label={t('notes.search_prev')}
        title={t('notes.search_prev')}
        disabled={matchCount === 0}
        onClick={() => onStep(searchIndex - 1)}
        className="ov-btn-ghost inline-flex h-6 w-6 shrink-0 items-center justify-center px-0! disabled:opacity-40"
      >
        <IconChevronDown size={13} className="rotate-180" />
      </button>
      <button
        type="button"
        data-testid="canvas-search-next"
        aria-label={t('notes.search_next')}
        title={t('notes.search_next')}
        disabled={matchCount === 0}
        onClick={() => onStep(searchIndex + 1)}
        className="ov-btn-ghost inline-flex h-6 w-6 shrink-0 items-center justify-center px-0! disabled:opacity-40"
      >
        <IconChevronDown size={13} />
      </button>
      <button
        type="button"
        data-testid="canvas-search-close"
        aria-label={t('entitlement.close')}
        title={t('entitlement.close')}
        onClick={onClose}
        className="ov-btn-ghost inline-flex h-6 w-6 shrink-0 items-center justify-center px-0!"
      >
        <IconClose size={12} />
      </button>
    </div>
  );
}

export interface CanvasShapePreviewProps {
  shapePreview: ReturnType<typeof drawnShape>;
  shapeKind: ShapeKind;
  zoom: number;
}

export function CanvasShapePreview({ shapePreview, shapeKind, zoom }: CanvasShapePreviewProps) {
  const { box, from, to } = shapePreview;
  const sw = 1.5 / zoom;
  const skew = Math.min(box.w * 0.22, 28);
  const hasArrow = shapeKind === 'arrow' || shapeKind === 'double_arrow';
  return (
    <svg
      data-testid="canvas-shape-preview"
      aria-hidden="true"
      width="1"
      height="1"
      style={{ overflow: 'visible', zIndex: 1_000_000 }}
      className="pointer-events-none absolute inset-0"
      fill="none"
      stroke="var(--ov-log-info)"
      strokeWidth={sw}
      strokeDasharray={`${5 / zoom} ${4 / zoom}`}
    >
      {hasArrow && (
        <marker
          id="ov-shape-preview-arrow"
          markerUnits="userSpaceOnUse"
          markerWidth={14 / zoom}
          markerHeight={10 / zoom}
          viewBox="0 0 10 7"
          refX="9"
          refY="3.5"
          orient="auto-start-reverse"
        >
          <polygon points="0 0, 10 3.5, 0 7" fill="var(--ov-log-info)" stroke="none" />
        </marker>
      )}
      {isLineShape(shapeKind) ? (
        <line
          x1={box.x + from.x * box.w}
          y1={box.y + from.y * box.h}
          x2={box.x + to.x * box.w}
          y2={box.y + to.y * box.h}
          markerStart={shapeKind === 'double_arrow' ? 'url(#ov-shape-preview-arrow)' : undefined}
          markerEnd={hasArrow ? 'url(#ov-shape-preview-arrow)' : undefined}
        />
      ) : shapeKind === 'pill' ? (
        <rect x={box.x} y={box.y} width={box.w} height={box.h} rx={Math.min(box.w, box.h) / 2} />
      ) : shapeKind === 'ellipse' ? (
        <ellipse cx={box.x + box.w / 2} cy={box.y + box.h / 2} rx={box.w / 2} ry={box.h / 2} />
      ) : shapeKind === 'diamond' ? (
        <polygon
          points={`${box.x + box.w / 2},${box.y} ${box.x + box.w},${box.y + box.h / 2} ${box.x + box.w / 2},${box.y + box.h} ${box.x},${box.y + box.h / 2}`}
        />
      ) : shapeKind === 'triangle' ? (
        <polygon
          points={`${box.x + box.w / 2},${box.y} ${box.x + box.w},${box.y + box.h} ${box.x},${box.y + box.h}`}
        />
      ) : shapeKind === 'parallelogram' ? (
        <polygon
          points={`${box.x + skew},${box.y} ${box.x + box.w},${box.y} ${box.x + box.w - skew},${box.y + box.h} ${box.x},${box.y + box.h}`}
        />
      ) : (
        <rect x={box.x} y={box.y} width={box.w} height={box.h} rx={8} />
      )}
    </svg>
  );
}

export interface CanvasPageHeaderProps {
  titleInputRef: RefObject<HTMLInputElement | null>;
  draftTitle: string;
  resolvedPageTitle: string;
  pageDateLabel: string | null;
  onFocusTitle: () => void;
  onBlurTitle: () => void;
  onChangeTitle: (value: string) => void;
  onEnterTitle: () => void;
  onEscapeTitle: () => void;
}

export function CanvasPageHeader({
  titleInputRef,
  draftTitle,
  pageDateLabel,
  onFocusTitle,
  onBlurTitle,
  onChangeTitle,
  onEnterTitle,
  onEscapeTitle,
}: CanvasPageHeaderProps) {
  const { t } = useTranslation('common');
  return (
    <div
      data-testid="canvas-page-header"
      className="flex min-w-0 shrink-0 flex-col gap-0.5 bg-[var(--ov-bg)] px-8 pt-4 pb-2"
    >
      <input
        ref={titleInputRef}
        type="text"
        data-testid="canvas-page-title-input"
        aria-label={t('notes.page_title_placeholder')}
        placeholder={t('notes.page_title_placeholder')}
        value={draftTitle}
        onFocus={onFocusTitle}
        onChange={(ev) => onChangeTitle(ev.target.value)}
        onBlur={onBlurTitle}
        onKeyDown={(ev) => {
          if (ev.nativeEvent.isComposing) return;
          if (ev.key === 'Enter') {
            ev.preventDefault();
            onEnterTitle();
            ev.currentTarget.blur();
          } else if (ev.key === 'Escape') {
            ev.preventDefault();
            ev.stopPropagation();
            onEscapeTitle();
            ev.currentTarget.blur();
          }
        }}
        className="ov-canvas-bare-input min-w-0 w-full max-w-xl bg-transparent text-[24px] font-bold tracking-tight text-[var(--ov-fg)] outline-none placeholder:text-[var(--ov-muted)]/50"
      />
      {pageDateLabel && (
        <span className="text-[11px] text-[var(--ov-muted)]">{pageDateLabel}</span>
      )}
      <div className="mt-1 h-px w-64 max-w-full bg-[var(--ov-border)]/70" aria-hidden="true" />
    </div>
  );
}
