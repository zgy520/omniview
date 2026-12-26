import { useEffect, useRef, useSyncExternalStore, type DragEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { ExplorerLocations } from '../../generated/core';
import {
  IconChevronRight,
  IconClose,
  IconDesktop,
  IconDownload,
  IconFileText,
  IconFolderFilled,
  IconHardDrive,
  IconHome,
  IconImage,
  IconMonitor,
  IconMusic,
  IconPin,
  IconSidebar,
  IconFitPage,
  IconStar,
  IconVideo,
} from '../Icons';
import {
  directoryDisplayName,
  isAncestorDirectoryUri,
  parentDirectoryUri,
  sameDirectoryUri,
} from './directoryUri';
import { formatSize } from './formatters';
import {
  getQuickAccessSaveFailed,
  subscribeQuickAccess,
  togglePinned,
  updateQuickAccess,
} from './quickAccess';

interface QuickAccessState {
  pinned: string[];
  recent: { uri: string }[];
}

export interface TreeNodeOptions {
  icon?: ReactNode;
  badge?: string;
  subtitleBar?: ReactNode;
  expandable?: boolean;
  tooltip?: string;
}

export interface ExplorerSidebarProps {
  uri: string;
  locale: string;
  width: number;
  mode: 'focus' | 'tree';
  onMode: (mode: 'focus' | 'tree') => void;
  workRoot: string | null;
  onWorkRoot: (root: string | null) => void;
  canSetRoot: boolean;
  focusPanel: ReactNode;
  quickAccess: QuickAccessState;
  locations: ExplorerLocations;
  collapsed: ReadonlySet<string>;
  onToggleSection: (section: SectionKey) => void;
  onNavigate: (uri: string) => void;
  renderTreeNode: (
    nodeUri: string,
    label: string,
    depth: number,
    options?: TreeNodeOptions,
  ) => ReactNode;
  dropTargetUri?: string | null;
  onFolderDragOver?: (folderUri: string, event: DragEvent) => void;
  onFolderDragLeave?: () => void;
  onFolderDrop?: (folderUri: string, event: DragEvent) => void;
}

type SectionKey = 'quick' | 'locations' | 'volumes' | 'recent';

function locationIcon(kind: string): ReactNode {
  switch (kind) {
    case 'home':
      return <IconHome size={13} className="shrink-0" />;
    case 'desktop':
      return <IconDesktop size={13} className="shrink-0" />;
    case 'documents':
      return <IconFileText size={13} className="shrink-0" />;
    case 'downloads':
      return <IconDownload size={13} className="shrink-0" />;
    case 'pictures':
      return <IconImage size={13} className="shrink-0" />;
    case 'music':
      return <IconMusic size={13} className="shrink-0" />;
    case 'videos':
      return <IconVideo size={13} className="shrink-0" />;
    case 'this_pc':
      return <IconMonitor size={13} className="shrink-0" />;
    default:
      return <IconFolderFilled size={13} className="shrink-0" />;
  }
}

export function ExplorerSidebar({
  uri,
  locale,
  width, mode, onMode, workRoot, onWorkRoot, canSetRoot, focusPanel,
  quickAccess,
  locations,
  collapsed,
  onToggleSection,
  onNavigate,
  renderTreeNode,
  dropTargetUri,
  onFolderDragOver,
  onFolderDragLeave,
  onFolderDrop,
}: ExplorerSidebarProps) {
  const { t } = useTranslation('common');
  const saveFailed = useSyncExternalStore(subscribeQuickAccess, getQuickAccessSaveFailed);
  const navRef = useRef<HTMLDivElement>(null);
  const shownFor = useRef<string | null>(null);
  useEffect(() => {
    shownFor.current = null;
    if (navRef.current) navRef.current.scrollTop = 0;
  }, [mode, uri, workRoot]);
  // The tree opens level by level; bring the current folder into view once it exists.
  useEffect(() => {
    if (mode === 'focus') return;
    if (shownFor.current === uri) return;
    const current = navRef.current?.querySelector('.ov-explorer-tree-branch [data-active="true"]');
    if (!current) return;
    shownFor.current = uri;
    current.scrollIntoView?.({ block: 'nearest' });
  });

  // Deduplicate recent entries against current dir, pinned, known locations, and volumes.
  const listedUris = [
    uri,
    ...quickAccess.pinned,
    ...locations.locations.map((loc) => loc.uri),
    ...locations.volumes.map((vol) => vol.uri),
  ];
  const recentFiltered: { uri: string }[] = [];
  for (const recent of quickAccess.recent) {
    if (recentFiltered.length >= 8) break;
    if (listedUris.some((u) => sameDirectoryUri(u, recent.uri))) continue;
    if (recentFiltered.some((u) => sameDirectoryUri(u.uri, recent.uri))) continue;
    recentFiltered.push(recent);
  }

  const renderSectionHeader = (key: SectionKey, label: string, count: number) => {
    const isCollapsed = collapsed.has(key);
    return (
      <button
        type="button"
        aria-expanded={!isCollapsed}
        data-testid={`explorer-section-toggle-${key}`}
        onClick={() => onToggleSection(key)}
        className="ov-explorer-nav-section"
      >
        <IconChevronRight
          size={10}
          className={`ov-dir-glyph shrink-0 transition-transform duration-150 ${
            isCollapsed ? '' : 'rotate-90'
          }`}
        />
        <span className="min-w-0 flex-1 truncate text-start">{label}</span>
        {isCollapsed && (
          <span className="ov-num shrink-0 rounded-full bg-[var(--ov-surface)] px-1.5 py-0 text-[10px] font-medium normal-case tracking-normal text-[var(--ov-muted)]">
            {count}
          </span>
        )}
      </button>
    );
  };

  return (
    <nav
      aria-label={t('explorer.locations')}
      style={{ width }}
      className="ov-explorer-sidebar flex min-h-0 shrink-0 flex-col overflow-hidden px-2 py-2 text-xs select-none"
    >
      <div className="mb-2 flex min-w-0 shrink-0 rounded-lg bg-[var(--ov-surface-hover)] p-0.5">
        {(['focus', 'tree'] as const).map(value => {
          const Icon = value === 'focus' ? IconFitPage : IconSidebar;
          const label = t(value === 'focus' ? 'explorer.focus_mode' : 'explorer.tree_mode');
          return (
            <button key={value} type="button" aria-pressed={value === mode} title={label}
              data-testid={`explorer-mode-${value}`} onClick={() => onMode(value)}
              className="flex min-w-0 flex-1 items-center justify-center gap-1 rounded-md px-1 py-1.5 text-[var(--ov-muted)] hover:text-[var(--ov-fg)] aria-pressed:bg-[var(--ov-surface)] aria-pressed:font-medium aria-pressed:text-[var(--ov-log-info)] aria-pressed:shadow-sm">
              <Icon size={13} className="shrink-0" /><span className="truncate">{label}</span>
            </button>
          );
        })}
      </div>
      <div ref={navRef} className="min-h-0 min-w-0 flex-1 overflow-y-auto">
      {workRoot ? (
        <div className="mb-2 flex min-w-0 items-center rounded-md bg-[var(--ov-surface)]">
          <button type="button" className="ov-btn-ghost min-w-0 flex-1" onClick={() => onNavigate(workRoot)}
            title={directoryDisplayName(workRoot)} data-testid="explorer-work-root">
            <IconPin className="shrink-0" /><span className="truncate">{directoryDisplayName(workRoot)}</span>
          </button>
          <button type="button" className="ov-btn-ghost shrink-0" onClick={() => onWorkRoot(null)}
            title={t('explorer.leave_work_root')} aria-label={t('explorer.leave_work_root')} data-testid="explorer-unset-root">
            <IconClose size={12} />
          </button>
        </div>
      ) : mode === 'focus' && canSetRoot && (
        <button type="button" data-testid="explorer-set-root" onClick={() => onWorkRoot(uri)}
          className="ov-explorer-nav-item mb-1 flex w-full min-w-0 items-center gap-2 px-2 py-1.5 text-start text-[var(--ov-muted)]">
          <IconPin className="shrink-0" /><span className="min-w-0 wrap-anywhere">{t('explorer.set_work_root')}</span>
        </button>
      )}
      {saveFailed && (
        <div
          role="alert"
          data-testid="quick-access-save-failed"
          className="mb-1.5 rounded border border-[var(--ov-border-subtle)] bg-[var(--ov-surface)] px-2 py-1.5 text-[var(--ov-muted)]"
        >
          {t('explorer.quick_access_save_failed')}
        </div>
      )}
      {mode === 'focus' ? focusPanel : workRoot ? renderTreeNode(workRoot, directoryDisplayName(workRoot), 0) : <>
      {quickAccess.pinned.length > 0 && (
        <div className="flex min-w-0 flex-col gap-0.5 pb-1.5">
          {renderSectionHeader('quick', t('explorer.quick_access'), quickAccess.pinned.length)}
          {!collapsed.has('quick') &&
            quickAccess.pinned.map((pinnedUri) => {
              const active = sameDirectoryUri(pinnedUri, uri);
              const ancestor = isAncestorDirectoryUri(pinnedUri, uri);
              const displayName = directoryDisplayName(pinnedUri, t('explorer.location_this_pc')) || pinnedUri;
              const isDropTarget = Boolean(dropTargetUri && sameDirectoryUri(dropTargetUri, pinnedUri));
              return (
                <div
                  key={pinnedUri}
                  data-active={active || undefined}
                  data-ancestor={ancestor || undefined}
                  data-drop-target={isDropTarget || undefined}
                  onDragOver={onFolderDragOver ? (e) => onFolderDragOver(pinnedUri, e) : undefined}
                  onDragLeave={onFolderDragLeave ? () => onFolderDragLeave() : undefined}
                  onDrop={onFolderDrop ? (e) => onFolderDrop(pinnedUri, e) : undefined}
                  className={`ov-explorer-nav-item group flex min-w-0 items-center gap-1 ${
                    isDropTarget ? 'ring-1 ring-[var(--ov-accent)] bg-[var(--ov-accent-soft)]' : ''
                  }`}
                >
                  <button
                    type="button"
                    title={displayName}
                    aria-current={active ? 'page' : undefined}
                    onClick={() => onNavigate(pinnedUri)}
                    className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 px-2 py-1 text-start"
                  >
                    <IconStar
                      size={12}
                      className={`shrink-0 ${active ? 'text-[var(--ov-log-info)]' : 'text-amber-500'}`}
                    />
                    <span className="min-w-0 flex-1 truncate">{displayName}</span>
                    {ancestor && !active && (
                      <span
                        aria-hidden="true"
                        className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--ov-log-info)]"
                      />
                    )}
                  </button>
                  <button
                    type="button"
                    aria-label={t('explorer.unpin_directory')}
                    title={t('explorer.unpin_directory')}
                    onClick={() => updateQuickAccess(state => togglePinned(state, pinnedUri))}
                    className="me-1 shrink-0 cursor-pointer rounded p-0.5 text-[var(--ov-muted)] opacity-0 transition-opacity hover:bg-[var(--ov-surface-hover)] hover:text-[var(--ov-fg)] focus-visible:opacity-100 group-focus-within:opacity-100 group-hover:opacity-100"
                  >
                    <IconClose size={10} />
                  </button>
                </div>
              );
            })}
        </div>
      )}

      <div
        className={`flex min-w-0 flex-col gap-0.5 pb-1.5 ${
          quickAccess.pinned.length > 0 ? 'mt-1.5 border-t border-[var(--ov-border-subtle)] pt-1.5' : ''
        }`}
      >
        {renderSectionHeader('locations', t('explorer.locations'), locations.locations.length)}
        {!collapsed.has('locations') &&
          locations.locations.map((loc) =>
            renderTreeNode(loc.uri, t(`explorer.location_${loc.kind}`), 0, {
              icon: locationIcon(loc.kind),
              expandable: loc.kind !== 'this_pc',
            }),
          )}
      </div>

      {locations.volumes.length > 0 && (
        <div className="mt-1.5 flex min-w-0 flex-col gap-0.5 border-t border-[var(--ov-border-subtle)] pt-1.5 pb-1.5">
          {renderSectionHeader('volumes', t('explorer.volumes'), locations.volumes.length)}
          {!collapsed.has('volumes') &&
            locations.volumes.map((vol) => {
              const driveToken = directoryDisplayName(vol.uri);
              const hasSeparateLabel = Boolean(vol.label && vol.label !== driveToken);
              const label = vol.label || driveToken || vol.uri;
              const badge = hasSeparateLabel && driveToken ? driveToken : undefined;
              const hasUsage =
                vol.total_bytes !== null &&
                vol.total_bytes > 0 &&
                vol.free_bytes !== null &&
                vol.free_bytes >= 0;
              const usedRatio = hasUsage
                ? Math.max(0, Math.min(1, (vol.total_bytes! - vol.free_bytes!) / vol.total_bytes!))
                : 0;
              const tooltip = hasUsage
                ? `${label}${badge ? ` (${badge})` : ''} — ${formatSize(vol.free_bytes, locale)} / ${formatSize(vol.total_bytes, locale)}`
                : badge
                  ? `${label} (${badge})`
                  : label;
              return renderTreeNode(vol.uri, label, 0, {
                icon: <IconHardDrive size={13} className="shrink-0" />,
                badge,
                tooltip,
                subtitleBar: hasUsage ? (
                  <div className="ov-explorer-vol-bar mt-1" aria-hidden="true">
                    <div
                      className="ov-explorer-vol-fill"
                      data-warn={usedRatio >= 0.9 || undefined}
                      style={{ width: `${Math.round(usedRatio * 100)}%` }}
                    />
                  </div>
                ) : undefined,
              });
            })}
        </div>
      )}

      {recentFiltered.length > 0 && (
        <div className="mt-1.5 flex min-w-0 flex-col gap-0.5 border-t border-[var(--ov-border-subtle)] pt-1.5">
          {renderSectionHeader('recent', t('explorer.recent_locations'), recentFiltered.length)}
          {!collapsed.has('recent') &&
            recentFiltered.map((recent) => {
              const displayName = directoryDisplayName(recent.uri) || recent.uri;
              const parentUri = parentDirectoryUri(recent.uri);
              const parentHint = parentUri ? directoryDisplayName(parentUri) : '';
              return (
                <div
                  key={recent.uri}
                  className="ov-explorer-nav-item group flex min-w-0 items-center gap-1"
                >
                  <button
                    type="button"
                    title={parentHint ? `${displayName} — ${parentHint}` : displayName}
                    onClick={() => onNavigate(recent.uri)}
                    className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 px-2 py-1 text-start text-[var(--ov-fg)]/85"
                  >
                    <IconFolderFilled size={12} className="text-[var(--ov-muted)]" />
                    <span className="min-w-0 flex-1 truncate">{displayName}</span>
                    {parentHint && (
                      <span className="shrink-0 rounded bg-[var(--ov-surface)] px-1 py-0 text-[9.5px] font-mono text-[var(--ov-muted)]">
                        {parentHint}
                      </span>
                    )}
                  </button>
                  <button
                    type="button"
                    aria-label={t('explorer.pin_directory')}
                    title={t('explorer.pin_directory')}
                    onClick={() => updateQuickAccess(state => togglePinned(state, recent.uri))}
                    className="me-1 shrink-0 cursor-pointer rounded p-0.5 text-[var(--ov-muted)] opacity-0 transition-opacity hover:bg-[var(--ov-surface-hover)] hover:text-amber-500 focus-visible:opacity-100 group-focus-within:opacity-100 group-hover:opacity-100"
                  >
                    <IconStar size={11} />
                  </button>
                </div>
              );
            })}
        </div>
      )}
      </>}
      </div>
    </nav>
  );
}
