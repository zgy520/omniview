import { contributeContextMenuItems } from '../../utils/contextMenuContributions';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useTransientHint } from '../../hooks/useTransientHint';
import { useStructuredSurface } from './structuredBookmarks';
import { useExcerptItem } from './textExcerpt';
import {
  parseConfigDocument,
  type ConfigEntry,
  type ConfigFormat,
  type ConfigLintDiagnostic,
} from './utils/configParser';

type ConfigFilterKind = 'all' | 'secrets' | 'issues';

interface ConfigStructuredViewProps {
  format: ConfigFormat;
  rawText: string | null;
  loading: boolean;
  tooLarge: boolean;
  fontSize: number;
  onSwitchToSource: () => void;
  onJumpToSourceLine: (lineNumber: number) => void;
}

function renderLintMessage(
  diag: ConfigLintDiagnostic,
  t: (key: string, opts?: Record<string, unknown>) => string,
): string {
  const refLine = diag.relatedLineNumber != null ? diag.relatedLineNumber + 1 : 0;
  switch (diag.code) {
    case 'duplicate_key':
      return t('text_viewer.cfg_lint_duplicate_key', { line: refLine });
    case 'duplicate_section':
      return t('text_viewer.cfg_lint_duplicate_section', { line: refLine });
    case 'yaml_tab_indent':
      return t('text_viewer.cfg_lint_yaml_tab');
    case 'unclosed_quote':
      return t('text_viewer.cfg_lint_unclosed_quote');
  }
}

function valueColorStyle(kind: ConfigEntry['valueKind']): { color?: string } | undefined {
  switch (kind) {
    case 'string':
      return { color: 'var(--ov-syn-string)' };
    case 'number':
    case 'boolean':
    case 'null':
      return { color: 'var(--ov-syn-number)' };
    case 'list':
    case 'object':
      return { color: 'var(--ov-syn-type)' };
    default:
      return undefined;
  }
}

export function ConfigStructuredView({
  format,
  rawText,
  loading,
  tooLarge,
  fontSize,
  onSwitchToSource,
  onJumpToSourceLine,
}: ConfigStructuredViewProps) {
  const { t } = useTranslation('common');
  const excerptItem = useExcerptItem();
  const [filterKind, setFilterKind] = useState<ConfigFilterKind>('all');
  const [query, setQuery] = useState('');
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  const [revealAllSecrets, setRevealAllSecrets] = useState(false);
  const [revealedIds, setRevealedIds] = useState<Set<string>>(() => new Set());
  const [copiedId, showCopied] = useTransientHint<string>(1200);

  const model = useMemo(() => {
    if (rawText === null) return null;
    return parseConfigDocument(rawText, format);
  }, [rawText, format]);

  const filteredSections = useMemo(() => {
    if (!model) return [];
    const needle = query.trim().toLowerCase();
    return model.sections
      .map((sec) => {
        const titleHit = Boolean(needle && sec.title?.toLowerCase().includes(needle));
        const matched = sec.entries.filter((e) => {
          if (filterKind === 'secrets' && !e.isSecret) return false;
          if (filterKind === 'issues' && e.diagnostics.length === 0) return false;
          if (!needle || titleHit) return true;
          return (
            e.key.toLowerCase().includes(needle) ||
            e.fullPath.toLowerCase().includes(needle) ||
            (!e.isSecret && e.value.toLowerCase().includes(needle))
          );
        });
        return { ...sec, entries: matched };
      })
      .filter((sec) => sec.entries.length > 0 || (filterKind === 'issues' && sec.diagnostics.length > 0));
  }, [model, filterKind, query]);

  const bookmarkRoot = useStructuredSurface(!loading && !tooLarge && !!model, ({line}) => {
    const section = filteredSections.find(s => s.entries.some(e => e.lineNumber === line));
    if (!section) return false;
    if (collapsed.has(section.id)) setCollapsed(prev => { const next = new Set(prev); next.delete(section.id); return next; });
    return true;
  }, {scope: JSON.stringify([filterKind,query])});

  const copyText = (id: string, text: string) => {
    void navigator.clipboard?.writeText(text);
    showCopied(id);
  };

  if (tooLarge) {
    return (
      <div
        data-testid="config-too-large"
        className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center text-sm text-[var(--ov-muted)]"
      >
        <p>{t('text_viewer.cfg_too_large')}</p>
        <button
          type="button"
          onClick={onSwitchToSource}
          className="ov-btn-ghost border border-[var(--ov-border)] px-3 py-1 text-xs text-[var(--ov-fg)]"
        >
          {t('text_viewer.mode_source')}
        </button>
      </div>
    );
  }

  if (loading || !model) {
    return (
      <div className="flex flex-1 items-center justify-center p-8 text-xs text-[var(--ov-muted)]">
        {t('text_viewer.cfg_loading')}
      </div>
    );
  }

  const allCollapsed =
    filteredSections.length > 0 && filteredSections.every((s) => collapsed.has(s.id));

  return (
    <div data-testid="config-structured-view" className="flex min-h-0 flex-1 flex-col overflow-hidden">
      {/* Top Toolbar */}
      <div className="flex flex-wrap items-center gap-2 border-b border-[var(--ov-border)] bg-[var(--ov-chrome)] px-3 py-2 text-xs">
        <div className="flex flex-wrap items-center gap-1">
          <button
            type="button"
            data-testid="cfg-filter-all"
            onClick={() => setFilterKind('all')}
            className={`ov-btn-ghost text-[11px] ${filterKind === 'all' ? 'ov-btn-ghost-active' : ''}`}
          >
            {t('text_viewer.cfg_filter_all', { count: model.stats.entryCount })}
          </button>
          {model.stats.secretCount > 0 && (
            <button
              type="button"
              data-testid="cfg-filter-secrets"
              onClick={() => setFilterKind('secrets')}
              className={`ov-btn-ghost text-[11px] ${filterKind === 'secrets' ? 'ov-btn-ghost-active' : ''}`}
            >
              {t('text_viewer.cfg_filter_secrets', { count: model.stats.secretCount })}
            </button>
          )}
          {model.stats.issueCount > 0 && (
            <button
              type="button"
              data-testid="cfg-filter-issues"
              onClick={() => setFilterKind('issues')}
              className={`ov-btn-ghost text-[11px] text-amber-700 dark:text-amber-300 ${
                filterKind === 'issues' ? 'ov-btn-ghost-active' : ''
              }`}
            >
              {t('text_viewer.cfg_filter_issues', { count: model.stats.issueCount })}
            </button>
          )}
        </div>

        <div className="ms-auto flex flex-wrap items-center gap-2">
          {model.stats.secretCount > 0 && (
            <button
              type="button"
              data-testid="cfg-toggle-all-secrets"
              onClick={() => setRevealAllSecrets((v) => !v)}
              className={`ov-btn-ghost border border-[var(--ov-border)] text-[11px] ${
                revealAllSecrets ? 'ov-btn-ghost-active' : ''
              }`}
            >
              {revealAllSecrets
                ? t('text_viewer.cfg_mask_secrets')
                : t('text_viewer.cfg_reveal_secrets')}
            </button>
          )}
          <input
            type="text"
            data-testid="cfg-filter-input"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t('text_viewer.cfg_filter_placeholder')}
            className="ov-input h-6 w-48 text-[11px]"
          />
          {filteredSections.length > 0 && (
            <button
              type="button"
              onClick={() =>
                setCollapsed(
                  allCollapsed ? new Set() : new Set(filteredSections.map((s) => s.id)),
                )
              }
              className="ov-btn-ghost text-[11px]"
            >
              {allCollapsed
                ? t('text_viewer.ignore_expand_all')
                : t('text_viewer.ignore_collapse_all')}
            </button>
          )}
        </div>
      </div>

      {/* Grouped Sections */}
      <div ref={bookmarkRoot} className="min-h-0 flex-1 overflow-y-auto p-4">
        <div className="mx-auto flex max-w-4xl flex-col gap-3">
          {filteredSections.length === 0 ? (
            <div className="rounded-lg border border-[var(--ov-border)] bg-[var(--ov-surface)] p-6 text-center text-xs text-[var(--ov-muted)]">
              {t('text_viewer.cfg_empty')}
            </div>
          ) : (
            filteredSections.map((sec) => {
              const isCollapsed = collapsed.has(sec.id);
              return (
                <section
                  key={sec.id}
                  data-testid={`cfg-section-${sec.id}`}
                  className="overflow-hidden rounded-lg border border-[var(--ov-border)] bg-[var(--ov-bg)] shadow-xs"
                >
                  <div className="flex items-center gap-2 border-b border-[var(--ov-border-subtle)] bg-[var(--ov-chrome)] px-3 py-2 text-xs">
                    <button
                      type="button"
                      onClick={() =>
                        setCollapsed((prev) => {
                          const next = new Set(prev);
                          if (next.has(sec.id)) next.delete(sec.id);
                          else next.add(sec.id);
                          return next;
                        })
                      }
                      className="flex min-w-0 flex-1 items-center gap-2 text-start"
                    >
                      <span className="font-mono text-[10px] text-[var(--ov-muted)]">
                        {isCollapsed ? '▸' : '▾'}
                      </span>
                      <span className="truncate font-mono font-semibold text-[var(--ov-fg)]">
                        {sec.title ?? t('text_viewer.cfg_root_section')}
                      </span>
                      <span className="ov-num rounded bg-[var(--ov-surface)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--ov-muted)]">
                        {sec.entries.length}
                      </span>
                    </button>
                    <button
                      type="button"
                      onClick={() => onJumpToSourceLine(sec.lineNumber)}
                      className="ov-num font-mono text-[10px] text-[var(--ov-muted)] hover:text-[var(--ov-fg)]"
                    >
                      L{sec.lineNumber + 1}
                    </button>
                  </div>

                  {sec.diagnostics.length > 0 && !isCollapsed && (
                    <div className="border-b border-amber-500/30 bg-amber-500/10 px-3 py-1.5 text-[11px] text-amber-800 wrap-anywhere dark:text-amber-300">
                      {sec.diagnostics.map((d, idx) => (
                        <div key={idx}>{renderLintMessage(d, t)}</div>
                      ))}
                    </div>
                  )}

                  {!isCollapsed && (
                    <div>
                      {sec.entries.map((entry) => {
                        const isMasked =
                          entry.isSecret && !revealAllSecrets && !revealedIds.has(entry.id);
                        return (
                          <div
                            key={entry.id}
                            data-testid={`cfg-entry-${entry.lineNumber}`}
                            onContextMenu={() => contributeContextMenuItems([
                              { id: 'config-path', label: t('text_viewer.cfg_copy_path'), run: () => copyText(`p-${entry.id}`, entry.fullPath) },
                              ...(!isMasked && entry.value ? [{ id: 'config-value', label: t('text_viewer.json_copy_value'),
                                run: () => copyText(`v-${entry.id}`, entry.value) }] : []),
                              // A hidden secret stays hidden: only its name goes to the canvas.
                              ...excerptItem(!isMasked && entry.value ? `${entry.fullPath} = ${entry.value}` : entry.fullPath,
                                { line: entry.lineNumber }),
                              { id: 'config-source', label: t('text_viewer.mode_source'), run: () => onJumpToSourceLine(entry.lineNumber) },
                            ])}
                            data-bm-line={entry.lineNumber}
                            className="group flex flex-col gap-1 border-b border-[var(--ov-border-subtle)] px-3 py-1.5 last:border-b-0 hover:bg-[var(--ov-surface)]"
                            style={{ fontSize: `${Math.max(12, Math.min(17, fontSize))}px` }}
                          >
                            <div className="flex flex-wrap items-center gap-2">
                              <button
                                type="button"
                                data-testid={`cfg-jump-${entry.lineNumber}`}
                                onClick={() => onJumpToSourceLine(entry.lineNumber)}
                                className="ov-num w-9 shrink-0 rounded px-1 py-0.5 text-end font-mono text-[11px] text-[var(--ov-muted)] hover:bg-[var(--ov-accent-soft)] hover:text-[var(--ov-fg)]"
                              >
                                L{entry.lineNumber + 1}
                              </button>

                              <span
                                className="min-w-0 break-all font-mono font-medium text-[var(--ov-syn-type)]"
                                style={{ paddingInlineStart: `${entry.depth * 14}px` }}
                                title={entry.fullPath}
                              >
                                {entry.key}
                              </span>

                              {entry.value && (
                                <>
                                  <span className="font-mono text-[var(--ov-muted)]">=</span>
                                  <span
                                    data-testid={`cfg-val-${entry.lineNumber}`}
                                    className="min-w-0 flex-1 break-all font-mono"
                                    style={
                                      isMasked
                                        ? { color: 'var(--ov-muted)' }
                                        : valueColorStyle(entry.valueKind)
                                    }
                                  >
                                    {isMasked ? '••••••••' : entry.value}
                                  </span>
                                </>
                              )}

                              <div className="ms-auto flex items-center gap-1 opacity-75 transition-opacity group-hover:opacity-100">
                                {entry.isSecret && (
                                  <button
                                    type="button"
                                    data-testid={`cfg-secret-toggle-${entry.lineNumber}`}
                                    onClick={() =>
                                      setRevealedIds((prev) => {
                                        const next = new Set(prev);
                                        if (next.has(entry.id)) next.delete(entry.id);
                                        else next.add(entry.id);
                                        return next;
                                      })
                                    }
                                    className="ov-btn-ghost h-5 px-1.5 text-[10px]"
                                  >
                                    {isMasked
                                      ? t('text_viewer.cfg_show_one')
                                      : t('text_viewer.cfg_hide_one')}
                                  </button>
                                )}
                                <button
                                  type="button"
                                  data-testid={`cfg-copy-path-${entry.lineNumber}`}
                                  onClick={() => copyText(`p-${entry.id}`, entry.fullPath)}
                                  className="ov-btn-ghost h-5 px-1.5 text-[10px]"
                                >
                                  {copiedId === `p-${entry.id}`
                                    ? t('text_viewer.json_copied')
                                    : t('text_viewer.cfg_copy_path')}
                                </button>
                                {entry.value && (
                                  <button
                                    type="button"
                                    data-testid={`cfg-copy-val-${entry.lineNumber}`}
                                    onClick={() => copyText(`v-${entry.id}`, entry.value)}
                                    className="ov-btn-ghost h-5 px-1.5 text-[10px]"
                                  >
                                    {copiedId === `v-${entry.id}`
                                      ? t('text_viewer.json_copied')
                                      : t('text_viewer.md_copy_code')}
                                  </button>
                                )}
                              </div>
                            </div>

                            {entry.diagnostics.length > 0 && (
                              <div className="ps-11 flex flex-col gap-0.5">
                                {entry.diagnostics.map((d, idx) => (
                                  <div
                                    key={idx}
                                    data-testid={`cfg-lint-${d.code}-${entry.lineNumber}`}
                                    className={`rounded border px-2 py-0.5 text-[11px] wrap-anywhere ${
                                      d.severity === 'error'
                                        ? 'border-rose-500/40 bg-rose-500/10 text-rose-700 dark:text-rose-300'
                                        : 'border-amber-500/40 bg-amber-500/10 text-amber-800 dark:text-amber-300'
                                    }`}
                                  >
                                    {renderLintMessage(d, t)}
                                  </div>
                                ))}
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </section>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
}
