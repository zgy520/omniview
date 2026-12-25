import { useMemo, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { SearchHistoryPopover } from './SearchHistoryPopover';
import type { FilterCombineMode, TextFilterSummary } from '../../types/engine';
import type { SearchHistoryItem, SearchPreset } from './utils/searchHistory';
import type { LogLevelKey, TextAdaptiveCapabilities } from './utils/textDocumentProfile';
import type { FilterChipItem } from './utils/textViewerHelpers';
import { createLogNumberFormat } from './utils/logNumbers';

import { IconClose } from '../Icons';

export interface TextSearchFilterBarProps {
  searchOpen: boolean;
  searchMode: 'find' | 'filter';
  searchQuery: string;
  excludeQuery: string;
  caseSensitive: boolean;
  useRegex: boolean;
  selectedLevels: string[];
  includeStackTraces: boolean;
  includeChips: FilterChipItem[];
  excludeChips: FilterChipItem[];
  includeMode: FilterCombineMode;
  selectedTimeRange: { startMs: number; endMs: number } | null;
  filterSummary: TextFilterSummary | null;
  searchError: string | null;
  searchNotice?: string | null;
  totalLines: number;
  formattedLineCount: string;
  indexingIncomplete?: boolean;
  sourcePartial?: boolean;
  searchHitsCount: number;
  maxSearchHits: number;
  /** Tooltip once `maxSearchHits` is reached; defaults to the source-search hint. */
  hitsTruncatedHint?: string;
  activeHitIdx: number;
  searchScanning: boolean;
  /** LOG-15: inputs differ from the conditions behind the visible counts. */
  resultsStale?: boolean;
  filterUpdating?: boolean;
  searchPartial?: boolean;
  searchTruncated?: boolean;
  resultsDrawerOpen: boolean;
  historyOpen: boolean;
  searchHistory: SearchHistoryItem[];
  adaptiveCaps: TextAdaptiveCapabilities;
  searchBarContainerRef: RefObject<HTMLDivElement | null>;
  searchInputRef: RefObject<HTMLInputElement | null>;
  onSelectFindMode: () => void;
  onSelectFilterMode: () => void;
  onSearchQueryChange: (nextQuery: string) => void;
  onSearchInputKeyDown: (e: React.KeyboardEvent<HTMLInputElement>) => void;
  onClearSearchQuery: () => void;
  onToggleHistoryOpen: () => void;
  onCloseHistory: () => void;
  onApplyPreset: (preset: SearchPreset) => void;
  onApplyHistory: (item: SearchHistoryItem) => void;
  onToggleHistoryPin: (id: string) => void;
  onRemoveHistoryItem: (id: string) => void;
  onSaveCurrentHistory: () => void;
  onClearRecentHistory: () => void;
  onCommitFilterChip: (kind: 'include' | 'exclude', rawTerm: string) => void;
  onToggleFilterChip: (kind: 'include' | 'exclude', chipId: string) => void;
  onRemoveFilterChip: (kind: 'include' | 'exclude', chipId: string) => void;
  onToggleIncludeMode: () => void;
  onToggleCaseSensitive: () => void;
  onToggleUseRegex: () => void;
  onExcludeQueryChange: (nextExclude: string) => void;
  onExcludeInputKeyDown: (e: React.KeyboardEvent<HTMLInputElement>) => void;
  onClearExcludeQuery: () => void;
  onToggleLevel: (levelKey: string) => void;
  onToggleIncludeStacks: () => void;
  onClearAllFilters: () => void;
  onStepSearchHit: (delta: number) => void;
  onToggleResultsDrawer: () => void;
  onCloseSearchBar: () => void;
}

const LEVEL_BUTTON_DEFS: ReadonlyArray<{
  key: LogLevelKey;
  labelKey: string;
  colorVar: string;
}> = [
  { key: 'error', labelKey: 'level_error', colorVar: '--ov-log-error' },
  { key: 'warn', labelKey: 'level_warn', colorVar: '--ov-log-warn' },
  { key: 'info', labelKey: 'level_info', colorVar: '--ov-log-info' },
  { key: 'debug', labelKey: 'level_debug', colorVar: '--ov-log-debug' },
];

export function TextSearchFilterBar({
  searchOpen,
  searchMode,
  searchQuery,
  excludeQuery,
  caseSensitive,
  useRegex,
  selectedLevels,
  includeStackTraces,
  includeChips,
  excludeChips,
  includeMode,
  selectedTimeRange,
  filterSummary,
  searchError,
  searchNotice = null,
  totalLines,
  formattedLineCount,
  indexingIncomplete = false,
  sourcePartial = false,
  searchHitsCount,
  maxSearchHits,
  hitsTruncatedHint,
  activeHitIdx,
  searchScanning,
  resultsStale = false,
  filterUpdating = false,
  searchPartial = false,
  searchTruncated = false,
  resultsDrawerOpen,
  historyOpen,
  searchHistory,
  adaptiveCaps,
  searchBarContainerRef,
  searchInputRef,
  onSelectFindMode,
  onSelectFilterMode,
  onSearchQueryChange,
  onSearchInputKeyDown,
  onClearSearchQuery,
  onToggleHistoryOpen,
  onCloseHistory,
  onApplyPreset,
  onApplyHistory,
  onToggleHistoryPin,
  onRemoveHistoryItem,
  onSaveCurrentHistory,
  onClearRecentHistory,
  onCommitFilterChip,
  onToggleFilterChip,
  onRemoveFilterChip,
  onToggleIncludeMode,
  onToggleCaseSensitive,
  onToggleUseRegex,
  onExcludeQueryChange,
  onExcludeInputKeyDown,
  onClearExcludeQuery,
  onToggleLevel,
  onToggleIncludeStacks,
  onClearAllFilters,
  onStepSearchHit,
  onToggleResultsDrawer,
  onCloseSearchBar,
}: TextSearchFilterBarProps) {
  const { t, i18n } = useTranslation('common');
  const numbers = useMemo(() => createLogNumberFormat(i18n.language), [i18n.language]);

  if (!searchOpen) return null;

  const compactCounts = adaptiveCaps.isLogProfile;
  const matchedLines = filterSummary?.active
    ? Math.max(0, filterSummary.matched_lines - (filterSummary.attached_stack_lines ?? 0))
    : totalLines;
  const filterRatio = compactCounts && !sourcePartial && !indexingIncomplete && !resultsStale && !filterUpdating &&
    !filterSummary?.scanning && !filterSummary?.truncated && !filterSummary?.partial
    ? numbers.ratio(matchedLines, totalLines, threshold => t('text_viewer.filter_ratio_below', { threshold }))
    : null;
  const matchCountLabel = (compact: boolean) => {
    const label = t('text_viewer.filter_matches', {
      matched: (compact ? numbers.count : numbers.exact)(matchedLines),
      total: compact ? numbers.count(totalLines) : formattedLineCount,
    });
    return filterRatio === null ? label : t('text_viewer.filter_matches_with_ratio', { matches: label, ratio: filterRatio });
  };
  // A histogram range is intersected with the current query/criteria, never
  // applied alone. Say so next to the count: the trend peak is counted over
  // the whole file in find mode, so an unlabelled intersection reads as
  // missing log lines. The query itself is kept, not auto-cleared.
  const intersectionQuery = searchQuery.trim();
  const hasIntersectionCriteria = Boolean(
    intersectionQuery ||
      excludeQuery.trim() ||
      includeChips.some((c) => c.enabled && c.term.trim()) ||
      excludeChips.some((c) => c.enabled && c.term.trim()) ||
      selectedLevels.length > 0,
  );
  const intersectionLabel = selectedTimeRange && hasIntersectionCriteria
    ? intersectionQuery
      ? t('text_viewer.filter_time_intersection_query', { query: intersectionQuery })
      : t('text_viewer.filter_time_intersection')
    : null;
  const countStateLabels = [
    resultsStale && t('text_viewer.results_stale'),
    (filterUpdating || (!resultsStale && filterSummary?.scanning))
      ? t('text_viewer.search_results_scanning') : indexingIncomplete && t('text_viewer.filter_indexing_partial'),
    !resultsStale && filterSummary?.truncated && t('text_viewer.filter_truncated'),
    !resultsStale && filterSummary?.partial && t('text_viewer.filter_long_line_partial'),
    !resultsStale && (filterSummary?.attached_stack_lines ?? 0) > 0 &&
      t('text_viewer.filter_attached_stacks', { formatted: numbers.exact(filterSummary?.attached_stack_lines ?? 0) }),
    intersectionLabel,
  ].filter(Boolean);
  const detailLabel = (parts: string[]) => parts.filter(Boolean).reduce((leading, detail) =>
    leading ? t('text_viewer.filter_count_detail', { leading, detail }) : detail, '');
  const exactMatchCount = detailLabel([matchCountLabel(false), ...countStateLabels.filter((part): part is string => typeof part === 'string'), t('text_viewer.filter_count_title')]);
  const canClearFilters =
    searchMode === 'filter'
      ? Boolean(
          searchQuery ||
            excludeQuery ||
            includeChips.length > 0 ||
            excludeChips.length > 0 ||
            selectedLevels.length > 0 ||
            selectedTimeRange ||
            filterSummary?.active,
        )
      : includeChips.length > 0 || excludeChips.length > 0;

  // LOG-15: toolbar buttons hand focus back to the query input so typing
  // keeps working after switching mode/level/toggles.
  const focusSearchInput = () => searchInputRef.current?.focus();
  const withFocus = (fn: () => void) => () => {
    fn();
    focusSearchInput();
  };

  return (
    <>
      <div className="ov-searchbar" data-testid="text-search-filter-bar">
        <div className="ov-segmented shrink-0">
          <button
            type="button"
            data-testid="search-mode-find"
            onClick={withFocus(onSelectFindMode)}
            className={`ov-seg-item ${searchMode === 'find' ? 'ov-seg-item-active' : ''}`}
          >
            {t('text_viewer.mode_find')}
          </button>
          <button
            type="button"
            data-testid="search-mode-filter"
            onClick={withFocus(onSelectFilterMode)}
            className={`ov-seg-item ${searchMode === 'filter' ? 'ov-seg-item-active' : ''}`}
          >
            {t('text_viewer.mode_filter')}
          </button>
        </div>

        <div ref={searchBarContainerRef} className="relative flex items-center">
          <input
            ref={searchInputRef}
            type="text"
            value={searchQuery}
            placeholder={t('text_viewer.search_placeholder')}
            title={t('text_viewer.search_shortcut_hint')}
            onChange={(e) => onSearchQueryChange(e.target.value)}
            onKeyDown={onSearchInputKeyDown}
            className="ov-input pe-11"
          />
          {searchQuery.length > 0 && (
            <button
              type="button"
              data-testid="search-query-clear"
              aria-label={t('text_viewer.search_clear_input')}
              title={t('text_viewer.search_clear_input')}
              onClick={withFocus(onClearSearchQuery)}
              className="absolute end-6 top-1/2 -translate-y-1/2 rounded px-1 text-xs leading-none text-[var(--ov-muted)] hover:bg-[var(--ov-accent-soft)] hover:text-[var(--ov-fg)]"
            >
              <IconClose size={11} />
            </button>
          )}
          <button
            type="button"
            data-testid="search-history-toggle"
            aria-label={t('text_viewer.search_history_toggle')}
            title={t('text_viewer.search_history_toggle')}
            onClick={onToggleHistoryOpen}
            className="absolute end-1 top-1/2 -translate-y-1/2 rounded px-1 text-[10px] text-[var(--ov-muted)] hover:bg-[var(--ov-accent-soft)] hover:text-[var(--ov-fg)]"
          >
            ▾
          </button>
          <SearchHistoryPopover
            open={historyOpen}
            anchorContainerRef={searchBarContainerRef}
            historyItems={searchHistory}
            canSaveCurrent={Boolean(
              searchQuery.trim() ||
                excludeQuery.trim() ||
                selectedLevels.length > 0 ||
                includeChips.some((c) => c.enabled && c.term.trim().length > 0) ||
                excludeChips.some((c) => c.enabled && c.term.trim().length > 0),
            )}
            showLogPresets={adaptiveCaps.showLogPresets}
            onApplyPreset={onApplyPreset}
            onApplyHistory={onApplyHistory}
            onTogglePin={onToggleHistoryPin}
            onRemoveItem={onRemoveHistoryItem}
            onSaveCurrent={onSaveCurrentHistory}
            onClearRecent={onClearRecentHistory}
            onClose={onCloseHistory}
          />
        </div>

        {searchQuery.trim().length > 0 && (
          <button
            type="button"
            data-testid="filter-add-include-btn"
            title={t('text_viewer.filter_chip_add')}
            aria-label={t('text_viewer.filter_chip_add')}
            onClick={() => {
              onCommitFilterChip('include', searchQuery);
              searchInputRef.current?.focus();
            }}
            className="ov-btn-ghost px-1.5 font-mono text-xs font-semibold"
          >
            +
          </button>
        )}

        <button
          type="button"
          data-testid="search-case-toggle"
          title={t('text_viewer.case_toggle')}
          aria-label={t('text_viewer.case_toggle')}
          aria-pressed={caseSensitive}
          onClick={withFocus(onToggleCaseSensitive)}
          className={`ov-btn-ghost font-mono ${caseSensitive ? 'ov-btn-ghost-active' : ''}`}
        >
          Aa
        </button>

        <button
          type="button"
          data-testid="search-regex-toggle"
          title={t('text_viewer.regex_toggle')}
          aria-label={t('text_viewer.regex_toggle')}
          aria-pressed={useRegex}
          onClick={withFocus(onToggleUseRegex)}
          className={`ov-btn-ghost font-mono ${useRegex ? 'ov-btn-ghost-active' : ''}`}
        >
          .*
        </button>

        <div className="relative flex items-center">
          <input
            type="text"
            data-testid="search-exclude-input"
            value={excludeQuery}
            placeholder={t('text_viewer.exclude_placeholder')}
            onChange={(e) => onExcludeQueryChange(e.target.value)}
            onKeyDown={onExcludeInputKeyDown}
            className="h-[1.65rem] w-36 rounded-[0.35rem] border border-[var(--ov-border)] bg-[var(--ov-surface)] ps-2 pe-6 text-xs text-[var(--ov-fg)] outline-none focus:border-[var(--ov-fg)]"
          />
          {excludeQuery.length > 0 && (
            <button
              type="button"
              data-testid="search-exclude-clear"
              aria-label={t('text_viewer.search_clear_input')}
              title={t('text_viewer.search_clear_input')}
              onClick={withFocus(onClearExcludeQuery)}
              className="absolute end-1 top-1/2 -translate-y-1/2 rounded px-1 text-xs leading-none text-[var(--ov-muted)] hover:bg-[var(--ov-accent-soft)] hover:text-[var(--ov-fg)]"
            >
              <IconClose size={11} />
            </button>
          )}
        </div>

        {excludeQuery.trim().length > 0 && (
          <button
            type="button"
            data-testid="filter-add-exclude-btn"
            title={t('text_viewer.filter_chip_add')}
            aria-label={t('text_viewer.filter_chip_add')}
            onClick={() => { onCommitFilterChip('exclude', excludeQuery); focusSearchInput(); }}
            className="ov-btn-ghost px-1.5 font-mono text-xs font-semibold"
          >
            +
          </button>
        )}

        {adaptiveCaps.showLevelFacets && (
          <div
            className="flex items-center gap-1"
            data-testid="log-level-facets"
            data-filter-only={searchMode === 'find' || undefined}
            title={searchMode === 'find' ? t('text_viewer.filter_only_hint') : undefined}
          >
            {LEVEL_BUTTON_DEFS.filter((lvl) => adaptiveCaps.visibleLevels.includes(lvl.key)).map(
              (lvl) => {
                const active = selectedLevels.includes(lvl.key);
                const count = filterSummary?.active
                  ? filterSummary.level_counts[lvl.key]
                  : undefined;
                return (
                  <button
                    key={lvl.key}
                    type="button"
                    data-testid={`level-facet-${lvl.key}`}
                    aria-pressed={active}
                    title={detailLabel([
                      count !== undefined ? t('text_viewer.level_count', { level: t(`text_viewer.${lvl.labelKey}`), formatted: numbers.exact(count) }) : '',
                      count !== undefined && resultsStale ? t('text_viewer.results_stale') : '',
                      searchMode === 'find' ? t('text_viewer.filter_only_hint') : '',
                    ]) || undefined}
                    aria-label={count !== undefined && compactCounts
                      ? detailLabel([
                          t('text_viewer.level_count', { level: t(`text_viewer.${lvl.labelKey}`), formatted: numbers.exact(count) }),
                          resultsStale ? t('text_viewer.results_stale') : '',
                        ])
                      : undefined}
                    onClick={(event) => {
                      onToggleLevel(lvl.key);
                      if (searchQuery.trim()) focusSearchInput();
                      else event.currentTarget.focus({ preventScroll: true });
                    }}
                    style={{ color: `var(${lvl.colorVar})` }}
                    className={`group inline-flex h-6 items-center gap-1 rounded-full border px-2 font-mono text-[10px] font-semibold transition-colors ${
                      active
                        ? `border-[var(--ov-fg)] bg-[var(--ov-accent-soft)] ${searchMode === 'find' ? 'opacity-45' : ''}`
                        : 'border-[var(--ov-border)] bg-transparent opacity-80 hover:opacity-100'
                    }`}
                  >
                    <span>{t(`text_viewer.${lvl.labelKey}`)}</span>
                    {count !== undefined && (
                      <span className="ov-num opacity-80">
                        {compactCounts ? <>
                          <span className="group-focus:hidden" aria-hidden="true">{numbers.count(count)}</span>
                          <span className="hidden group-focus:inline" aria-hidden="true">{numbers.exact(count)}</span>
                        </> : numbers.exact(count)}
                      </span>
                    )}
                  </button>
                );
              },
            )}
          </div>
        )}

        {searchMode === 'find' && (selectedLevels.length > 0 || selectedTimeRange) && (
          <span
            data-testid="find-filter-only-badge"
            className="text-[11px] text-[var(--ov-muted)]"
            title={t('text_viewer.filter_only_hint')}
          >
            {t('text_viewer.filter_only_hint')}
          </span>
        )}

        {searchMode === 'filter' && adaptiveCaps.showKeepStacks && (
          <button
            type="button"
            data-testid="filter-keep-stacks-toggle"
            title={t('text_viewer.filter_keep_stacks_title')}
            onClick={withFocus(onToggleIncludeStacks)}
            className={`ov-btn-ghost font-mono text-[11px] ${
              includeStackTraces ? 'ov-btn-ghost-active' : ''
            }`}
          >
            {t('text_viewer.filter_keep_stacks')}
          </button>
        )}

        {canClearFilters && (
          <button
            type="button"
            data-testid="filter-clear-all-btn"
            onClick={withFocus(onClearAllFilters)}
            className="ov-btn-ghost text-[11px] text-[var(--ov-muted)] hover:text-[var(--ov-fg)]"
          >
            {t('text_viewer.filter_clear_all')}
          </button>
        )}

        {searchError ? (
          <span role="alert" className="text-[11px] font-medium text-[var(--ov-log-error)]">{searchError}</span>
        ) : searchMode === 'filter' ? (
          <span
            data-testid="filter-match-count"
            data-stale={resultsStale || undefined}
            role="status"
            title={compactCounts ? exactMatchCount : t('text_viewer.filter_count_title')}
            aria-label={compactCounts ? exactMatchCount : undefined}
            tabIndex={compactCounts ? 0 : undefined}
            className={`ov-num group min-w-0 font-mono text-[11px] text-[var(--ov-muted)] ${resultsStale ? 'opacity-50' : ''}`}
          >
            {compactCounts ? <>
              <span aria-hidden="true" className="group-focus:hidden">{matchCountLabel(true)}</span>
              <span aria-hidden="true" className="hidden group-focus:inline">{matchCountLabel(false)}</span>
            </> : matchCountLabel(false)}
            <span
              data-testid={resultsStale ? 'results-stale-badge' : undefined}
              aria-hidden={!resultsStale}
              className={`ms-1 ${resultsStale ? '' : 'invisible'}`}
            >
              {t('text_viewer.results_stale')}
            </span>
            {filterUpdating || (!resultsStale && filterSummary?.scanning) ? (
              <span data-testid="filter-scanning-badge" className="ms-1 opacity-80">
                {t('text_viewer.search_results_scanning')}
              </span>
            ) : indexingIncomplete ? (
              <span data-testid="filter-indexing-badge" className="ms-1 opacity-80">
                {t('text_viewer.filter_indexing_partial')}
              </span>
            ) : null}
            {searchNotice && (
              <span data-testid="filter-recovery-notice" className="ms-1 text-[var(--ov-log-warn)]">{searchNotice}</span>
            )}
            {intersectionLabel && (
              <span data-testid="filter-intersection-notice" className="ms-1 text-[var(--ov-log-warn)]">
                {intersectionLabel}
              </span>
            )}
            {!resultsStale && filterSummary?.truncated && (
              <span data-testid="filter-truncated-badge" className="ms-1 text-[var(--ov-log-warn)]">
                {t('text_viewer.filter_truncated')}
              </span>
            )}
            {!resultsStale && filterSummary?.partial && (
              <span data-testid="filter-partial-badge" className="ms-1 text-[var(--ov-log-warn)]">
                {t('text_viewer.filter_long_line_partial')}
              </span>
            )}
            {!resultsStale && (filterSummary?.attached_stack_lines ?? 0) > 0 && (
              <span data-testid="filter-attached-stacks-count" className="ms-1 opacity-80">
                {compactCounts ? <>
                  <span aria-hidden="true" className="group-focus:hidden">{t('text_viewer.filter_attached_stacks', {
                    formatted: numbers.count(filterSummary?.attached_stack_lines ?? 0),
                  })}</span>
                  <span aria-hidden="true" className="hidden group-focus:inline">{t('text_viewer.filter_attached_stacks', {
                    formatted: numbers.exact(filterSummary?.attached_stack_lines ?? 0),
                  })}</span>
                </> : t('text_viewer.filter_attached_stacks', {
                  formatted: numbers.exact(filterSummary?.attached_stack_lines ?? 0),
                })}
              </span>
            )}
          </span>
        ) : (
          <>
            <button
              type="button"
              data-testid="search-results-count-trigger"
              data-stale={resultsStale || undefined}
              title={
                searchTruncated || searchHitsCount >= maxSearchHits
                  ? hitsTruncatedHint ?? t('text_viewer.search_hits_truncated_hint')
                  : searchPartial
                    ? t('text_viewer.long_line_partial_hint')
                    : undefined
              }
              onClick={onToggleResultsDrawer}
              className={`ov-num cursor-pointer rounded px-1 font-mono text-[11px] text-[var(--ov-muted)] hover:bg-[var(--ov-accent-soft)] hover:text-[var(--ov-fg)] ${resultsStale ? 'opacity-50' : ''}`}
            >
              {t('text_viewer.search_matches', {
                count: searchHitsCount,
                current: searchHitsCount > 0 ? activeHitIdx + 1 : 0,
              })}
              {!searchScanning && (searchTruncated || searchHitsCount >= maxSearchHits) ? '+' : ''}
            </button>
            <span
              data-testid={resultsStale ? 'results-stale-badge' : undefined}
              aria-hidden={!resultsStale}
              className={`text-[11px] text-[var(--ov-muted)] ${resultsStale ? 'opacity-70' : 'invisible'}`}
            >
              {t('text_viewer.results_stale')}
            </span>
            {searchPartial && (
              <span data-testid="search-partial-badge" className="text-[11px] text-[var(--ov-log-warn)]">
                {t('text_viewer.long_line_partial_hint')}
              </span>
            )}
            <button type="button" onClick={() => onStepSearchHit(-1)} className="ov-btn-ghost">
              {t('text_viewer.search_prev')}
            </button>
            <button type="button" onClick={() => onStepSearchHit(1)} className="ov-btn-ghost">
              {t('text_viewer.search_next')}
            </button>
            <button
              type="button"
              data-testid="search-results-drawer-toggle"
              onClick={onToggleResultsDrawer}
              className={`ov-btn-ghost text-[11px] ${
                resultsDrawerOpen ? 'ov-btn-ghost-active' : ''
              }`}
            >
              {t('text_viewer.search_results_toggle')}
            </button>
          </>
        )}

        <button type="button" onClick={onCloseSearchBar} className="ov-btn-ghost">
          {t('text_viewer.search_close')}
        </button>
      </div>

      {(includeChips.length > 0 || excludeChips.length > 0) && (
        <div
          data-testid="filter-chips-bar"
          className="flex flex-wrap items-center gap-1.5 border-b border-[var(--ov-border)] bg-[var(--ov-chrome)] px-3 py-1.5 text-xs"
        >
          {includeChips.length > 0 && (
            <div className="flex flex-wrap items-center gap-1">
              <span className="font-sans text-[11px] font-medium text-[var(--ov-muted)]">
                {t('text_viewer.filter_chip_include_label')}
              </span>
              {(includeChips.filter((c) => c.enabled).length +
                (searchQuery.trim().length > 0 ? 1 : 0) >=
                2 ||
                includeMode === 'any') && (
                <button
                  type="button"
                  data-testid="filter-include-mode-toggle"
                  title={t('text_viewer.filter_mode_toggle_title')}
                  onClick={onToggleIncludeMode}
                  className="rounded border border-[var(--ov-border)] bg-[var(--ov-surface)] px-1.5 py-0.5 font-mono text-[10px] font-semibold text-[var(--ov-fg)] hover:bg-[var(--ov-accent-soft)]"
                >
                  {t(
                    includeMode === 'any'
                      ? 'text_viewer.filter_mode_any'
                      : 'text_viewer.filter_mode_all',
                  )}
                </button>
              )}
              {includeChips.map((chip, idx) => (
                <div
                  key={chip.id}
                  className={`inline-flex items-center gap-1 rounded-full border border-[var(--ov-border)] bg-[var(--ov-surface)] py-0.5 pe-1 ps-2 font-mono text-[11px] ${
                    chip.enabled ? 'text-[var(--ov-fg)]' : 'line-through opacity-45'
                  }`}
                >
                  <button
                    type="button"
                    data-testid={`include-chip-toggle-${idx}`}
                    title={t('text_viewer.filter_chip_toggle_title')}
                    onClick={() => onToggleFilterChip('include', chip.id)}
                    className="max-w-44 truncate text-start"
                  >
                    {chip.term}
                  </button>
                  <button
                    type="button"
                    data-testid={`include-chip-remove-${idx}`}
                    title={t('text_viewer.filter_chip_remove_title')}
                    aria-label={t('text_viewer.filter_chip_remove_title')}
                    onClick={() => onRemoveFilterChip('include', chip.id)}
                    className="rounded-full px-1 text-[10px] leading-none text-[var(--ov-muted)] hover:bg-[var(--ov-accent-soft)] hover:text-[var(--ov-fg)]"
                  >
                    <IconClose size={11} />
                  </button>
                </div>
              ))}
            </div>
          )}

          {excludeChips.length > 0 && (
            <div className="flex flex-wrap items-center gap-1">
              <span className="font-sans text-[11px] font-medium text-[var(--ov-log-error)]">
                {t('text_viewer.filter_chip_exclude_label')}
              </span>
              {excludeChips.map((chip, idx) => (
                <div
                  key={chip.id}
                  className={`inline-flex items-center gap-1 rounded-full border border-[var(--ov-border)] bg-[var(--ov-surface)] py-0.5 pe-1 ps-2 font-mono text-[11px] ${
                    chip.enabled ? 'text-[var(--ov-fg)]' : 'line-through opacity-45'
                  }`}
                >
                  <button
                    type="button"
                    data-testid={`exclude-chip-toggle-${idx}`}
                    title={t('text_viewer.filter_chip_toggle_title')}
                    onClick={() => onToggleFilterChip('exclude', chip.id)}
                    className="max-w-44 truncate text-start"
                  >
                    !{chip.term}
                  </button>
                  <button
                    type="button"
                    data-testid={`exclude-chip-remove-${idx}`}
                    title={t('text_viewer.filter_chip_remove_title')}
                    aria-label={t('text_viewer.filter_chip_remove_title')}
                    onClick={() => onRemoveFilterChip('exclude', chip.id)}
                    className="rounded-full px-1 text-[10px] leading-none text-[var(--ov-muted)] hover:bg-[var(--ov-accent-soft)] hover:text-[var(--ov-fg)]"
                  >
                    <IconClose size={11} />
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </>
  );
}
