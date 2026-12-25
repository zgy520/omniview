import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { detectUiLogLevel, splitTimestampPrefix } from './utils/logHighlight';
import { engineClient, nextEngineRequestId } from '../../services/engineClient';
import type { TextFilterSummary, TextLineSlice } from '../../types/engine';
import {
  buildFieldFilterToken,
  isTraceField,
  type TraceSelection,
  parseStructuredLogLine,
  type ParsedLogField,
} from './utils/logStructured';

import { IconClose } from '../Icons';

interface LogInspectorDrawerProps {
  docId: number;
  line: TextLineSlice;
  sourceTitle?: string;
  sourceUri?: string;
  onClose: () => void;
  onTrace?: (selection: TraceSelection) => void;
  onIncludeField: (token: string, structured: boolean) => void;
  onExcludeField: (token: string, structured: boolean) => void;
  onHighlightField: (token: string, structured: boolean) => void;
}

export function LogInspectorDrawer({
  docId,
  line,
  sourceTitle,
  sourceUri,
  onClose,
  onTrace,
  onIncludeField,
  onExcludeField,
  onHighlightField,
}: LogInspectorDrawerProps) {
  const { t } = useTranslation('common');
  const [fullLine, setFullLine] = useState<{ docId: number; base: TextLineSlice; result: TextLineSlice } | null>(null);
  const [loadingFull, setLoadingFull] = useState<boolean>(false);
  const [fieldQuery, setFieldQuery] = useState('');
  const [copyStatus, setCopyStatus] = useState<string | null>(null);
  const copySequence = useRef(0);
  useEffect(() => {
    setCopyStatus(null);
    return () => { copySequence.current++; };
  }, [docId, line.line_number, line.byte_offset, line.text]);

  useEffect(() => {
    if (!line.truncated) {
      setFullLine(null);
      setLoadingFull(false);
      return;
    }
    let cancelled = false;
    const requestId = nextEngineRequestId();
    setFullLine(null);
    setLoadingFull(true);
    void engineClient
      .textReadFullLine(docId, line.line_number, undefined, { requestId })
      .then((res) => {
        if (!cancelled && res && res.line_number === line.line_number) {
          setFullLine({ docId, base: line, result: res });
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
      void engineClient.requestCancel(requestId).catch(() => {});
    };
  }, [docId, line.line_number, line.truncated, line.byte_offset, line.total_line_bytes, line.text]);

  const loaded = line.truncated && fullLine?.docId === docId &&
    fullLine.base.line_number === line.line_number && fullLine.base.byte_offset === line.byte_offset &&
    fullLine.base.text === line.text && fullLine.base.total_line_bytes === line.total_line_bytes
    ? fullLine.result : null;
  const effectiveText = loaded?.text ?? line.text;
  const incomplete = line.truncated
    ? !loaded || loaded.truncated || loaded.clipped_start || loaded.line_bytes_exact === false
    : Boolean(line.clipped_start || line.line_bytes_exact === false);
  const actionable = !loadingFull && !incomplete;
  const parsed = useMemo(() => parseStructuredLogLine(effectiveText), [effectiveText]);
  const matchingFields = useMemo(() => {
    const query = fieldQuery.trim().toLowerCase();
    return query ? parsed.fields.filter((field) =>
      field.path.toLowerCase().includes(query) || field.value.toLowerCase().includes(query))
      : parsed.fields;
  }, [parsed, fieldQuery]);
  async function copyEvidence(value: string) {
    if (!actionable) return;
    const seq = ++copySequence.current;
    try {
      if (!navigator.clipboard) throw new Error();
      await navigator.clipboard.writeText(value);
      if (seq === copySequence.current) setCopyStatus(t('text_viewer.inspector_copied'));
    } catch {
      if (seq === copySequence.current) setCopyStatus(t('text_viewer.inspector_copy_failed'));
    }
  }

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
    if (actionable) action(buildFieldFilterToken(parsed.format, field), parsed.format !== 'plain');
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
            disabled={!actionable}
            onClick={() => void copyEvidence(effectiveText)}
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
            <IconClose size={12} />
          </button>
        </div>
      </div>

      <div className="flex shrink-0 flex-col gap-1 border-b border-[var(--ov-border-subtle)] px-2 py-2">
        <button
          type="button"
          data-testid="inspector-copy-evidence"
          disabled={!actionable}
          className="ov-btn-ghost self-start text-start text-[11px] disabled:opacity-50"
          onClick={() => void copyEvidence(`${sourceUri || sourceTitle ? (sourceUri ?? sourceTitle) + '\n' : ''}L${line.line_number + 1} | ${effectiveText}`)}
        >
          {t('text_viewer.inspector_copy_line_number')}
        </button>
        <input
          value={fieldQuery}
          onChange={(e) => setFieldQuery(e.currentTarget.value)}
          placeholder={t('text_viewer.inspector_find_field')}
          aria-label={t('text_viewer.inspector_find_field')}
          className="ov-input w-full min-w-0 text-xs"
          data-testid="inspector-field-search"
        />
        {copyStatus && <div role="status" className="break-all text-[11px] text-[var(--ov-muted)]">{copyStatus}</div>}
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
        {!loadingFull && incomplete && (
          <div role="status" data-testid="inspector-incomplete" className="mb-2 text-[var(--ov-log-warn)]">
            {t('text_viewer.inspector_incomplete')}
          </div>
        )}
        {parsed.unparsed && (
          <div className="mb-2 whitespace-pre-wrap break-all">
            <span className="font-semibold text-[var(--ov-muted)]">{t('text_viewer.inspector_unparsed')}</span>
            <div>{parsed.unparsed}</div>
          </div>
        )}
        <div className="flex flex-col gap-1.5">
          {matchingFields.length === 0 && <div role="status" className="text-[var(--ov-muted)]">{t('text_viewer.inspector_no_fields')}</div>}
          {matchingFields.map((field) => (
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
                    disabled={!actionable}
                    data-testid={`inspector-copy-field-${field.path}`}
                    title={t('text_viewer.inspector_copy_field')}
                    aria-label={t('text_viewer.inspector_copy_field')}
                    onClick={() => void copyEvidence(field.value)}
                    className="ov-btn-ghost px-1 font-mono text-[10px] disabled:opacity-40"
                  >
                    {t('text_viewer.inspector_copy_field')}
                  </button>
                  <button
                    type="button"
                    disabled={!actionable}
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
                    disabled={!actionable}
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
                    disabled={!actionable}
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
              {onTrace && isTraceField(field) && (
                <button type="button" className="ov-btn-ghost mt-1 max-w-full truncate"
                  data-testid={`trace-${field.path}`}
                  disabled={!actionable}
                  onClick={() => onTrace({ key: field.key, value: field.value, sourceLine: line.line_number })}>
                  {t('text_viewer.trace_action')}
                </button>
              )}
            </div>
          ))}
        </div>
      </div>
    </aside>
  );
}

export function LogTraceBar({
  docId, selection, summary, error, row, inSource, onResume, onReturn,
}: {
  docId: number;
  selection: TraceSelection;
  summary: TextFilterSummary | null;
  error: string | null;
  row?: TextLineSlice;
  inSource: boolean;
  onResume: () => void;
  onReturn: () => void;
}) {
  const { t } = useTranslation('common');
  const [status, setStatus] = useState('');
  const [copying, setCopying] = useState(false);
  const current = useRef(false);
  useEffect(() => {
    current.current = true;
    return () => { current.current = false; };
  }, []);
  // LOG-12: identity of the result set a copy was started for. If the
  // trace/document/matched set changes while the excerpt builds, the
  // stale content must not reach the clipboard.
  const copyIdentityRef = useRef('');
  copyIdentityRef.current =
    `${docId}|${selection.key}|${selection.value}|${summary?.matched_lines ?? -1}|${summary?.scanning ? 1 : 0}`;
  const complete = summary?.active && !summary.scanning && !summary.truncated && !summary.partial && !error;
  const preview = useMemo(() => {
    if (!row) return '';
    const fields = parseStructuredLogLine(row.text).fields;
    const field = (key: RegExp) => fields.find((f) => key.test(f.key))?.value;
    const stamp = field(/^(timestamp|time|ts|@timestamp)$/i) || splitTimestampPrefix(row.text).timestamp;
    const level = field(/^(level|severity|log_?level|lvl)$/i) || detectUiLogLevel(row.text);
    const msg = field(/^(message|msg|event|body)$/i) || row.text;
    return [stamp, level.toUpperCase(), msg].filter(Boolean).join(' · ');
  }, [row]);

  async function copyTrace() {
    if (!complete || !summary || copying) return;
    const identity = copyIdentityRef.current;
    setCopying(true);
    setStatus('');
    try {
      const excerpt = await engineClient.textBuildExcerpt(docId, 'filtered', [], false, 50_000,
        { format: 'plain', include_line_numbers: false });
      if (!current.current || identity !== copyIdentityRef.current) return;
      if (excerpt.truncated || excerpt.partial_lines || excerpt.line_count !== summary.matched_lines) {
        setStatus(t('text_viewer.trace_copy_limit'));
        return;
      }
      await navigator.clipboard.writeText(excerpt.content);
      setStatus(t('text_viewer.export_copied_status', { lines: excerpt.line_count, redacted: 0 }));
    } catch {
      if (current.current && identity === copyIdentityRef.current) {
        setStatus(t('text_viewer.trace_copy_failed'));
      }
    } finally {
      if (current.current) setCopying(false);
    }
  }

  return (
    <div className="flex min-w-0 flex-col gap-1 border-b border-[var(--ov-border)] px-3 py-1 text-xs"
      data-testid="log-trace-bar">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <strong className="min-w-0 truncate font-mono">{selection.key}={selection.value}</strong>
        <span>{t('text_viewer.trace_count', { count: summary?.matched_lines ?? 0 })}</span>
        {complete && summary.trace_elapsed_ms != null && (
          <span>{t('text_viewer.trace_elapsed', { ms: summary.trace_elapsed_ms })}</span>
        )}
        <span role="status" className="min-w-0 wrap-anywhere">
          {error || (!summary || summary.scanning ? t('text_viewer.search_results_scanning')
            : summary.truncated ? t('text_viewer.filter_truncated')
            : summary.partial ? t('text_viewer.filter_long_line_partial') : status)}
        </span>
        {inSource ? (
          <button type="button" className="ov-btn-ghost" onClick={onResume}>{t('text_viewer.trace_action')}</button>
        ) : (
          <button type="button" className="ov-btn-ghost" data-testid="trace-copy"
            disabled={!complete || !summary?.matched_lines || copying} onClick={() => void copyTrace()}>
            {t('text_viewer.trace_copy')}
          </button>
        )}
        <button type="button" className="ov-btn-ghost" data-testid="trace-return" onClick={onReturn}>
          {t('text_viewer.jump_to_line', { line: selection.sourceLine + 1 })}
        </button>
      </div>
      {!inSource && preview && <div className="min-w-0 truncate font-mono">{preview}</div>}
    </div>
  );
}
