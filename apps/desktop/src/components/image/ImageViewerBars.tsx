import type { RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import type { HeldSiblingWindow } from './imageDirectoryCache';
import { ImageViewMenu } from './ImageViewMenu';
import {
  IconChevronLeft,
  IconChevronRight,
  IconCopy,
  IconFilmstrip,
  IconPause,
  IconPlay,
  IconPresentation,
  IconReset,
  IconRotateCcw,
  IconRotateCw,
} from '../Icons';
import { ViewerStatusItems } from '../ShellSlots';
import { ViewerDocumentBar } from '../ViewerDocumentBar';
import { ViewerMoreMenu } from '../ViewerMoreMenu';
import { ViewerStepper } from '../ViewerStepper';
import type {
  ImageCheckerMode,
  ImageDocumentInfo,
  ImageStageBackdrop,
  ImageWheelAction,
} from '../../types/engine';
import type { ImageSiblingSortMode } from '../../types/image';

export interface ImageDocumentToolbarProps {
  docId: number;
  info: ImageDocumentInfo | null;
  hasSiblings: boolean;
  showFilmstrip: boolean;
  onToggleFilmstrip: () => void;
  tiffPage: number;
  tiffPageError: boolean;
  onStepTiffPage: (targetPage: number) => void;
  rulerActive: boolean;
  onToggleRuler: () => void;
  onRotateBy: (deltaDeg: number) => void;
  onCopyImage: () => void;
  stageBg: ImageStageBackdrop;
  checkerMode: ImageCheckerMode;
  wheelAction: ImageWheelAction;
  flipH: boolean;
  flipV: boolean;
  pixelated: boolean;
  eyedropperActive: boolean;
  onChangeStageBg: (next: ImageStageBackdrop) => void;
  onChangeCheckerMode: (next: ImageCheckerMode) => void;
  onChangeWheelAction: (next: ImageWheelAction) => void;
  onToggleFlipH: () => void;
  onToggleFlipV: () => void;
  onTogglePixelated: () => void;
  onToggleEyedropper: () => void;
  moreMenuWrapRef: RefObject<HTMLDivElement | null>;
  openToolbarMenu: 'none' | 'more';
  onToggleMoreMenu: () => void;
  onCloseMoreMenu: () => void;
  isFullscreen: boolean;
  slideshowActive: boolean;
  hasResettableState: boolean;
  onToggleFullscreen: () => void;
  onToggleSlideshow: () => void;
  onResetView: () => void;
}

/** Document toolbar controls specific to ImageViewer. */
export function ImageDocumentToolbar({
  docId,
  info,
  hasSiblings,
  showFilmstrip,
  onToggleFilmstrip,
  tiffPage,
  tiffPageError,
  onStepTiffPage,
  rulerActive,
  onToggleRuler,
  onRotateBy,
  onCopyImage,
  stageBg,
  checkerMode,
  wheelAction,
  flipH,
  flipV,
  pixelated,
  eyedropperActive,
  onChangeStageBg,
  onChangeCheckerMode,
  onChangeWheelAction,
  onToggleFlipH,
  onToggleFlipV,
  onTogglePixelated,
  onToggleEyedropper,
  moreMenuWrapRef,
  openToolbarMenu,
  onToggleMoreMenu,
  onCloseMoreMenu,
  isFullscreen,
  slideshowActive,
  hasResettableState,
  onToggleFullscreen,
  onToggleSlideshow,
  onResetView,
}: ImageDocumentToolbarProps) {
  const { t } = useTranslation('common');

  return (
    <ViewerDocumentBar docId={docId}>
      {hasSiblings && (
        <>
          <button
            type="button"
            data-testid="image-filmstrip-toggle"
            aria-label={t('image_viewer.filmstrip_toggle')}
            aria-pressed={showFilmstrip}
            onClick={onToggleFilmstrip}
            className={`ov-btn-ghost ov-md-tool shrink-0 px-2 ${showFilmstrip ? 'ov-btn-ghost-active' : ''}`}
          >
            <IconFilmstrip size={14} />
          </button>

          <div className="ov-divider shrink-0" />
        </>
      )}

      {info && (info.page_count ?? 1) > 1 && (
        <div
          data-testid="image-tiff-pager"
          className="flex shrink-0 items-center gap-1 rounded border border-[var(--ov-border-subtle)] bg-[var(--ov-bg)] px-1 py-0.5 text-[11px]"
        >
          <button
            type="button"
            data-testid="image-tiff-prev"
            disabled={tiffPage <= 0}
            aria-label={t('image_viewer.tiff_prev_page')}
            onClick={() => onStepTiffPage(tiffPage - 1)}
            className="ov-btn-ghost h-5 w-5 justify-center px-0 disabled:opacity-35"
          >
            <IconChevronLeft size={12} />
          </button>
          <span
            data-testid="image-tiff-page-indicator"
            aria-live="polite"
            className="ov-num min-w-[3.2rem] text-center font-mono text-[10px]"
          >
            {tiffPage + 1} / {info.page_count ?? 1}
          </span>
          <button
            type="button"
            data-testid="image-tiff-next"
            disabled={tiffPage >= (info.page_count ?? 1) - 1}
            aria-label={t('image_viewer.tiff_next_page')}
            onClick={() => onStepTiffPage(tiffPage + 1)}
            className="ov-btn-ghost h-5 w-5 justify-center px-0 disabled:opacity-35"
          >
            <IconChevronRight size={12} />
          </button>
        </div>
      )}

      <button
        type="button"
        data-testid="image-ruler-toggle"
        aria-pressed={rulerActive}
        disabled={!info || tiffPageError}
        onClick={onToggleRuler}
        className={`ov-btn-ghost shrink-0 px-2 text-[11px] disabled:opacity-40 ${rulerActive ? 'ov-btn-ghost-active' : ''}`}
      >
        {t('image_viewer.ruler_toggle')}
      </button>

      {/* High-frequency 1-click actions: Rotate CCW/CW & Copy Image (single-source .ov-md-tool tooltips via aria-label) */}
      <button
        type="button"
        data-testid="image-rotate-ccw"
        aria-label={`${t('image_viewer.rotate_ccw')} (Shift+R)`}
        onClick={() => onRotateBy(-90)}
        className="ov-btn-ghost ov-md-tool shrink-0 px-1.5"
      >
        <IconRotateCcw size={13} />
      </button>
      <button
        type="button"
        data-testid="image-rotate-cw"
        aria-label={`${t('image_viewer.rotate_cw')} (R)`}
        onClick={() => onRotateBy(90)}
        className="ov-btn-ghost ov-md-tool shrink-0 px-1.5"
      >
        <IconRotateCw size={13} />
      </button>
      <button
        type="button"
        data-testid="image-copy-btn"
        aria-label={`${t('image_viewer.copy_image')} (Ctrl+C)`}
        onClick={onCopyImage}
        className="ov-btn-ghost ov-md-tool shrink-0 px-1.5"
      >
        <IconCopy size={13} />
      </button>

      {/* Display Adjustments Menu + Shared More Tools Menu */}
      <ImageViewMenu
        stageBg={stageBg}
        checkerMode={checkerMode}
        wheelAction={wheelAction}
        hasAlpha={Boolean(info?.has_alpha || info?.is_svg)}
        flipH={flipH}
        flipV={flipV}
        pixelated={pixelated}
        eyedropperActive={eyedropperActive}
        onChangeStageBg={onChangeStageBg}
        onChangeCheckerMode={onChangeCheckerMode}
        onChangeWheelAction={onChangeWheelAction}
        onToggleFlipH={onToggleFlipH}
        onToggleFlipV={onToggleFlipV}
        onTogglePixelated={onTogglePixelated}
        onToggleEyedropper={onToggleEyedropper}
      />

      <ViewerMoreMenu
        wrapRef={moreMenuWrapRef}
        open={openToolbarMenu === 'more'}
        active={isFullscreen || slideshowActive}
        label={t('image_viewer.more_tools')}
        onToggle={onToggleMoreMenu}
        buttonTestId="image-more-tools-btn"
        menuTestId="image-more-tools-menu"
        menuClassName="w-56"
      >
        <button
          type="button"
          role="menuitem"
          data-testid="image-fullscreen-btn"
          onClick={() => {
            onCloseMoreMenu();
            onToggleFullscreen();
          }}
          className={`ov-menu-item justify-between ${isFullscreen ? 'ov-menu-item-active' : ''}`}
        >
          <span className="flex items-center gap-2">
            <IconPresentation size={13} />
            <span>
              {isFullscreen
                ? t('image_viewer.exit_fullscreen')
                : t('image_viewer.fullscreen')}
            </span>
          </span>
        </button>
        <button
          type="button"
          role="menuitem"
          data-testid="image-slideshow-btn"
          disabled={!hasSiblings}
          onClick={() => {
            onCloseMoreMenu();
            onToggleSlideshow();
          }}
          className={`ov-menu-item justify-between disabled:opacity-40 ${slideshowActive ? 'ov-menu-item-active' : ''}`}
        >
          <span className="flex items-center gap-2">
            {slideshowActive ? <IconPause size={13} /> : <IconPlay size={13} />}
            <span>
              {slideshowActive
                ? t('image_viewer.slideshow_stop')
                : t('image_viewer.slideshow_start')}
            </span>
          </span>
        </button>
        <div className="ov-menu-separator" />
        <button
          type="button"
          role="menuitem"
          data-testid="image-reset-view-btn"
          disabled={!hasResettableState}
          onClick={() => {
            onResetView();
            onCloseMoreMenu();
          }}
          className="ov-menu-item"
        >
          <IconReset />
          <span>{t('image_viewer.reset_view')}</span>
        </button>
      </ViewerMoreMenu>
    </ViewerDocumentBar>
  );
}

export interface ImageStatusBarItemsProps {
  info: ImageDocumentInfo | null;
  hasSiblings: boolean;
  siblingCounterLabel: string;
  siblingWindow: HeldSiblingWindow | null;
  siblingOrderReady: boolean;
  sortMode: ImageSiblingSortMode;
  exposureSummary: string;
  onStepSibling: (delta: -1 | 1) => void;
}

/** Bottom status bar items reported by ImageViewer into ShellSlots. */
export function ImageStatusBarItems({
  info,
  hasSiblings,
  siblingCounterLabel,
  siblingWindow,
  siblingOrderReady,
  sortMode,
  exposureSummary,
  onStepSibling,
}: ImageStatusBarItemsProps) {
  const { t } = useTranslation('common');

  return (
    <ViewerStatusItems>
      {hasSiblings && (
        <ViewerStepper
          prevLabel={t('image_viewer.prev')}
          nextLabel={t('image_viewer.next')}
          label={siblingCounterLabel}
          canPrev={hasSiblings}
          canNext={hasSiblings}
          onPrev={() => onStepSibling(-1)}
          onNext={() => onStepSibling(1)}
          prevTestId="image-prev-btn"
          nextTestId="image-next-btn"
          labelTestId="image-sibling-counter"
        />
      )}
      {siblingWindow?.scanTruncated && (
        <span
          data-testid="image-siblings-truncated"
          title={t('image_viewer.siblings_truncated_tooltip')}
          className="inline-flex shrink-0 whitespace-nowrap rounded-full border border-[var(--ov-border)] px-2 py-0.5 text-[10px] font-medium text-[var(--ov-fg)]"
        >
          {t('image_viewer.siblings_truncated')}
        </span>
      )}
      {hasSiblings && siblingOrderReady && sortMode === 'name' && siblingWindow?.collation === 'fallback' && (
        <span
          data-testid="image-sort-collation-badge"
          title={t('image_viewer.sort_fallback_tooltip')}
          className="hidden shrink-0 whitespace-nowrap rounded-full border border-[var(--ov-border)] px-2 py-0.5 text-[10px] md:inline-flex"
        >
          {t('image_viewer.sort_fallback')}
        </span>
      )}
      {info?.is_tiled && (
        <span className="hidden rounded-full bg-[var(--ov-accent-soft)] px-2 py-0.5 text-[10px] font-medium text-[var(--ov-fg)] md:inline-flex">
          {t('image_viewer.tiled_badge')}
        </span>
      )}
      {info?.is_animated && (
        <span className="hidden rounded-full border border-[var(--ov-border)] px-2 py-0.5 text-[10px] md:inline-flex">
          {t('image_viewer.animated_badge')}
        </span>
      )}
      {info?.is_svg && (
        <span className="hidden rounded-full border border-[var(--ov-border)] px-2 py-0.5 text-[10px] md:inline-flex">
          {t('image_viewer.svg_badge')}
        </span>
      )}
      {info?.is_raw_preview && (
        <span className="hidden rounded-full border border-[var(--ov-border)] px-2 py-0.5 text-[10px] md:inline-flex">
          {t('image_viewer.raw_preview_badge')}
          {info.original_width && info.original_height
            ? ` · ${info.original_width} × ${info.original_height}`
            : ''}
        </span>
      )}
      {info?.is_psd_preview && (
        <span className="hidden rounded-full border border-[var(--ov-border)] px-2 py-0.5 text-[10px] md:inline-flex">
          {t('image_viewer.psd_preview_badge')}
          {info.original_width && info.original_height &&
          (info.original_width !== info.width || info.original_height !== info.height)
            ? ` · ${info.original_width} × ${info.original_height}`
            : ''}
        </span>
      )}
      {info?.has_alpha && !info.is_svg && (
        <span className="hidden rounded-full border border-[var(--ov-border)] px-2 py-0.5 text-[10px] md:inline-flex">
          {t('image_viewer.alpha_badge')}
        </span>
      )}
      {exposureSummary && (
        <span className="ov-num hidden font-mono text-[11px] text-[var(--ov-muted)] sm:inline">
          {exposureSummary}
        </span>
      )}
      {info && (
        <span className="ov-num font-mono text-[11px]">
          {info.width} × {info.height} · {info.format}
        </span>
      )}
    </ViewerStatusItems>
  );
}
