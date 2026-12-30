import { useRef, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { PaneStatusActive } from './ShellSlots';

interface SplitPaneContainerProps {
  primaryTitle: string;
  secondaryTitle: string;
  /** WS-04 instance number (#1/#2) when the same file is open more than once. */
  primaryBadge?: number | null;
  secondaryBadge?: number | null;
  primaryDirty?: boolean;
  secondaryDirty?: boolean;
  splitRatio: number;
  focusedPane: 'primary' | 'secondary';
  onFocusPane: (pane: 'primary' | 'secondary') => void;
  onChangeRatio: (ratio: number) => void;
  onSwap: () => void;
  onExit: () => void;
  primaryContent: ReactNode;
  secondaryContent: ReactNode;
}

/**
 * Side-by-side cross-document split container (`WS-02`).
 * Enforces `min-w-0`/`min-h-0` on both panes so wide viewer content never
 * overflows or hides the resize handle. Keyboard and pointer resize clamp
 * ratio within `[0.25, 0.75]`.
 */
export function SplitPaneContainer({
  primaryTitle,
  secondaryTitle,
  primaryBadge = null,
  secondaryBadge = null,
  primaryDirty = false,
  secondaryDirty = false,
  splitRatio,
  focusedPane,
  onFocusPane,
  onChangeRatio,
  onSwap,
  onExit,
  primaryContent,
  secondaryContent,
}: SplitPaneContainerProps) {
  const { t } = useTranslation('common');
  const rootRef = useRef<HTMLDivElement | null>(null);

  const handleDividerPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    const root = rootRef.current;
    if (!root) return;
    event.preventDefault();
    const rect = root.getBoundingClientRect();
    if (rect.width <= 0) return;

    const onMove = (moveEvent: PointerEvent) => {
      const ratio = (moveEvent.clientX - rect.left) / rect.width;
      onChangeRatio(ratio);
    };
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };

  const handleDividerKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    // Logical direction: in RTL the visual left arrow widens the
    // primary (inline-start) pane.
    const rtl =
      rootRef.current !== null &&
      (getComputedStyle(rootRef.current).direction === 'rtl' ||
        rootRef.current.closest('[dir="rtl"]') !== null);
    if (event.key === 'ArrowLeft') {
      event.preventDefault();
      onChangeRatio(splitRatio + (rtl ? 0.05 : -0.05));
    } else if (event.key === 'ArrowRight') {
      event.preventDefault();
      onChangeRatio(splitRatio + (rtl ? -0.05 : 0.05));
    } else if (event.key === 'Home') {
      event.preventDefault();
      onChangeRatio(0.5);
    }
  };

  // EXP-21 multi-pane keyboard path: F6 / Shift+F6 cycles pane focus
  // and lands on the target pane's main surface.
  const handleRootKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'F6') return;
    event.preventDefault();
    const next = focusedPane === 'primary' ? 'secondary' : 'primary';
    onFocusPane(next);
    const pane = rootRef.current?.querySelector(
      `[data-testid="split-pane-${next}"]`,
    );
    const target =
      pane?.querySelector<HTMLElement>('.ov-explorer-surface, [data-testid="explorer-columns"] [role=listbox]:last-child')
      ?? pane?.querySelector<HTMLElement>('[tabindex="0"]')
      ?? pane?.querySelector<HTMLElement>('button, input, select, [tabindex]');
    target?.focus();
  };

  const renderPaneHeader = (
    pane: 'primary' | 'secondary',
    title: string,
    badge: number | null,
    dirty: boolean,
  ) => {
    const isFocused = focusedPane === pane;
    return (
      <div
        data-testid={`split-header-${pane}`}
        className={`flex min-w-0 shrink-0 items-center justify-between gap-2 border-b px-2.5 py-1 text-[11px] ${
          isFocused
            ? 'border-[var(--ov-accent)] bg-[var(--ov-accent-soft)]/50 text-[var(--ov-fg)]'
            : 'border-[var(--ov-border-subtle)] bg-[var(--ov-chrome)] text-[var(--ov-muted)]'
        }`}
      >
        <span className="flex min-w-0 flex-1 items-center gap-1.5">
          <span className="min-w-0 truncate font-medium" title={title}>
            {title}
          </span>
          {dirty && (
            <span
              data-testid={`split-dirty-${pane}`}
              aria-hidden="true"
              className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--ov-log-warn)]"
            />
          )}
        </span>
        {badge !== null && (
          <span
            data-testid={`split-badge-${pane}`}
            aria-label={t('app_shell.duplicate_instance', { index: badge })}
            className="shrink-0 rounded bg-[var(--ov-accent-soft)] px-1 font-mono text-[10px] font-semibold text-[var(--ov-accent)]"
          >
            {`#${badge}`}
          </span>
        )}
        {pane === 'secondary' && (
          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              data-testid="split-swap-btn"
              onClick={(e) => {
                e.stopPropagation();
                onSwap();
              }}
              className="cursor-pointer rounded px-1.5 py-0.5 hover:bg-[var(--ov-surface-hover)] hover:text-[var(--ov-fg)]"
            >
              {t('split.swap')}
            </button>
            <button
              type="button"
              data-testid="split-exit-btn"
              onClick={(e) => {
                e.stopPropagation();
                onExit();
              }}
              className="cursor-pointer rounded px-1.5 py-0.5 hover:bg-[var(--ov-surface-hover)] hover:text-[var(--ov-fg)]"
            >
              {t('split.exit')}
            </button>
          </div>
        )}
      </div>
    );
  };

  return (
    <div
      ref={rootRef}
      onKeyDown={handleRootKeyDown}
      data-testid="split-pane-container"
      className="flex min-h-0 min-w-0 flex-1 overflow-hidden"
    >
      <div
        data-testid="split-pane-primary"
        data-focused={focusedPane === 'primary' ? 'true' : 'false'}
        onMouseDownCapture={() => onFocusPane('primary')}
        onFocusCapture={() => onFocusPane('primary')}
        style={{ flexBasis: `${Math.round(splitRatio * 1000) / 10}%` }}
        className={`flex min-h-0 min-w-0 shrink-0 flex-col overflow-hidden ${
          focusedPane === 'primary' ? 'ring-1 ring-inset ring-[var(--ov-accent)]/40' : ''
        }`}
      >
        {renderPaneHeader('primary', primaryTitle, primaryBadge, primaryDirty)}
        <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          <PaneStatusActive.Provider value={focusedPane === 'primary'}>
            {primaryContent}
          </PaneStatusActive.Provider>
        </div>
      </div>

      <div
        role="separator"
        tabIndex={0}
        aria-orientation="vertical"
        aria-label={t('split.resize')}
        aria-valuenow={Math.round(splitRatio * 100)}
        aria-valuemin={25}
        aria-valuemax={75}
        data-testid="split-pane-divider"
        onPointerDown={handleDividerPointerDown}
        onKeyDown={handleDividerKeyDown}
        onDoubleClick={() => onChangeRatio(0.5)}
        className="w-1.5 shrink-0 cursor-col-resize bg-[var(--ov-border-subtle)] transition-colors hover:bg-[var(--ov-accent)] focus-visible:bg-[var(--ov-accent)] focus-visible:outline-none"
      />

      <div
        data-testid="split-pane-secondary"
        data-focused={focusedPane === 'secondary' ? 'true' : 'false'}
        onMouseDownCapture={() => onFocusPane('secondary')}
        onFocusCapture={() => onFocusPane('secondary')}
        className={`flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden ${
          focusedPane === 'secondary' ? 'ring-1 ring-inset ring-[var(--ov-accent)]/40' : ''
        }`}
      >
        {renderPaneHeader('secondary', secondaryTitle, secondaryBadge, secondaryDirty)}
        <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          <PaneStatusActive.Provider value={focusedPane === 'secondary'}>
            {secondaryContent}
          </PaneStatusActive.Provider>
        </div>
      </div>
    </div>
  );
}
