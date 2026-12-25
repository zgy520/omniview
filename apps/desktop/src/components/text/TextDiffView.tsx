import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { DiffInlineSpan, DiffRow } from '../../generated/text';
import { DISMISS_PRIORITY, registerDismissible } from '../../utils/shortcut';
import { DIFF_WINDOW_ROWS, useTextDiff } from './useTextDiff';

import { IconClose } from '../Icons';

interface TextDiffViewProps {
  docId: number;
  leftTitle: string;
  rightUri: string;
  rightTitle: string;
  onExit: () => void;
}

type DiffMode = 'side' | 'unified';

/** Renders one line with Unicode-scalar inline spans highlighted. */
function HighlightedLine({
  text,
  spans,
  tone,
}: {
  text: string;
  spans: DiffInlineSpan[] | undefined;
  tone: 'add' | 'del';
}) {
  if (!spans || spans.length === 0) return <>{text}</>;
  const chars = Array.from(text);
  const parts: React.ReactNode[] = [];
  let cursor = 0;
  spans.forEach((span, i) => {
    const start = Math.min(span.start, chars.length);
    const end = Math.min(span.end, chars.length);
    if (start > cursor) parts.push(chars.slice(cursor, start).join(''));
    if (end > start) {
      parts.push(
        <mark
          key={i}
          data-testid="diff-inline-span"
          className={
            tone === 'add'
              ? 'bg-[var(--ov-accent-soft)] text-inherit'
              : 'bg-[var(--ov-log-error-bg)] text-inherit'
          }
        >
          {chars.slice(start, end).join('')}
        </mark>,
      );
    }
    cursor = Math.max(cursor, end);
  });
  if (cursor < chars.length) parts.push(chars.slice(cursor).join(''));
  return <>{parts}</>;
}

function rowTone(kind: DiffRow['kind'], side: 'left' | 'right'): string {
  if (kind === 'equal') return '';
  if (kind === 'insert' || (kind === 'change' && side === 'right')) {
    return 'bg-[var(--ov-accent-soft)]';
  }
  return 'bg-[var(--ov-log-error-bg)]';
}

function SideCell({
  lineNo,
  text,
  truncated,
  spans,
  tone,
  kind,
  side,
  truncatedLabel,
}: {
  lineNo: number | null;
  text: string | null;
  truncated: boolean;
  spans: DiffInlineSpan[] | undefined;
  tone: 'add' | 'del';
  kind: DiffRow['kind'];
  side: 'left' | 'right';
  truncatedLabel: string;
}) {
  return (
    <div className={`flex min-w-0 items-baseline gap-2 px-2 ${rowTone(kind, side)}`}>
      <span className="ov-num w-12 shrink-0 text-end font-mono text-[11px] text-[var(--ov-muted)]">
        {lineNo === null ? '' : lineNo + 1}
      </span>
      <span
        className="min-w-0 flex-1 truncate whitespace-pre font-mono text-xs"
        title={text ?? undefined}
      >
        {text === null ? '' : <HighlightedLine text={text} spans={spans} tone={tone} />}
        {truncated && (
          <span className="ms-2 text-[11px] text-[var(--ov-muted)]" title={truncatedLabel}>
            …
          </span>
        )}
      </span>
    </div>
  );
}

/**
 * Read-only text diff (TXT-04): side-by-side or unified 200-row windows,
 * change navigation, inline highlights and budget/status banners.
 * Deliberately zero merge/edit/write-back controls.
 */
export function TextDiffView({ docId, leftTitle, rightUri, rightTitle, onExit }: TextDiffViewProps) {
  const { t } = useTranslation('common');
  const [mode, setMode] = useState<DiffMode>('side');
  const diff = useTextDiff(docId, rightUri);
  const { page } = diff;
  const scrollRef = useRef<HTMLDivElement | null>(null);

  const inlineByRow = useMemo(() => {
    const map = new Map<number, { left: DiffInlineSpan[]; right: DiffInlineSpan[] }>();
    for (const entry of page?.inline_spans ?? []) {
      map.set(entry.row, { left: entry.left, right: entry.right });
    }
    return map;
  }, [page]);

  const suppressScrollRef = useRef(false);
  useEffect(() => {
    if (!diff.loading) {
      suppressScrollRef.current = false;
    }
  }, [diff.loading, page?.start]);

  const onScroll = () => {
    const el = scrollRef.current;
    if (!el || diff.loading || suppressScrollRef.current || !page) return;
    if (el.scrollTop + el.clientHeight >= el.scrollHeight - 48) {
      if (page.start + DIFF_WINDOW_ROWS < page.total_rows) {
        suppressScrollRef.current = true;
        diff.goToWindow(1);
        el.scrollTop = 1;
      }
    } else if (el.scrollTop <= 0 && page.start > 0) {
      suppressScrollRef.current = true;
      diff.goToWindow(-1);
    }
  };

  const banner = (testId: string, label: string) => (
    <div
      role="status"
      data-testid={testId}
      className="min-w-0 shrink-0 wrap-anywhere border-b border-[var(--ov-border)] bg-[var(--ov-surface)] px-3 py-1 text-xs"
    >
      {label}
    </div>
  );

  return (
    <div data-testid="text-diff-view" className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
      <div data-testid="text-diff-toolbar" className="flex min-w-0 shrink-0 flex-wrap items-center gap-2 border-b border-[var(--ov-border)] px-3 py-1.5 text-xs">
        <span className="min-w-0 truncate font-semibold" title={`${leftTitle} / ${rightTitle}`}>
          {t('text_viewer.diff_title')}
        </span>
        <span className="min-w-0 max-w-56 truncate text-[var(--ov-muted)]" title={leftTitle}>
          {leftTitle}
        </span>
        <span aria-hidden="true" className="text-[var(--ov-muted)]">→</span>
        <span className="min-w-0 max-w-56 truncate text-[var(--ov-muted)]" title={rightTitle}>
          {rightTitle}
        </span>
        {page && page.status !== 'binary_rejected' && (
          <span data-testid="diff-stats" className="ov-num font-mono text-[11px]">
            {t('text_viewer.diff_stats', { added: page.added, removed: page.removed })}
          </span>
        )}
        <span className="ms-auto flex min-w-0 flex-wrap items-center gap-1">
          <button
            type="button"
            data-testid="diff-mode-side-btn"
            aria-pressed={mode === 'side'}
            className={`ov-btn-ghost ${mode === 'side' ? 'ov-btn-ghost-active' : ''}`}
            onClick={() => setMode('side')}
          >
            {t('text_viewer.diff_side_by_side')}
          </button>
          <button
            type="button"
            data-testid="diff-mode-unified-btn"
            aria-pressed={mode === 'unified'}
            className={`ov-btn-ghost ${mode === 'unified' ? 'ov-btn-ghost-active' : ''}`}
            onClick={() => setMode('unified')}
          >
            {t('text_viewer.diff_unified')}
          </button>
          <button
            type="button"
            data-testid="diff-prev-change-btn"
            className="ov-btn-ghost"
            disabled={!page || page.change_starts.length === 0}
            onClick={() => diff.goToChange(-1)}
          >
            {t('text_viewer.diff_prev_change')}
          </button>
          <button
            type="button"
            data-testid="diff-next-change-btn"
            className="ov-btn-ghost"
            disabled={!page || page.change_starts.length === 0}
            onClick={() => diff.goToChange(1)}
          >
            {t('text_viewer.diff_next_change')}
          </button>
          <button type="button" data-testid="diff-exit-btn" className="ov-btn-ghost" onClick={onExit}>
            {t('text_viewer.diff_exit')}
          </button>
        </span>
      </div>

      {page?.status === 'too_large' && banner('diff-too-large-banner', t('text_viewer.diff_too_large'))}
      {page?.partial_fallback && banner('diff-partial-banner', t('text_viewer.diff_partial'))}
      {page?.status === 'binary_rejected' &&
        banner('diff-binary-banner', t('text_viewer.diff_binary'))}
      {page && page.status === 'ok' && page.edit_distance === 0 &&
        banner('diff-no-changes-banner', t('text_viewer.diff_no_changes'))}
      {diff.cancelled && (
        <div
          role="status"
          data-testid="diff-cancelled-banner"
          className="flex min-w-0 shrink-0 flex-wrap items-center gap-2 border-b border-[var(--ov-border)] px-3 py-1 text-xs"
        >
          <span className="min-w-0 wrap-anywhere">{t('text_viewer.diff_cancelled')}</span>
          <button type="button" data-testid="diff-retry-btn" className="ov-btn-ghost" onClick={diff.retry}>
            {t('text_viewer.diff_retry')}
          </button>
        </div>
      )}
      {diff.failed && !diff.cancelled && (
        <div
          role="alert"
          data-testid="diff-failed-banner"
          className="flex min-w-0 shrink-0 flex-wrap items-center gap-2 border-b border-[var(--ov-border)] px-3 py-1 text-xs"
        >
          <span className="min-w-0 wrap-anywhere">{t('text_viewer.diff_failed')}</span>
          <button type="button" data-testid="diff-retry-btn" className="ov-btn-ghost" onClick={diff.retry}>
            {t('text_viewer.diff_retry')}
          </button>
        </div>
      )}
      {diff.loading && (
        <div
          role="status"
          data-testid="diff-loading-banner"
          className="flex min-w-0 shrink-0 flex-wrap items-center gap-2 border-b border-[var(--ov-border)] px-3 py-1 text-xs"
        >
          <span>{t('text_viewer.diff_loading')}</span>
          <button type="button" data-testid="diff-cancel-btn" className="ov-btn-ghost" onClick={diff.cancel}>
            {t('text_viewer.diff_cancel')}
          </button>
        </div>
      )}

      <div
        ref={scrollRef}
        data-testid="diff-scroller"
        onScroll={onScroll}
        className="min-h-0 min-w-0 flex-1 overflow-auto"
      >
        {mode === 'side' ? (
          <div className="min-w-0">
            {(page?.rows ?? []).map((row, i) => {
              const absolute = (page?.start ?? 0) + i;
              const inline = inlineByRow.get(absolute);
              return (
                <div
                  key={absolute}
                  data-testid="diff-row"
                  data-kind={row.kind}
                  className="grid min-w-0 grid-cols-[minmax(0,1fr)_minmax(0,1fr)] leading-5"
                >
                  <SideCell
                    lineNo={row.left_line_no}
                    text={row.left_text}
                    truncated={row.left_truncated}
                    spans={inline?.left}
                    tone="del"
                    kind={row.kind}
                    side="left"
                    truncatedLabel={t('text_viewer.diff_line_truncated')}
                  />
                  <SideCell
                    lineNo={row.right_line_no}
                    text={row.right_text}
                    truncated={row.right_truncated}
                    spans={inline?.right}
                    tone="add"
                    kind={row.kind}
                    side="right"
                    truncatedLabel={t('text_viewer.diff_line_truncated')}
                  />
                </div>
              );
            })}
          </div>
        ) : (
          <div className="min-w-0">
            {(page?.rows ?? []).flatMap((row, i) => {
              const absolute = (page?.start ?? 0) + i;
              const inline = inlineByRow.get(absolute);
              const lines: React.ReactNode[] = [];
              if (row.kind === 'equal' || row.kind === 'delete' || row.kind === 'change') {
                lines.push(
                  <div
                    key={`${absolute}-l`}
                    data-testid="diff-row"
                    data-kind={row.kind}
                    className="flex min-w-0 items-baseline gap-2 leading-5"
                  >
                    <span aria-hidden="true" className="w-4 shrink-0 text-center font-mono text-xs">
                      {row.kind === 'equal' ? '' : '−'}
                    </span>
                    <span className="min-w-0 flex-1">
                      <SideCell
                        lineNo={row.left_line_no}
                        text={row.left_text}
                        truncated={row.left_truncated}
                        spans={inline?.left}
                        tone="del"
                        kind={row.kind}
                        side="left"
                        truncatedLabel={t('text_viewer.diff_line_truncated')}
                      />
                    </span>
                  </div>,
                );
              }
              if (row.kind === 'insert' || row.kind === 'change') {
                lines.push(
                  <div
                    key={`${absolute}-r`}
                    data-testid="diff-row"
                    data-kind={row.kind}
                    className="flex min-w-0 items-baseline gap-2 leading-5"
                  >
                    <span aria-hidden="true" className="w-4 shrink-0 text-center font-mono text-xs">
                      +
                    </span>
                    <span className="min-w-0 flex-1">
                      <SideCell
                        lineNo={row.right_line_no}
                        text={row.right_text}
                        truncated={row.right_truncated}
                        spans={inline?.right}
                        tone="add"
                        kind={row.kind}
                        side="right"
                        truncatedLabel={t('text_viewer.diff_line_truncated')}
                      />
                    </span>
                  </div>,
                );
              }
              return lines;
            })}
          </div>
        )}
      </div>

      <div className="flex min-w-0 shrink-0 flex-wrap items-center gap-2 border-t border-[var(--ov-border)] px-3 py-1 text-xs">
        <button
          type="button"
          data-testid="diff-prev-window-btn"
          className="ov-btn-ghost"
          disabled={!page || page.start === 0}
          onClick={() => diff.goToWindow(-1)}
        >
          {t('text_viewer.diff_prev_window')}
        </button>
        <span data-testid="diff-window-pos" className="ov-num min-w-0 truncate font-mono text-[11px]">
          {page
            ? t('text_viewer.diff_window_pos', {
                start: page.total_rows === 0 ? 0 : page.start + 1,
                end: Math.min(page.start + page.rows.length, page.total_rows),
                total: page.total_rows,
              })
            : ''}
        </span>
        <button
          type="button"
          data-testid="diff-next-window-btn"
          className="ov-btn-ghost"
          disabled={!page || page.start + DIFF_WINDOW_ROWS >= page.total_rows}
          onClick={() => diff.goToWindow(1)}
        >
          {t('text_viewer.diff_next_window')}
        </button>
      </div>
    </div>
  );
}

export interface DiffTarget {
  uri: string;
  title: string;
}

/** Compare-target picker: a file from disk, or another open text tab
 * (including an open `memory://ephemeral/` clipboard tab). */
export function TextDiffPicker({
  tabs,
  onPick,
  onPickFile,
  onClose,
}: {
  tabs: DiffTarget[];
  onPick: (target: DiffTarget) => void;
  onPickFile: () => void;
  onClose: () => void;
}) {
  const { t } = useTranslation('common');
  useEffect(() => registerDismissible(DISMISS_PRIORITY.POPOVER, () => {
    onClose();
    return true;
  }), [onClose]);
  return (
    <div
      data-testid="diff-picker"
      role="dialog"
      aria-label={t('text_viewer.diff_open')}
      className="ov-popover fixed end-6 top-16 z-40 flex max-h-[70vh] w-80 min-w-0 flex-col gap-1.5 overflow-hidden rounded-lg p-3 text-xs"
    >
      <div className="flex min-w-0 items-center gap-2">
        <span className="min-w-0 flex-1 truncate font-semibold">{t('text_viewer.diff_open')}</span>
        <button type="button" data-testid="diff-picker-close-btn" aria-label={t('properties.close')} className="ov-btn-ghost inline-flex items-center justify-center" onClick={onClose}>
          <IconClose size={12} />
        </button>
      </div>
      <button
        type="button"
        data-testid="diff-pick-file-btn"
        className="ov-menu-item justify-between gap-3"
        onClick={onPickFile}
      >
        <span className="min-w-0 truncate">{t('text_viewer.diff_pick_file')}</span>
      </button>
      <div className="ov-menu-separator" />
      <span className="min-w-0 wrap-anywhere text-[var(--ov-muted)]">
        {t('text_viewer.diff_pick_tab')}
      </span>
      <div className="min-h-0 overflow-y-auto">
        {tabs.length === 0 ? (
          <div data-testid="diff-no-tabs" className="min-w-0 wrap-anywhere px-2 py-1 text-[var(--ov-muted)]">
            {t('text_viewer.diff_no_tabs')}
          </div>
        ) : (
          tabs.map((tab, index) => (
            <button
              key={`${tab.uri}#${index}`}
              type="button"
              data-testid="diff-pick-tab-btn"
              className="ov-menu-item w-full min-w-0 justify-between gap-3"
              title={tab.uri}
              onClick={() => onPick(tab)}
            >
              <span className="min-w-0 truncate">{tab.title}</span>
            </button>
          ))
        )}
      </div>
    </div>
  );
}
