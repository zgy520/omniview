import type { RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import type { PdfSidebarMode } from '../../types/pdf';

export interface PdfSearchBarProps {
  searchInputRef: RefObject<HTMLInputElement | null>;
  searchQuery: string;
  searchCaseSensitive: boolean;
  searchWholeWord: boolean;
  searching: boolean;
  searchProgress: { scanned: number; total: number } | null;
  searchMatchesCount: number;
  searchTruncated?: boolean;
  searchScannedNoText: boolean;
  activeMatchIdx: number;
  highlightsMuted: boolean;
  sidebar: PdfSidebarMode;
  onQueryChange: (query: string) => void;
  onEnter: (shiftKey: boolean) => void;
  onToggleCaseSensitive: () => void;
  onToggleWholeWord: () => void;
  onStopSearch: () => void;
  onStepHit: (delta: number) => void;
  onToggleMuteHighlights: () => void;
  onOpenSearchSidebar: () => void;
  onClose: () => void;
}

export function PdfSearchBar({
  searchInputRef,
  searchQuery,
  searchCaseSensitive,
  searchWholeWord,
  searching,
  searchProgress,
  searchMatchesCount,
  searchTruncated = false,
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
  onClose,
}: PdfSearchBarProps) {
  const { t } = useTranslation('common');

  return (
    <div data-testid="pdf-search-bar" className="ov-searchbar ov-pdf-search-pill">
      <input
        ref={searchInputRef}
        data-testid="pdf-search-input"
        type="search"
        value={searchQuery}
        placeholder={t('pdf_viewer.search_placeholder')}
        aria-label={t('pdf_viewer.search_placeholder')}
        onChange={(e) => onQueryChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            onEnter(e.shiftKey);
          }
        }}
        className="ov-input min-w-0 flex-1"
      />
      <button
        type="button"
        data-testid="pdf-search-case"
        title={t('pdf_viewer.search_case_sensitive')}
        aria-label={t('pdf_viewer.search_case_sensitive')}
        aria-pressed={searchCaseSensitive}
        onClick={onToggleCaseSensitive}
        className={`ov-btn-ghost font-mono text-[11px] ${
          searchCaseSensitive ? 'ov-btn-ghost-active' : ''
        }`}
      >
        Aa
      </button>
      <button
        type="button"
        data-testid="pdf-search-whole"
        title={t('pdf_viewer.search_whole_word')}
        aria-label={t('pdf_viewer.search_whole_word')}
        aria-pressed={searchWholeWord}
        onClick={onToggleWholeWord}
        className={`ov-btn-ghost font-mono text-[11px] ${
          searchWholeWord ? 'ov-btn-ghost-active' : ''
        }`}
      >
        \b
      </button>
      <span
        data-testid="pdf-search-status"
        role="status"
        className="ov-num min-w-0 font-mono text-[11px] text-[var(--ov-muted)]"
      >
        {searching
          ? searchProgress
            ? t('pdf_viewer.search_progress', {
                scanned: searchProgress.scanned,
                total: searchProgress.total,
                count: searchMatchesCount,
              })
            : t('pdf_viewer.search_searching')
          : searchScannedNoText && searchQuery.trim().length > 0 && searchMatchesCount === 0
            ? t('pdf_viewer.search_scanned_no_text')
            : t('pdf_viewer.search_matches', {
                count: searchMatchesCount,
                current: searchMatchesCount > 0 ? activeMatchIdx + 1 : 0,
              })}
      </span>
      {!searching && searchTruncated && searchMatchesCount > 0 && (
        <span
          data-testid="pdf-search-truncated"
          className="shrink-0 rounded bg-amber-500/15 px-1.5 py-0.5 font-mono text-[10px] text-amber-600"
        >
          {t('pdf_viewer.search_truncated')}
        </span>
      )}
      {searching && (
        <button
          type="button"
          data-testid="pdf-search-stop"
          onClick={onStopSearch}
          className="ov-btn-ghost text-rose-500"
        >
          {t('pdf_viewer.search_stop')}
        </button>
      )}
      <button
        type="button"
        data-testid="pdf-search-prev"
        disabled={searchMatchesCount === 0}
        onClick={() => onStepHit(-1)}
        className="ov-btn-ghost disabled:opacity-40"
      >
        {t('pdf_viewer.search_prev')}
      </button>
      <button
        type="button"
        data-testid="pdf-search-next"
        disabled={searchMatchesCount === 0}
        onClick={() => onStepHit(1)}
        className="ov-btn-ghost disabled:opacity-40"
      >
        {t('pdf_viewer.search_next')}
      </button>
      {searchMatchesCount > 0 && (
        <button
          type="button"
          data-testid="pdf-search-mute-highlights"
          onClick={onToggleMuteHighlights}
          className={`ov-btn-ghost ${highlightsMuted ? 'ov-btn-ghost-active' : ''}`}
        >
          {highlightsMuted
            ? t('pdf_viewer.search_unmute_highlights')
            : t('pdf_viewer.search_mute_highlights')}
        </button>
      )}
      <button
        type="button"
        data-testid="pdf-search-sidebar-btn"
        onClick={onOpenSearchSidebar}
        className={`ov-btn-ghost ${sidebar === 'search' ? 'ov-btn-ghost-active' : ''}`}
      >
        {t('pdf_viewer.sidebar_search')}
      </button>
      <button type="button" onClick={onClose} className="ov-btn-ghost">
        {t('pdf_viewer.search_close')}
      </button>
    </div>
  );
}
