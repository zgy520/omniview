import type { KeyboardEvent as ReactKeyboardEvent, RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import type { ExplorerFilterKind, ExplorerSnapshotMeta } from '../../generated/core';
import { IconClose, IconFilter, IconSearch } from '../Icons';
import {
  correctionFor,
  literalizeFilterToken,
  removeFilterToken,
  replaceFilterToken,
  type ParsedFilter,
} from './filterSyntax';

export interface ExplorerFilterBarProps {
  filterInputRef: RefObject<HTMLInputElement | null>;
  onFilterFocus: () => void;
  filterQuery: string;
  filterKind: ExplorerFilterKind;
  filterActive: boolean;
  recursive: boolean;
  advancedOpen: boolean;
  onToggleAdvanced: () => void;
  condSizeOp: string;
  condSizeValue: string;
  condSizeUnit: string;
  condDateOp: string;
  condDateValue: string;
  parsedFilter: ParsedFilter;
  meta: ExplorerSnapshotMeta | null;
  viewTotal: number;
  onCompositionStart: () => void;
  onCompositionEnd: (value: string) => void;
  onFilterQueryChange: (value: string) => void;
  onFilterKeyDown: (e: ReactKeyboardEvent<HTMLInputElement>) => void;
  onApplyFilter: (query: string, kind: ExplorerFilterKind, nextShowHidden?: boolean) => void;
  onClearFilter: () => void;
  onToggleRecursive: () => void;
  onSetCondSizeOp: (op: string) => void;
  onSetCondSizeValue: (value: string) => void;
  onSetCondSizeUnit: (unit: string) => void;
  onSetCondDateOp: (op: string) => void;
  onSetCondDateValue: (value: string) => void;
  onSetFilterQuery: (value: string) => void;
}

const FILTER_KINDS: ExplorerFilterKind[] = [
  'all',
  'folders',
  'documents',
  'images',
  'pdf',
  'office',
];

export function ExplorerFilterBar({
  filterInputRef,
  onFilterFocus,
  filterQuery,
  filterKind,
  filterActive,
  recursive,
  advancedOpen,
  onToggleAdvanced,
  condSizeOp,
  condSizeValue,
  condSizeUnit,
  condDateOp,
  condDateValue,
  parsedFilter,
  meta,
  viewTotal,
  onCompositionStart,
  onCompositionEnd,
  onFilterQueryChange,
  onFilterKeyDown,
  onApplyFilter,
  onClearFilter,
  onToggleRecursive,
  onSetCondSizeOp,
  onSetCondSizeValue,
  onSetCondSizeUnit,
  onSetCondDateOp,
  onSetCondDateValue,
  onSetFilterQuery,
}: ExplorerFilterBarProps) {
  const { t } = useTranslation('common');
  const hasSizeOrDateCondition = parsedFilter.conditions.some(
    (condition) => condition.key === 'size' || condition.key === 'modified',
  );

  return (
    <div className="flex min-w-0 flex-wrap items-center gap-1.5 border-b border-[var(--ov-border-subtle)] bg-[var(--ov-bg)] px-2.5 py-1.5 text-xs">
      <div className="flex h-7 w-52 min-w-0 items-center gap-1.5 rounded-md bg-[var(--ov-surface)] px-2 text-[var(--ov-muted)] focus-within:ring-1 focus-within:ring-[var(--ov-accent)]">
        <IconSearch size={13} className="shrink-0" />
        <input
          ref={filterInputRef}
          onFocus={onFilterFocus}
          data-testid="explorer-filter-input"
          value={filterQuery}
          placeholder={t('explorer.filter_placeholder')}
          aria-label={t('explorer.filter')}
          onCompositionStart={onCompositionStart}
          onCompositionEnd={(e) => onCompositionEnd(e.currentTarget.value)}
          onChange={(e) => onFilterQueryChange(e.target.value)}
          onKeyDown={onFilterKeyDown}
          className="min-w-0 flex-1 bg-transparent text-xs text-[var(--ov-fg)] outline-none placeholder:text-[var(--ov-muted)]"
        />
        {filterQuery && (
          <button
            type="button"
            aria-label={t('explorer.filter_clear')}
            onClick={() => {
              onSetFilterQuery('');
              onApplyFilter('', filterKind);
            }}
            className="shrink-0 rounded p-0.5 hover:bg-[var(--ov-surface-hover)] hover:text-[var(--ov-fg)]"
          >
            <IconClose size={11} />
          </button>
        )}
      </div>

      <button
        type="button"
        aria-pressed={recursive}
        data-testid="explorer-recursive-toggle"
        onClick={onToggleRecursive}
        className={`ov-btn-ghost h-6 px-2 text-[11px] ${
          recursive ? 'ov-btn-ghost-active' : 'text-[var(--ov-muted)]'
        }`}
      >
        {t('explorer.search_recursive')}
      </button>

      <div className="ov-segmented flex-nowrap overflow-x-auto" role="group" aria-label={t('explorer.kind')}>
        {FILTER_KINDS.map((kind) => (
          <button
            key={kind}
            type="button"
            aria-pressed={filterKind === kind}
            onClick={() => onApplyFilter(filterQuery, kind)}
            className={`ov-seg-item h-[1.35rem] px-2 text-[11px] ${
              filterKind === kind ? 'ov-seg-item-active' : ''
            }`}
          >
            {t(`explorer.filter_${kind}`)}
          </button>
        ))}
      </div>

      <div className="relative" onPointerDown={(e) => e.stopPropagation()}>
        <button
          type="button"
          aria-expanded={advancedOpen}
          data-testid="explorer-advanced-filter-btn"
          onClick={onToggleAdvanced}
          className={`ov-btn-ghost h-6 gap-1 px-2 text-[11px] ${
            advancedOpen || hasSizeOrDateCondition
              ? 'ov-btn-ghost-active'
              : 'text-[var(--ov-muted)]'
          }`}
        >
          <IconFilter size={12} />
          <span>{t('explorer.advanced_filters')}</span>
        </button>
        {advancedOpen && (
          <div
            data-testid="explorer-condition-builder"
            className="ov-popover absolute end-0 top-[calc(100%+6px)] z-40 flex w-72 flex-col gap-2.5 rounded-xl p-3 text-xs"
          >
            <div className="flex flex-col gap-1">
              <span className="text-[11px] font-medium text-[var(--ov-muted)]">
                {t('explorer.condition_size')}
              </span>
              <div className="flex items-center gap-1">
                <select
                  aria-label={t('explorer.condition_size')}
                  value={condSizeOp}
                  onChange={(e) => onSetCondSizeOp(e.target.value)}
                  className="h-7 rounded-md border border-[var(--ov-border)] bg-[var(--ov-surface)] px-1.5 text-xs outline-none"
                >
                  {['>', '>=', '<', '<=', '='].map((op) => (
                    <option key={op} value={op}>{op}</option>
                  ))}
                </select>
                <input
                  aria-label={t('explorer.condition_size_value')}
                  inputMode="decimal"
                  value={condSizeValue}
                  onChange={(e) => onSetCondSizeValue(e.target.value)}
                  className="h-7 min-w-0 flex-1 rounded-md border border-[var(--ov-border)] bg-[var(--ov-surface)] px-2 text-xs outline-none"
                />
                <select
                  aria-label={t('explorer.condition_size_unit')}
                  value={condSizeUnit}
                  onChange={(e) => onSetCondSizeUnit(e.target.value)}
                  className="h-7 rounded-md border border-[var(--ov-border)] bg-[var(--ov-surface)] px-1.5 text-xs outline-none"
                >
                  {['b', 'kb', 'mb', 'gb'].map((unit) => (
                    <option key={unit} value={unit}>{unit.toUpperCase()}</option>
                  ))}
                </select>
                <button
                  type="button"
                  data-testid="explorer-condition-add-size"
                  disabled={!/^\d+(\.\d+)?$/.test(condSizeValue.trim())}
                  onClick={() => {
                    const token = `size:${condSizeOp}${condSizeValue.trim()}${condSizeUnit}`;
                    const next = filterQuery.trim() ? `${filterQuery.trim()} ${token}` : token;
                    onSetFilterQuery(next);
                    onApplyFilter(next, filterKind);
                  }}
                  className="ov-btn-ghost ov-btn-ghost-active h-7 shrink-0 px-2.5"
                >
                  {t('explorer.condition_add')}
                </button>
              </div>
            </div>
            <div className="flex flex-col gap-1">
              <span className="text-[11px] font-medium text-[var(--ov-muted)]">
                {t('explorer.condition_modified')}
              </span>
              <div className="flex items-center gap-1">
                <select
                  aria-label={t('explorer.condition_modified')}
                  value={condDateOp}
                  onChange={(e) => onSetCondDateOp(e.target.value)}
                  className="h-7 rounded-md border border-[var(--ov-border)] bg-[var(--ov-surface)] px-1.5 text-xs outline-none"
                >
                  {['>', '>=', '<', '<=', '='].map((op) => (
                    <option key={op} value={op}>{op}</option>
                  ))}
                </select>
                <input
                  type="date"
                  aria-label={t('explorer.condition_modified_value')}
                  value={condDateValue}
                  onChange={(e) => onSetCondDateValue(e.target.value)}
                  className="h-7 min-w-0 flex-1 rounded-md border border-[var(--ov-border)] bg-[var(--ov-surface)] px-1.5 text-xs outline-none"
                />
                <button
                  type="button"
                  data-testid="explorer-condition-add-date"
                  disabled={!/^\d{4}-\d{2}-\d{2}$/.test(condDateValue)}
                  onClick={() => {
                    const token = `modified:${condDateOp}${condDateValue}`;
                    const next = filterQuery.trim() ? `${filterQuery.trim()} ${token}` : token;
                    onSetFilterQuery(next);
                    onApplyFilter(next, filterKind);
                  }}
                  className="ov-btn-ghost ov-btn-ghost-active h-7 shrink-0 px-2.5"
                >
                  {t('explorer.condition_add')}
                </button>
              </div>
            </div>
            <p className="text-[11px] leading-snug text-[var(--ov-muted)]">
              {t('explorer.unknown_pending')}
            </p>
          </div>
        )}
      </div>

      {filterActive && (
        <button
          type="button"
          onClick={onClearFilter}
          className="ov-btn-ghost h-6 px-2 text-[11px] text-[var(--ov-muted)]"
        >
          {t('explorer.filter_clear')}
        </button>
      )}

      {hasSizeOrDateCondition && (
        <span role="status" data-testid="explorer-unknown-pending" className="shrink-0 text-[11px] text-[var(--ov-muted)]">
          {t('explorer.unknown_pending')}
        </span>
      )}

      {parsedFilter.conditions.map((condition) => (
        <span
          key={condition.raw}
          data-testid="explorer-filter-condition"
          className="flex shrink-0 items-center gap-1 rounded-full bg-[var(--ov-accent-soft)] px-2 py-0.5 text-[11px]"
        >
          <span className="font-mono">{condition.raw}</span>
          <button
            type="button"
            aria-label={t('explorer.filter_condition_remove', { condition: condition.raw })}
            onClick={() => onApplyFilter(removeFilterToken(filterQuery, condition.raw), filterKind)}
            className="shrink-0 rounded-full p-0.5 hover:bg-[var(--ov-surface-hover)]"
          >
            <IconClose size={10} />
          </button>
        </span>
      ))}

      {parsedFilter.invalid.map((raw) => {
        const correction = correctionFor(raw);
        return (
          <span
            key={raw}
            data-testid="explorer-filter-invalid"
            role="alert"
            className="flex shrink-0 items-center gap-1 rounded-full bg-[var(--ov-log-error-bg)] px-2 py-0.5 text-[11px]"
          >
            <span>{t('explorer.filter_invalid', { condition: raw })}</span>
            {correction && (
              <button
                type="button"
                className="ov-btn-ghost h-5 px-1.5 text-[11px]"
                onClick={() =>
                  onApplyFilter(replaceFilterToken(filterQuery, raw, correction), filterKind)
                }
              >
                {t('explorer.filter_correct', { condition: correction })}
              </button>
            )}
            <button
              type="button"
              className="ov-btn-ghost h-5 px-1.5 text-[11px]"
              onClick={() =>
                onApplyFilter(literalizeFilterToken(filterQuery, raw), filterKind)
              }
            >
              {t('explorer.filter_literal')}
            </button>
          </span>
        );
      })}

      {filterActive && meta && meta.status !== 'complete' && (
        <span role="status" className="shrink-0 text-[11px] text-[var(--ov-muted)]">
          {t('explorer.found_scanning', { count: viewTotal })}
        </span>
      )}
    </div>
  );
}
