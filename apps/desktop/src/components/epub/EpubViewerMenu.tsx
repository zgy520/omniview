import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { DISMISS_PRIORITY, registerDismissible } from '../../utils/shortcut';
import type { EpubBookInfo, EpubChapterContent } from '../../types/engine';
import {
  IconChevronLeft,
  IconChevronRight,
  IconSplitPane,
  IconTypography,
} from '../Icons';
import { ViewerDocumentBar } from '../ViewerDocumentBar';
import { ViewerMoreMenu } from '../ViewerMoreMenu';
import { clampLineHeight, clampMarginPx, LINE_HEIGHT_STEP, MARGIN_STEP_PX } from './epubPagination';
import { EpubTypographyPopover } from './EpubTypographyPopover';
import type { EpubLoadChapter } from './useEpubChapterLoader';
import type { EpubNavigationApi } from './useEpubNavigation';
import type { EpubViewState } from './useEpubViewState';

interface EpubViewerMenuProps {
  docId?: number;
  view: EpubViewState;
  nav: EpubNavigationApi;
  book: EpubBookInfo | null;
  chapter: EpubChapterContent | null;
  spineIndex: number;
  isPaginated: boolean;
  isFixedLayout: boolean;
  loadChapter: EpubLoadChapter;
}

/** The reader's format-specific controls in the shell menu bar: typography/layout and More menu. */
export function EpubViewerMenu({
  docId,
  view,
  nav,
  book,
  chapter,
  spineIndex,
  isPaginated,
  isFixedLayout,
  loadChapter,
}: EpubViewerMenuProps) {
  const { t } = useTranslation('common');
  const [openToolbarMenu, setOpenToolbarMenu] = useState<'none' | 'typography' | 'more'>('none');
  const typographyWrapRef = useRef<HTMLDivElement | null>(null);
  const moreWrapRef = useRef<HTMLDivElement | null>(null);
  const {
    layout,
    writingMode,
    verticalStepMode,
    lineHeight,
    setLineHeight,
    marginPx,
    setMarginPx,
    letterSpacing,
    setLetterSpacing,
    wordSpacing,
    setWordSpacing,
    paragraphIndent,
    setParagraphIndent,
    fontFamily,
    setFontFamily,
    styleMode,
    setStyleMode,
    textAlign,
    setTextAlign,
    hyphens,
    setHyphens,
    orphanTighten,
    setOrphanTighten,
    measureWidth,
    setMeasureWidth,
    paragraphSpacing,
    setParagraphSpacing,
    fontWeight,
    setFontWeight,
    codeLineNumbers,
    setCodeLineNumbers,
    footnoteDisplay,
    setFootnoteDisplay,
    showRuby,
    setShowRuby,
    splitOpen,
    setSplitOpen,
    setSplitSpineIndex,
    setSplitFragment,
    fxlSpreadEnabled,
    setFxlSpreadEnabled,
    defaultsSaved,
    markUserTouched,
    saveTypographyAsDefault,
    resetTypographyDefaults,
  } = view;
  const {
    history,
    handleGoBack,
    handleGoForward,
    handleLayoutChange,
    handleVerticalStepModeChange,
    handleWritingModeChange,
  } = nav;

  // Dismiss open toolbar popovers on outside click or Escape
  useEffect(() => {
    if (openToolbarMenu === 'none') return;
    const onPointerDown = (e: globalThis.PointerEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      const inTypo = typographyWrapRef.current?.contains(target) ?? false;
      const inMore = moreWrapRef.current?.contains(target) ?? false;
      if (!inTypo && !inMore) {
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

  const showPageStepper = isPaginated || writingMode === 'vertical';
  const showSplitOption = !isFixedLayout && Boolean(book && book.spine_count > 0);
  const showMoreMenu = showSplitOption;

  return (
    <ViewerDocumentBar docId={docId}>
      {/* 0. Jump-History Back / Forward (Alt+← / Alt+→) */}
      <div className="flex shrink-0 items-center gap-0.5">
        <button
          type="button"
          data-testid="epub-nav-back"
          disabled={!history.canGoBack}
          onClick={handleGoBack}
          aria-label={t('epub_viewer.nav_back')}
          title={`${t('epub_viewer.nav_back')} (Alt+←)`}
          className="ov-btn-ghost disabled:opacity-35"
        >
          <IconChevronLeft size={13} />
        </button>
        <button
          type="button"
          data-testid="epub-nav-forward"
          disabled={!history.canGoForward}
          onClick={handleGoForward}
          aria-label={t('epub_viewer.nav_forward')}
          title={`${t('epub_viewer.nav_forward')} (Alt+→)`}
          className="ov-btn-ghost disabled:opacity-35"
        >
          <IconChevronRight size={13} />
        </button>
      </div>

      {/* 0b. Promoted Prev/Next Chapter buttons when bottom stepper is occupied by page turns */}
      {showPageStepper && (
        <>
          <div className="ov-divider shrink-0" />
          <div className="flex shrink-0 items-center gap-0.5">
            <button
              type="button"
              data-testid="epub-prev-chapter-btn"
              disabled={!chapter || chapter.prev_index === null}
              onClick={() => {
                if (chapter?.prev_index !== null && chapter) {
                  void loadChapter(chapter.prev_index, 0, null, 'start');
                }
              }}
              aria-label={t('epub_viewer.prev_chapter')}
              className="ov-btn-ghost ov-md-tool disabled:opacity-35"
            >
              <svg
                width="14"
                height="14"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.8"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <path d="M18 17l-5-5 5-5" />
                <path d="M11 17l-5-5 5-5" />
              </svg>
            </button>
            <button
              type="button"
              data-testid="epub-next-chapter-btn"
              disabled={!chapter || chapter.next_index === null}
              onClick={() => {
                if (chapter?.next_index !== null && chapter) {
                  void loadChapter(chapter.next_index, 0, null, 'start');
                }
              }}
              aria-label={t('epub_viewer.next_chapter')}
              className="ov-btn-ghost ov-md-tool disabled:opacity-35"
            >
              <svg
                width="14"
                height="14"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.8"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <path d="M6 17l5-5-5-5" />
                <path d="M13 17l5-5-5-5" />
              </svg>
            </button>
          </div>
        </>
      )}

      <div className="ov-divider shrink-0" />

      {/* 1. Typography & Layout Popover (Aa) */}
      <div ref={typographyWrapRef} className="relative shrink-0">
        <button
          type="button"
          data-testid="epub-typography-btn"
          aria-label={t('epub_viewer.typography_toggle')}
          aria-haspopup="dialog"
          aria-expanded={openToolbarMenu === 'typography'}
          onClick={() =>
            setOpenToolbarMenu((cur) => (cur === 'typography' ? 'none' : 'typography'))
          }
          className={`ov-btn-ghost ov-md-tool ${
            openToolbarMenu === 'typography' || writingMode === 'vertical'
              ? 'ov-btn-ghost-active'
              : ''
          }`}
        >
          <IconTypography size={14} />
        </button>

        {openToolbarMenu === 'typography' && (
          <EpubTypographyPopover
            isFixedLayout={isFixedLayout}
            layout={layout}
            fxlSpreadEnabled={fxlSpreadEnabled}
            lineHeight={lineHeight}
            marginPx={marginPx}
            letterSpacing={letterSpacing}
            wordSpacing={wordSpacing}
            paragraphIndent={paragraphIndent}
            fontFamily={fontFamily}
            styleMode={styleMode}
            textAlign={textAlign}
            hyphens={hyphens}
            orphanTighten={orphanTighten}
            measureWidth={measureWidth}
            paragraphSpacing={paragraphSpacing}
            fontWeight={fontWeight}
            codeLineNumbers={codeLineNumbers}
            footnoteDisplay={footnoteDisplay}
            showRuby={showRuby}
            writingMode={writingMode}
            verticalStepMode={verticalStepMode}
            onChangeLayout={handleLayoutChange}
            onToggleFxlSpread={() => { markUserTouched(); setFxlSpreadEnabled((s) => !s); }}
            onStepLineHeight={(dir) => { markUserTouched(); setLineHeight((v) => clampLineHeight(v + dir * LINE_HEIGHT_STEP)); }}
            onStepMargin={(dir) => { markUserTouched(); setMarginPx((v) => clampMarginPx(v + dir * MARGIN_STEP_PX)); }}
            onChangeLetterSpacing={(value) => { markUserTouched(); setLetterSpacing(value); }}
            onChangeWordSpacing={(value) => { markUserTouched(); setWordSpacing(value); }}
            onChangeParagraphIndent={(value) => { markUserTouched(); setParagraphIndent(value); }}
            onChangeFontFamily={(value) => { markUserTouched(); setFontFamily(value); }}
            onChangeStyleMode={(value) => { markUserTouched(); setStyleMode(value); }}
            onChangeTextAlign={(value) => { markUserTouched(); setTextAlign(value); }}
            onToggleHyphens={() => { markUserTouched(); setHyphens((h) => !h); }}
            onToggleOrphanTighten={() => { markUserTouched(); setOrphanTighten((v) => !v); }}
            onChangeMeasureWidth={(value) => { markUserTouched(); setMeasureWidth(value); }}
            onChangeParagraphSpacing={(value) => { markUserTouched(); setParagraphSpacing(value); }}
            onChangeFontWeight={(value) => { markUserTouched(); setFontWeight(value); }}
            onToggleCodeLineNumbers={() => { markUserTouched(); setCodeLineNumbers((v) => !v); }}
            onChangeFootnoteDisplay={isFixedLayout ? undefined : (value) => { markUserTouched(); setFootnoteDisplay(value); }}
            onToggleShowRuby={isFixedLayout ? undefined : () => { markUserTouched(); setShowRuby((v) => !v); }}
            onChangeWritingMode={handleWritingModeChange}
            onChangeVerticalStepMode={handleVerticalStepModeChange}
            defaultsSaved={defaultsSaved}
            onSaveAsDefault={saveTypographyAsDefault}
            onResetTypography={resetTypographyDefaults}
          />
        )}
      </div>

        {/* 2. Shared More Tools Menu */}
        {showMoreMenu && (
          <ViewerMoreMenu
            wrapRef={moreWrapRef}
            open={openToolbarMenu === 'more'}
            active={splitOpen}
            label={t('epub_viewer.more_tools')}
            onToggle={() =>
              setOpenToolbarMenu((cur) => (cur === 'more' ? 'none' : 'more'))
            }
            buttonTestId="epub-more-tools-btn"
            menuTestId="epub-more-tools-menu"
            menuClassName="w-60"
          >
            {showSplitOption && (
              <button
                type="button"
                role="menuitemcheckbox"
                aria-checked={splitOpen}
                data-testid="epub-split-toggle-btn"
                onClick={() => {
                  setSplitOpen((prev) => {
                    if (!prev) {
                      setSplitSpineIndex(spineIndex);
                      setSplitFragment(null);
                    }
                    return !prev;
                  });
                  setOpenToolbarMenu('none');
                }}
                className={`ov-menu-item justify-between ${splitOpen ? 'ov-menu-item-active' : ''}`}
              >
                <span className="flex items-center gap-2">
                  <IconSplitPane size={13} />
                  <span>{t('epub_viewer.split_toggle')}</span>
                </span>
                {splitOpen && <span aria-hidden="true">✓</span>}
              </button>
            )}
          </ViewerMoreMenu>
        )}
    </ViewerDocumentBar>
  );
}
