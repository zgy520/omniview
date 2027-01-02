import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { IconSearch } from './Icons';
import { useModalFocusTrap } from '../utils/focusTrap';
import { defaultManifest } from '../i18n';
import { useAppStore, type ThemePreference } from '../store/appStore';
import type { DocOpenResponse, RecentFileSummary } from '../types/engine';
import type { NotesSearchHit, NotesTreeSnapshot } from '../generated/core';
import { notesClient } from '../services/notesClient';
import {
  DEFAULT_SNAPSHOT_SHORTCUT,
  DISMISS_PRIORITY,
  registerDismissible,
} from '../utils/shortcut';
import { getEffectiveShortcut, matchesActionShortcut, type ShortcutOverrides } from '../utils/customShortcuts';
import { collectViewCommands, collectViewerCommands } from '../utils/commandRegistry';
import { directoryDisplayName, directoryTabLabel, parentOfFileUri } from '../utils/directoryUri';
import {
  getLoadedFiles,
  subscribeLoadedFiles,
  type LoadedFileEntry,
} from './explorer/loadedFiles';
import { findCapability } from '../viewers/findCapability';
import { navigationCapability } from '../viewers/navigationCapability';
import { printCapability } from '../viewers/printCapability';
import { propertiesCapability } from '../viewers/propertiesCapability';
import { zoomFitCapability, type ViewportFitAction } from '../viewers/zoomFitCapability';

/** One character would match nearly every card. */
const MIN_NOTES_QUERY_CHARS = 2;
const NOTES_QUERY_DELAY_MS = 200;
const MAX_NOTE_HITS = 20;

export interface PaletteItem {
  id: string;
  group: string;
  label: string;
  shortcut?: string;
  keywords?: string;
  /** EXP-10 action badge: switch / locate / open, when it matters. */
  badge?: string;
  /** EXP-10 per-group display cap so one group cannot squeeze out others. */
  groupCap?: number;
  groupCapEmpty?: number;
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
  onPickDirectory?: () => void;
  /** explorer.previous_location (EXP-05a). */
  onPreviousLocation?: () => void;
  /** explorer.return_to_source / explorer.locate (EXP-05). */
  onReturnToSource?: () => void;
  onLocateInExplorer?: () => void;
  canReopenClosedDirectoryTab?: boolean;
  onReopenClosedDirectoryTab?: () => void;
  /** EXP-10a Ctrl+K directory aggregation: open views, pinned and
   *  allowed recent directories. Pure state — no disk scan. */
  directoryTabs?: { viewId: string; uri: string }[];
  activeDirectoryViewId?: string | null;
  pinnedDirectories?: string[];
  recentDirectories?: string[];
  onSelectDirectoryTab?: (viewId: string) => void;
  onOpenDirectory?: (uri: string) => void;
  /** EXP-10 unified find: files already loaded by open directory views.
   *  Pure window state — typing never triggers a disk scan. */
  loadedFiles?: LoadedFileEntry[];
  onLocateLoadedFile?: (viewId: string, name: string) => void;
  onSelectTab: (docId: number) => void;
  onCloseActiveTab?: () => void;
  isActiveTabPinned?: boolean;
  onTogglePinActiveTab?: () => void;
  /** WS-04 same-file dual open; omitted for ephemeral/preview tabs. */
  onDuplicateActiveTab?: () => void;
  onDuplicateActiveInSplit?: () => void;
  canReopenClosedTab?: boolean;
  onReopenClosedTab?: () => void;
  alwaysOnTop?: boolean;
  onToggleAlwaysOnTop?: () => void;
  zenMode?: boolean;
  onToggleZenMode?: () => void;
  closeToTray?: boolean;
  onToggleCloseToTray?: () => void;
  recordRecentFiles?: boolean;
  onToggleRecordRecentFiles?: () => void;
  onOpenAbout?: () => void;
  onOpenShortcuts?: () => void;
  onOpenWithDefaultApp?: () => void;
  onOpenRecent: (uri: string) => void;
  onSetTheme: (theme: ThemePreference) => void;
  onChangeLocale: (locale: string) => void;
  onOpenEntitlement: () => void;
  onCaptureSnapshot?: () => void;
  /** Shortcut shown next to the snapshot command. */
  snapshotShortcut?: string;
  shortcutOverrides?: ShortcutOverrides;
  fitCapabilities?: {
    fitWidth: boolean;
    fitPage: boolean;
    actualSize: boolean;
  };
  onViewportFit?: (action: ViewportFitAction) => void;
  onOpenNotesCanvas?: (pageId?: string, blockId?: string) => void;
  onOpenNotesBeside?: () => void;
  onNewDraft?: () => void;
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
  onPickDirectory,
  onPreviousLocation,
  onReturnToSource,
  onLocateInExplorer,
  canReopenClosedDirectoryTab,
  onReopenClosedDirectoryTab,
  directoryTabs = [],
  activeDirectoryViewId = null,
  pinnedDirectories = [],
  recentDirectories = [],
  onSelectDirectoryTab,
  onOpenDirectory,
  loadedFiles: loadedFilesProp,
  onLocateLoadedFile,
  onSelectTab,
  onCloseActiveTab,
  isActiveTabPinned,
  onTogglePinActiveTab,
  onDuplicateActiveTab,
  onDuplicateActiveInSplit,
  canReopenClosedTab,
  onReopenClosedTab,
  alwaysOnTop,
  onToggleAlwaysOnTop,
  zenMode,
  onToggleZenMode,
  closeToTray,
  onToggleCloseToTray,
  recordRecentFiles,
  onToggleRecordRecentFiles,
  onOpenAbout,
  onOpenShortcuts,
  onOpenWithDefaultApp,
  onOpenRecent,
  onSetTheme,
  onChangeLocale,
  onOpenEntitlement,
  onCaptureSnapshot,
  snapshotShortcut = DEFAULT_SNAPSHOT_SHORTCUT,
  shortcutOverrides = {},
  fitCapabilities,
  onViewportFit,
  onOpenNotesCanvas,
  onOpenNotesBeside,
  onNewDraft,
}: CommandPaletteProps) {
  const { t } = useTranslation('common');
  const [notesTree, setNotesTree] = useState<NotesTreeSnapshot | null>(null);
  useEffect(() => {
    if (!onOpenNotesCanvas) return;
    let active = true;
    void notesClient
      .listTree()
      .then((tree) => {
        if (active) setNotesTree(tree);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [onOpenNotesCanvas]);
  const [query, setQuery] = useState('');
  const [noteHits, setNoteHits] = useState<{ query: string; hits: NotesSearchHit[] } | null>(null);
  const notesQuery = onOpenNotesCanvas ? query.trim() : '';
  useEffect(() => {
    if ([...notesQuery].length < MIN_NOTES_QUERY_CHARS) return;
    let active = true;
    const timer = window.setTimeout(() => {
      void notesClient.searchNotebook(null, notesQuery, 100).then(
        // Pages found by their title are listed already.
        (hits) => {
          if (active) setNoteHits({ query: notesQuery, hits: hits.filter((hit) => hit.block_id) });
        },
        () => {},
      );
    }, NOTES_QUERY_DELAY_MS);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [notesQuery]);
  const [selectedIdx, setSelectedIdx] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const storeLoadedFiles = useSyncExternalStore(subscribeLoadedFiles, getLoadedFiles);
  const loadedFiles = useMemo(() => {
    if (loadedFilesProp) return loadedFilesProp;
    const openViewIds = new Set(directoryTabs.map((tab) => tab.viewId));
    return storeLoadedFiles.filter((entry) => openViewIds.has(entry.viewId));
  }, [directoryTabs, loadedFilesProp, storeLoadedFiles]);
  // Focus starts in the query box, Tab cycles inside, and closing returns
  // focus to whatever opened the palette.
  useModalFocusTrap(true, dialogRef, inputRef);

  const items = useMemo<PaletteItem[]>(() => {
    const out: PaletteItem[] = [
      {
        id: 'action-open',
        group: t('palette.group_actions'),
        label: t('palette.action_open_file'),
        shortcut: getEffectiveShortcut('open_file', shortcutOverrides),
        run: onPickFile,
      },
      ...(onPickDirectory
        ? [
            {
              id: 'action-open-folder',
              group: t('palette.group_actions'),
              label: t('explorer.open_folder'),
              run: onPickDirectory,
            },
          ]
        : []),
      ...(onNewDraft
        ? [
            {
              id: 'action-new-draft',
              group: t('palette.group_actions'),
              label: t('editor.new_draft'),
              shortcut: 'Ctrl+N',
              keywords: 'new draft editor text note markdown',
              run: onNewDraft,
            },
          ]
        : []),
      ...(onOpenNotesCanvas
        ? [
            {
              id: 'action-open-notes-canvas',
              group: t('palette.group_actions'),
              label: t('notes.open_canvas'),
              shortcut: activeDirectoryViewId ? undefined : 'Ctrl+Shift+N',
              keywords: 'notes canvas board onenote infinite',
              run: () => onOpenNotesCanvas(),
            },
          ]
        : []),
      ...(onOpenNotesCanvas && notesTree
        ? notesTree.pages.map((page) => {
            const sec = notesTree.sections.find((s) => s.id === page.section_id);
            const nb = sec ? notesTree.notebooks.find((n) => n.id === sec.notebook_id) : undefined;
            const pathHint = [nb?.title, sec?.title].filter(Boolean).join(' / ');
            return {
              id: `notes-page-${page.id}`,
              group: t('notes.palette_group'),
              label: pathHint ? `${page.title} — ${pathHint}` : page.title,
              keywords: `notes canvas ${nb?.title ?? ''} ${sec?.title ?? ''} ${page.title}`,
              groupCap: 12,
              groupCapEmpty: 6,
              run: () => onOpenNotesCanvas(page.id),
            };
          })
        : []),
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
      ...(canReopenClosedDirectoryTab && onReopenClosedDirectoryTab
        ? [
            {
              id: 'explorer.reopen_closed_directory',
              group: t('palette.group_actions'),
              label: t('explorer.reopen_closed_directory'),
              keywords: 'reopen closed folder directory explorer',
              run: onReopenClosedDirectoryTab,
            },
          ]
        : []),
      ...(canReopenClosedTab && onReopenClosedTab
        ? [
            {
              id: 'action-reopen-closed-tab',
              group: t('palette.group_actions'),
              label: t('app_shell.reopen_closed_tab'),
              shortcut: getEffectiveShortcut('reopen_closed_tab', shortcutOverrides),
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
              shortcut: getEffectiveShortcut('shortcuts_help', shortcutOverrides),
              run: onOpenShortcuts,
            },
          ]
        : []),
      {
        id: 'action-entitlement',
        group: t('palette.group_actions'),
        label: t('settings.title'),
        shortcut: getEffectiveShortcut('open_settings', shortcutOverrides),
        run: onOpenEntitlement,
      },
      ...(onPreviousLocation
        ? [
            {
              id: 'explorer.previous_location',
              group: t('palette.group_actions'),
              label: t('explorer.previous_location'),
              keywords: 'previous location back explorer',
              run: onPreviousLocation,
            },
          ]
        : []),
      ...(onReturnToSource
        ? [
            {
              id: 'explorer.return_to_source',
              group: t('palette.group_actions'),
              label: t('explorer.return_to_source'),
              shortcut: getEffectiveShortcut('return_to_folder', shortcutOverrides),
              keywords: 'return source folder directory explorer',
              run: onReturnToSource,
            },
          ]
        : []),
      ...(onLocateInExplorer
        ? [
            {
              id: 'explorer.locate',
              group: t('palette.group_actions'),
              label: t('explorer.locate'),
              keywords: 'locate reveal folder directory explorer',
              run: onLocateInExplorer,
            },
          ]
        : []),
      ...(activeDirectoryViewId
        ? collectViewCommands(activeDirectoryViewId, 'mode:explorer').map((cmd) => ({
            id: cmd.id,
            group: t('palette.group_actions'),
            label: cmd.label,
            shortcut: cmd.shortcut,
            keywords: cmd.keywords ?? 'explorer folder directory',
            run: cmd.run,
          }))
        : []),
    ];
    const dedupedOut: PaletteItem[] = [];
    const seenOutIds = new Set<string>();
    for (const item of out) {
      if (seenOutIds.has(item.id)) continue;
      seenOutIds.add(item.id);
      dedupedOut.push(item);
    }
    out.length = 0;
    out.push(...dedupedOut);
    if (activeDocId !== null) {
      const viewerGroup = t('palette.group_viewer');
      const activeViewId =
        useAppStore.getState().viewBindings[activeDocId]?.viewId ?? `document:${activeDocId}`;
      const propsCap = propertiesCapability(activeViewId);
      const zoomFitCap = zoomFitCapability(activeViewId);
      const navCap = navigationCapability(activeViewId);
      const findCap = findCapability(activeViewId);
      const onFind = findCap ? () => findCap.toggle() : undefined;
      if (onFind) {
        out.push({
          id: 'viewer-find',
          group: viewerGroup,
          label: t('menu.find'),
          shortcut: 'Ctrl+F',
          keywords: 'search find',
          run: onFind,
        });
      }
      if (zoomFitCap?.zoomIn) {
        out.push({
          id: 'viewer-zoom-in',
          group: viewerGroup,
          label: t('menu.zoom_in'),
          shortcut: 'Ctrl++',
          keywords: 'zoom in enlarge',
          run: zoomFitCap.zoomIn,
        });
      }
      if (zoomFitCap?.zoomOut) {
        out.push({
          id: 'viewer-zoom-out',
          group: viewerGroup,
          label: t('menu.zoom_out'),
          shortcut: 'Ctrl+-',
          keywords: 'zoom out shrink',
          run: zoomFitCap.zoomOut,
        });
      }
      if (zoomFitCap?.resetZoom) {
        out.push({
          id: 'viewer-zoom-reset',
          group: viewerGroup,
          label: t('menu.zoom_reset'),
          shortcut: 'Ctrl+0',
          keywords: 'zoom reset 100%',
          run: zoomFitCap.resetZoom,
        });
      }
      if (onViewportFit && fitCapabilities?.fitWidth) {
        out.push({
          id: 'action-fit-width',
          group: viewerGroup,
          label: t(zoomFitCap?.fitLabelKeys?.fit_width ?? 'viewport_fit.fit_width'),
          run: () => onViewportFit('fit_width'),
        });
      }
      if (onViewportFit && fitCapabilities?.fitPage) {
        out.push({
          id: 'action-fit-page',
          group: viewerGroup,
          label: t(zoomFitCap?.fitLabelKeys?.fit_page ?? 'viewport_fit.fit_page'),
          run: () => onViewportFit('fit_page'),
        });
      }
      if (onViewportFit && fitCapabilities?.actualSize) {
        out.push({
          id: 'action-actual-size',
          group: viewerGroup,
          label: t(zoomFitCap?.fitLabelKeys?.actual_size ?? 'viewport_fit.actual_size'),
          run: () => onViewportFit('actual_size'),
        });
      }
      const printCap = printCapability(activeViewId);
      if (printCap) {
        out.push({
          id: 'viewer-print',
          group: viewerGroup,
          label: t('menu.print'),
          shortcut: 'Ctrl+P',
          keywords: 'print',
          run: () => {
            if (!printCap.isPrinting?.()) printCap.print();
          },
        });
      }
      if (navCap?.canGoBack()) {
        out.push({
          id: 'viewer-nav-back',
          group: viewerGroup,
          label: t('pdf_viewer.nav_back_short'),
          shortcut: 'Alt+←',
          keywords: 'navigation back history return previous',
          run: () => navCap.goBack(),
        });
      }
      if (navCap?.canGoForward()) {
        out.push({
          id: 'viewer-nav-forward',
          group: viewerGroup,
          label: t('pdf_viewer.nav_forward_short'),
          shortcut: 'Alt+→',
          keywords: 'navigation forward history next',
          run: () => navCap.goForward(),
        });
      }
      if (propsCap?.openProperties) {
        out.push({
          id: 'viewer-properties',
          group: viewerGroup,
          label: t(propsCap.propertiesLabelKey ?? 'menu.document_properties'),
          shortcut: getEffectiveShortcut('properties', shortcutOverrides),
          keywords: 'properties info metadata',
          run: propsCap.openProperties,
        });
      }
      for (const cmd of collectViewerCommands(activeDocId)) {
        out.push({
          id: `viewer-cmd-${cmd.id}`,
          group: viewerGroup,
          label: cmd.label,
          shortcut: cmd.shortcut,
          keywords: cmd.keywords,
          run: cmd.run,
        });
      }
      if (onTogglePinActiveTab) {
        out.push({
          id: 'action-pin-tab',
          group: t('palette.group_actions'),
          label: t(isActiveTabPinned ? 'app_shell.unpin_tab' : 'app_shell.pin_tab'),
          keywords: 'pin tab',
          run: onTogglePinActiveTab,
        });
      }
      if (onDuplicateActiveTab) {
        out.push({
          id: 'action-duplicate-tab',
          group: t('palette.group_actions'),
          label: t('app_shell.duplicate_tab'),
          keywords: 'duplicate copy tab dual open',
          run: onDuplicateActiveTab,
        });
      }
      if (onDuplicateActiveInSplit) {
        out.push({
          id: 'action-duplicate-in-split',
          group: t('palette.group_actions'),
          label: t('app_shell.duplicate_in_split'),
          keywords: 'duplicate split dual open compare',
          run: onDuplicateActiveInSplit,
        });
      }
      if (onOpenWithDefaultApp) {
        out.push({
          id: 'action-open-default-app',
          group: t('palette.group_actions'),
          label: t('palette.action_open_default_app'),
          shortcut: getEffectiveShortcut('open_default', shortcutOverrides),
          run: onOpenWithDefaultApp,
        });
      }
    }
    // After the commands of the viewer: "split" and Enter must keep reaching the reader's own.
    if (onOpenNotesBeside) {
      out.push({
        id: 'action-open-notes-beside',
        group: t('palette.group_actions'),
        label: t('notes.open_beside'),
        keywords: 'notes canvas split side beside',
        run: onOpenNotesBeside,
      });
    }
    if (onCloseActiveTab && (activeDocId !== null || activeDirectoryViewId)) {
      out.push({
        id: 'action-close-tab',
        group: t('palette.group_actions'),
        label: t(activeDirectoryViewId ? 'explorer.close_tab' : 'palette.action_close_tab'),
        shortcut: getEffectiveShortcut('close_tab', shortcutOverrides),
        run: onCloseActiveTab,
      });
    }
    if (onToggleZenMode) {
      out.push({
        id: 'setting-zen-mode',
        group: t('palette.group_settings'),
        label: t(zenMode ? 'app_shell.zen_exit' : 'app_shell.zen_mode'),
        shortcut: 'F11',
        keywords: 'zen fullscreen distraction free',
        run: onToggleZenMode,
      });
    }
    if (onToggleCloseToTray) {
      out.push({
        id: 'setting-close-to-tray',
        group: t('palette.group_settings'),
        label: `${t('tray.close_to_tray_title')}${closeToTray ? ' ✓' : ''}`,
        keywords: 'tray background close',
        run: onToggleCloseToTray,
      });
    }
    if (onToggleRecordRecentFiles) {
      out.push({
        id: 'setting-record-recent',
        group: t('palette.group_settings'),
        label: `${t('settings.record_recent_toggle')}${recordRecentFiles ? ' ✓' : ''}`,
        keywords: 'recent history privacy record files',
        run: onToggleRecordRecentFiles,
      });
    }
    if (onOpenAbout) {
      out.push({
        id: 'setting-about',
        group: t('palette.group_settings'),
        label: t('settings.categories.about'),
        keywords: 'about version',
        run: onOpenAbout,
      });
    }
    for (const tab of tabs) {
      out.push({
        id: `tab-${tab.doc_id}`,
        group: t('palette.group_tabs'),
        label: tab.metadata.title,
        badge: t('explorer.action_switch'),
        keywords: tab.uri,
        run: () => onSelectTab(tab.doc_id),
      });
    }
    // EXP-10 unified find: tabs / pinned / recent locations / loaded
    // directory files / commands stay in distinct groups with an action
    // badge (switch / locate / open). Open views win over pinned/recent
    // duplicates, an already-open document wins over its loaded-file
    // entry, and per-group caps keep one group from squeezing out the
    // rest. Same names show their parent. No scan: window state only.
    {
      const seenUris = new Set<string>();
      const allDirUris = [
        ...directoryTabs.map((d) => d.uri),
        ...pinnedDirectories,
        ...recentDirectories,
      ];
      const dirLabel = (uri: string) =>
        directoryTabLabel(uri, allDirUris, t('explorer.location_this_pc')) || t('explorer.directory');
      for (const dirTab of directoryTabs) {
        seenUris.add(dirTab.uri);
        out.push({
          id: `explorer.open:${dirTab.viewId}`,
          group: t('palette.group_tabs'),
          label: dirLabel(dirTab.uri),
          badge: t('explorer.action_switch'),
          keywords: `folder directory switch ${dirTab.uri}`,
          run: () => onSelectDirectoryTab?.(dirTab.viewId),
        });
      }
      for (const uri of pinnedDirectories) {
        if (seenUris.has(uri)) continue;
        seenUris.add(uri);
        out.push({
          id: `explorer.pinned:${uri}`,
          group: t('explorer.group_pinned'),
          label: `★ ${dirLabel(uri)}`,
          badge: t('explorer.action_open'),
          groupCap: 8,
          keywords: `folder directory pinned favorite ${uri}`,
          run: () => onOpenDirectory?.(uri),
        });
      }
      for (const uri of recentDirectories) {
        if (seenUris.has(uri)) continue;
        seenUris.add(uri);
        out.push({
          id: `explorer.recent:${uri}`,
          group: t('explorer.recent_locations'),
          label: dirLabel(uri),
          badge: t('explorer.action_open'),
          groupCap: 8,
          keywords: `folder directory recent ${uri}`,
          run: () => onOpenDirectory?.(uri),
        });
      }
      const openDocKeys = new Set(
        tabs.map((tab) => `${parentOfFileUri(tab.uri) ?? ''}\u0000${tab.metadata.title}`),
      );
      const nameCounts = new Map<string, number>();
      for (const entry of loadedFiles) {
        nameCounts.set(entry.name, (nameCounts.get(entry.name) ?? 0) + 1);
      }
      const seenLoaded = new Set<string>();
      for (const entry of loadedFiles) {
        const key = `${entry.viewId}\u0000${entry.name}`;
        if (seenLoaded.has(key)) continue;
        seenLoaded.add(key);
        // Already-open document: the tab entry (switch) covers it.
        if (openDocKeys.has(`${entry.dirUri}\u0000${entry.name}`)) continue;
        const parentName = directoryDisplayName(entry.dirUri);
        const label =
          (nameCounts.get(entry.name) ?? 0) > 1 && parentName
            ? `${entry.name} — ${parentName}`
            : entry.name;
        out.push({
          id: `explorer.loaded:${entry.viewId}:${entry.name}`,
          group: t('explorer.group_loaded'),
          label,
          badge: t(
            entry.kind === 'directory'
              ? 'explorer.action_open'
              : 'explorer.action_locate',
          ),
          groupCap: 20,
          keywords: `loaded file ${entry.dirUri} ${parentName}`,
          run: () => onLocateLoadedFile?.(entry.viewId, entry.name),
        });
      }
      void activeDirectoryViewId;
    }
    for (const r of recentFiles) {
      out.push({
        id: `recent-${r.file_id}`,
        group: t('palette.group_recent'),
        label: `${r.display_name} (${r.mime_or_ext})`,
        badge: t('explorer.action_open'),
        groupCap: 50,
        groupCapEmpty: 12,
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
    onPickDirectory,
    onPreviousLocation,
    onReturnToSource,
    onLocateInExplorer,
    canReopenClosedDirectoryTab,
    onReopenClosedDirectoryTab,
    directoryTabs,
    activeDirectoryViewId,
    pinnedDirectories,
    recentDirectories,
    onSelectDirectoryTab,
    onOpenDirectory,
    loadedFiles,
    onLocateLoadedFile,
    onCaptureSnapshot,
    snapshotShortcut,
    shortcutOverrides,
    onOpenEntitlement,
    onCloseActiveTab,
    isActiveTabPinned,
    onTogglePinActiveTab,
    onDuplicateActiveTab,
    onDuplicateActiveInSplit,
    canReopenClosedTab,
    onReopenClosedTab,
    alwaysOnTop,
    onToggleAlwaysOnTop,
    zenMode,
    onToggleZenMode,
    closeToTray,
    onToggleCloseToTray,
    recordRecentFiles,
    onToggleRecordRecentFiles,
    onOpenAbout,
    onOpenShortcuts,
    onOpenWithDefaultApp,
    onSelectTab,
    onOpenRecent,
    onSetTheme,
    onChangeLocale,
    fitCapabilities,
    onViewportFit,
    onOpenNotesCanvas,
    onOpenNotesBeside,
    onNewDraft,
    notesTree,
  ]);

  const matching = useMemo(() => {
    const q = query.trim().toLowerCase();
    const matched = !q
      ? items
      : items.filter(
          (it) =>
            it.label.toLowerCase().includes(q) ||
            it.group.toLowerCase().includes(q) ||
            (it.shortcut?.toLowerCase().includes(q) ?? false) ||
            (it.keywords?.toLowerCase().includes(q) ?? false),
        );
    // EXP-10: per-group caps (tighter with no query) so loaded files or
    // recents never squeeze commands and tabs out of the list.
    const shown = new Map<string, number>();
    return matched.filter((it) => {
      if (it.groupCap === undefined) return true;
      const cap = q ? it.groupCap : (it.groupCapEmpty ?? Math.min(it.groupCap, 8));
      const count = (shown.get(it.group) ?? 0) + 1;
      shown.set(it.group, count);
      return count <= cap;
    });
  }, [items, query]);
  // Last, because they arrive later: the choice under Enter must not move.
  const filtered = useMemo<PaletteItem[]>(() => {
    if (!onOpenNotesCanvas || !notesQuery || noteHits?.query !== notesQuery) return matching;
    return [
      ...matching,
      ...noteHits.hits.slice(0, MAX_NOTE_HITS).map((hit) => ({
        id: `notes-text-${hit.block_id}`,
        group: t('notes.palette_text_group'),
        label: `${hit.snippet} — ${hit.page_title}`,
        run: () => onOpenNotesCanvas(hit.page_id, hit.block_id!),
      })),
    ];
  }, [matching, noteHits, notesQuery, onOpenNotesCanvas, t]);

  useEffect(() => {
    return registerDismissible(DISMISS_PRIORITY.MODAL, () => {
      onClose();
      return true;
    });
  }, [onClose]);

  const clampedIdx = filtered.length === 0 ? 0 : Math.min(selectedIdx, filtered.length - 1);
  const listId = useId();
  const activeRef = useRef<HTMLButtonElement | null>(null);
  const activeId = filtered[clampedIdx]?.id;
  // The focus stays in the input, so the list does not follow the arrow keys by itself.
  useLayoutEffect(() => {
    activeRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, [clampedIdx, activeId]);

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
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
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
              } else if (matchesActionShortcut(e.nativeEvent, 'command_palette', shortcutOverrides)) {
                e.preventDefault();
                onClose();
              } else if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                onClose();
              }
            }}
            role="combobox"
            aria-expanded
            aria-autocomplete="list"
            aria-controls={listId}
            aria-activedescendant={activeId === undefined ? undefined : `${listId}-${clampedIdx}`}
            aria-label={t('palette.placeholder')}
            placeholder={t('palette.placeholder')}
            className="w-full bg-transparent text-[13px] text-[var(--ov-fg)] outline-none placeholder:text-[var(--ov-muted)]"
          />
          <kbd className="ov-kbd shrink-0">Esc</kbd>
        </div>

        <ul id={listId} role="listbox" aria-label={t('palette.button_label')} className="max-h-80 overflow-auto p-1.5 text-[13px]">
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
                  id={`${listId}-${idx}`}
                  ref={idx === clampedIdx ? activeRef : undefined}
                  aria-selected={idx === clampedIdx}
                  onClick={() => executeItem(item)}
                  className={`flex w-full cursor-pointer items-center justify-between gap-2 rounded-md px-3 py-1.5 text-start transition-colors ${
                    idx === clampedIdx
                      ? 'bg-[var(--ov-accent-soft)] font-medium text-[var(--ov-popover-fg)]'
                      : 'text-[var(--ov-popover-fg)] hover:bg-[var(--ov-popover-hover)]'
                  }`}
                >
                  <span className="min-w-0 truncate">{item.label}</span>
                  <span className="flex shrink-0 items-center gap-2">
                    {item.badge && (
                      <span
                        data-testid="palette-action-badge"
                        className="rounded-full bg-[var(--ov-accent-soft)] px-1.5 py-px text-[10px] text-[var(--ov-muted)]"
                      >
                        {item.badge}
                      </span>
                    )}
                    {item.shortcut && <kbd className="ov-kbd">{item.shortcut}</kbd>}
                    <span className="text-[11px] text-[var(--ov-muted)]">{item.group}</span>
                  </span>
                </button>
              </li>
            ))
          )}
        </ul>
      </div>
    </div>
  );
}
