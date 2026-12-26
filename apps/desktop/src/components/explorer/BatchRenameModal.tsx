import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { useModalFocusTrap } from '../../utils/focusTrap';
import { DISMISS_PRIORITY, registerDismissible } from '../../utils/shortcut';
import {
  computeBatchRenamePlan,
  DEFAULT_BATCH_RENAME_RULE,
  type BatchRenameItemInput,
  type BatchRenamePlanEntry,
  type BatchRenameRule,
} from './batchRename';

export interface BatchRenameModalProps {
  items: BatchRenameItemInput[];
  existingSiblingNames: ReadonlySet<string>;
  busy: boolean;
  onCancel: () => void;
  onApply: (entries: BatchRenamePlanEntry[]) => void;
}

export function BatchRenameModal({
  items,
  existingSiblingNames,
  busy,
  onCancel,
  onApply,
}: BatchRenameModalProps) {
  const { t } = useTranslation('common');
  const [rule, setRule] = useState<BatchRenameRule>(DEFAULT_BATCH_RENAME_RULE);
  const dialogRef = useRef<HTMLDivElement>(null);
  const findInputRef = useRef<HTMLInputElement>(null);
  const titleId = useId();

  useModalFocusTrap(true, dialogRef, findInputRef);

  useEffect(() => {
    return registerDismissible(DISMISS_PRIORITY.MODAL, () => {
      if (!busy) onCancel();
      return true;
    });
  }, [busy, onCancel]);

  const plan = useMemo(
    () => computeBatchRenamePlan(items, rule, existingSiblingNames),
    [existingSiblingNames, items, rule],
  );

  const canApply = !busy && !plan.hasErrors && plan.changedCount > 0;

  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/35 p-4"
      onPointerDown={(e) => {
        if (e.target === e.currentTarget && !busy) onCancel();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        data-testid="explorer-batch-rename-modal"
        onKeyDown={(e) => {
          if (e.key === 'Escape' && !busy) {
            e.preventDefault();
            e.stopPropagation();
            onCancel();
          } else if (
            e.key === 'Enter' &&
            !e.nativeEvent.isComposing &&
            canApply &&
            (e.target as HTMLElement | null)?.tagName === 'INPUT' &&
            ((e.target as HTMLInputElement).type === 'text' ||
              (e.target as HTMLInputElement).type === 'number')
          ) {
            e.preventDefault();
            onApply(plan.entries.filter((entry) => entry.changed && !entry.error));
          }
        }}
        className="ov-popover flex max-h-[85vh] w-full max-w-2xl min-w-0 flex-col gap-3 rounded-xl p-4 text-xs shadow-xl"
      >
        <div className="flex items-center justify-between gap-2">
          <h2 id={titleId} className="text-sm font-semibold text-[var(--ov-fg)]">
            {t('explorer.batch_rename_title', { count: items.length })}
          </h2>
          <span className="ov-num text-[11px] text-[var(--ov-muted)]">
            {t('explorer.batch_rename_changed', { count: plan.changedCount })}
          </span>
        </div>

        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          <label className="flex min-w-0 flex-col gap-1">
            <span className="text-[11px] text-[var(--ov-muted)]">{t('explorer.batch_find')}</span>
            <input
              ref={findInputRef}
              type="text"
              data-testid="batch-rename-find"
              value={rule.find}
              onChange={(e) => setRule((r) => ({ ...r, find: e.target.value }))}
              className="min-w-0 rounded-md border border-[var(--ov-border)] bg-[var(--ov-bg)] px-2 py-1 text-xs text-[var(--ov-fg)] outline-none focus:border-[var(--ov-accent)]"
            />
          </label>
          <label className="flex min-w-0 flex-col gap-1">
            <span className="text-[11px] text-[var(--ov-muted)]">{t('explorer.batch_replace')}</span>
            <input
              type="text"
              data-testid="batch-rename-replace"
              value={rule.replace}
              onChange={(e) => setRule((r) => ({ ...r, replace: e.target.value }))}
              className="min-w-0 rounded-md border border-[var(--ov-border)] bg-[var(--ov-bg)] px-2 py-1 text-xs text-[var(--ov-fg)] outline-none focus:border-[var(--ov-accent)]"
            />
          </label>
          <label className="flex min-w-0 flex-col gap-1">
            <span className="text-[11px] text-[var(--ov-muted)]">{t('explorer.batch_prefix')}</span>
            <input
              type="text"
              data-testid="batch-rename-prefix"
              value={rule.prefix}
              onChange={(e) => setRule((r) => ({ ...r, prefix: e.target.value }))}
              className="min-w-0 rounded-md border border-[var(--ov-border)] bg-[var(--ov-bg)] px-2 py-1 text-xs text-[var(--ov-fg)] outline-none focus:border-[var(--ov-accent)]"
            />
          </label>
          <label className="flex min-w-0 flex-col gap-1">
            <span className="text-[11px] text-[var(--ov-muted)]">{t('explorer.batch_suffix')}</span>
            <input
              type="text"
              data-testid="batch-rename-suffix"
              value={rule.suffix}
              onChange={(e) => setRule((r) => ({ ...r, suffix: e.target.value }))}
              className="min-w-0 rounded-md border border-[var(--ov-border)] bg-[var(--ov-bg)] px-2 py-1 text-xs text-[var(--ov-fg)] outline-none focus:border-[var(--ov-accent)]"
            />
          </label>
        </div>

        <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-[11px]">
          <label className="flex items-center gap-1.5">
            <input
              type="checkbox"
              checked={rule.useRegex}
              onChange={(e) => setRule((r) => ({ ...r, useRegex: e.target.checked }))}
            />
            <span>{t('explorer.batch_regex')}</span>
          </label>
          <label className="flex items-center gap-1.5">
            <input
              type="checkbox"
              checked={rule.caseSensitive}
              onChange={(e) => setRule((r) => ({ ...r, caseSensitive: e.target.checked }))}
            />
            <span>{t('explorer.batch_case_sensitive')}</span>
          </label>
          <label className="flex items-center gap-1.5">
            <input
              type="checkbox"
              checked={rule.includeExtension}
              onChange={(e) => setRule((r) => ({ ...r, includeExtension: e.target.checked }))}
            />
            <span>{t('explorer.batch_include_ext')}</span>
          </label>
          <label className="flex items-center gap-1.5">
            <input
              type="checkbox"
              data-testid="batch-rename-numbering-toggle"
              checked={rule.numbering.enabled}
              onChange={(e) =>
                setRule((r) => ({
                  ...r,
                  numbering: { ...r.numbering, enabled: e.target.checked },
                }))
              }
            />
            <span>{t('explorer.batch_numbering')}</span>
          </label>
          <select
            aria-label={t('explorer.batch_case_mode')}
            value={rule.caseMode}
            onChange={(e) =>
              setRule((r) => ({
                ...r,
                caseMode:
                  e.target.value === 'lower' || e.target.value === 'upper'
                    ? e.target.value
                    : 'none',
              }))
            }
            className="rounded border border-[var(--ov-border)] bg-[var(--ov-bg)] px-1.5 py-0.5 text-[11px] text-[var(--ov-fg)]"
          >
            <option value="none">{t('explorer.batch_case_none')}</option>
            <option value="lower">{t('explorer.batch_case_lower')}</option>
            <option value="upper">{t('explorer.batch_case_upper')}</option>
          </select>
        </div>

        {rule.numbering.enabled && (
          <div className="flex flex-wrap items-center gap-3 rounded-lg border border-[var(--ov-border-subtle)] bg-[var(--ov-chrome)] px-2.5 py-1.5 text-[11px]">
            <label className="flex items-center gap-1">
              <span className="text-[var(--ov-muted)]">{t('explorer.batch_num_start')}</span>
              <input
                type="number"
                data-testid="batch-rename-num-start"
                value={rule.numbering.start}
                onChange={(e) =>
                  setRule((r) => ({
                    ...r,
                    numbering: {
                      ...r.numbering,
                      start: Number.parseInt(e.target.value, 10) || 0,
                    },
                  }))
                }
                className="w-14 rounded border border-[var(--ov-border)] bg-[var(--ov-bg)] px-1.5 py-0.5 text-end"
              />
            </label>
            <label className="flex items-center gap-1">
              <span className="text-[var(--ov-muted)]">{t('explorer.batch_num_step')}</span>
              <input
                type="number"
                data-testid="batch-rename-num-step"
                value={rule.numbering.step}
                onChange={(e) =>
                  setRule((r) => ({
                    ...r,
                    numbering: {
                      ...r.numbering,
                      step: Number.parseInt(e.target.value, 10) || 1,
                    },
                  }))
                }
                className="w-14 rounded border border-[var(--ov-border)] bg-[var(--ov-bg)] px-1.5 py-0.5 text-end"
              />
            </label>
            <label className="flex items-center gap-1">
              <span className="text-[var(--ov-muted)]">{t('explorer.batch_num_pad')}</span>
              <input
                type="number"
                data-testid="batch-rename-num-pad"
                min={0}
                max={8}
                value={rule.numbering.pad}
                onChange={(e) =>
                  setRule((r) => ({
                    ...r,
                    numbering: {
                      ...r.numbering,
                      pad: Number.parseInt(e.target.value, 10) || 0,
                    },
                  }))
                }
                className="w-12 rounded border border-[var(--ov-border)] bg-[var(--ov-bg)] px-1.5 py-0.5 text-end"
              />
            </label>
            <select
              aria-label={t('explorer.batch_num_position')}
              value={rule.numbering.position}
              onChange={(e) =>
                setRule((r) => ({
                  ...r,
                  numbering: {
                    ...r.numbering,
                    position: e.target.value === 'prefix' ? 'prefix' : 'suffix',
                  },
                }))
              }
              className="rounded border border-[var(--ov-border)] bg-[var(--ov-bg)] px-1.5 py-0.5"
            >
              <option value="suffix">{t('explorer.batch_suffix')}</option>
              <option value="prefix">{t('explorer.batch_prefix')}</option>
            </select>
            <input
              type="text"
              data-testid="batch-rename-num-sep"
              aria-label={t('explorer.batch_numbering')}
              maxLength={8}
              value={rule.numbering.separator}
              onChange={(e) =>
                setRule((r) => ({
                  ...r,
                  numbering: {
                    ...r.numbering,
                    separator: e.target.value,
                  },
                }))
              }
              className="w-10 rounded border border-[var(--ov-border)] bg-[var(--ov-bg)] px-1.5 py-0.5 text-center"
            />
          </div>
        )}

        {plan.regexError && (
          <p role="alert" className="text-[11px] text-[var(--ov-danger)]">
            {t('explorer.batch_err_regex')}
          </p>
        )}

        <div className="min-h-0 flex-1 overflow-auto rounded-lg border border-[var(--ov-border-subtle)] bg-[var(--ov-bg)]">
          <table className="w-full table-fixed border-collapse text-[11px]">
            <thead className="sticky top-0 bg-[var(--ov-chrome)] text-[var(--ov-muted)]">
              <tr>
                <th className="w-1/2 border-b border-[var(--ov-border-subtle)] px-2.5 py-1.5 text-start font-medium">
                  {t('explorer.batch_col_old')}
                </th>
                <th className="w-1/2 border-b border-[var(--ov-border-subtle)] px-2.5 py-1.5 text-start font-medium">
                  {t('explorer.batch_col_new')}
                </th>
              </tr>
            </thead>
            <tbody>
              {plan.entries.map((entry) => (
                <tr
                  key={entry.uri}
                  data-testid="batch-rename-preview-row"
                  className={entry.error ? 'bg-[var(--ov-log-error-bg)]' : ''}
                >
                  <td className="border-b border-[var(--ov-border-subtle)] px-2.5 py-1 align-top text-[var(--ov-muted)] wrap-anywhere">
                    {entry.oldName}
                  </td>
                  <td className="border-b border-[var(--ov-border-subtle)] px-2.5 py-1 align-top wrap-anywhere">
                    <span
                      className={
                        entry.error
                          ? 'text-[var(--ov-danger)]'
                          : entry.changed
                            ? 'font-medium text-[var(--ov-fg)]'
                            : 'text-[var(--ov-muted)]'
                      }
                    >
                      {entry.newName}
                    </span>
                    {entry.error && (
                      <span className="ms-1.5 rounded bg-[var(--ov-danger-solid)] px-1 py-0.5 text-[10px] text-[var(--ov-danger-solid-fg)]">
                        {t(`explorer.batch_err_${entry.error}`)}
                      </span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
          <button
            type="button"
            disabled={busy}
            onClick={onCancel}
            className="ov-btn-ghost min-w-0 px-3 py-1.5"
          >
            {t('editor.dirty_cancel')}
          </button>
          <button
            type="button"
            data-testid="batch-rename-apply-btn"
            disabled={!canApply}
            onClick={() => onApply(plan.entries.filter((e) => e.changed && !e.error))}
            className="min-w-0 rounded-md bg-[var(--ov-fg)] px-3 py-1.5 font-medium text-[var(--ov-bg)] disabled:opacity-50"
          >
            {t('explorer.batch_apply')}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
