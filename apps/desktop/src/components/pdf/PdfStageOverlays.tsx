import type { ComponentProps, Dispatch, RefObject, SetStateAction } from 'react';
import { useTranslation } from 'react-i18next';
import { PdfGoToPagePopover } from './PdfGoToPagePopover';
import { PdfLinkPeekCard, type PdfLinkPeekState } from './PdfLinkPeekCard';
import { PdfPresentationOverlay } from './PdfPresentationOverlay';
import { PdfPropertiesModal } from './PdfPropertiesModal';
import { PdfReadingGuideOverlay } from './PdfReadingGuideOverlay';
import { PdfSearchBar } from './PdfSearchBar';
import { PdfSelectionContextMenu, type PdfSelectionMenuState } from './PdfSelectionContextMenu';
import type { PdfRotation } from './pdfGeometry';
import { resolvePdfPaperVisual, smartJoinPdfSelection } from './pdfReadingHelpers';
import { IconChevronLeft, IconChevronRight } from '../Icons';
import { appendDocRefToCanvas, excerptSource } from '../../services/notesBridge';
import { resolveThemePreference, type ThemePreference } from '../../store/appStore';
import type { DocOpenResponse } from '../../types/core';
import type {
  PdfDocumentInfo,
  PdfPageMetric,
  PdfPaperToneMode,
  PdfSearchMatch,
  PdfSignatureInfo,
  PdfSidebarMode,
} from '../../types/pdf';

export interface PdfSearchTrackMarker {
  ratio: number;
  matchIndex: number;
  pageIndex: number;
  active: boolean;
}

export interface PdfStageFloatingOverlaysProps {
  searchOpen: boolean;
  searchInputRef: RefObject<HTMLInputElement | null>;
  searchQuery: string;
  searchCaseSensitive: boolean;
  searchWholeWord: boolean;
  searching: boolean;
  searchProgress: { scanned: number; total: number } | null;
  searchMatchesCount: number;
  searchTruncated: boolean;
  searchScannedNoText: boolean;
  activeMatchIdx: number;
  highlightsMuted: boolean;
  sidebar: PdfSidebarMode;
  onQueryChange: (next: string) => void;
  onEnter: ComponentProps<typeof PdfSearchBar>['onEnter'];
  onToggleCaseSensitive: () => void;
  onToggleWholeWord: () => void;
  onStopSearch: () => void;
  onStepHit: (delta: -1 | 1) => void;
  onToggleMuteHighlights: () => void;
  onOpenSearchSidebar: () => void;
  onCloseSearch: () => void;
  canGoBack: boolean;
  canGoForward: boolean;
  zenMode: boolean;
  presentationOpen: boolean;
  onGoBack: () => void;
  onGoForward: () => void;
  readingGuideOpen: boolean;
  readingGuideOverlayRef: RefObject<HTMLDivElement | null>;
  readingGuideInitialY: number;
  readingGuideBandPx: number;
  paperTone: PdfPaperToneMode;
  theme: ThemePreference;
  autoScrollAnchor: { x: number; y: number } | null;
}

/** Floating viewport overlays (search bar, back/forward nav pill, reading guide, auto-scroll anchor). */
export function PdfStageFloatingOverlays({
  searchOpen,
  searchInputRef,
  searchQuery,
  searchCaseSensitive,
  searchWholeWord,
  searching,
  searchProgress,
  searchMatchesCount,
  searchTruncated,
  searchScannedNoText,
  activeMatchIdx,
  highlightsMuted,
  sidebar,
  onQueryChange,
  onEnter,
  onToggleCaseSensitive,
  onToggleWholeWord,
  onStopSearch,
  onStepHit,
  onToggleMuteHighlights,
  onOpenSearchSidebar,
  onCloseSearch,
  canGoBack,
  canGoForward,
  zenMode,
  presentationOpen,
  onGoBack,
  onGoForward,
  readingGuideOpen,
  readingGuideOverlayRef,
  readingGuideInitialY,
  readingGuideBandPx,
  paperTone,
  theme,
  autoScrollAnchor,
}: PdfStageFloatingOverlaysProps) {
  const { t } = useTranslation('common');
  const resolvedTheme = resolveThemePreference(theme);

  return (
    <>
      {searchOpen && (
        <PdfSearchBar
          searchInputRef={searchInputRef}
          searchQuery={searchQuery}
          searchCaseSensitive={searchCaseSensitive}
          searchWholeWord={searchWholeWord}
          searching={searching}
          searchProgress={searchProgress}
          searchMatchesCount={searchMatchesCount}
          searchTruncated={searchTruncated}
          searchScannedNoText={searchScannedNoText}
          activeMatchIdx={activeMatchIdx}
          highlightsMuted={highlightsMuted}
          sidebar={sidebar}
          onQueryChange={onQueryChange}
          onEnter={onEnter}
          onToggleCaseSensitive={onToggleCaseSensitive}
          onToggleWholeWord={onToggleWholeWord}
          onStopSearch={onStopSearch}
          onStepHit={(delta) => onStepHit(delta < 0 ? -1 : 1)}
          onToggleMuteHighlights={onToggleMuteHighlights}
          onOpenSearchSidebar={onOpenSearchSidebar}
          onClose={onCloseSearch}
        />
      )}

      {(canGoBack || canGoForward) && !zenMode && !presentationOpen && (
        <div
          data-testid="pdf-nav-pill"
          className="absolute bottom-4 start-4 z-30 flex items-center gap-0.5 rounded-full border border-[var(--ov-border)] bg-[var(--ov-bg-elevated,var(--ov-bg))]/95 p-0.5 shadow-lg backdrop-blur-md"
        >
          <button
            type="button"
            data-testid="pdf-nav-pill-back"
            title={t('pdf_viewer.nav_back')}
            aria-label={t('pdf_viewer.nav_back_short')}
            disabled={!canGoBack}
            onClick={onGoBack}
            className="ov-btn-ghost h-6 w-6 justify-center rounded-full p-0 disabled:opacity-35"
          >
            <IconChevronLeft size={13} />
          </button>
          <button
            type="button"
            data-testid="pdf-nav-pill-forward"
            title={t('pdf_viewer.nav_forward')}
            aria-label={t('pdf_viewer.nav_forward_short')}
            disabled={!canGoForward}
            onClick={onGoForward}
            className="ov-btn-ghost h-6 w-6 justify-center rounded-full p-0 disabled:opacity-35"
          >
            <IconChevronRight size={13} />
          </button>
        </div>
      )}

      {readingGuideOpen && (
        <PdfReadingGuideOverlay
          overlayRef={readingGuideOverlayRef}
          initialY={readingGuideInitialY}
          bandHeightPx={readingGuideBandPx}
          isDarkSurface={resolvePdfPaperVisual(paperTone, resolvedTheme).isDarkSurface}
        />
      )}

      {autoScrollAnchor && (
        <div
          data-testid="pdf-autoscroll-anchor"
          aria-hidden="true"
          style={{
            left: `${autoScrollAnchor.x}px`,
            top: `${autoScrollAnchor.y}px`,
            transform: 'translate(-50%, -50%)',
          }}
          className="pointer-events-none fixed z-40 flex h-7 w-7 items-center justify-center rounded-full border border-[var(--ov-accent)] bg-[var(--ov-bg)]/90 text-[10px] font-bold text-[var(--ov-accent)] shadow-md"
        >
          ↕
        </div>
      )}
    </>
  );
}

export interface PdfSearchTrackMarkersProps {
  markers: PdfSearchTrackMarker[];
  searchMatches: PdfSearchMatch[];
  onFocusMatch: (matches: PdfSearchMatch[], index: number) => void;
}

/** Bucketed scrollbar hit markers along the trailing stage edge. */
export function PdfSearchTrackMarkers({
  markers,
  searchMatches,
  onFocusMatch,
}: PdfSearchTrackMarkersProps) {
  const { t } = useTranslation('common');
  if (markers.length === 0) return null;

  return (
    <div
      data-testid="pdf-search-scrollbar-markers"
      role="group"
      aria-label={t('pdf_viewer.search_markers_label')}
      className="pointer-events-none absolute inset-y-2 end-0.5 z-20 w-2.5"
    >
      {markers.map((marker) => (
        <button
          key={`${marker.matchIndex}-${marker.active ? 'a' : 'n'}`}
          type="button"
          data-testid={marker.active ? 'pdf-search-marker-active' : 'pdf-search-marker'}
          aria-label={t('pdf_viewer.page_number', { page: marker.pageIndex + 1 })}
          title={t('pdf_viewer.page_number', { page: marker.pageIndex + 1 })}
          onClick={() => onFocusMatch(searchMatches, marker.matchIndex)}
          style={{ top: `${(marker.ratio * 100).toFixed(2)}%` }}
          className={`pointer-events-auto absolute inset-x-0 -translate-y-1/2 rounded-full transition-transform hover:scale-y-150 ${
            marker.active
              ? 'z-10 h-1.5 bg-[var(--ov-accent)]'
              : 'h-1 bg-amber-400/85 dark:bg-amber-300/80'
          }`}
        />
      ))}
    </div>
  );
}

export interface PdfViewerModalsAndFeedbackProps {
  tab: DocOpenResponse;
  info: PdfDocumentInfo;
  currentPage: number;
  currentMetric: PdfPageMetric | undefined;
  rotation: PdfRotation;
  paperTone: PdfPaperToneMode;
  theme: ThemePreference;
  lossless: boolean;
  readingProgressPct: number;
  presentationOpen: boolean;
  linkPeek: PdfLinkPeekState | null;
  regionCopyMode: boolean;
  regionCopyPending: boolean;
  toastMessage: string | null;
  selectionMenu: PdfSelectionMenuState | null;
  gotoOpen: boolean;
  propertiesOpen: boolean;
  signatureInfo: PdfSignatureInfo | null;
  signaturesLoading: boolean;
  bookmarkAvailable: boolean;
  nextReqId: () => number;
  onJumpDirect: (page: number) => void;
  onExitPresentation: () => void;
  onExternalLinkClick: (url: string) => void;
  onPeekCardEnter: () => void;
  onPeekCardLeave: () => void;
  onDismissLinkPeek: () => void;
  onNavigateWithHistory: (page: number, normY?: number | null, recordHistory?: boolean) => void;
  onOpenSplitAtPage: (page: number) => void;
  onWriteClipboard: (text: string, toastKey: string) => Promise<void>;
  onSearchSelection: (clean: string) => void;
  onAddSelectionBookmark: (pageIndex: number, clean: string) => void;
  setSelectionMenu: Dispatch<SetStateAction<PdfSelectionMenuState | null>>;
  setGotoOpen: Dispatch<SetStateAction<boolean>>;
  setPropertiesOpen: Dispatch<SetStateAction<boolean>>;
}

/** Progress strip, fullscreen presentation, link peek, toasts, context menu, GoTo popover, and properties modal. */
export function PdfViewerModalsAndFeedback({
  tab,
  info,
  currentPage,
  currentMetric,
  rotation,
  paperTone,
  theme,
  lossless,
  readingProgressPct,
  presentationOpen,
  linkPeek,
  regionCopyMode,
  regionCopyPending,
  toastMessage,
  selectionMenu,
  gotoOpen,
  propertiesOpen,
  signatureInfo,
  signaturesLoading,
  bookmarkAvailable,
  nextReqId,
  onJumpDirect,
  onExitPresentation,
  onExternalLinkClick,
  onPeekCardEnter,
  onPeekCardLeave,
  onDismissLinkPeek,
  onNavigateWithHistory,
  onOpenSplitAtPage,
  onWriteClipboard,
  onSearchSelection,
  onAddSelectionBookmark,
  setSelectionMenu,
  setGotoOpen,
  setPropertiesOpen,
}: PdfViewerModalsAndFeedbackProps) {
  const { t } = useTranslation('common');
  const resolvedTheme = resolveThemePreference(theme);

  return (
    <>
      {/* Bottom 2px Reading Progress Micro-Indicator (physically separated from top tab strip) */}
      <div
        data-testid="pdf-progress-bar"
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={readingProgressPct}
        title={`${readingProgressPct}%`}
        className="h-[2px] w-full shrink-0 bg-[var(--ov-border-subtle)]/40"
      >
        <div
          style={{ width: `${readingProgressPct}%` }}
          className="h-full bg-[var(--ov-log-info)] transition-[width] duration-150"
        />
      </div>

      {/* Immersive Fullscreen Presentation Mode (F5) */}
      {presentationOpen && (
        <PdfPresentationOverlay
          docId={tab.doc_id}
          pages={info.pages}
          pageIndex={currentPage}
          onPageChange={onJumpDirect}
          onExit={onExitPresentation}
          rotation={rotation}
          paperTone={paperTone}
          theme={resolvedTheme}
          lossless={lossless}
          nextReqId={nextReqId}
          onExternalLinkClick={onExternalLinkClick}
        />
      )}

      {/* Cross-Reference Hover Preview Card (Sioyek-style Peek / Portal) */}
      <PdfLinkPeekCard
        docId={tab.doc_id}
        peek={linkPeek}
        rotation={rotation}
        paperTone={paperTone}
        theme={resolvedTheme}
        pageLabel={linkPeek ? info.pages[linkPeek.targetPage]?.label : null}
        onMouseEnter={onPeekCardEnter}
        onMouseLeave={onPeekCardLeave}
        onJump={(targetPage, targetY) => {
          onDismissLinkPeek();
          onNavigateWithHistory(targetPage, targetY, true);
        }}
        onOpenSplit={(targetPage) => {
          onDismissLinkPeek();
          onOpenSplitAtPage(targetPage);
        }}
      />

      {regionCopyMode && (
        <div
          data-testid="pdf-region-copy-badge"
          role="status"
          aria-live="polite"
          className="ov-popover pointer-events-none fixed bottom-20 start-1/2 z-50 -translate-x-1/2 rounded-full px-3 py-1 text-xs font-medium text-[var(--ov-popover-fg)]"
        >
          {t(
            regionCopyPending
              ? 'pdf_viewer.region_copy_pending'
              : 'pdf_viewer.region_copy_active',
          )}
        </div>
      )}

      {/* Transient Feedback Toast */}
      {toastMessage && (
        <div
          data-testid="pdf-toast"
          role="status"
          aria-live="polite"
          className="ov-popover pointer-events-none fixed bottom-10 start-1/2 z-50 -translate-x-1/2 rounded-full px-3 py-1 text-xs font-medium text-[var(--ov-popover-fg)]"
        >
          {toastMessage}
        </div>
      )}

      {/* Selection Right-Click Context Menu */}
      <PdfSelectionContextMenu
        menu={selectionMenu}
        onCopyRaw={(txt) => void onWriteClipboard(txt, 'pdf_viewer.toast_copied')}
        onCopySmart={(txt) =>
          void onWriteClipboard(smartJoinPdfSelection(txt), 'pdf_viewer.toast_smart_copied')
        }
        onSearchSelection={(txt) => {
          const clean = smartJoinPdfSelection(txt).replace(/\s+/g, ' ').slice(0, 120);
          onSearchSelection(clean);
        }}
        onAddBookmark={bookmarkAvailable ? (txt, pIdx) => {
          const clean = smartJoinPdfSelection(txt).slice(0, 80);
          onAddSelectionBookmark(pIdx, clean);
        } : undefined}
        onExcerptToCanvas={(txt: string, anchor: PdfSelectionMenuState['anchor']) => {
          const clean = smartJoinPdfSelection(txt).slice(0, 2000);
          if (!clean.trim()) return;
          void appendDocRefToCanvas({
            title: tab.metadata.title,
            ...excerptSource(tab),
            sourceUri: tab.uri,
            viewerKind: 'pdf',
            excerpt: clean,
            lineHint: anchor.page_index + 1,
            anchor,
            defaults: {
              defaultNotebookTitle: t('notes.default_notebook'),
              defaultSectionTitle: t('notes.default_section'),
              defaultPageTitle: t('notes.default_page'),
            },
          });
        }}
        onClose={() => setSelectionMenu(null)}
      />

      {/* GoTo Page Popover (Ctrl+G or clicking page counter; supports Page Labels!) */}
      <PdfGoToPagePopover
        open={gotoOpen}
        currentPage={currentPage}
        pageCount={info.page_count}
        pages={info.pages}
        onJump={(target) => onNavigateWithHistory(target)}
        onClose={() => setGotoOpen(false)}
      />

      {/* Document Properties Modal */}
      <PdfPropertiesModal
        open={propertiesOpen}
        info={info}
        currentPageMetric={currentMetric}
        fileSizeBytes={tab.metadata.size_bytes}
        signatures={signatureInfo}
        signaturesLoading={signaturesLoading}
        onClose={() => setPropertiesOpen(false)}
      />
    </>
  );
}
