import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  CUSTOM_SHORTCUT_DEFS,
  detectShortcutConflict,
  formatShortcutFromEvent,
  getEffectiveShortcut,
  type CustomShortcutActionId,
  type ShortcutOverrides,
} from '../utils/customShortcuts';

interface ShortcutBindingsSectionProps {
  overrides: ShortcutOverrides;
  onChangeOverrides: (next: ShortcutOverrides) => void;
}

/**
 * Compact remapping panel for shell-level shortcuts (`KEY-02` / ADR-011).
 * Protects Hard Reserved system keys, rejects AltGraph, surfaces same-scope
 * conflicts, and supports resetting individual actions or all bindings.
 */
export function ShortcutBindingsSection({
  overrides,
  onChangeOverrides,
}: ShortcutBindingsSectionProps) {
  const { t } = useTranslation('common');
  const [recordingId, setRecordingId] = useState<CustomShortcutActionId | null>(null);
  const [conflictMsg, setConflictMsg] = useState<string | null>(null);

  useEffect(() => {
    if (!recordingId) return;
    const onKeyDown = (event: KeyboardEvent) => {
      event.preventDefault();
      event.stopPropagation();
      if (event.key === 'Escape') {
        setRecordingId(null);
        setConflictMsg(null);
        return;
      }
      const combo = formatShortcutFromEvent(event);
      if (!combo) return;

      const conflict = detectShortcutConflict(recordingId, combo, overrides);
      if (conflict?.kind === 'reserved') {
        setConflictMsg(t('key_bindings.conflict_reserved', { combo }));
        return;
      }
      if (conflict?.kind === 'duplicate') {
        const otherDef = CUSTOM_SHORTCUT_DEFS.find((d) => d.id === conflict.actionId);
        setConflictMsg(
          t('key_bindings.conflict_duplicate', {
            combo,
            action: otherDef ? t(otherDef.labelKey) : conflict.actionId,
          }),
        );
        return;
      }

      const def = CUSTOM_SHORTCUT_DEFS.find((d) => d.id === recordingId);
      const next: ShortcutOverrides = { ...overrides };
      if (def && combo.toLowerCase() === def.defaultCombo.toLowerCase()) {
        delete next[recordingId];
      } else {
        next[recordingId] = combo;
      }
      setConflictMsg(null);
      setRecordingId(null);
      onChangeOverrides(next);
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [recordingId, overrides, onChangeOverrides, t]);

  const hasOverrides = Object.keys(overrides).length > 0;

  return (
    <div
      data-testid="shortcut-bindings-section"
      className="flex min-w-0 flex-col gap-2 rounded border border-[var(--ov-border)] bg-[var(--ov-surface)] p-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs font-semibold text-[var(--ov-fg)]">
          {t('key_bindings.title')}
        </span>
        {hasOverrides && (
          <button
            type="button"
            data-testid="shortcut-reset-all-btn"
            onClick={() => {
              setConflictMsg(null);
              setRecordingId(null);
              onChangeOverrides({});
            }}
            className="cursor-pointer rounded px-1.5 py-0.5 text-[11px] text-[var(--ov-muted)] hover:bg-[var(--ov-surface-hover)] hover:text-[var(--ov-fg)]"
          >
            {t('key_bindings.reset_all')}
          </button>
        )}
      </div>

      {conflictMsg && (
        <div
          role="alert"
          data-testid="shortcut-conflict-alert"
          className="min-w-0 wrap-anywhere rounded border border-amber-400/50 bg-amber-50 px-2 py-1 text-[11px] text-amber-950 dark:border-amber-500/40 dark:bg-amber-950/40 dark:text-amber-100"
        >
          {conflictMsg}
        </div>
      )}

      <div className="flex min-w-0 flex-col gap-1">
        {CUSTOM_SHORTCUT_DEFS.map((def) => {
          const effective = getEffectiveShortcut(def.id, overrides);
          const isModified = Boolean(overrides[def.id]);
          const isRecording = recordingId === def.id;
          return (
            <div
              key={def.id}
              data-testid={`shortcut-row-${def.id}`}
              className="flex min-w-0 items-center justify-between gap-2 py-0.5 text-xs"
            >
              <span className="min-w-0 flex-1 truncate text-[var(--ov-fg)]">
                {t(def.labelKey)}
              </span>
              <div className="flex shrink-0 items-center gap-1.5">
                <button
                  type="button"
                  data-testid={`shortcut-record-${def.id}`}
                  aria-pressed={isRecording}
                  onClick={() => {
                    setConflictMsg(null);
                    setRecordingId((cur) => (cur === def.id ? null : def.id));
                  }}
                  className={`cursor-pointer rounded border px-2 py-0.5 font-mono text-[11px] ${
                    isRecording
                      ? 'border-[var(--ov-accent)] bg-[var(--ov-accent-soft)] text-[var(--ov-fg)]'
                      : 'border-[var(--ov-border)] bg-[var(--ov-bg)] text-[var(--ov-fg)] hover:border-[var(--ov-accent)]'
                  }`}
                >
                  {isRecording ? t('key_bindings.recording') : effective}
                </button>
                {isModified && (
                  <button
                    type="button"
                    data-testid={`shortcut-reset-${def.id}`}
                    onClick={() => {
                      const next = { ...overrides };
                      delete next[def.id];
                      setConflictMsg(null);
                      onChangeOverrides(next);
                    }}
                    className="cursor-pointer rounded px-1 py-0.5 text-[11px] text-[var(--ov-muted)] hover:bg-[var(--ov-surface-hover)] hover:text-[var(--ov-fg)]"
                  >
                    {t('key_bindings.reset_one')}
                  </button>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
