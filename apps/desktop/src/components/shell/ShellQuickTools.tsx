import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { getEffectiveShortcut, type ShortcutOverrides } from '../../utils/customShortcuts';
import { DISMISS_PRIORITY, registerDismissible } from '../../utils/shortcut';
import { IconCommand, IconSettings, IconSnapshot } from '../Icons';
import { ViewerMoreMenu } from '../ViewerMoreMenu';

interface ShellQuickToolsProps {
  snapshotShortcut: string;
  shortcutOverrides: ShortcutOverrides;
  updateVersion?: string;
  onSnapshot: () => void;
  onPalette: () => void;
  onSettings: () => void;
}

export function ShellQuickTools({
  snapshotShortcut, shortcutOverrides, updateVersion, onSnapshot, onPalette, onSettings,
}: ShellQuickToolsProps) {
  const { t } = useTranslation('common');
  const [query] = useState(() => window.matchMedia?.('(max-width: 56rem)'));
  const [compact, setCompact] = useState(!!query?.matches);
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!query) return;
    const sync = () => {
      setCompact(query.matches);
      setOpen(false);
    };
    query.addEventListener('change', sync);
    return () => query.removeEventListener('change', sync);
  }, [query]);

  useEffect(() => {
    if (!open) return;
    const outside = (event: Event) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    const dismiss = registerDismissible(DISMISS_PRIORITY.CONTEXT_MENU, () => {
      setOpen(false);
      return true;
    });
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('focusin', outside);
    return () => {
      dismiss();
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('focusin', outside);
    };
  }, [open]);

  const updateHint = updateVersion ? ` — ${t('update.available_tooltip', { version: updateVersion })}` : '';
  const actions = [
    {
      id: 'shell-snapshot-btn', Icon: IconSnapshot, run: onSnapshot,
      label: snapshotShortcut ? t('snapshot.trigger_tooltip', { shortcut: snapshotShortcut }) : t('tray.snapshot'),
    },
    {
      id: 'shell-command-palette-btn', Icon: IconCommand, run: onPalette,
      label: t('key_bindings.action_palette'), shortcut: getEffectiveShortcut('command_palette', shortcutOverrides),
    },
    {
      id: 'shell-settings-btn', Icon: IconSettings, run: onSettings, update: !!updateVersion,
      label: t('settings.title'), shortcut: getEffectiveShortcut('open_settings', shortcutOverrides),
    },
  ];
  const buttons = actions.map(({ id, Icon, run, label, shortcut, update }) => (
    <button
      key={id}
      type="button"
      role={compact ? 'menuitem' : undefined}
      data-testid={id}
      aria-label={label + (update ? updateHint : '')}
      title={label + (shortcut ? ` (${shortcut})` : '') + (update ? updateHint : '')}
      onClick={() => {
        setOpen(false);
        run();
      }}
      className={compact ? 'ov-menu-item relative' : 'ov-btn-ghost ov-shell-tool relative'}
    >
      <Icon size={16} className="shrink-0" />
      {compact && <span className="min-w-0 flex-1 wrap-anywhere">{label}</span>}
      {compact && shortcut && <kbd className="ov-kbd">{shortcut}</kbd>}
      {update && (
        <span data-testid="settings-update-dot" aria-hidden="true"
          className="pointer-events-none absolute end-1 top-1 h-1.5 w-1.5 rounded-full bg-[var(--ov-log-info)]" />
      )}
    </button>
  ));

  return (
    <div ref={root} data-testid="shell-quick-toolbar" role="toolbar" aria-label={t('menu.quick_tools')}
      className="ov-shell-tools flex shrink-0 items-center gap-0.5">
      {compact ? (
        <ViewerMoreMenu
          open={open}
          label={t('menu.quick_tools') + updateHint}
          indicator={!!updateVersion}
          onToggle={() => setOpen(!open)}
          buttonTestId="shell-more-btn"
          menuTestId="shell-more-menu"
          menuClassName="w-64 max-w-[60vw]"
        >
          {buttons}
        </ViewerMoreMenu>
      ) : buttons}
    </div>
  );
}
