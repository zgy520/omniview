import type { RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { formatInteger } from './epubFormat';

import { IconClose } from '../Icons';

interface EpubSearchBarProps {
  inputRef: RefObject<HTMLInputElement | null>;
  query: string;
  recentQueries?: string[];
  caseSensitive: boolean;
  wholeWord: boolean;
  useRegex?: boolean;
  regexInvalid?: boolean;
  scope: 'book' | 'chapter';
  searching: boolean;
  /** Progressive scan progress in chapters (EPUB-07). */
  searchProgress?: { scanned: number; total: number } | null;
  hitCount: number;
  /** Total matches including those beyond the loaded cap. */
  totalCount?: number;
  truncated: boolean;
  activeIndex: number;
  onQueryChange: (q: string) => void;
  onToggleCaseSensitive: () => void;
  onToggleWholeWord: () => void;
  onToggleRegex?: () => void;
  onLoadMore?: () => void;
  onToggleScope: () => void;
  onStepHit: (delta: number) => void;
  onOpenResultsSidebar: () => void;
  onClose: () => void;
}

export function EpubSearchBar({
  inputRef,
  query,
  recentQueries = [],
  caseSensitive,
  wholeWord,
  useRegex = false,
  regexInvalid = false,
  scope,
  searching,
  searchProgress = null,
  hitCount,
  totalCount,
  truncated,
  activeIndex,
  onQueryChange,
  onToggleCaseSensitive,
  onToggleWholeWord,
  onToggleRegex,
  onLoadMore,
  onToggleScope,
  onStepHit,
  onOpenResultsSidebar,
  onClose,
}: EpubSearchBarProps) {
  const { t, i18n } = useTranslation('common');
  const totalLabel = formatInteger(i18n.language, truncated ? (totalCount ?? hitCount) : hitCount);
  const countLabel = truncated
    ? t('epub_viewer.search_count_truncated', { value: totalLabel })
    : totalLabel;

  return (
    <div data-testid="epub-search-bar" className="ov-searchbar">
      <input
        ref={inputRef}
        data-testid="epub-search-input"
        type="search"
        value={query}
        list={recentQueries.length > 0 ? 'epub-search-history' : undefined}
        placeholder={t('epub_viewer.search_placeholder')}
        onChange={(e) => onQueryChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            onStepHit(e.shiftKey ? -1 : 1);
          } else if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            onClose();
          }
        }}
        className="ov-input"
      />
      {recentQueries.length > 0 && (
        <datalist id="epub-search-history">
          {recentQueries.map((item) => (
            <option key={item} value={item} />
          ))}
        </datalist>
      )}
      <button
        type="button"
        data-testid="epub-search-case"
        aria-pressed={caseSensitive}
        aria-label={t('epub_viewer.search_case_sensitive')}
        title={t('epub_viewer.search_case_sensitive')}
        onClick={onToggleCaseSensitive}
        className={`ov-btn-ghost font-mono text-[11px] ${
          caseSensitive ? 'ov-btn-ghost-active' : ''
        }`}
      >
        Aa
      </button>
      <button
        type="button"
        data-testid="epub-search-whole-word"
        aria-pressed={wholeWord}
        aria-label={t('epub_viewer.search_whole_word')}
        title={t('epub_viewer.search_whole_word')}
        onClick={onToggleWholeWord}
        className={`ov-btn-ghost font-mono text-[11px] ${
          wholeWord ? 'ov-btn-ghost-active' : ''
        }`}
      >
        \b
      </button>
      {onToggleRegex && (
        <button
          type="button"
          data-testid="epub-search-regex"
          aria-pressed={useRegex}
          aria-label={t('epub_viewer.search_regex')}
          title={t('epub_viewer.search_regex')}
          onClick={onToggleRegex}
          className={`ov-btn-ghost font-mono text-[11px] ${
            useRegex ? 'ov-btn-ghost-active' : ''
          }`}
        >
          .*
        </button>
      )}
      <button
        type="button"
        data-testid="epub-search-scope"
        onClick={onToggleScope}
        className="ov-btn-ghost text-[11px]"
      >
        {t(scope === 'chapter' ? 'epub_viewer.search_scope_chapter' : 'epub_viewer.search_scope_book')}
      </button>
      <span
        data-testid="epub-search-status"
        role="status"
        aria-live="polite"
        aria-atomic="true"
        className={`ov-num font-mono text-[11px] ${
          regexInvalid ? 'text-[var(--ov-danger)]' : 'text-[var(--ov-muted)]'
        }`}
      >
        {searching
          ? searchProgress
            ? t('epub_viewer.search_progress', {
                scanned: formatInteger(i18n.language, searchProgress.scanned),
                total: formatInteger(i18n.language, searchProgress.total),
              })
            : t('epub_viewer.search_searching')
          : regexInvalid
            ? t('epub_viewer.search_regex_invalid')
            : t('epub_viewer.search_matches', {
                current: formatInteger(i18n.language, hitCount > 0 ? activeIndex + 1 : 0),
                total: countLabel,
              })}
      </span>
      {truncated && onLoadMore && !searching && (
        <button
          type="button"
          data-testid="epub-search-bar-load-more"
          aria-label={t('epub_viewer.search_load_more')}
          title={t('epub_viewer.search_load_more')}
          onClick={onLoadMore}
          className="ov-btn-ghost text-[10px]"
        >
          +
        </button>
      )}
      <button
        type="button"
        data-testid="epub-search-prev"
        aria-label={t('epub_viewer.search_prev')}
        title={t('epub_viewer.search_prev')}
        disabled={hitCount === 0}
        onClick={() => onStepHit(-1)}
        className="ov-btn-ghost"
      >
        ↑
      </button>
      <button
        type="button"
        data-testid="epub-search-next"
        aria-label={t('epub_viewer.search_next')}
        title={t('epub_viewer.search_next')}
        disabled={hitCount === 0}
        onClick={() => onStepHit(1)}
        className="ov-btn-ghost"
      >
        ↓
      </button>
      {hitCount > 0 && (
        <button
          type="button"
          data-testid="epub-search-results-btn"
          onClick={onOpenResultsSidebar}
          className="ov-btn-ghost text-[11px]"
        >
          {t('epub_viewer.sidebar_search')}
        </button>
      )}
      <button
        type="button"
        aria-label={t('epub_viewer.close')}
        onClick={onClose}
        className="ov-btn-ghost"
      >
        <IconClose size={12} />
      </button>
    </div>
  );
}
