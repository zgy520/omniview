import type { KeyboardEvent as ReactKeyboardEvent, RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import type { ExplorerFilterKind, ExplorerSnapshotMeta } from '../../generated/core';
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
  showHidden: boolean;
  recursive: boolean;
  prefScope: 'global' | 'directory';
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
  onSetPrefScope: (scope: 'global' | 'directory') => void;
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
  showHidden,
  recursive,
  prefScope,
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
  onSetPrefScope,
  onSetCondSizeOp,
  onSetCondSizeValue,
  onSetCondSizeUnit,
  onSetCondDateOp,
  onSetCondDateValue,
  onSetFilterQuery,
}: ExplorerFilterBarProps) {
  const { t } = useTranslation('common');

  return (
    <div className="flex min-w-0 flex-wrap items-center gap-1 border-b border-[var(--ov-border-subtle)] px-2 py-1 text-xs">
      <label className="flex min-w-0 items-center gap-1">
        <span className="shrink-0 text-[var(--ov-muted)]">{t('explorer.filter')}</span>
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
          className="w-40 min-w-0 rounded border border-[var(--ov-border-subtle)] bg-transparent px-1.5 py-0.5 outline-none"
        />
      </label>
      {filterActive && (
        <button type="button" onClick={onClearFilter} className="ov-btn-ghost shrink-0">
          {t('explorer.filter_clear')}
        </button>
      )}
      {FILTER_KINDS.map((kind) => (
        <button
          key={kind}
          type="button"
          aria-pressed={filterKind === kind}
          onClick={() => onApplyFilter(filterQuery, kind)}
          className={`ov-btn-ghost shrink-0 ${filterKind === kind ? 'ov-btn-ghost-active' : ''}`}
        >
          {t(`explorer.filter_${kind}`)}
        </button>
      ))}
      <button
        type="button"
        aria-pressed={recursive}
        data-testid="explorer-recursive-toggle"
        onClick={onToggleRecursive}
        className={`ov-btn-ghost shrink-0 ${recursive ? 'ov-btn-ghost-active' : ''}`}
      >
        {t('explorer.search_recursive')}
      </button>
      <button
        type="button"
        aria-pressed={showHidden}
        data-testid="explorer-show-hidden"
        onClick={() => onApplyFilter(filterQuery, filterKind, !showHidden)}
        className={`ov-btn-ghost shrink-0 ${showHidden ? 'ov-btn-ghost-active' : ''}`}
      >
        {t('explorer.show_hidden')}
      </button>
      <label className="flex shrink-0 items-center gap-1 text-[var(--ov-muted)]">
        <span>{t('explorer.pref_scope')}</span>
        <select
          data-testid="explorer-pref-scope"
          aria-label={t('explorer.pref_scope')}
          value={prefScope}
          onChange={(e) =>
            onSetPrefScope(e.target.value === 'directory' ? 'directory' : 'global')
          }
          className="rounded border border-[var(--ov-border-subtle)] bg-transparent px-1 py-0.5"
        >
          <option value="global">{t('explorer.pref_scope_global')}</option>
          <option value="directory">{t('explorer.pref_scope_directory')}</option>
        </select>
      </label>
      <span className="flex shrink-0 items-center gap-1" data-testid="explorer-condition-builder">
        <span className="text-[var(--ov-muted)]">{t('explorer.condition_size')}</span>
        <select
          aria-label={t('explorer.condition_size')}
          value={condSizeOp}
          onChange={(e) => onSetCondSizeOp(e.target.value)}
          className="rounded border border-[var(--ov-border-subtle)] bg-transparent px-0.5 py-0.5"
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
          className="w-14 rounded border border-[var(--ov-border-subtle)] bg-transparent px-1 py-0.5"
        />
        <select
          aria-label={t('explorer.condition_size_unit')}
          value={condSizeUnit}
          onChange={(e) => onSetCondSizeUnit(e.target.value)}
          className="rounded border border-[var(--ov-border-subtle)] bg-transparent px-0.5 py-0.5"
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
          className="ov-btn-ghost disabled:opacity-40"
        >
          {t('explorer.condition_add')}
        </button>
        <span className="text-[var(--ov-muted)]">{t('explorer.condition_modified')}</span>
        <select
          aria-label={t('explorer.condition_modified')}
          value={condDateOp}
          onChange={(e) => onSetCondDateOp(e.target.value)}
          className="rounded border border-[var(--ov-border-subtle)] bg-transparent px-0.5 py-0.5"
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
          className="rounded border border-[var(--ov-border-subtle)] bg-transparent px-1 py-0.5"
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
          className="ov-btn-ghost disabled:opacity-40"
        >
          {t('explorer.condition_add')}
        </button>
      </span>
      {parsedFilter.conditions.some(
        (condition) => condition.key === 'size' || condition.key === 'modified',
      ) && (
        <span role="status" data-testid="explorer-unknown-pending" className="shrink-0 text-[var(--ov-muted)]">
          {t('explorer.unknown_pending')}
        </span>
      )}
      {parsedFilter.conditions.map((condition) => (
        <span
          key={condition.raw}
          data-testid="explorer-filter-condition"
          className="flex shrink-0 items-center gap-1 rounded-full bg-[var(--ov-accent-soft)] px-2 py-0.5"
        >
          <span className="font-mono">{condition.raw}</span>
          <button
            type="button"
            aria-label={t('explorer.filter_condition_remove', { condition: condition.raw })}
            onClick={() => onApplyFilter(removeFilterToken(filterQuery, condition.raw), filterKind)}
            className="shrink-0"
          >
            ×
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
            className="flex shrink-0 items-center gap-1 rounded-full bg-[var(--ov-surface-hover)] px-2 py-0.5"
          >
            <span>{t('explorer.filter_invalid', { condition: raw })}</span>
            {correction && (
              <button
                type="button"
                className="ov-btn-ghost shrink-0"
                onClick={() =>
                  onApplyFilter(replaceFilterToken(filterQuery, raw, correction), filterKind)
                }
              >
                {t('explorer.filter_correct', { condition: correction })}
              </button>
            )}
            <button
              type="button"
              className="ov-btn-ghost shrink-0"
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
        <span role="status" className="shrink-0 text-[var(--ov-muted)]">
          {t('explorer.found_scanning', { count: viewTotal })}
        </span>
      )}
    </div>
  );
}
