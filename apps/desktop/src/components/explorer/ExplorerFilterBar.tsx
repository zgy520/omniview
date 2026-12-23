import { useId, useLayoutEffect, useRef, type KeyboardEvent as ReactKeyboardEvent, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import type { ExplorerFilterKind, ExplorerSnapshotMeta } from '../../generated/core';
import { trapModalFocusKeyDown } from '../../utils/focusTrap';
import { DISMISS_PRIORITY, registerDismissible } from '../../utils/shortcut';
import { IconClose, IconFilter, IconSearch } from '../Icons';
import {
  correctionFor,
  literalizeFilterToken,
  removeFilterToken,
  replaceFilterToken,
  type ParsedFilter,
} from './filterSyntax';

export interface ExplorerFilterBarProps {
  allowRecursive: boolean;
  filterInputRef: RefObject<HTMLInputElement | null>;
  onFilterFocus: () => void;
  filterQuery: string;
  filterKind: ExplorerFilterKind;
  filterActive: boolean;
  recursive: boolean;
  advancedOpen: boolean;
  onCloseAdvanced: () => void;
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
  allowRecursive,
  filterInputRef,
  onFilterFocus,
  filterQuery,
  filterKind,
  filterActive,
  recursive,
  advancedOpen,
  onCloseAdvanced,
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
  const panelId = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const trigger = triggerRef.current;
    const panel = panelRef.current;
    if (!advancedOpen || !trigger || !panel) return;
    // The preview has its own toolbar stacking context. Anchor outside both toolbars.
    const position = () => {
      const rect = trigger.getBoundingClientRect();
      const edge = 8;
      const rtl = getComputedStyle(trigger).direction === 'rtl';
      const end = rtl ? window.innerWidth - rect.left : rect.right;
      const start = Math.max(edge, Math.min(end - panel.offsetWidth, window.innerWidth - panel.offsetWidth - edge));
      const below = window.innerHeight - rect.bottom - edge - 4;
      const above = rect.top - edge - 4;
      const up = below < panel.scrollHeight && above > below;
      panel.style.insetInlineStart = `${start}px`;
      panel.style.maxBlockSize = `${Math.max(0, up ? above : below)}px`;
      panel.style.insetBlockStart = `${up ? rect.top - 4 - panel.offsetHeight : rect.bottom + 4}px`;
    };
    position();
    panel.querySelector<HTMLButtonElement>('button[aria-pressed=true]')?.focus({ preventScroll: true });
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(position);
    observer?.observe(panel);
    if (trigger.parentElement) observer?.observe(trigger.parentElement);
    window.addEventListener('resize', position);
    const unregister = registerDismissible(DISMISS_PRIORITY.POPOVER, () => {
      onCloseAdvanced();
      trigger.focus({ preventScroll: true });
      return true;
    });
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', position);
      unregister();
    };
  }, [advancedOpen, onCloseAdvanced]);
  const hasSizeOrDateCondition = parsedFilter.conditions.some(
    (condition) => condition.key === 'size' || condition.key === 'modified',
  );

  return (
    <>
      <div className="ov-explorer-pathbar order-1 flex h-7 min-w-0 flex-[1_1_10rem] items-center gap-1.5 px-2 text-xs text-[var(--ov-muted)] sm:max-w-60">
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
        {(filterQuery || filterKind !== 'all') && (
          <button
            type="button"
            aria-label={t('explorer.filter_clear')}
            onClick={onClearFilter}
            className="shrink-0 rounded p-0.5 hover:bg-[var(--ov-surface-hover)] hover:text-[var(--ov-fg)]"
          >
            <IconClose size={11} />
          </button>
        )}
        <button
          ref={triggerRef}
          type="button"
          aria-label={t('explorer.advanced_filters')}
          aria-haspopup="dialog"
          aria-controls={advancedOpen ? panelId : undefined}
          title={t('explorer.advanced_filters')}
          aria-expanded={advancedOpen}
          data-testid="explorer-advanced-filter-btn"
          onPointerDown={(e) => e.stopPropagation()}
          onClick={onToggleAdvanced}
          className={`ov-btn-ghost shrink-0 ${
            advancedOpen || hasSizeOrDateCondition || filterKind !== 'all'
              ? 'ov-btn-ghost-active'
              : 'text-[var(--ov-muted)]'
          }`}
        >
          <IconFilter size={13} />
        </button>
        {advancedOpen && createPortal(
          <div
            ref={panelRef}
            id={panelId}
            role="dialog"
            aria-label={t('explorer.advanced_filters')}
            data-testid="explorer-condition-builder"
            onKeyDown={(event) => trapModalFocusKeyDown(panelRef.current, event)}
            onPointerDown={(e) => e.stopPropagation()}
            className="ov-popover fixed z-50 flex w-80 max-w-[calc(100%-1rem)] flex-col gap-2.5 overflow-auto rounded-xl p-3 text-xs [&>*]:shrink-0"
          >
            <div className="ov-segmented flex-wrap" role="group" aria-label={t('explorer.kind')}>
              {FILTER_KINDS.map((kind) => (
                <button key={kind} type="button" aria-pressed={filterKind === kind}
                  onClick={() => onApplyFilter(filterQuery, kind)}
                  className={`ov-seg-item flex-auto ${filterKind === kind ? 'ov-seg-item-active' : ''}`}>
                  {t(`explorer.filter_${kind}`)}
                </button>
              ))}
            </div>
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
          </div>,
          document.body,
        )}
      </div>

      {allowRecursive && (filterActive || recursive || advancedOpen) && (
        <button type="button" aria-pressed={recursive} data-testid="explorer-recursive-toggle"
          onPointerDown={(e) => e.stopPropagation()}
          onClick={onToggleRecursive}
          className={`ov-btn-ghost order-1 ${recursive ? 'ov-btn-ghost-active' : 'text-[var(--ov-muted)]'}`}>
          {t('explorer.search_recursive')}
        </button>
      )}
      {filterKind !== 'all' && (
        <button type="button" onClick={() => onApplyFilter(filterQuery, 'all')} className="ov-btn-ghost ov-btn-ghost-active order-3">
          {t(`explorer.filter_${filterKind}`)} <IconClose size={10} />
        </button>
      )}

      {(hasSizeOrDateCondition || parsedFilter.conditions.length > 0 || parsedFilter.invalid.length > 0 ||
        (filterActive && meta && meta.status !== 'complete')) && (
      <div className="order-3 flex min-w-0 basis-full flex-wrap items-center gap-1.5 text-xs">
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
      )}
    </>
  );
}
