import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { IconSearch } from './Icons';
import { useModalFocusTrap } from '../utils/focusTrap';
import { defaultManifest } from '../i18n';
import type { ThemePreference } from '../store/appStore';
import type { DocOpenResponse, RecentFileSummary } from '../types/engine';
import {
  DEFAULT_SNAPSHOT_SHORTCUT,
  DISMISS_PRIORITY,
  registerDismissible,
} from '../utils/shortcut';
import type { ViewportFitAction } from '../utils/viewportFitRegistry';

export interface PaletteItem {
  id: string;
  group: string;
  label: string;
  run: () => void;
}

interface CommandPaletteProps {
  open: boolean;
  onClose: () => void;
  tabs: DocOpenResponse[];
  activeDocId: number | null;
  recentFiles: RecentFileSummary[];
  themeIds: readonly ThemePreference[];
  onPickFile: () => void;
  onSelectTab: (docId: number) => void;
  onCloseActiveTab?: () => void;
  canReopenClosedTab?: boolean;
  onReopenClosedTab?: () => void;
  alwaysOnTop?: boolean;
  onToggleAlwaysOnTop?: () => void;
  onOpenShortcuts?: () => void;
  onOpenWithDefaultApp?: () => void;
  onOpenRecent: (uri: string) => void;
  onSetTheme: (theme: ThemePreference) => void;
  onChangeLocale: (locale: string) => void;
  onOpenEntitlement: () => void;
  onCaptureSnapshot?: () => void;
  /** Shortcut shown next to the snapshot command. */
  snapshotShortcut?: string;
  fitCapabilities?: {
    fitWidth: boolean;
    fitPage: boolean;
    actualSize: boolean;
  };
  onViewportFit?: (action: ViewportFitAction) => void;
}

/**
 * Command palette. Nothing is built while it is closed: the shell re-renders far more often than
 * the palette opens, and its items need about fifty translations.
 */
export function CommandPalette(props: CommandPaletteProps) {
  return props.open ? <CommandPaletteDialog {...props} /> : null;
}

/** The open palette; mounted on opening, so the query and the selection start empty. */
function CommandPaletteDialog({
  onClose,
  tabs,
  activeDocId,
  recentFiles,
  themeIds,
  onPickFile,
  onSelectTab,
  onCloseActiveTab,
  canReopenClosedTab,
  onReopenClosedTab,
  alwaysOnTop,
  onToggleAlwaysOnTop,
  onOpenShortcuts,
  onOpenWithDefaultApp,
  onOpenRecent,
  onSetTheme,
  onChangeLocale,
  onOpenEntitlement,
  onCaptureSnapshot,
  snapshotShortcut = DEFAULT_SNAPSHOT_SHORTCUT,
  fitCapabilities,
  onViewportFit,
}: CommandPaletteProps) {
  const { t } = useTranslation('common');
  const [query, setQuery] = useState('');
  const [selectedIdx, setSelectedIdx] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  // Focus starts in the query box, Tab cycles inside, and closing returns
  // focus to whatever opened the palette.
  useModalFocusTrap(true, dialogRef, inputRef);

  const items = useMemo<PaletteItem[]>(() => {
    const out: PaletteItem[] = [
      {
        id: 'action-open',
        group: t('palette.group_actions'),
        label: t('palette.action_open_file'),
        run: onPickFile,
      },
      ...(onCaptureSnapshot
        ? [
            {
              id: 'action-snapshot',
              group: t('palette.group_actions'),
              label: snapshotShortcut
                ? t('palette.action_snapshot', { shortcut: snapshotShortcut })
                : t('tray.snapshot'),
              run: onCaptureSnapshot,
            },
          ]
        : []),
      ...(canReopenClosedTab && onReopenClosedTab
        ? [
            {
              id: 'action-reopen-closed-tab',
              group: t('palette.group_actions'),
              label: t('app_shell.reopen_closed_tab'),
              run: onReopenClosedTab,
            },
          ]
        : []),
      ...(onToggleAlwaysOnTop
        ? [
            {
              id: 'action-always-on-top',
              group: t('palette.group_actions'),
              label: t(
                alwaysOnTop ? 'app_shell.always_on_top_disable' : 'app_shell.always_on_top',
              ),
              run: onToggleAlwaysOnTop,
            },
          ]
        : []),
      ...(onOpenShortcuts
        ? [
            {
              id: 'action-shortcuts',
              group: t('palette.group_actions'),
              label: t('shortcuts.title'),
              run: onOpenShortcuts,
            },
          ]
        : []),
      {
        id: 'action-entitlement',
        group: t('palette.group_actions'),
        label: t('settings.title'),
        run: onOpenEntitlement,
      },
    ];
    if (activeDocId !== null) {
      if (onViewportFit && fitCapabilities?.fitWidth) {
        out.push({
          id: 'action-fit-width',
          group: t('palette.group_actions'),
          label: t('viewport_fit.fit_width'),
          run: () => onViewportFit('fit_width'),
        });
      }
      if (onViewportFit && fitCapabilities?.fitPage) {
        out.push({
          id: 'action-fit-page',
          group: t('palette.group_actions'),
          label: t('viewport_fit.fit_page'),
          run: () => onViewportFit('fit_page'),
        });
      }
      if (onViewportFit && fitCapabilities?.actualSize) {
        out.push({
          id: 'action-actual-size',
          group: t('palette.group_actions'),
          label: t('viewport_fit.actual_size'),
          run: () => onViewportFit('actual_size'),
        });
      }
      if (onOpenWithDefaultApp) {
        out.push({
          id: 'action-open-default-app',
          group: t('palette.group_actions'),
          label: t('palette.action_open_default_app'),
          run: onOpenWithDefaultApp,
        });
      }
      if (onCloseActiveTab) out.push({
        id: 'action-close-tab',
        group: t('palette.group_actions'),
        label: t('palette.action_close_tab'),
        run: onCloseActiveTab,
      });
    }
    for (const tab of tabs) {
      out.push({
        id: `tab-${tab.doc_id}`,
        group: t('palette.group_tabs'),
        label: tab.metadata.title,
        run: () => onSelectTab(tab.doc_id),
      });
    }
    for (const r of recentFiles.slice(0, 8)) {
      out.push({
        id: `recent-${r.file_id}`,
        group: t('palette.group_recent'),
        label: `${r.display_name} (${r.mime_or_ext})`,
        run: () => onOpenRecent(r.local_uri),
      });
    }
    for (const th of themeIds) {
      out.push({
        id: `theme-${th}`,
        group: t('palette.group_themes'),
        label: t(`themes.${th}`),
        run: () => onSetTheme(th),
      });
    }
    for (const loc of defaultManifest.locales) {
      out.push({
        id: `locale-${loc.code}`,
        group: t('palette.group_locales'),
        label: `${loc.native_name} (${loc.code})`,
        run: () => onChangeLocale(loc.code),
      });
    }
    return out;
  }, [
    t,
    tabs,
    activeDocId,
    recentFiles,
    themeIds,
    onPickFile,
    onCaptureSnapshot,
    snapshotShortcut,
    onOpenEntitlement,
    onCloseActiveTab,
    canReopenClosedTab,
    onReopenClosedTab,
    alwaysOnTop,
    onToggleAlwaysOnTop,
    onOpenShortcuts,
    onOpenWithDefaultApp,
    onSelectTab,
    onOpenRecent,
    onSetTheme,
    onChangeLocale,
    fitCapabilities,
    onViewportFit,
  ]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return items;
    return items.filter(
      (it) => it.label.toLowerCase().includes(q) || it.group.toLowerCase().includes(q),
    );
  }, [items, query]);

  useEffect(() => {
    return registerDismissible(DISMISS_PRIORITY.MODAL, () => {
      onClose();
      return true;
    });
  }, [onClose]);

  const clampedIdx = filtered.length === 0 ? 0 : Math.min(selectedIdx, filtered.length - 1);

  function executeItem(item: PaletteItem | undefined) {
    if (!item) return;
    onClose();
    item.run();
  }

  return (
    <div
      data-testid="command-palette-backdrop"
      onClick={onClose}
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/40 p-4 pt-16 backdrop-blur-xs"
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="command-palette-title"
        tabIndex={-1}
        data-testid="command-palette"
        onClick={(e) => e.stopPropagation()}
        className="ov-popover flex w-full max-w-xl flex-col overflow-hidden rounded-xl"
      >
        <h2 id="command-palette-title" className="sr-only">
          {t('palette.button_label')}
        </h2>
        <div className="flex items-center gap-2 border-b border-[var(--ov-border-subtle)] px-3.5 py-2.5">
          <IconSearch size={14} className="shrink-0 text-[var(--ov-muted)]" />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setSelectedIdx(0);
            }}
            onKeyDown={(e) => {
              if (e.key === 'ArrowDown') {
                e.preventDefault();
                setSelectedIdx((idx) => (filtered.length ? (idx + 1) % filtered.length : 0));
              } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                setSelectedIdx((idx) =>
                  filtered.length ? (idx - 1 + filtered.length) % filtered.length : 0,
                );
              } else if (e.key === 'Enter') {
                e.preventDefault();
                executeItem(filtered[clampedIdx]);
              } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
                e.preventDefault();
                onClose();
              } else if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                onClose();
              }
            }}
            aria-label={t('palette.placeholder')}
            placeholder={t('palette.placeholder')}
            className="w-full bg-transparent text-[13px] text-[var(--ov-fg)] outline-none placeholder:text-[var(--ov-muted)]"
          />
          <kbd className="ov-kbd shrink-0">Esc</kbd>
        </div>

        <ul role="listbox" aria-label={t('palette.button_label')} className="max-h-80 overflow-auto p-1.5 text-[13px]">
          {filtered.length === 0 ? (
            <li className="px-3 py-6 text-center text-xs text-[var(--ov-muted)]">
              {t('palette.empty')}
            </li>
          ) : (
            filtered.map((item, idx) => (
              <li key={item.id} role="presentation">
                <button
                  type="button"
                  role="option"
                  aria-selected={idx === clampedIdx}
                  onClick={() => executeItem(item)}
                  className={`flex w-full cursor-pointer items-center justify-between gap-2 rounded-md px-3 py-1.5 text-start transition-colors ${
                    idx === clampedIdx
                      ? 'bg-[var(--ov-accent-soft)] font-medium text-[var(--ov-popover-fg)]'
                      : 'text-[var(--ov-popover-fg)] hover:bg-[var(--ov-popover-hover)]'
                  }`}
                >
                  <span className="truncate">{item.label}</span>
                  <span className="shrink-0 text-[11px] text-[var(--ov-muted)]">{item.group}</span>
                </button>
              </li>
            ))
          )}
        </ul>
      </div>
    </div>
  );
}
