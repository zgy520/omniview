import { useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useTransientHint } from '../../hooks/useTransientHint';
import { contributeContextMenuItems } from '../../utils/contextMenuContributions';
import { useStructuredSurface } from './structuredBookmarks';
import { useExcerptItem } from './textExcerpt';
import {
  parseIgnoreDocument,
  testIgnorePath,
  type IgnoreLintDiagnostic,
  type IgnoreRuleItem,
} from './utils/ignoreRules';
import { syntaxTokenStyle, tokenizeSyntaxLine } from './utils/syntaxHighlight';
import { smoothScrollBehavior } from '../../utils/motion';

import { IconClose } from '../Icons';

type IgnoreFilterKind = 'all' | 'ignore' | 'negate' | 'issues';

interface IgnoreRulesViewProps {
  rawText: string | null;
  loading: boolean;
  tooLarge: boolean;
  fontSize: number;
  onSwitchToSource: () => void;
  onJumpToSourceLine: (lineNumber: number) => void;
}

function renderDiagnosticText(
  diag: IgnoreLintDiagnostic,
  t: (key: string, opts?: Record<string, unknown>) => string,
): string {
  const refLine = diag.relatedLineNumber != null ? diag.relatedLineNumber + 1 : 0;
  switch (diag.code) {
    case 'unreachable_negation':
      return t('text_viewer.ignore_lint_unreachable_negation', {
        dir: diag.detail ?? '',
        line: refLine,
      });
    case 'shadowed_rule':
      return t('text_viewer.ignore_lint_shadowed_rule', {
        line: refLine,
        pattern: diag.detail ?? '',
      });
    case 'duplicate_rule':
      return t('text_viewer.ignore_lint_duplicate_rule', { line: refLine });
    case 'inline_comment':
      return t('text_viewer.ignore_lint_inline_comment');
    case 'windows_backslash':
      return t('text_viewer.ignore_lint_windows_backslash');
    case 'trailing_whitespace':
      return t('text_viewer.ignore_lint_trailing_whitespace');
  }
}

export function IgnoreRulesView({
  rawText,
  loading,
  tooLarge,
  fontSize,
  onSwitchToSource,
  onJumpToSourceLine,
}: IgnoreRulesViewProps) {
  const { t } = useTranslation('common');
  const excerptItem = useExcerptItem();
  const [filterKind, setFilterKind] = useState<IgnoreFilterKind>('all');
  const [filterQuery, setFilterQuery] = useState<string>('');
  const [collapsedSections, setCollapsedSections] = useState<Set<string>>(() => new Set());
  const [testPath, setTestPath] = useState<string>('');
  const [testTargetMode, setTestTargetMode] = useState<'auto' | 'file' | 'dir'>('auto');
  const [highlightedLine, setHighlightedLine] = useState<number | null>(null);
  const [copiedKey, showCopied] = useTransientHint<string>(1200);
  const ruleRowRefs = useRef<Map<number, HTMLDivElement>>(new Map());

  const model = useMemo(() => {
    if (rawText === null) return null;
    return parseIgnoreDocument(rawText);
  }, [rawText]);

  const testResult = useMemo(() => {
    if (!model || !testPath.trim()) return null;
    const forceIsDir =
      testTargetMode === 'dir' ? true : testTargetMode === 'file' ? false : undefined;
    return testIgnorePath(model, testPath, forceIsDir);
  }, [model, testPath, testTargetMode]);

  const filteredSections = useMemo(() => {
    if (!model) return [];
    const needle = filterQuery.trim().toLowerCase();
    return model.sections
      .map((sec) => {
        const titleMatches = Boolean(needle && sec.title?.toLowerCase().includes(needle));
        const matchedRules = sec.rules.filter((rule) => {
          if (filterKind === 'ignore' && rule.negated) return false;
          if (filterKind === 'negate' && !rule.negated) return false;
          if (filterKind === 'issues' && rule.diagnostics.length === 0) return false;
          if (!needle || titleMatches) return true;
          return (
            rule.effectivePattern.toLowerCase().includes(needle) ||
            rule.body.toLowerCase().includes(needle)
          );
        });
        return { ...sec, rules: matchedRules };
      })
      .filter((sec) => sec.rules.length > 0);
  }, [model, filterKind, filterQuery]);

  const bookmarkRoot = useStructuredSurface(!loading && !tooLarge && !!model, ({line}) => {
    const section = filteredSections.find(s => s.rules.some(r => r.lineNumber === line));
    if (!section) return false;
    if (collapsedSections.has(section.id)) setCollapsedSections(prev => { const next = new Set(prev); next.delete(section.id); return next; });
    return true;
  }, {scope: JSON.stringify([filterKind,filterQuery])});

  const handleCopy = (key: string, text: string) => {
    void navigator.clipboard?.writeText(text);
    showCopied(key);
  };

  const handleFocusRuleLine = (lineNumber: number) => {
    setFilterKind('all');
    setFilterQuery('');
    if (model) {
      const targetRule = model.rules.find((r) => r.lineNumber === lineNumber);
      if (targetRule) {
        const secId = model.sections[targetRule.sectionIndex]?.id;
        if (secId) {
          setCollapsedSections((prev) => {
            if (!prev.has(secId)) return prev;
            const next = new Set(prev);
            next.delete(secId);
            return next;
          });
        }
      }
    }
    setHighlightedLine(lineNumber);
    window.setTimeout(() => {
      const el = ruleRowRefs.current.get(lineNumber);
      if (el && typeof el.scrollIntoView === 'function') {
        el.scrollIntoView({ behavior: smoothScrollBehavior(), block: 'center' });
      }
    }, 30);
  };

  const toggleSection = (secId: string) => {
    setCollapsedSections((prev) => {
      const next = new Set(prev);
      if (next.has(secId)) next.delete(secId);
      else next.add(secId);
      return next;
    });
  };

  const allCollapsed =
    filteredSections.length > 0 &&
    filteredSections.every((s) => collapsedSections.has(s.id));

  const toggleAllSections = () => {
    if (allCollapsed) {
      setCollapsedSections(new Set());
    } else {
      setCollapsedSections(new Set(filteredSections.map((s) => s.id)));
    }
  };

  if (tooLarge) {
    return (
      <div
        data-testid="ignore-too-large"
        className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center text-sm text-[var(--ov-muted)]"
      >
        <p>{t('text_viewer.ignore_too_large')}</p>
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
        {t('text_viewer.ignore_loading')}
      </div>
    );
  }

  const totalIssues = model.diagnostics.length;

  const renderRuleRow = (rule: IgnoreRuleItem) => {
    const tokens = tokenizeSyntaxLine(rule.effectivePattern, 'ignore');
    const isHighlighted = highlightedLine === rule.lineNumber;
    const isWinningHit = testResult?.winningRule?.lineNumber === rule.lineNumber;

    return (
      <div
        key={rule.id}
        ref={(node) => {
          if (node) ruleRowRefs.current.set(rule.lineNumber, node);
          else ruleRowRefs.current.delete(rule.lineNumber);
        }}
        data-testid={`ignore-rule-row-${rule.lineNumber}`}
        data-bm-line={rule.lineNumber}
        onContextMenu={() => contributeContextMenuItems(excerptItem(rule.effectivePattern, { line: rule.lineNumber }))}
        className={`group flex flex-col gap-1 border-b border-[var(--ov-border-subtle)] px-3 py-2 last:border-b-0 transition-colors ${
          isWinningHit
            ? 'bg-amber-500/15 ring-1 ring-inset ring-amber-500/40'
            : isHighlighted
              ? 'bg-[var(--ov-accent-soft)]'
              : 'hover:bg-[var(--ov-surface)]'
        }`}
      >
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            data-testid={`ignore-rule-jump-${rule.lineNumber}`}
            onClick={() => onJumpToSourceLine(rule.lineNumber)}
            title={t('text_viewer.ignore_jump_source')}
            className="ov-num w-10 shrink-0 rounded px-1 py-0.5 text-end font-mono text-[11px] text-[var(--ov-muted)] hover:bg-[var(--ov-accent-soft)] hover:text-[var(--ov-fg)]"
          >
            L{rule.lineNumber + 1}
          </button>

          <code
            className="min-w-0 break-all rounded bg-[var(--ov-surface)] px-2 py-0.5 font-mono font-medium"
            style={{ fontSize: `${Math.max(12, Math.min(18, fontSize))}px` }}
          >
            {tokens.map((tok, idx) => (
              <span key={idx} style={syntaxTokenStyle(tok.kind)}>
                {tok.text}
              </span>
            ))}
          </code>

          {/* Semantic Badges */}
          <span
            className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${
              rule.negated
                ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                : 'bg-rose-500/12 text-rose-700 dark:text-rose-300'
            }`}
          >
            {rule.negated ? t('text_viewer.ignore_badge_negate') : t('text_viewer.ignore_badge_ignore')}
          </span>

          <span className="rounded bg-[var(--ov-surface)] px-1.5 py-0.5 text-[10px] text-[var(--ov-muted)]">
            {rule.dirOnly
              ? t('text_viewer.ignore_badge_dir_only')
              : t('text_viewer.ignore_badge_file_and_dir')}
          </span>

          <span className="rounded bg-[var(--ov-surface)] px-1.5 py-0.5 text-[10px] text-[var(--ov-muted)]">
            {rule.anchored
              ? t('text_viewer.ignore_badge_anchored')
              : t('text_viewer.ignore_badge_recursive')}
          </span>

          <div className="ms-auto flex items-center gap-1 opacity-70 transition-opacity group-hover:opacity-100">
            <button
              type="button"
              data-testid={`ignore-rule-copy-${rule.lineNumber}`}
              onClick={() => handleCopy(rule.id, rule.effectivePattern)}
              className="ov-btn-ghost h-5 px-1.5 text-[10px]"
            >
              {copiedKey === rule.id ? t('text_viewer.json_copied') : t('text_viewer.md_copy_code')}
            </button>
          </div>
        </div>

        {/* Human-readable explanation */}
        <div className="ps-12 text-[11px] text-[var(--ov-muted)] wrap-anywhere">
          {t(`text_viewer.${rule.descKey}`, { target: rule.descTarget })}
        </div>

        {/* Static lint diagnostics */}
        {rule.diagnostics.length > 0 && (
          <div className="mt-0.5 flex flex-col gap-1 ps-12">
            {rule.diagnostics.map((diag, idx) => {
              const badgeTone =
                diag.severity === 'error'
                  ? 'border-rose-500/40 bg-rose-500/10 text-rose-700 dark:text-rose-300'
                  : diag.severity === 'warning'
                    ? 'border-amber-500/40 bg-amber-500/10 text-amber-800 dark:text-amber-300'
                    : 'border-sky-500/30 bg-sky-500/10 text-sky-700 dark:text-sky-300';
              return (
                <div
                  key={`${diag.code}-${idx}`}
                  data-testid={`ignore-lint-${diag.code}-${rule.lineNumber}`}
                  className={`flex flex-wrap items-center gap-2 rounded border px-2 py-1 text-[11px] ${badgeTone}`}
                >
                  <span className="font-semibold uppercase tracking-wide text-[10px]">
                    {diag.severity === 'error'
                      ? t('text_viewer.ignore_sev_error')
                      : diag.severity === 'warning'
                        ? t('text_viewer.ignore_sev_warning')
                        : t('text_viewer.ignore_sev_info')}
                  </span>
                  <span className="min-w-0 wrap-anywhere">{renderDiagnosticText(diag, t)}</span>
                  {diag.relatedLineNumber != null && (
                    <button
                      type="button"
                      onClick={() => handleFocusRuleLine(diag.relatedLineNumber!)}
                      className="ms-auto underline hover:opacity-80"
                    >
                      L{diag.relatedLineNumber + 1}
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    );
  };

  return (
    <div data-testid="ignore-rules-view" className="flex min-h-0 flex-1 flex-col overflow-hidden">
      {/* Top Summary & Filter Toolbar */}
      <div className="flex flex-wrap items-center gap-2 border-b border-[var(--ov-border)] bg-[var(--ov-chrome)] px-3 py-2 text-xs">
        <div className="flex flex-wrap items-center gap-1">
          <button
            type="button"
            data-testid="ignore-filter-all"
            onClick={() => setFilterKind('all')}
            className={`ov-btn-ghost text-[11px] ${filterKind === 'all' ? 'ov-btn-ghost-active' : ''}`}
          >
            {t('text_viewer.ignore_filter_all', { count: model.stats.ruleCount })}
          </button>
          <button
            type="button"
            data-testid="ignore-filter-ignore"
            onClick={() => setFilterKind('ignore')}
            className={`ov-btn-ghost text-[11px] ${filterKind === 'ignore' ? 'ov-btn-ghost-active' : ''}`}
          >
            {t('text_viewer.ignore_filter_ignore', { count: model.stats.ignoreCount })}
          </button>
          <button
            type="button"
            data-testid="ignore-filter-negate"
            onClick={() => setFilterKind('negate')}
            className={`ov-btn-ghost text-[11px] ${filterKind === 'negate' ? 'ov-btn-ghost-active' : ''}`}
          >
            {t('text_viewer.ignore_filter_negate', { count: model.stats.negationCount })}
          </button>
          <button
            type="button"
            data-testid="ignore-filter-issues"
            onClick={() => setFilterKind('issues')}
            className={`ov-btn-ghost text-[11px] ${
              filterKind === 'issues' ? 'ov-btn-ghost-active' : ''
            } ${totalIssues > 0 ? 'text-amber-700 dark:text-amber-300' : ''}`}
          >
            {t('text_viewer.ignore_filter_issues', { count: totalIssues })}
          </button>
        </div>

        <div className="ms-auto flex items-center gap-2">
          <input
            type="text"
            data-testid="ignore-filter-input"
            value={filterQuery}
            onChange={(e) => setFilterQuery(e.target.value)}
            placeholder={t('text_viewer.ignore_filter_placeholder')}
            className="ov-input h-6 w-44 text-[11px]"
          />
          {filteredSections.length > 0 && (
            <button
              type="button"
              data-testid="ignore-toggle-all-sections"
              onClick={toggleAllSections}
              className="ov-btn-ghost text-[11px]"
            >
              {allCollapsed
                ? t('text_viewer.ignore_expand_all')
                : t('text_viewer.ignore_collapse_all')}
            </button>
          )}
        </div>
      </div>

      {/* Embedded Interactive Path Match Tester (git check-ignore -v simulator) */}
      <div
        data-testid="ignore-path-tester"
        className="flex flex-col gap-1.5 border-b border-[var(--ov-border)] bg-[var(--ov-surface)] px-3 py-2 text-xs"
      >
        <div className="flex flex-wrap items-center gap-2">
          <span className="shrink-0 font-semibold text-[11px] text-[var(--ov-fg)]">
            {t('text_viewer.ignore_tester_label')}
          </span>
          <input
            type="text"
            data-testid="ignore-tester-input"
            value={testPath}
            onChange={(e) => setTestPath(e.target.value)}
            placeholder={t('text_viewer.ignore_tester_placeholder')}
            className="ov-input h-7 min-w-52 flex-1 font-mono text-xs"
          />
          <button
            type="button"
            data-testid="ignore-tester-mode-btn"
            onClick={() =>
              setTestTargetMode((m) => (m === 'auto' ? 'file' : m === 'file' ? 'dir' : 'auto'))
            }
            className="ov-btn-ghost border border-[var(--ov-border)] px-2 text-[11px]"
          >
            {t(`text_viewer.ignore_tester_mode_${testTargetMode}`)}
          </button>
          {testPath && (
            <button
              type="button"
              data-testid="ignore-tester-clear-btn"
              onClick={() => setTestPath('')}
              className="ov-btn-ghost px-2 text-[11px]"
            >
              <IconClose size={12} />
            </button>
          )}
        </div>

        {testResult && (
          <div
            data-testid="ignore-tester-result"
            className="flex flex-col gap-1 rounded border border-[var(--ov-border)] bg-[var(--ov-bg)] px-2.5 py-1.5 text-[11px]"
          >
            <div className="flex flex-wrap items-center gap-2">
              <span
                data-testid="ignore-tester-verdict"
                className={`rounded px-1.5 py-0.5 font-semibold ${
                  testResult.status === 'ignored'
                    ? 'bg-rose-500/15 text-rose-700 dark:text-rose-300'
                    : testResult.status === 'negated'
                      ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                      : 'bg-sky-500/12 text-sky-700 dark:text-sky-300'
                }`}
              >
                {testResult.status === 'ignored'
                  ? t('text_viewer.ignore_verdict_ignored')
                  : testResult.status === 'negated'
                    ? t('text_viewer.ignore_verdict_negated')
                    : t('text_viewer.ignore_verdict_tracked')}
              </span>
              <code className="min-w-0 break-all font-mono text-[var(--ov-fg)]">
                {testResult.normalizedPath}
                {testResult.isDir ? '/' : ''}
              </code>
              {testResult.winningRule && (
                <button
                  type="button"
                  data-testid="ignore-tester-winner-btn"
                  onClick={() => handleFocusRuleLine(testResult.winningRule!.lineNumber)}
                  className="ms-auto min-w-0 break-all rounded bg-[var(--ov-accent-soft)] px-2 py-0.5 text-start font-mono text-[11px] font-medium text-[var(--ov-fg)] hover:opacity-85"
                >
                  L{testResult.winningRule.lineNumber + 1}: {testResult.winningRule.effectivePattern}
                </button>
              )}
            </div>

            {testResult.blockedByParentDir && (
              <div
                data-testid="ignore-tester-parent-blocked"
                className="text-amber-700 wrap-anywhere dark:text-amber-300"
              >
                {t('text_viewer.ignore_tester_parent_blocked', {
                  dir: testResult.blockedByParentDir.dirPath,
                  line: testResult.blockedByParentDir.rule.lineNumber + 1,
                })}
              </div>
            )}

            {testResult.trace.length > 1 && (
              <div className="flex flex-wrap items-center gap-1.5 pt-0.5 text-[10px] text-[var(--ov-muted)]">
                <span>{t('text_viewer.ignore_tester_trace_label')}</span>
                {testResult.trace.map((step, idx) => {
                  const isFinal = idx === testResult.trace.length - 1;
                  return (
                    <button
                      key={`${step.rule.lineNumber}-${idx}`}
                      type="button"
                      onClick={() => handleFocusRuleLine(step.rule.lineNumber)}
                      className={`min-w-0 break-all rounded px-1.5 py-0.5 text-start font-mono ${
                        isFinal
                          ? 'bg-[var(--ov-accent-soft)] font-semibold text-[var(--ov-fg)]'
                          : 'bg-[var(--ov-surface)] line-through opacity-75'
                      }`}
                    >
                      L{step.rule.lineNumber + 1} {step.rule.effectivePattern}
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Main Grouped Rules Canvas */}
      <div ref={bookmarkRoot} className="min-h-0 flex-1 overflow-y-auto p-4">
        <div className="mx-auto flex max-w-4xl flex-col gap-3">
          {filteredSections.length === 0 ? (
            <div className="rounded-lg border border-[var(--ov-border)] bg-[var(--ov-surface)] p-6 text-center text-xs text-[var(--ov-muted)]">
              {model.rules.length === 0
                ? t('text_viewer.ignore_empty_file')
                : t('text_viewer.ignore_no_matching_rules')}
            </div>
          ) : (
            filteredSections.map((sec) => {
              const collapsed = collapsedSections.has(sec.id);
              const secIssueCount = sec.rules.reduce((sum, r) => sum + r.diagnostics.length, 0);
              return (
                <section
                  key={sec.id}
                  data-testid={`ignore-section-${sec.id}`}
                  className="overflow-hidden rounded-lg border border-[var(--ov-border)] bg-[var(--ov-bg)] shadow-xs"
                >
                  <div className="flex items-center gap-2 border-b border-[var(--ov-border-subtle)] bg-[var(--ov-chrome)] px-3 py-2 text-xs">
                    <button
                      type="button"
                      onClick={() => toggleSection(sec.id)}
                      className="flex min-w-0 flex-1 items-center gap-2 text-start"
                    >
                      <span className="font-mono text-[10px] text-[var(--ov-muted)]">
                        {collapsed ? '▸' : '▾'}
                      </span>
                      <span className="truncate font-semibold text-[var(--ov-fg)]">
                        {sec.title ?? t('text_viewer.ignore_ungrouped_section')}
                      </span>
                      <span className="ov-num rounded bg-[var(--ov-surface)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--ov-muted)]">
                        {sec.rules.length}
                      </span>
                      {secIssueCount > 0 && (
                        <span className="ov-num rounded bg-amber-500/15 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-amber-800 dark:text-amber-300">
                          {secIssueCount}
                        </span>
                      )}
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        handleCopy(sec.id, sec.rules.map((r) => r.effectivePattern).join('\n'))
                      }
                      className="ov-btn-ghost h-5 px-2 text-[10px]"
                    >
                      {copiedKey === sec.id
                        ? t('text_viewer.json_copied')
                        : t('text_viewer.md_copy_code')}
                    </button>
                  </div>
                  {!collapsed && sec.commentLines.length > 1 && (
                    <div className="border-b border-[var(--ov-border-subtle)] bg-[var(--ov-surface)]/50 px-3 py-1.5 text-[11px] italic text-[var(--ov-muted)]">
                      {sec.commentLines.slice(1).join(' · ')}
                    </div>
                  )}
                  {!collapsed && <div>{sec.rules.map(renderRuleRow)}</div>}
                </section>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
}
