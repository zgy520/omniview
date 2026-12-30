import { useMemo, useState, type Ref } from 'react';
import { useTranslation } from 'react-i18next';
import { MAX_OUTLINE_ITEMS, type CodeOutlineItem, type CodeSymbolKind } from './utils/codeOutline';
import { IconClose } from '../Icons';

export type CodeOutlineStatus = 'loading' | 'empty' | 'too_large' | 'unavailable' | 'ready';

/** `code` lists symbols, `plain` lists chapter headings of a plain-text document. */
export type CodeOutlineVariant = 'code' | 'plain';

interface CodeOutlinePanelProps {
  items: CodeOutlineItem[];
  variant?: CodeOutlineVariant;
  panelRef?: Ref<HTMLElement>;
  /** True when the symbol list hit `MAX_OUTLINE_ITEMS` and more symbols exist. */
  truncated?: boolean;
  /** Whether the full document text backing the outline is available. */
  status?: CodeOutlineStatus;
  activeLine: number;
  onJumpLine: (lineNumber: number) => void;
  onClose: () => void;
}

function kindBadgeLabel(kind: CodeSymbolKind): string {
  switch (kind) {
    case 'fn':
      return 'fn';
    case 'class':
      return 'cls';
    case 'struct':
      return 'st';
    case 'trait':
      return 'tr';
    case 'impl':
      return 'im';
    case 'interface':
      return 'if';
    case 'type':
      return 'ty';
    case 'section':
      return '§';
    case 'file':
      return 'F';
    case 'hunk':
      return '@@';
    case 'table':
      return 'tbl';
    case 'tag':
      return '<>';
  }
}

function kindBadgeTone(kind: CodeSymbolKind): string {
  switch (kind) {
    case 'fn':
      return 'text-[var(--ov-syn-keyword)] bg-[var(--ov-surface)]';
    case 'class':
    case 'struct':
    case 'interface':
    case 'type':
      return 'text-[var(--ov-syn-type)] bg-[var(--ov-surface)]';
    case 'file':
    case 'section':
      return 'text-[var(--ov-syn-string)] bg-[var(--ov-surface)]';
    default:
      return 'text-[var(--ov-muted)] bg-[var(--ov-surface)]';
  }
}

export function CodeOutlinePanel({
  items,
  variant = 'code',
  panelRef,
  truncated = false,
  status = 'ready',
  activeLine,
  onJumpLine,
  onClose,
}: CodeOutlinePanelProps) {
  const { t } = useTranslation('common');
  const key = (suffix: string) =>
    variant === 'plain' ? `text_viewer.plain_outline_${suffix}` : `text_viewer.code_outline_${suffix}`;
  const [filter, setFilter] = useState('');

  const filtered = useMemo(() => {
    const q = filter.trim().toLowerCase();
    if (!q) return items;
    return items.filter(
      (it) => it.name.toLowerCase().includes(q) || it.kind.toLowerCase().includes(q),
    );
  }, [items, filter]);

  const activeItemId = useMemo(() => {
    let best: string | null = null;
    for (const item of items) {
      if (item.lineNumber <= activeLine) best = item.id;
      else break;
    }
    return best;
  }, [items, activeLine]);

  return (
    <aside
      ref={panelRef}
      data-testid="code-outline-panel"
      aria-label={t(key('title'))}
      className="ov-md-toc-panel flex min-h-0 min-w-0 shrink-0 flex-col bg-[var(--ov-chrome)] text-xs"
    >
      <div className="flex items-center justify-between border-b border-[var(--ov-border-subtle)] px-8 py-2">
        <div className="flex items-center gap-1.5">
          <span className="font-semibold text-[var(--ov-fg)]">
            {t(key('title'))}
          </span>
          <span className="ov-num rounded bg-[var(--ov-surface)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--ov-muted)]">
            {items.length}
          </span>
        </div>
        <button
          type="button"
          data-testid="code-outline-close-btn"
          onClick={onClose}
          aria-label={t('text_viewer.search_close')}
          className="ov-btn-ghost inline-flex items-center justify-center px-1.5 text-sm leading-none"
        >
          <IconClose size={12} />
        </button>
      </div>

      {items.length >= 5 && (
        <div className="border-b border-[var(--ov-border-subtle)] px-2 py-1.5">
          <input
            type="text"
            data-testid="code-outline-filter"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder={t(key('filter_placeholder'))}
            className="ov-input h-6 w-full text-[11px]"
          />
        </div>
      )}

      {truncated && status === 'ready' && (
        <div
          data-testid="code-outline-truncated"
          className="border-b border-[var(--ov-border-subtle)] px-3 py-1.5 text-[11px] text-[var(--ov-muted)]"
        >
          {t(key('truncated'), { count: MAX_OUTLINE_ITEMS })}
        </div>
      )}

      <nav className="min-h-0 flex-1 overflow-y-auto p-1.5">
        {status !== 'ready' ? (
          <div
            data-testid={`code-outline-status-${status}`}
            className="p-3 text-center text-[11px] text-[var(--ov-muted)]"
          >
            {status === 'loading'
              ? t(key('loading'))
              : status === 'too_large'
                ? t(key('too_large'))
                : status === 'empty'
                  ? t(key('empty'))
                  : t('text_viewer.code_outline_unavailable')}
          </div>
        ) : filtered.length === 0 ? (
          <div
            data-testid="code-outline-status-empty"
            className="p-3 text-center text-[11px] text-[var(--ov-muted)]"
          >
            {t(key('empty'))}
          </div>
        ) : (
          <ul className="flex flex-col gap-0.5">
            {filtered.map((item) => {
              const isActive = item.id === activeItemId;
              return (
                <li key={item.id}>
                  <button
                    type="button"
                    data-testid={`code-outline-item-${item.lineNumber}`}
                    onClick={() => onJumpLine(item.lineNumber)}
                    style={{ paddingInlineStart: `${item.depth * 12 + 6}px` }}
                    className={`flex w-full items-center gap-1.5 rounded py-1 pe-1.5 text-start text-[11px] transition-colors ${
                      isActive
                        ? 'bg-[var(--ov-accent-soft)] font-semibold text-[var(--ov-fg)]'
                        : 'text-[var(--ov-muted)] hover:bg-[var(--ov-surface)] hover:text-[var(--ov-fg)]'
                    }`}
                    title={`${item.name} (L${item.lineNumber + 1})`}
                  >
                    <span
                      className={`inline-block w-6 shrink-0 rounded px-1 text-center font-mono text-[9px] font-semibold ${kindBadgeTone(item.kind)}`}
                    >
                      {kindBadgeLabel(item.kind)}
                    </span>
                    <span className="min-w-0 flex-1 truncate font-mono">{item.name}</span>
                    <span className="ov-num shrink-0 font-mono text-[10px] opacity-60">
                      {item.lineNumber + 1}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </nav>
    </aside>
  );
}
