import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import type { FsTransferConflict } from '../../generated/core';
import { useModalFocusTrap } from '../../utils/focusTrap';
import { DISMISS_PRIORITY, registerDismissible } from '../../utils/shortcut';
import {
  didExtensionChange,
  FILE_TEMPLATES,
  isLightweightEditableExt,
  stemSelectionRange,
  validateClientEntryName,
  type FileTemplate,
} from './fileOps';

export type ExplorerFileOpDialogState =
  | { kind: 'create_file' }
  | { kind: 'create_dir' }
  | { kind: 'rename'; uri: string; name: string; isDir: boolean }
  | {
      kind: 'delete_confirm';
      reason: 'permanent' | 'trash_unsupported';
      uris: string[];
      names: string[];
      hasLinks: boolean;
    }
  | {
      kind: 'transfer_conflict';
      mode: 'move' | 'copy';
      destDirUri: string;
      conflict: FsTransferConflict;
      remainingCount: number;
    };

export interface ExplorerFileOpDialogsProps {
  dialog: ExplorerFileOpDialogState | null;
  busy: boolean;
  errorText: string | null;
  onClearError: () => void;
  onCancel: () => void;
  onSubmitCreateDir: (name: string) => void;
  onSubmitCreateFile: (name: string, initialText: string, openEdit?: boolean) => void;
  onSubmitRename: (uri: string, newName: string) => void;
  onConfirmPermanentDelete: (uris: string[], names: string[]) => void;
  onResolveTransferConflict?: (policy: 'skip' | 'auto_rename' | 'overwrite', applyToAll: boolean) => void;
}

export function ExplorerFileOpDialogs({
  dialog,
  busy,
  errorText,
  onClearError,
  onCancel,
  onSubmitCreateDir,
  onSubmitCreateFile,
  onSubmitRename,
  onConfirmPermanentDelete,
  onResolveTransferConflict,
}: ExplorerFileOpDialogsProps) {
  const { t } = useTranslation('common');
  const panelRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const cancelBtnRef = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  useModalFocusTrap(Boolean(dialog), panelRef, dialog?.kind === 'delete_confirm' || dialog?.kind === 'transfer_conflict' ? cancelBtnRef : inputRef);

  useEffect(() => {
    if (!dialog) return;
    return registerDismissible(DISMISS_PRIORITY.MODAL, () => {
      if (!busy) onCancel();
      return true;
    });
  }, [busy, dialog, onCancel]);

  const [value, setValue] = useState('');
  const [templateId, setTemplateId] = useState<FileTemplate['id']>('blank');
  const [localError, setLocalError] = useState<string | null>(null);
  const [applyToAll, setApplyToAll] = useState(false);

  // The name is selected before the dialog can take a key. A frame later the first letter
  // may already be typed, and selecting then lets the second one replace it.
  const pendingName = useRef<{ text: string; range: [number, number] } | null>(null);
  useLayoutEffect(() => {
    setLocalError(null);
    pendingName.current = null;
    if (!dialog) return;
    if (dialog.kind === 'create_dir') {
      const text = t('explorer.new_folder_default');
      setValue(text);
      pendingName.current = { text, range: [0, text.length] };
    } else if (dialog.kind === 'create_file') {
      const tpl = FILE_TEMPLATES[0];
      setTemplateId(tpl.id);
      setValue(tpl.defaultName);
      pendingName.current = { text: tpl.defaultName, range: stemSelectionRange(tpl.defaultName, false) };
    } else if (dialog.kind === 'rename') {
      setValue(dialog.name);
      pendingName.current = { text: dialog.name, range: stemSelectionRange(dialog.name, dialog.isDir) };
    } else if (dialog.kind === 'delete_confirm' || dialog.kind === 'transfer_conflict') {
      if (dialog.kind === 'transfer_conflict' && dialog.remainingCount <= 1) {
        setApplyToAll(false);
      }
      requestAnimationFrame(() => {
        cancelBtnRef.current?.focus();
      });
    }
  }, [dialog, t]);

  // Runs again once the input shows the name set above.
  useLayoutEffect(() => {
    const pending = pendingName.current;
    const input = inputRef.current;
    if (!pending || input?.value !== pending.text) return;
    pendingName.current = null;
    input.setSelectionRange(...pending.range);
  });

  if (!dialog) return null;

  const activeError = localError ?? errorText;

  const handleSelectTemplate = (tpl: FileTemplate) => {
    setTemplateId(tpl.id);
    setValue(tpl.defaultName);
    setLocalError(null);
    onClearError();
    requestAnimationFrame(() => {
      inputRef.current?.focus();
      const [start, end] = stemSelectionRange(tpl.defaultName, false);
      inputRef.current?.setSelectionRange(start, end);
    });
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (busy || dialog.kind === 'delete_confirm' || dialog.kind === 'transfer_conflict') return;
    const trimmed = value;
    const validation = validateClientEntryName(trimmed);
    if (validation === 'empty') {
      setLocalError(t('explorer.fs_err_empty_name'));
      return;
    }
    if (validation === 'invalid') {
      setLocalError(t('explorer.fs_err_invalid_name', { name: trimmed }));
      return;
    }
    setLocalError(null);
    if (dialog.kind === 'create_dir') {
      onSubmitCreateDir(trimmed);
    } else if (dialog.kind === 'create_file') {
      const tpl = FILE_TEMPLATES.find((item) => item.id === templateId) ?? FILE_TEMPLATES[0];
      onSubmitCreateFile(trimmed, tpl.initialText);
    } else if (dialog.kind === 'rename') {
      if (trimmed === dialog.name) {
        onCancel();
        return;
      }
      onSubmitRename(dialog.uri, trimmed);
    }
  };

  const showExtHint =
    dialog.kind === 'rename' &&
    !dialog.isDir &&
    value.length > 0 &&
    didExtensionChange(dialog.name, value, dialog.isDir);

  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 p-4"
      onPointerDown={(e) => {
        if (e.target === e.currentTarget && !busy) onCancel();
      }}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        data-testid={`explorer-dialog-${dialog.kind}`}
        onKeyDown={(e) => {
          if (e.key === 'Escape' && !busy) {
            e.preventDefault();
            e.stopPropagation();
            onCancel();
          }
        }}
        className="ov-popover flex w-full max-w-md min-w-0 flex-col gap-3 rounded-xl p-4 text-xs shadow-xl"
      >
        {dialog.kind === 'transfer_conflict' ? (
          <>
            <h2 id={titleId} className="text-sm font-semibold text-[var(--ov-fg)] wrap-anywhere">
              {t('explorer.conflict_title')}
            </h2>
            <p className="text-[var(--ov-muted)] wrap-anywhere">
              {dialog.remainingCount > 1
                ? t('explorer.conflict_desc_multi', {
                    name: dialog.conflict.name,
                    count: dialog.remainingCount,
                  })
                : t('explorer.conflict_desc', { name: dialog.conflict.name })}
            </p>
            {dialog.remainingCount > 1 && (
              <label className="flex cursor-pointer items-center gap-2 text-[11px] text-[var(--ov-fg)]">
                <input
                  type="checkbox"
                  checked={applyToAll}
                  data-testid="explorer-conflict-apply-all"
                  onChange={(e) => setApplyToAll(e.target.checked)}
                />
                <span className="min-w-0 wrap-anywhere">{t('explorer.conflict_apply_all')}</span>
              </label>
            )}
            {activeError && (
              <p role="alert" className="text-[11px] text-[var(--ov-danger)] wrap-anywhere">
                {activeError}
              </p>
            )}
            <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
              <button
                ref={cancelBtnRef}
                type="button"
                disabled={busy}
                data-testid="explorer-dialog-cancel"
                onClick={onCancel}
                className="ov-btn-ghost min-w-0 px-3 py-1.5"
              >
                {t('explorer.dialog_cancel')}
              </button>
              <button
                type="button"
                disabled={busy}
                data-testid="explorer-conflict-skip"
                onClick={() => onResolveTransferConflict?.('skip', applyToAll)}
                className="ov-btn-ghost min-w-0 px-3 py-1.5"
              >
                {t('explorer.conflict_skip')}
              </button>
              <button
                type="button"
                disabled={busy}
                data-testid="explorer-conflict-auto-rename"
                onClick={() => onResolveTransferConflict?.('auto_rename', applyToAll)}
                className="ov-btn-ghost min-w-0 px-3 py-1.5"
              >
                {t('explorer.conflict_auto_rename')}
              </button>
              <button
                type="button"
                disabled={busy}
                data-testid="explorer-conflict-overwrite"
                onClick={() => onResolveTransferConflict?.('overwrite', applyToAll)}
                className="min-w-0 rounded-md bg-[var(--ov-danger-solid)] px-3 py-1.5 font-medium text-[var(--ov-danger-solid-fg)] disabled:opacity-60"
              >
                {t('explorer.conflict_overwrite')}
              </button>
            </div>
          </>
        ) : dialog.kind === 'delete_confirm' ? (
          <>
            <h2 id={titleId} className="text-sm font-semibold text-[var(--ov-fg)] wrap-anywhere">
              {t(
                dialog.reason === 'trash_unsupported'
                  ? 'explorer.delete_trash_unsupported_title'
                  : 'explorer.delete_permanent_title',
              )}
            </h2>
            <p className="text-[var(--ov-muted)] wrap-anywhere">
              {t(
                dialog.reason === 'trash_unsupported'
                  ? 'explorer.delete_trash_unsupported_desc'
                  : 'explorer.delete_permanent_desc',
                { count: dialog.uris.length },
              )}
            </p>
            <ul className="flex max-h-28 flex-col gap-1 overflow-y-auto rounded-lg border border-[var(--ov-border-subtle)] bg-[var(--ov-surface)] px-2.5 py-2">
              {dialog.names.slice(0, 3).map((name) => (
                <li key={name} className="min-w-0 truncate font-medium text-[var(--ov-fg)]">
                  {name}
                </li>
              ))}
              {dialog.names.length > 3 && (
                <li className="text-[11px] text-[var(--ov-muted)]">
                  {t('explorer.delete_more_items', { count: dialog.names.length - 3 })}
                </li>
              )}
            </ul>
            {dialog.hasLinks && (
              <p className="rounded-lg bg-[var(--ov-surface)] px-2.5 py-2 text-[11px] text-[var(--ov-fg)] wrap-anywhere">
                {t('explorer.delete_link_warning')}
              </p>
            )}
            {activeError && (
              <p role="alert" className="text-[11px] text-[var(--ov-danger)] wrap-anywhere">
                {activeError}
              </p>
            )}
            <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
              <button
                ref={cancelBtnRef}
                type="button"
                disabled={busy}
                data-testid="explorer-dialog-cancel"
                onClick={onCancel}
                className="ov-btn-ghost min-w-0 px-3 py-1.5"
              >
                {t('explorer.dialog_cancel')}
              </button>
              <button
                type="button"
                disabled={busy}
                data-testid="explorer-dialog-confirm-delete"
                onClick={() => onConfirmPermanentDelete(dialog.uris, dialog.names)}
                className="min-w-0 rounded-md bg-[var(--ov-danger-solid)] px-3 py-1.5 font-medium text-[var(--ov-danger-solid-fg)] disabled:opacity-60"
              >
                {t('explorer.delete_permanent_confirm')}
              </button>
            </div>
          </>
        ) : (
          <form onSubmit={handleSubmit} className="flex min-w-0 flex-col gap-3">
            <h2 id={titleId} className="text-sm font-semibold text-[var(--ov-fg)] wrap-anywhere">
              {t(
                dialog.kind === 'create_dir'
                  ? 'explorer.new_folder'
                  : dialog.kind === 'create_file'
                    ? 'explorer.new_file'
                    : 'explorer.rename',
              )}
            </h2>
            {dialog.kind === 'create_file' && (
              <div className="flex min-w-0 flex-wrap gap-1.5" role="group" aria-label={t('explorer.template_group')}>
                {FILE_TEMPLATES.map((tpl) => (
                  <button
                    key={tpl.id}
                    type="button"
                    aria-pressed={templateId === tpl.id}
                    data-testid={`explorer-template-${tpl.id}`}
                    onClick={() => handleSelectTemplate(tpl)}
                    className={`ov-btn-ghost px-2.5 py-1 text-[11px] ${
                      templateId === tpl.id ? 'ov-btn-ghost-active' : ''
                    }`}
                  >
                    {t(tpl.labelKey)}
                  </button>
                ))}
              </div>
            )}
            <label className="flex min-w-0 flex-col gap-1">
              <span className="text-[11px] text-[var(--ov-muted)]">{t('explorer.name')}</span>
              <input
                ref={inputRef}
                type="text"
                value={value}
                disabled={busy}
                data-testid="explorer-dialog-input"
                onChange={(e) => {
                  setValue(e.target.value);
                  if (localError) setLocalError(null);
                  if (errorText) onClearError();
                }}
                className="h-8 w-full min-w-0 rounded-md border border-[var(--ov-border)] bg-[var(--ov-surface)] px-2.5 text-xs text-[var(--ov-fg)] outline-none focus:border-[var(--ov-accent)]"
              />
            </label>
            {showExtHint && (
              <p role="status" data-testid="explorer-rename-ext-hint" className="text-[11px] text-[var(--ov-muted)] wrap-anywhere">
                {t('explorer.rename_ext_hint')}
              </p>
            )}
            {activeError && (
              <p role="alert" data-testid="explorer-dialog-error" className="text-[11px] text-[var(--ov-danger)] wrap-anywhere">
                {activeError}
              </p>
            )}
            <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
              <button
                type="button"
                disabled={busy}
                data-testid="explorer-dialog-cancel"
                onClick={onCancel}
                className="ov-btn-ghost min-w-0 px-3 py-1.5"
              >
                {t('explorer.dialog_cancel')}
              </button>
              {dialog.kind === 'create_file' && isLightweightEditableExt(value) && (
                <button
                  type="button"
                  disabled={busy}
                  data-testid="explorer-dialog-create-edit"
                  onClick={() => {
                    if (busy) return;
                    const validation = validateClientEntryName(value);
                    if (validation === 'empty') {
                      setLocalError(t('explorer.fs_err_empty_name'));
                      return;
                    }
                    if (validation === 'invalid') {
                      setLocalError(t('explorer.fs_err_invalid_name', { name: value }));
                      return;
                    }
                    setLocalError(null);
                    const tpl = FILE_TEMPLATES.find((item) => item.id === templateId) ?? FILE_TEMPLATES[0];
                    onSubmitCreateFile(value, tpl.initialText, true);
                  }}
                  className="ov-btn-ghost min-w-0 border border-[var(--ov-border)] px-3 py-1.5"
                >
                  {t('explorer.create_and_edit')}
                </button>
              )}
              <button
                type="submit"
                disabled={busy}
                data-testid="explorer-dialog-submit"
                className="min-w-0 rounded-md bg-[var(--ov-fg)] px-3 py-1.5 font-medium text-[var(--ov-bg)] disabled:opacity-60"
              >
                {t(
                  dialog.kind === 'rename'
                    ? 'explorer.rename_confirm'
                    : 'explorer.create_confirm',
                )}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>,
    document.body,
  );
}
