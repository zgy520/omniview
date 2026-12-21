import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { engineClient } from '../../services/engineClient';
import type { TextLineSlice } from '../../types/engine';
import {
  buildFieldFilterToken,
  parseStructuredLogLine,
  type ParsedLogField,
} from './utils/logStructured';

interface LogInspectorDrawerProps {
  docId: number;
  line: TextLineSlice;
  onClose: () => void;
  onIncludeField: (token: string, structured: boolean) => void;
  onExcludeField: (token: string, structured: boolean) => void;
  onHighlightField: (token: string, structured: boolean) => void;
}

export function LogInspectorDrawer({
  docId,
  line,
  onClose,
  onIncludeField,
  onExcludeField,
  onHighlightField,
}: LogInspectorDrawerProps) {
  const { t } = useTranslation('common');
  const [fullText, setFullText] = useState<string | null>(null);
  const [loadingFull, setLoadingFull] = useState<boolean>(false);

  useEffect(() => {
    if (!line.truncated) {
      setFullText(null);
      setLoadingFull(false);
      return;
    }
    let cancelled = false;
    setFullText(null);
    setLoadingFull(true);
    void engineClient
      .textReadFullLine(docId, line.line_number)
      .then((res) => {
        if (!cancelled && res && res.text.length > 0) {
          setFullText(res.text);
        }
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) {
          setLoadingFull(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [docId, line.line_number, line.truncated]);

  const effectiveText = fullText ?? line.text;
  const parsed = useMemo(() => parseStructuredLogLine(effectiveText), [effectiveText]);

  const formatLabel =
    parsed.format === 'json'
      ? t('text_viewer.inspector_format_json')
      : parsed.format === 'logfmt'
        ? t('text_viewer.inspector_format_logfmt')
        : t('text_viewer.inspector_format_plain');

  function handleAction(
    field: ParsedLogField,
    action: (token: string, structured: boolean) => void,
  ) {
    action(buildFieldFilterToken(parsed.format, field), parsed.format !== 'plain');
  }

  return (
    <aside
      data-testid="log-inspector-drawer"
      aria-label={t('text_viewer.inspector_title')}
      className="flex w-80 shrink-0 flex-col border-s border-[var(--ov-border)] bg-[var(--ov-chrome)] text-xs"
    >
      <div className="flex items-center justify-between gap-2 border-b border-[var(--ov-border)] px-3 py-2">
        <div className="flex min-w-0 items-center gap-2">
          <span className="truncate font-semibold text-[var(--ov-fg)]">
            {t('text_viewer.inspector_title')}
          </span>
          <span className="ov-num rounded bg-[var(--ov-surface)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--ov-muted)]">
            #{line.line_number + 1}
          </span>
          <span
            data-testid="inspector-format-badge"
            className="rounded border border-[var(--ov-border)] bg-[var(--ov-surface)] px-1.5 py-0.5 font-mono text-[10px] font-medium text-[var(--ov-fg)]"
          >
            {formatLabel}
          </span>
        </div>
        <div className="flex items-center gap-1">
          <button
            type="button"
            title={t('text_viewer.inspector_copy_raw')}
            aria-label={t('text_viewer.inspector_copy_raw')}
            onClick={() => {
              void navigator.clipboard?.writeText(effectiveText);
            }}
            className="ov-btn-ghost text-[11px]"
          >
            {t('text_viewer.inspector_copy_raw')}
          </button>
          <button
            type="button"
            data-testid="inspector-close-btn"
            aria-label={t('text_viewer.inspector_close')}
            title={t('text_viewer.inspector_close')}
            onClick={onClose}
            className="ov-btn-ghost px-1.5 text-sm leading-none"
          >
            ×
          </button>
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto p-2">
        {loadingFull && (
          <div
            data-testid="inspector-loading-full"
            className="mb-2 rounded bg-[var(--ov-surface)] px-2 py-1 text-[11px] text-[var(--ov-muted)]"
          >
            {t('text_viewer.inspector_loading_full')}
          </div>
        )}
        <div className="flex flex-col gap-1.5">
          {parsed.fields.map((field) => (
            <div
              key={`${field.path}:${field.value}`}
              className="rounded border border-[var(--ov-border-subtle)] bg-[var(--ov-bg)] p-2"
            >
              <div className="flex items-center justify-between gap-1">
                <span className="truncate font-mono text-[11px] font-semibold text-[var(--ov-muted)]">
                  {field.path}
                </span>
                <div className="flex shrink-0 items-center gap-1">
                  <button
                    type="button"
                    data-testid={`inspector-include-${field.path}`}
                    title={t('text_viewer.inspector_include_field')}
                    aria-label={t('text_viewer.inspector_include_field')}
                    onClick={() => handleAction(field, onIncludeField)}
                    className="rounded border border-[var(--ov-border)] px-1 py-0.5 font-mono text-[10px] text-[var(--ov-fg)] hover:bg-[var(--ov-accent-soft)]"
                  >
                    +
                  </button>
                  <button
                    type="button"
                    data-testid={`inspector-exclude-${field.path}`}
                    title={t('text_viewer.inspector_exclude_field')}
                    aria-label={t('text_viewer.inspector_exclude_field')}
                    onClick={() => handleAction(field, onExcludeField)}
                    className="rounded border border-[var(--ov-border)] px-1 py-0.5 font-mono text-[10px] text-[var(--ov-fg)] hover:bg-[var(--ov-accent-soft)]"
                  >
                    −
                  </button>
                  <button
                    type="button"
                    data-testid={`inspector-highlight-${field.path}`}
                    title={t('text_viewer.inspector_highlight_field')}
                    aria-label={t('text_viewer.inspector_highlight_field')}
                    onClick={() => handleAction(field, onHighlightField)}
                    className="rounded border border-[var(--ov-border)] px-1 py-0.5 font-mono text-[10px] text-[var(--ov-fg)] hover:bg-[var(--ov-accent-soft)]"
                  >
                    ◈
                  </button>
                </div>
              </div>
              <div className="mt-1 break-all font-mono text-[11px] text-[var(--ov-fg)]">
                {field.value}
              </div>
            </div>
          ))}
        </div>
      </div>
    </aside>
  );
}
