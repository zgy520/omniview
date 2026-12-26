import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { handleMenuKeyDown, useMenuFocus } from '../../utils/focusTrap';
import { DISMISS_PRIORITY, registerDismissible } from '../../utils/shortcut';
import {
  IconChevronLeft,
  IconChevronRight,
  IconCursorText,
  IconHand,
  IconLayout,
  IconPixelGrid,
  IconPresentation,
  IconReadingGuide,
  IconRotateCcw,
  IconRotateCw,
  IconSplitPane,
  IconCheck,
} from '../Icons';
import { ViewerStatusItems } from '../ShellSlots';
import { ViewerDocumentBar } from '../ViewerDocumentBar';
import { ViewerMoreMenu } from '../ViewerMoreMenu';
import { ViewerStepper } from '../ViewerStepper';
import type { PdfRotation } from './pdfGeometry';
import type {
  PdfInteractionMode,
  PdfLayoutMode,
  PdfPaperToneMode,
} from '../../types/pdf';

export const LAYOUT_BUTTONS: { id: PdfLayoutMode; key: string }[] = [
  { id: 'continuous', key: 'pdf_viewer.layout_continuous' },
  { id: 'continuous_spread', key: 'pdf_viewer.layout_continuous_spread' },
  { id: 'single', key: 'pdf_viewer.layout_single' },
  { id: 'spread', key: 'pdf_viewer.layout_spread' },
];

export interface PdfViewerControlsProps {
  docId?: number;
  interactionMode: PdfInteractionMode;
  onSetInteractionMode: (mode: PdfInteractionMode) => void;
  regionCopyMode?: boolean;
  onToggleRegionCopy?: () => void;
  layout: PdfLayoutMode;
  isSpreadLayout: boolean;
  onSetLayout: (layout: PdfLayoutMode) => void;
  coverPage: boolean;
  onToggleCoverPage: () => void;
  paperTone: PdfPaperToneMode;
  onSetPaperTone: (updater: (cur: PdfPaperToneMode) => PdfPaperToneMode) => void;
  trimMargins: boolean;
  onToggleTrimMargins: () => void;
  losslessRender: boolean;
  onToggleLosslessRender: () => void;
  canGoBack: boolean;
  canGoForward: boolean;
  onGoBack: () => void;
  onGoForward: () => void;
  onRotateBy: (deltaDeg: number) => void;
  splitOpen: boolean;
  onToggleSplit: () => void;
  readingGuideOpen: boolean;
  onToggleReadingGuide: () => void;
  readingGuideBandPx: number;
  onCycleReadingGuideBand: () => void;
  onOpenPresentation: () => void;
  onToggleOverview?: () => void;
  overviewOpen?: boolean;
  currentPage: number;
  pageCount: number;
  currentPageLabel: string | undefined;
  hasDistinctLabel: boolean;
  canStepPrev: boolean;
  canStepNext: boolean;
  onStepPage: (direction: -1 | 1) => void;
  onToggleGoto: () => void;
  onOpenOutline: () => void;
  onResetRotation: () => void;
  activeChapterTitle: string | null;
  rotation: PdfRotation;
}

export function PdfViewerControls({
  docId,
  interactionMode,
  onSetInteractionMode,
  regionCopyMode = false,
  onToggleRegionCopy,
  layout,
  isSpreadLayout,
  onSetLayout,
  coverPage,
  onToggleCoverPage,
  paperTone,
  onSetPaperTone,
  trimMargins,
  onToggleTrimMargins,
  losslessRender,
  onToggleLosslessRender,
  canGoBack,
  canGoForward,
  onGoBack,
  onGoForward,
  onRotateBy,
  splitOpen,
  onToggleSplit,
  readingGuideOpen,
  onToggleReadingGuide,
  readingGuideBandPx,
  onCycleReadingGuideBand,
  onOpenPresentation,
  onToggleOverview,
  overviewOpen,
  currentPage,
  pageCount,
  currentPageLabel,
  hasDistinctLabel,
  canStepPrev,
  canStepNext,
  onStepPage,
  onToggleGoto,
  onOpenOutline,
  onResetRotation,
  activeChapterTitle,
  rotation,
}: PdfViewerControlsProps) {
  const { t, i18n } = useTranslation('common');
  const [openToolbarMenu, setOpenToolbarMenu] = useState<'none' | 'view' | 'more'>('none');
  const viewMenuWrapRef = useRef<HTMLDivElement | null>(null);
  const viewMenuTriggerRef = useRef<HTMLButtonElement | null>(null);
  const viewMenuRef = useRef<HTMLDivElement | null>(null);
  const moreToolsWrapRef = useRef<HTMLDivElement | null>(null);

  useMenuFocus(openToolbarMenu === 'view', viewMenuRef, viewMenuTriggerRef);

  useEffect(() => {
    if (openToolbarMenu === 'none') return;
    const onPointerDown = (e: PointerEvent) => {
      if (!(e.target instanceof Node)) return;
      const inView = viewMenuWrapRef.current?.contains(e.target) ?? false;
      const inMore = moreToolsWrapRef.current?.contains(e.target) ?? false;
      if (!inView && !inMore) {
        setOpenToolbarMenu('none');
      }
    };
    window.addEventListener('pointerdown', onPointerDown);
    const unregisterDismiss = registerDismissible(DISMISS_PRIORITY.POPOVER, () => {
      setOpenToolbarMenu('none');
      return true;
    });
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      unregisterDismiss();
    };
  }, [openToolbarMenu]);

  return (
    <>
      {/* Document-Specific Toolbar */}
      <ViewerDocumentBar docId={docId}>
        {/* 0. Jump-History Back / Forward (Alt+← / Alt+→) */}
        <div className="flex shrink-0 items-center gap-0.5">
          <button
            type="button"
            data-testid="pdf-nav-back"
            title={`${t('pdf_viewer.nav_back')} (Alt+←)`}
            aria-label={t('pdf_viewer.nav_back')}
            disabled={!canGoBack}
            onClick={onGoBack}
            className="ov-btn-ghost disabled:opacity-35"
          >
            <IconChevronLeft size={13} />
          </button>
          <button
            type="button"
            data-testid="pdf-nav-forward"
            title={`${t('pdf_viewer.nav_forward')} (Alt+→)`}
            aria-label={t('pdf_viewer.nav_forward')}
            disabled={!canGoForward}
            onClick={onGoForward}
            className="ov-btn-ghost disabled:opacity-35"
          >
            <IconChevronRight size={13} />
          </button>
        </div>

        <div className="ov-divider shrink-0" />

        {/* 1. View & Layout Popover (Icon-only trigger matching EPUB & Image) */}
        <div ref={viewMenuWrapRef} className="relative shrink-0">
          <button
            ref={viewMenuTriggerRef}
            type="button"
            data-testid="pdf-view-menu-btn"
            aria-label={t('pdf_viewer.view_menu')}
            aria-haspopup="menu"
            aria-expanded={openToolbarMenu === 'view'}
            onClick={() =>
              setOpenToolbarMenu((cur) => (cur === 'view' ? 'none' : 'view'))
            }
            className={`ov-btn-ghost ov-md-tool shrink-0 ${
              openToolbarMenu === 'view' || trimMargins ? 'ov-btn-ghost-active' : ''
            }`}
          >
            <IconLayout size={14} />
          </button>
          {openToolbarMenu === 'view' && (
            <div
              ref={viewMenuRef}
              data-testid="pdf-view-menu"
              role="menu"
              aria-label={t('pdf_viewer.view_menu')}
              onKeyDown={(e) => handleMenuKeyDown(viewMenuRef.current, e)}
              className="ov-popover absolute end-0 top-full z-40 mt-1 flex w-56 flex-col gap-0.5 rounded-lg p-1.5 text-xs"
            >
              <div className="ov-menu-section">{t('pdf_viewer.section_layout')}</div>
              {LAYOUT_BUTTONS.map((btn) => {
                const active = layout === btn.id;
                return (
                  <button
                    key={btn.id}
                    type="button"
                    role="menuitemradio"
                    aria-checked={active}
                    data-testid={`pdf-layout-${btn.id}`}
                    onClick={() => {
                      onSetLayout(btn.id);
                      setOpenToolbarMenu('none');
                    }}
                    className={`ov-menu-item justify-between ${active ? 'ov-menu-item-active' : ''}`}
                  >
                    <span>{t(btn.key)}</span>
                    {active && <IconCheck size={12} className="shrink-0" />}
                  </button>
                );
              })}
              {isSpreadLayout && (
                <button
                  type="button"
                  role="menuitemcheckbox"
                  aria-checked={coverPage}
                  data-testid="pdf-cover-page-toggle"
                  onClick={onToggleCoverPage}
                  className={`ov-menu-item justify-between ${coverPage ? 'ov-menu-item-active' : ''}`}
                >
                  <span>{t('pdf_viewer.cover_page')}</span>
                  {coverPage && <IconCheck size={12} className="shrink-0" />}
                </button>
              )}

              <div className="ov-menu-separator" />
              <div className="ov-menu-section">{t('pdf_viewer.section_appearance')}</div>
              <div
                role="group"
                aria-label={t('pdf_viewer.tone_tooltip')}
                className="grid grid-cols-3 gap-0.5 rounded-md border border-[var(--ov-border-subtle)] bg-[var(--ov-surface)] p-0.5"
              >
                {(['theme', 'original', 'dark_soft'] as const).map((tone) => {
                  const active = paperTone === tone;
                  const key =
                    tone === 'theme'
                      ? 'pdf_viewer.tone_theme'
                      : tone === 'original'
                        ? 'pdf_viewer.tone_original'
                        : 'pdf_viewer.tone_dark_soft';
                  return (
                    <button
                      key={tone}
                      type="button"
                      role="menuitemradio"
                      aria-checked={active}
                      data-testid={`pdf-paper-tone-${tone}`}
                      title={t(key)}
                      onClick={() => onSetPaperTone(() => tone)}
                      className={`min-w-0 truncate rounded px-1.5 py-1 text-center text-[11px] transition-colors ${
                        active
                          ? 'bg-[var(--ov-bg)] font-medium text-[var(--ov-fg)] shadow-xs'
                          : 'text-[var(--ov-muted)] hover:text-[var(--ov-fg)]'
                      }`}
                    >
                      {t(key)}
                    </button>
                  );
                })}
              </div>
              <button
                type="button"
                role="menuitemcheckbox"
                aria-checked={trimMargins}
                data-testid="pdf-trim-margins-btn"
                title={t('pdf_viewer.trim_margins_tooltip')}
                onClick={onToggleTrimMargins}
                className={`ov-menu-item justify-between ${trimMargins ? 'ov-menu-item-active' : ''}`}
              >
                <span>{t('pdf_viewer.trim_margins')}</span>
                {trimMargins && <IconCheck size={12} className="shrink-0" />}
              </button>
              <button
                type="button"
                role="menuitemcheckbox"
                aria-checked={losslessRender}
                data-testid="pdf-lossless-render-btn"
                title={t('pdf_viewer.lossless_render_tooltip')}
                onClick={onToggleLosslessRender}
                className={`ov-menu-item justify-between ${losslessRender ? 'ov-menu-item-active' : ''}`}
              >
                <span>{t('pdf_viewer.lossless_render')}</span>
                {losslessRender && <IconCheck size={12} className="shrink-0" />}
              </button>
            </div>
          )}
        </div>

        {/* 2. Split View & Presentation Mode promoted to layer 1 */}
        {onToggleOverview && (
          <button type="button" data-testid="pdf-overview-btn" aria-pressed={overviewOpen}
            aria-label={`${t('pdf_viewer.overview')} (O)`}
            className={`ov-btn-ghost ov-md-tool shrink-0 ${overviewOpen ? 'ov-btn-ghost-active' : ''}`}
            onClick={() => { setOpenToolbarMenu('none'); onToggleOverview(); }}>
            <IconPixelGrid size={14} />
          </button>
        )}
        <button
          type="button"
          data-testid="pdf-split-toggle"
          aria-pressed={splitOpen}
          aria-label={t('pdf_viewer.split_pane_title')}
          onClick={() => {
            setOpenToolbarMenu('none');
            onToggleSplit();
          }}
          className={`ov-btn-ghost ov-md-tool shrink-0 ${
            splitOpen ? 'ov-btn-ghost-active' : ''
          }`}
        >
          <IconSplitPane size={14} />
        </button>

        <button
          type="button"
          data-testid="pdf-presentation-btn"
          aria-label={`${t('pdf_viewer.presentation_mode')} (F5)`}
          onClick={() => {
            setOpenToolbarMenu('none');
            onOpenPresentation();
          }}
          className="ov-btn-ghost ov-md-tool shrink-0"
        >
          <IconPresentation size={14} />
        </button>

        {/* 3. Shared More Tools Popover (Rotate, Tool, Reading Guide) */}
        <ViewerMoreMenu
          wrapRef={moreToolsWrapRef}
          open={openToolbarMenu === 'more'}
          active={readingGuideOpen}
          label={t('pdf_viewer.more_tools')}
          onToggle={() =>
            setOpenToolbarMenu((cur) => (cur === 'more' ? 'none' : 'more'))
          }
          buttonTestId="pdf-more-tools-btn"
          menuTestId="pdf-more-tools-menu"
          menuClassName="w-60"
        >
              {/* Quick icon row: Rotate CCW / Rotate CW */}
              <div className="flex items-center gap-1 px-0.5 pb-1">
                <button
                  type="button"
                  role="menuitem"
                  data-testid="pdf-rotate-ccw"
                  title={`${t('pdf_viewer.rotate_ccw')} ([)`}
                  aria-label={t('pdf_viewer.rotate_ccw')}
                  onClick={() => onRotateBy(-90)}
                  className="ov-btn-ghost flex-1 justify-center"
                >
                  <IconRotateCcw size={13} />
                </button>
                <button
                  type="button"
                  role="menuitem"
                  data-testid="pdf-rotate-cw"
                  title={`${t('pdf_viewer.rotate_cw')} (])`}
                  aria-label={t('pdf_viewer.rotate_cw')}
                  onClick={() => onRotateBy(90)}
                  className="ov-btn-ghost flex-1 justify-center"
                >
                  <IconRotateCw size={13} />
                </button>
              </div>

              <div className="ov-menu-separator" />

              <div className="ov-menu-section">{t('pdf_viewer.section_tool')}</div>
              <button
                type="button"
                role="menuitemradio"
                aria-checked={interactionMode === 'select'}
                data-testid="pdf-tool-select"
                onClick={() => {
                  onSetInteractionMode('select');
                  setOpenToolbarMenu('none');
                }}
                className={`ov-menu-item justify-between ${
                  interactionMode === 'select' ? 'ov-menu-item-active' : ''
                }`}
              >
                <span className="flex min-w-0 items-center gap-2">
                  <IconCursorText size={13} />
                  <span className="truncate">{t('pdf_viewer.tool_select')}</span>
                </span>
                {interactionMode === 'select' && <IconCheck size={12} className="shrink-0" />}
              </button>
              <button
                type="button"
                role="menuitemradio"
                aria-checked={interactionMode === 'hand'}
                data-testid="pdf-tool-hand"
                onClick={() => {
                  onSetInteractionMode('hand');
                  setOpenToolbarMenu('none');
                }}
                className={`ov-menu-item justify-between ${
                  interactionMode === 'hand' ? 'ov-menu-item-active' : ''
                }`}
              >
                <span className="flex min-w-0 items-center gap-2">
                  <IconHand size={13} />
                  <span className="truncate">{t('pdf_viewer.tool_hand')}</span>
                </span>
                {interactionMode === 'hand' && <IconCheck size={12} className="shrink-0" />}
              </button>
              {onToggleRegionCopy && (
                <button
                  type="button"
                  role="menuitemcheckbox"
                  aria-checked={regionCopyMode}
                  data-testid="pdf-region-copy-btn"
                  onClick={() => {
                    onToggleRegionCopy();
                    setOpenToolbarMenu('none');
                  }}
                  className={`ov-menu-item justify-between ${
                    regionCopyMode ? 'ov-menu-item-active' : ''
                  }`}
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <IconPixelGrid size={13} />
                    <span className="truncate">{t('pdf_viewer.region_copy_tool')}</span>
                  </span>
                  {regionCopyMode && <IconCheck size={12} className="shrink-0" />}
                </button>
              )}

              <div className="ov-menu-separator" />

              <div className="flex items-center gap-1">
                <button
                  type="button"
                  role="menuitemcheckbox"
                  aria-checked={readingGuideOpen}
                  data-testid="pdf-reading-guide-toggle"
                  onClick={onToggleReadingGuide}
                  className={`ov-menu-item flex-1 justify-between ${
                    readingGuideOpen ? 'ov-menu-item-active' : ''
                  }`}
                >
                  <span className="flex items-center gap-2">
                    <IconReadingGuide size={13} />
                    <span className="truncate">{t('pdf_viewer.reading_guide_tooltip')}</span>
                  </span>
                  <span className="flex items-center gap-1.5">
                    {readingGuideOpen && <IconCheck size={12} className="shrink-0" />}
                    <kbd className="ov-kbd">G</kbd>
                  </span>
                </button>
                {readingGuideOpen && (
                  <button
                    type="button"
                    role="menuitem"
                    data-testid="pdf-reading-guide-size"
                    title={t('pdf_viewer.reading_guide_size_tooltip')}
                    onClick={onCycleReadingGuideBand}
                    className="ov-btn-ghost ov-num shrink-0 px-1.5 font-mono text-[10px]"
                  >
                    {readingGuideBandPx}px
                  </button>
                )}
              </div>
        </ViewerMoreMenu>
      </ViewerDocumentBar>

      {/* Document-Specific Bottom Status Items (Shared Stepper ‹ Page X / Y › + Active Badges) */}
      <ViewerStatusItems>
        <ViewerStepper
          prevLabel={t('pdf_viewer.prev_page')}
          nextLabel={t('pdf_viewer.next_page')}
          labelTitle={hasDistinctLabel ? `${currentPageLabel} · ${t('pdf_viewer.goto_page_title')}` : t('pdf_viewer.goto_page_title')}
          label={
            hasDistinctLabel
              ? `${currentPageLabel} · ${t('pdf_viewer.page_counter', {
                  current: new Intl.NumberFormat(i18n.language).format(currentPage + 1),
                  total: new Intl.NumberFormat(i18n.language).format(pageCount),
                })}`
              : t('pdf_viewer.page_counter', {
                  current: new Intl.NumberFormat(i18n.language).format(currentPage + 1),
                  total: new Intl.NumberFormat(i18n.language).format(pageCount),
                })
          }
          canPrev={canStepPrev}
          canNext={canStepNext}
          onPrev={() => onStepPage(-1)}
          onNext={() => onStepPage(1)}
          onLabelClick={onToggleGoto}
          prevTestId="pdf-prev-page-btn"
          nextTestId="pdf-next-page-btn"
          labelTestId="pdf-page-jump-trigger"
        />
        {activeChapterTitle && (
          <button
            type="button"
            data-testid="pdf-chapter-breadcrumb"
            title={activeChapterTitle}
            onClick={onOpenOutline}
            className="hidden max-w-44 truncate rounded px-1 py-0.5 text-start text-[11px] text-[var(--ov-muted)] transition-colors hover:bg-[var(--ov-surface-hover)] hover:text-[var(--ov-fg)] md:inline-block"
          >
            {activeChapterTitle}
          </button>
        )}
        {trimMargins && (
          <button
            type="button"
            data-testid="pdf-trim-badge"
            title={t('pdf_viewer.trim_margins_tooltip')}
            onClick={onToggleTrimMargins}
            className="hidden rounded px-1 py-0.5 font-mono text-[11px] text-[var(--ov-muted)] transition-colors hover:bg-[var(--ov-surface-hover)] hover:text-[var(--ov-fg)] md:inline"
          >
            {t('pdf_viewer.trim_margins')}
          </button>
        )}
        {rotation !== 0 && (
          <button
            type="button"
            data-testid="pdf-rotation-badge"
            title={t('pdf_viewer.reset_rotation_tooltip')}
            onClick={onResetRotation}
            className="ov-num hidden rounded px-1 py-0.5 font-mono text-[11px] text-[var(--ov-muted)] transition-colors hover:bg-[var(--ov-surface-hover)] hover:text-[var(--ov-fg)] md:inline"
          >
            {t('pdf_viewer.rotation_deg', { deg: rotation })}
          </button>
        )}
      </ViewerStatusItems>
    </>
  );
}
