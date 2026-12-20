import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { ExplorerLocations } from '../../generated/core';
import { directoryDisplayName } from './directoryUri';
import { getQuickAccess, togglePinned, updateQuickAccess } from './quickAccess';

interface QuickAccessState {
  pinned: string[];
  recent: { uri: string }[];
}

export interface ExplorerSidebarProps {
  uri: string;
  quickAccess: QuickAccessState;
  locations: ExplorerLocations;
  onNavigate: (uri: string) => void;
  renderTreeNode: (nodeUri: string, label: string, depth: number) => ReactNode;
}

export function ExplorerSidebar({
  uri,
  quickAccess,
  locations,
  onNavigate,
  renderTreeNode,
}: ExplorerSidebarProps) {
  const { t } = useTranslation('common');
  const isPinned = quickAccess.pinned.includes(uri);

  return (
    <nav
      aria-label={t('explorer.locations')}
      className="flex w-44 shrink-0 flex-col gap-0.5 overflow-y-auto border-e border-[var(--ov-border-subtle)] p-2 text-xs"
    >
      <div className="flex items-center justify-between px-1 pb-1">
        <span className="font-medium text-[var(--ov-muted)]">{t('explorer.quick_access')}</span>
        <button
          type="button"
          aria-pressed={isPinned}
          title={t(isPinned ? 'explorer.unpin_directory' : 'explorer.pin_directory')}
          aria-label={t(isPinned ? 'explorer.unpin_directory' : 'explorer.pin_directory')}
          data-testid="explorer-pin-current"
          onClick={() => updateQuickAccess(togglePinned(getQuickAccess(), uri))}
          className="shrink-0 rounded px-1 hover:bg-[var(--ov-surface-hover)]"
        >
          {isPinned ? '★' : '☆'}
        </button>
      </div>
      {quickAccess.pinned.map((pinnedUri) => (
        <div key={pinnedUri} className="flex min-w-0 items-center gap-0.5">
          <span aria-hidden="true" className="shrink-0 px-0.5">★</span>
          <button
            type="button"
            title={directoryDisplayName(pinnedUri)}
            aria-current={pinnedUri === uri ? 'page' : undefined}
            onClick={() => onNavigate(pinnedUri)}
            className="min-w-0 flex-1 truncate rounded px-1.5 py-1 text-start hover:bg-[var(--ov-surface-hover)]"
          >
            {directoryDisplayName(pinnedUri) || pinnedUri}
          </button>
          <button
            type="button"
            aria-label={t('explorer.unpin_directory')}
            onClick={() => updateQuickAccess(togglePinned(getQuickAccess(), pinnedUri))}
            className="shrink-0 rounded px-0.5 text-[var(--ov-muted)] hover:bg-[var(--ov-surface-hover)]"
          >
            ×
          </button>
        </div>
      ))}
      {quickAccess.recent.length > 0 && (
        <div className="px-1 pb-1 pt-2 font-medium text-[var(--ov-muted)]">
          {t('explorer.recent_locations')}
        </div>
      )}
      {quickAccess.recent
        .filter((recent) => recent.uri !== uri)
        .slice(0, 8)
        .map((recent) => (
          <button
            key={recent.uri}
            type="button"
            title={directoryDisplayName(recent.uri)}
            onClick={() => onNavigate(recent.uri)}
            className="min-w-0 truncate rounded px-1.5 py-1 text-start hover:bg-[var(--ov-surface-hover)]"
          >
            {directoryDisplayName(recent.uri) || recent.uri}
          </button>
        ))}
      <div className="px-1 pb-1 pt-2 font-medium text-[var(--ov-muted)]">{t('explorer.locations')}</div>
      {locations.locations.map((loc) =>
        renderTreeNode(loc.uri, t(`explorer.location_${loc.kind}`), 0),
      )}
      {locations.volumes.length > 0 && (
        <div className="px-1 pb-1 pt-2 font-medium text-[var(--ov-muted)]">
          {t('explorer.volumes')}
        </div>
      )}
      {locations.volumes.map((vol) =>
        renderTreeNode(vol.uri, vol.label || directoryDisplayName(vol.uri) || vol.uri, 0),
      )}
    </nav>
  );
}
