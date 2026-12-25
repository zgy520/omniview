import { useTranslation } from 'react-i18next';
import { IconChevronLeft, IconChevronRight, IconClose } from '../Icons';
import type { HighlightRule } from './utils/logHighlight';

export interface TextHighlightBarProps {
  highlightRules: HighlightRule[];
  newHighlightInput: string;
  onNewHighlightInputChange: (value: string) => void;
  onAddHighlightRule: (pattern: string) => void;
  onToggleHighlightRule: (id: string) => void;
  onRemoveHighlightRule: (id: string) => void;
  onJumpHighlightRule: (rule: HighlightRule, backward: boolean) => void;
  onFilterAllHighlights: () => void;
  onClearAllHighlights: () => void;
}

export function TextHighlightBar({
  highlightRules,
  newHighlightInput,
  onNewHighlightInputChange,
  onAddHighlightRule,
  onToggleHighlightRule,
  onRemoveHighlightRule,
  onJumpHighlightRule,
  onFilterAllHighlights,
  onClearAllHighlights,
}: TextHighlightBarProps) {
  const { t } = useTranslation('common');

  if (highlightRules.length === 0) return null;

  return (
    <div
      data-testid="highlight-rules-bar"
      className="flex flex-wrap items-center gap-1.5 border-b border-[var(--ov-border)] bg-[var(--ov-chrome)] px-3 py-1.5 text-xs"
    >
      {highlightRules.map((rule) => (
        <div
          key={rule.id}
          data-testid={`highlight-chip-${rule.slot}`}
          title={rule.pattern}
          style={
            rule.enabled
              ? {
                  backgroundColor: `var(--ov-hl-${rule.slot}-bg)`,
                  color: `var(--ov-hl-${rule.slot}-fg)`,
                }
              : undefined
          }
          className={`inline-flex min-w-0 max-w-full items-center gap-1 rounded-full border px-2 py-0.5 font-mono text-[11px] font-medium ${
            rule.enabled
              ? 'border-transparent'
              : 'border-[var(--ov-border)] bg-[var(--ov-surface)] text-[var(--ov-muted)] opacity-60'
          }`}
        >
          <button
            type="button"
            data-testid={`highlight-toggle-${rule.slot}`}
            onClick={() => onToggleHighlightRule(rule.id)}
            className="shrink-0 leading-none opacity-80 hover:opacity-100"
          >
            {rule.enabled ? '●' : '○'}
          </button>
          <button
            type="button"
            data-testid={`highlight-next-${rule.slot}`}
            title={t('text_viewer.highlight_next_hit')}
            onClick={() => onJumpHighlightRule(rule, false)}
            className="min-w-0 max-w-44 cursor-pointer truncate hover:underline"
          >
            {rule.pattern}
          </button>
          <button
            type="button"
            data-testid={`highlight-prev-${rule.slot}`}
            title={t('text_viewer.highlight_prev_hit')}
            aria-label={t('text_viewer.highlight_prev_hit')}
            onClick={() => onJumpHighlightRule(rule, true)}
            className="shrink-0 leading-none opacity-75 hover:opacity-100"
          >
            <IconChevronLeft size={11} />
          </button>
          <button
            type="button"
            title={t('text_viewer.highlight_next_hit')}
            aria-label={t('text_viewer.highlight_next_hit')}
            onClick={() => onJumpHighlightRule(rule, false)}
            className="shrink-0 leading-none opacity-75 hover:opacity-100"
          >
            <IconChevronRight size={11} />
          </button>
          <button
            type="button"
            aria-label={t('text_viewer.search_close')}
            onClick={() => onRemoveHighlightRule(rule.id)}
            className="ms-0.5 shrink-0 leading-none opacity-75 hover:opacity-100"
          >
            <IconClose size={11} />
          </button>
        </div>
      ))}
      {highlightRules.length < 5 ? (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (!newHighlightInput.trim()) return;
            onAddHighlightRule(newHighlightInput);
            onNewHighlightInputChange('');
          }}
          className="flex items-center gap-1"
        >
          <input
            data-testid="highlight-add-input"
            type="text"
            value={newHighlightInput}
            onChange={(e) => onNewHighlightInputChange(e.target.value)}
            placeholder={t('text_viewer.highlight_placeholder')}
            className="h-6 w-40 rounded border border-[var(--ov-border)] bg-[var(--ov-bg)] px-2 text-[11px] text-[var(--ov-fg)] outline-none focus:border-[var(--ov-fg)]"
          />
          <button
            type="submit"
            data-testid="highlight-add-btn"
            className="ov-btn-ghost h-6 px-2 text-[11px]"
          >
            {t('text_viewer.highlight_add')}
          </button>
        </form>
      ) : (
        <span className="text-[11px] text-[var(--ov-muted)]">
          {t('text_viewer.highlight_limit')}
        </span>
      )}
      <div className="ms-auto flex items-center gap-1">
        <button
          type="button"
          data-testid="highlight-filter-all-btn"
          disabled={!highlightRules.some((r) => r.enabled)}
          onClick={onFilterAllHighlights}
          className="ov-btn-ghost h-6 px-2 text-[11px] disabled:opacity-40"
        >
          {t('text_viewer.highlight_filter_all')}
        </button>
        {highlightRules.length > 1 && (
          <button
            type="button"
            data-testid="highlight-clear-all-btn"
            onClick={onClearAllHighlights}
            className="ov-btn-ghost h-6 px-2 text-[11px]"
          >
            {t('text_viewer.highlight_clear_all')}
          </button>
        )}
      </div>
    </div>
  );
}
