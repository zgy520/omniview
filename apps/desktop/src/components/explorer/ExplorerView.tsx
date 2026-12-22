import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import type {
  ExplorerItem,
  ExplorerSearchHit,
  ExplorerLocations,
  ExplorerFilterKind,
  ExplorerSnapshotMeta,
  ExplorerSortKey,
} from '../../generated/core';
import { docClient } from '../../services/docClient';
import type { DocOpenResponse } from '../../types/core';
import {
  reportViewPreviewDoc,
} from '../../viewers/ViewerHostModeContext';
import { requestPreviewOpen } from './previewLimiter';
import { explorerClient } from '../../services/explorerClient';
import { nextEngineRequestId } from '../../services/transport';
import { systemClient } from '../../services/systemClient';
import { compareModeFor, type CompareMode, type CompareTarget } from './compare';
import { RefreshCoalescer, type DirectoryChangeEvent } from './directoryChange';
import {
  DISPLAY_PREFS_KEY,
  parseDisplayPrefsStore,
  resolveDisplayPrefs,
  withDisplayPrefs,
  type DisplayPrefsStore,
} from './displayPrefs';
import {
  addToCollection,
  getCollection,
  setCollectionStatus,
  subscribeCollection,
  type CollectionEntry,
} from './collection';
import {
  summarizeSelection,
  type ExplorerContextActionId,
} from './contextActions';
import { formatModified, formatSize } from './formatters';
import { ExplorerColumnsView } from './ExplorerColumnsView';
import { ExplorerFilterBar } from './ExplorerFilterBar';
import { ExplorerGridView, GRID_CARD_WIDTH } from './ExplorerGridView';
import { ExplorerOverlays, ExplorerSearchResultsPanel } from './ExplorerOverlays';
import { ExplorerPreviewPane } from './ExplorerPreviewPane';
import { ExplorerSidebar, type TreeNodeOptions } from './ExplorerSidebar';
import { ExplorerToolbar } from './ExplorerToolbar';
import { registerViewCommandProvider } from '../../utils/commandRegistry';
import {
  DISMISS_PRIORITY,
  getActiveKeyMode,
  registerDismissible,
  registerModeKeyHandler,
  setActiveKeyMode,
} from '../../utils/shortcut';
import {
  FileTypeBadgeIcon,
  IconChevronDown,
  IconChevronRight,
  IconCollection,
  IconExternalLink,
  IconFolderFilled,
  IconFolderOpen,
  IconInfo,
  IconSearch,
  IconSplitPane,
  IconStar,
} from '../Icons';
import {
  breadcrumbSegments,
  isAncestorDirectoryUri,
  logicalChildUri,
  parentDirectoryUri,
  sameDirectoryUri,
  VOLUMES_URI,
} from './directoryUri';
import {
  beginExplorerVisit,
  clearExplorerSessions,
  decideRestore,
  peekExplorerSession,
  peekTabScene,
  saveExplorerSession,
  sourceTier,
  takeExplorerSession,
  type AuthorizationState,
  type CachedExplorerSession,
} from './sessionCache';
import {
  getQuickAccess,
  loadQuickAccess,
  noteRecent,
  pruneRecent,
  subscribeQuickAccess,
  togglePinned,
  updateQuickAccess,
} from './quickAccess';
import { parseFilterQuery } from './filterSyntax';
import {
  beginBack,
  beginForward,
  beginNavigation,
  cancelPending,
  canGoBack,
  canGoForward,
  commitPending,
  createNavHistory,
  currentUri as navCurrentUri,
  failPending,
  type NavHistory,
} from './navHistory';
import { clearLoadedFiles, registerLoadedFiles } from './loadedFiles';
import {
  branchAfterSelect,
  columnChain,
  columnChildUri,
  visibleColumns,
  COLUMN_WIDTH_PX,
} from './columns';
import {
  clearSelection,
  emptySelection,
  selectAll,
  selectRange,
  selectSingle,
  toggleKey,
  SELECTION_MAX_ITEMS,
  type SelectionModel,
} from './selection';

/** Rows per engine window pull; the list never holds the whole directory. */
export const EXPLORER_WINDOW_CHUNK = 200;
const OVERSCAN_ROWS = 12;
const ROW_HEIGHT = { detailed: 32, compact: 24 } as const;
const CLICK_PREVIEW_DELAY_MS = 150;
const KEY_PREVIEW_DELAY_MS = 100;

export type ExplorerDensity = keyof typeof ROW_HEIGHT;

export interface ExplorerViewProps {
  viewId: string;
  uri: string;
  locale: string;
  onNavigate: (viewId: string, uri: string) => void;
  /** Formal open; source lets the shell offer return-to-source (EXP-05).
   *  Promotion carries the preview fingerprint: the shell migrates the
   *  temporary position only when the content version still matches
   *  (EXP-08). Resolves false when the formal open failed — the
   *  directory selection and preview then stay put. */
  onOpenDocument: (
    uri: string,
    source?: { viewId: string; uri: string },
    promotion?: { previewDocId: number; fingerprint: string },
  ) => Promise<boolean> | boolean | void;
  /** Middle-click background open (EXP-05): never steals focus. */
  onOpenBackground?: (uri: string, kind: 'directory' | 'document') => void;
  /** Open a new directory tab (locked-root escape, EXP-05). */
  onOpenDirectory?: (uri: string) => void;
  /** Locked root URI; navigating outside it opens a new tab. */
  lockedRootUri?: string | null;
  /** explorer.locate: position key to select once loaded. */
  /** EXP-12: open this directory in a split pane (chooser in shell). */
  onOpenInSplit?: (uri: string) => void;
  /** EXP-15: compare exactly two selected files. */
  onCompareSelected?: (mode: CompareMode, targets: [CompareTarget, CompareTarget]) => void;
  locateKey?: string | null;
  locateSeq?: number;
  /** Whether this explorer pane owns keyboard focus in split-pane layouts. */
  isFocusedPane?: boolean;
}

/**
 * Virtualized directory list over the engine snapshot (EXP-03). The engine
 * holds the snapshot and its sort index; this view only pulls bounded
 * windows around the viewport and resolves a URI lazily when an item is
 * opened. Selection is a position-key set + anchor + budget (selection.ts),
 * restored by key across re-sorts so a reorder can never mis-select.
 * Breadcrumbs + locations only: address text input stays closed per the
 * EXP-01 review until EXP-04 re-examines native input cost.
 */
export function ExplorerView({ viewId, uri, locale, onNavigate, onOpenDocument, onOpenBackground, onOpenDirectory, onOpenInSplit, onCompareSelected, lockedRootUri, locateKey, locateSeq, isFocusedPane = true }: ExplorerViewProps) {
  const { t } = useTranslation('common');
  const initialScene = useMemo(() => peekTabScene(viewId), [viewId]);
  const [meta, setMeta] = useState<ExplorerSnapshotMeta | null>(null);
  const [locations, setLocations] = useState<ExplorerLocations>({ locations: [], volumes: [], volume_generation: 0 });
  const [error, setError] = useState(false);
  const [loading, setLoading] = useState(true);
  const [density, setDensity] = useState<ExplorerDensity>('detailed');
  // EXP-11 multi-column / EXP-13 grid share the view-mode switch.
  const [viewMode, setViewMode] = useState<'list' | 'columns' | 'grid'>(
    () => peekExplorerSession(viewId, uri)?.viewMode ?? 'list',
  );
  const [branchUri, setBranchUri] = useState(uri);
  const [columnItems, setColumnItems] = useState<ReadonlyMap<string, ExplorerItem[]>>(new Map());
  const [columnSelection, setColumnSelection] = useState<ReadonlyMap<string, string>>(new Map());
  const [columnFocus, setColumnFocus] = useState(0);
  const [contentWidth, setContentWidth] = useState(960);
  const [thumbFailed, setThumbFailed] = useState<ReadonlySet<string>>(new Set());
  const [gridScrollTop, setGridScrollTop] = useState(0);
  const [contextMenu, setContextMenu] = useState<{
    x: number;
    y: number;
    item: ExplorerItem;
    index: number;
  } | null>(null);
  const [propertiesItem, setPropertiesItem] = useState<ExplorerItem | null>(null);
  // EXP-15 pinned preview: selection and preview may differ.
  const [pinnedPreview, setPinnedPreview] = useState<{
    name: string;
    generation: string;
  } | null>(null);
  const pinnedPreviewRef = useRef(pinnedPreview);
  pinnedPreviewRef.current = pinnedPreview;
  const [pinnedNotice, setPinnedNotice] = useState(false);
  const collection = useSyncExternalStore(subscribeCollection, getCollection);
  const [collectionOpen, setCollectionOpen] = useState(false);
  // EXP-17 recursive filename search (explicit opt-in).
  const [recursive, setRecursive] = useState(false);
  const [searchHits, setSearchHits] = useState<ExplorerSearchHit[]>([]);
  const [searchStats, setSearchStats] = useState<{
    dirs: number; examined: number; matched: number; skipped: number;
    done: boolean; complete: boolean; cancelled: boolean;
  } | null>(null);
  const [searchShowCount, setSearchShowCount] = useState(200);
  const searchGenRef = useRef(0);
  const searchIdRef = useRef<number | null>(null);
  const recursiveRef = useRef(false);
  const refreshCoalescerRef = useRef(new RefreshCoalescer());
  const [dirChangedNotice, setDirChangedNotice] = useState(false);
  // EXP-20 display preference scope (global vs this directory).
  const [prefScope, setPrefScope] = useState<'global' | 'directory'>('global');
  const prefsStoreRef = useRef<DisplayPrefsStore | null>(null);
  const prefsLoadedForRef = useRef<string | null>(null);
  const [condSizeOp, setCondSizeOp] = useState('>');
  const [condSizeValue, setCondSizeValue] = useState('');
  const [condSizeUnit, setCondSizeUnit] = useState('mb');
  const [condDateOp, setCondDateOp] = useState('>');
  const [condDateValue, setCondDateValue] = useState('');
  // EXP-21 explorer zoom (Ctrl +/-/0), 80%..160%.
  const [zoom, setZoom] = useState(initialScene?.zoom ?? 1);
  recursiveRef.current = recursive;
  const columnSeqRef = useRef(0);
  const columnRequestIdsRef = useRef(new Set<number>());
  const restoredFromCacheRef = useRef(false);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const [sortKey, setSortKey] = useState<ExplorerSortKey>('name');
  const [sortDesc, setSortDesc] = useState(false);
  const [sortState, setSortState] = useState<'stable' | 'temporary'>('stable');
  const [viewTotal, setViewTotal] = useState(0);
  const [focusIndex, setFocusIndex] = useState(0);
  const [selection, setSelection] = useState<SelectionModel>(emptySelection);
  const [budgetNotice, setBudgetNotice] = useState(false);
  const [filterQuery, setFilterQuery] = useState('');
  const [filterKind, setFilterKind] = useState<ExplorerFilterKind>('all');
  const [showHidden, setShowHidden] = useState(true);
  const [scrollTop, setScrollTop] = useState(0);
  const [skeleton, setSkeleton] = useState(false);
  const [previewItem, setPreviewItem] = useState<ExplorerItem | null>(null);
  const [previewDoc, setPreviewDoc] = useState<DocOpenResponse | null>(null);
  const [previewStatus, setPreviewStatus] = useState<
    'idle' | 'loading' | 'ready' | 'error' | 'placeholder' | 'large'
  >('idle');
  const [previewZoomed, setPreviewZoomed] = useState(false);
  const [previewHidden, setPreviewHidden] = useState(initialScene?.previewHidden ?? false);
  const [sidebarOpen, setSidebarOpen] = useState(initialScene?.sidebarOpen ?? true);
  const [sidebarWidth, setSidebarWidth] = useState(initialScene?.sidebarWidth ?? 208);
  const [collapsedSections, setCollapsedSections] = useState<ReadonlySet<string>>(
    () => initialScene?.collapsedSections ?? new Set(),
  );
  const [previewWidthPct, setPreviewWidthPct] = useState(initialScene?.previewWidthPct ?? 42);
  const [viewOptionsOpen, setViewOptionsOpen] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [draggingResizer, setDraggingResizer] = useState<'sidebar' | 'preview' | null>(null);
  const sidebarUserToggledRef = useRef(initialScene?.sidebarUserToggled ?? false);
  const previewHiddenRef = useRef(false);
  previewHiddenRef.current = previewHidden;
  const [previewMs, setPreviewMs] = useState<number | null>(null);
  const [restoreMs, setRestoreMs] = useState<number | null>(null);
  const [viewportHeight, setViewportHeight] = useState(560);
  // EXP-04 navigation history: owned here, committed only on load success.
  const [navHistory, setNavHistory] = useState<NavHistory>(() => initialScene?.history ?? createNavHistory(uri));
  const navHistoryRef = useRef(navHistory);
  navHistoryRef.current = navHistory;
  const [navFailed, setNavFailed] = useState(false);
  const visitRef = useRef<ReturnType<typeof beginExplorerVisit> | null>(null);
  const paneFocused = useRef(isFocusedPane);
  paneFocused.current = isFocusedPane;
  useLayoutEffect(() => {
    visitRef.current = beginExplorerVisit(viewId);
  }, [viewId, uri]);
  useLayoutEffect(() => {
    visitRef.current?.remember({
      history: cancelPending(navHistory), sidebarOpen, sidebarWidth, collapsedSections,
      sidebarUserToggled: sidebarUserToggledRef.current, previewHidden, previewWidthPct, zoom,
    });
  }, [viewId, uri, navHistory, sidebarOpen, sidebarWidth, collapsedSections, previewHidden, previewWidthPct, zoom]);
  const quickAccess = useSyncExternalStore(subscribeQuickAccess, getQuickAccess);
  useEffect(() => {
    void loadQuickAccess();
  }, []);
  const [treeExpanded, setTreeExpanded] = useState<ReadonlySet<string>>(new Set());
  const [treeChildren, setTreeChildren] = useState<ReadonlyMap<string, { name: string; uri: string }[]>>(new Map());
  const [siblingMenu, setSiblingMenu] = useState<{ crumbUri: string; items: { name: string; uri: string }[] } | null>(null);
  const [addressOpen, setAddressOpen] = useState(false);
  const [addressText, setAddressText] = useState('');
  const [addressSuggestions, setAddressSuggestions] = useState<{ name: string; uri: string }[]>([]);
  const [addressInvalid, setAddressInvalid] = useState(false);
  const addressInputRef = useRef<HTMLInputElement | null>(null);
  const treeFetchSeqRef = useRef(0);

  useEffect(() => {
    setBranchUri(uri);
    columnSeqRef.current += 1;
    for (const id of columnRequestIdsRef.current) {
      void explorerClient.cancel(id).catch(() => {});
    }
    columnRequestIdsRef.current.clear();
  }, [uri]);
  useEffect(() => {
    const el = contentRef.current;
    if (!el) return;
    const measure = () => {
      const width = el.clientWidth || 960;
      setContentWidth(width);
      if (!sidebarUserToggledRef.current && width < 560) {
        setSidebarOpen(false);
      }
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const applyNavHistory = useCallback((next: NavHistory | null) => {
    if (!next) return false;
    navHistoryRef.current = next;
    setNavHistory(next);
    return true;
  }, []);

  /** Starts a navigation; history truncates only when the load succeeds. */
  const navigate = useCallback(
    (targetUri: string) => {
      if (lockedRootUri && !targetUri.startsWith(lockedRootUri) && onOpenDirectory) {
        onOpenDirectory(targetUri);
        return;
      }
      const next = beginNavigation(navHistoryRef.current, targetUri);
      if (!next) return;
      setNavFailed(false);
      setSiblingMenu(null);
      applyNavHistory(next);
      if (targetUri !== uri) onNavigate(viewId, targetUri);
    },
    [applyNavHistory, onNavigate, uri, viewId, lockedRootUri, onOpenDirectory],
  );
  const navigateRef = useRef(navigate);
  navigateRef.current = navigate;

  const goBack = useCallback(() => {
    const next = beginBack(navHistoryRef.current);
    if (!next?.pending) return;
    setNavFailed(false);
    applyNavHistory(next);
    onNavigate(viewId, next.pending.uri);
  }, [applyNavHistory, onNavigate, viewId]);

  const goForward = useCallback(() => {
    const next = beginForward(navHistoryRef.current);
    if (!next?.pending) return;
    setNavFailed(false);
    applyNavHistory(next);
    onNavigate(viewId, next.pending.uri);
  }, [applyNavHistory, onNavigate, viewId]);

  /** Bounded child-directory listing for tree/siblings/completion. Uses a
   *  throwaway snapshot identity so it never replaces the view snapshot;
   *  child URIs are constructed from the canonical parent URI + encoded
   *  name (logical parent semantics), never from a bare OS path. */
  const fetchChildDirs = useCallback(
    async (parentUri: string): Promise<{ name: string; uri: string }[]> => {
      const seq = ++treeFetchSeqRef.current;
      const { meta: treeMeta } = await explorerClient.snapshotOpen({
        uri: parentUri,
        viewId: `tree-${viewId}-${seq}`,
        generation: seq,
        locale,
        foldersOnly: true,
      });
      try {
        const window = await explorerClient.snapshotWindow(treeMeta.snapshot_id, 0, 2000, {
          filterKind: 'folders',
        });
        const dirs: { name: string; uri: string }[] = [];
        for (const item of window.items) {
          if (item.uri) dirs.push({ name: item.name, uri: item.uri });
          else if (parentUri.startsWith('disk://')) {
            const resolved = await explorerClient
              .snapshotResolve(treeMeta.snapshot_id, item.name)
              .catch(() => null);
            if (resolved?.item?.uri) dirs.push({ name: item.name, uri: resolved.item.uri });
          } else {
            dirs.push({
              name: item.name,
              uri: logicalChildUri(parentUri, item.name),
            });
          }
        }
        return dirs;
      } finally {
        void explorerClient.snapshotClose(treeMeta.snapshot_id).catch(() => {});
      }
    },
    [locale, viewId],
  );

  const toggleTreeNode = useCallback(
    (nodeUri: string) => {
      setTreeExpanded((prev) => {
        const next = new Set(prev);
        if (next.has(nodeUri)) next.delete(nodeUri);
        else next.add(nodeUri);
        return next;
      });
      if (!treeChildren.has(nodeUri)) {
        void fetchChildDirs(nodeUri)
          .then((dirs) =>
            setTreeChildren((prev) => new Map(prev).set(nodeUri, dirs)),
          )
          .catch(() =>
            setTreeChildren((prev) => new Map(prev).set(nodeUri, [])),
          );
      }
    },
    [fetchChildDirs, treeChildren],
  );

  const [cacheVersion, setCacheVersion] = useState(0);
  const searchHitsRef = useRef<ExplorerSearchHit[]>([]);

  const generationRef = useRef(0);
  const snapshotIdRef = useRef(0);
  const requestIdRef = useRef(0);
  const cacheRef = useRef(new Map<number, ExplorerItem[]>());
  // The map identity also scopes outstanding keyboard requests to one sort/filter order.
  const inflightRef = useRef(new Map<number, Promise<void>>());
  const focusKeyRef = useRef<string | null>(null);
  const anchorIndexRef = useRef(0);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const filterInputRef = useRef<HTMLInputElement | null>(null);
  const composingRef = useRef(false);
  const authRef = useRef<AuthorizationState>({
    generation: '0:0', recentEpoch: 0, volumeGeneration: 0, privacy: true,
  });
  const focusZoneRef = useRef<'list' | 'filter'>('list');
  const previewGenRef = useRef(0);
  const previewTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const previewDocRef = useRef<DocOpenResponse | null>(null);
  previewDocRef.current = previewDoc;
  const previewZoomedRef = useRef(false);
  previewZoomedRef.current = previewZoomed;
  const previewItemRef = useRef<ExplorerItem | null>(null);
  previewItemRef.current = previewItem;
  // Content generation of the previewed item (EXP-08): reselection
  // after the file changed on disk reopens instead of showing stale.
  const previewGenerationRef = useRef<string | null>(null);

  // Report preview demand tier (EXP-08) aggregated across all directory panes.
  useEffect(() => {
    reportViewPreviewDoc(viewId, previewDoc?.doc_id ?? null);
    return () => {
      reportViewPreviewDoc(viewId, null);
    };
  }, [viewId, previewDoc]);
  const sceneRef = useRef({ meta, density, scrollTop, viewMode, gridScrollTop });
  sceneRef.current = { meta, density, scrollTop, viewMode, gridScrollTop };
  const uriRef = useRef(uri);
  uriRef.current = uri;
  const stateRef = useRef({
    viewTotal, focusIndex, selection, sortKey, sortDesc, filterQuery, filterKind, showHidden,
  });
  stateRef.current = {
    viewTotal, focusIndex, selection, sortKey, sortDesc, filterQuery, filterKind, showHidden,
  };
  const filterActive = filterQuery.trim() !== '' || filterKind !== 'all';
  const parsedFilter = useMemo(() => parseFilterQuery(filterQuery), [filterQuery]);

  const rowHeight = Math.round(ROW_HEIGHT[density] * zoom);
  // Changing density/zoom must not recreate the directory loader or re-read the old
  // preferences while the new per-directory value is still being written.
  const rowHeightRef = useRef(rowHeight);
  rowHeightRef.current = rowHeight;
  const gridCols = Math.max(1, Math.floor(contentWidth / GRID_CARD_WIDTH));
  const gridRowHeight = Math.round(148 * zoom);
  const gridLayout = useRef({ gridCols, gridRowHeight });
  gridLayout.current = { gridCols, gridRowHeight };

  const itemAt = useCallback((index: number): ExplorerItem | null => {
    const chunk = cacheRef.current.get(Math.floor(index / EXPLORER_WINDOW_CHUNK));
    return chunk?.[index % EXPLORER_WINDOW_CHUNK] ?? null;
  }, []);

  const fetchChunk = useCallback(
    (chunkIndex: number, applySort?: boolean): Promise<void> => {
      const snapshotId = snapshotIdRef.current;
      if (!snapshotId || cacheRef.current.has(chunkIndex)) return Promise.resolve();
      const requests = inflightRef.current;
      const pending = requests.get(chunkIndex);
      if (pending) return pending;
      const generation = generationRef.current;
      const isCurrent = () => generation === generationRef.current &&
        snapshotId === snapshotIdRef.current && requests === inflightRef.current;
      const request = explorerClient.snapshotWindow(
        snapshotId,
        chunkIndex * EXPLORER_WINDOW_CHUNK,
        EXPLORER_WINDOW_CHUNK,
        {
          sortKey: stateRef.current.sortKey,
          sortDesc: stateRef.current.sortDesc,
          filterQuery: stateRef.current.filterQuery,
          filterKind: stateRef.current.filterKind,
          showHidden: stateRef.current.showHidden,
          ...(applySort !== undefined ? { applySort } : {}),
        },
      ).then((window) => {
        if (!isCurrent()) return;
        cacheRef.current.set(chunkIndex, window.items);
        // EXP-10: publish already-loaded items for Ctrl+K unified find.
        // Bounded windows only; typing in the palette never scans.
        registerLoadedFiles(
          viewId,
          uriRef.current,
          [...cacheRef.current.values()].flat(),
        );
        setViewTotal(window.view_total ?? window.total_known);
        setSortState(window.sort_state ?? 'stable');
        setCacheVersion((v) => v + 1);
      }).catch(() => {
        if (isCurrent()) setError(true);
      }).finally(() => requests.delete(chunkIndex));
      requests.set(chunkIndex, request);
      return request;
    },
    [viewId],
  );

  const ensureRange = useCallback(
    (start: number, end: number) => {
      const first = Math.max(0, Math.floor(start / EXPLORER_WINDOW_CHUNK));
      const last = Math.floor(Math.max(start, end - 1) / EXPLORER_WINDOW_CHUNK);
      for (let chunk = first; chunk <= last; chunk += 1) void fetchChunk(chunk);
    },
    [fetchChunk],
  );

  const scrollToIndex = useCallback(
    (index: number) => {
      const el = scrollRef.current;
      if (!el) return;
      const grid = columnStateRef.current.viewMode === 'grid';
      const { gridCols, gridRowHeight } = gridLayout.current;
      const rowHeight = grid ? gridRowHeight : rowHeightRef.current;
      const top = (grid ? Math.floor(index / gridCols) : index) * rowHeight;
      const padding = el.firstElementChild instanceof HTMLElement ? el.firstElementChild.offsetTop : 0;
      if (top < el.scrollTop) el.scrollTop = top;
      else if (top + rowHeight + padding > el.scrollTop + el.clientHeight) {
        el.scrollTop = top + rowHeight + padding - el.clientHeight;
      }
      if (grid) setGridScrollTop(el.scrollTop);
      else setScrollTop(el.scrollTop);
    },
    [],
  );

  /** After a re-sort, restore focus by position key, never by row number. */
  const restoreFocusByKey = useCallback(
    async (
      key: string | null,
      nextSortKey: ExplorerSortKey,
      nextSortDesc: boolean,
      nextFilterQuery = stateRef.current.filterQuery,
      nextFilterKind = stateRef.current.filterKind,
      nextShowHidden = stateRef.current.showHidden,
    ) => {
      cacheRef.current.clear();
      const requests = new Map<number, Promise<void>>();
      inflightRef.current = requests;
      const snapshotId = snapshotIdRef.current;
      let index = 0;
      if (key && snapshotIdRef.current) {
        try {
          const located = await explorerClient.snapshotLocate(snapshotIdRef.current, key, {
            sortKey: nextSortKey,
            sortDesc: nextSortDesc,
            filterQuery: nextFilterQuery,
            filterKind: nextFilterKind,
            showHidden: nextShowHidden,
          });
          if (requests !== inflightRef.current || snapshotId !== snapshotIdRef.current) return;
          setViewTotal(located.view_total);
          setSortState(located.sort_state ?? 'stable');
          if (located.index !== null) index = located.index;
        } catch {
          /* keep index 0; selection keys are untouched either way */
        }
      }
      if (requests !== inflightRef.current || snapshotId !== snapshotIdRef.current) return;
      setFocusIndex(index);
      anchorIndexRef.current = index;
      if (!key) {
        // No anchor key: still refresh view_total under the new filter.
        await fetchChunk(0);
        if (requests !== inflightRef.current || snapshotId !== snapshotIdRef.current) return;
      }
      ensureRange(index, index + EXPLORER_WINDOW_CHUNK);
      scrollToIndex(index);
      setCacheVersion((v) => v + 1);
    },
    [ensureRange, fetchChunk, scrollToIndex],
  );

  // Enumerating known folders may touch redirected devices. It must never
  // gate a local scan, and a cached sidebar is not authorization evidence.
  const loadLocations = useCallback((refresh = false) => {
    const generation = generationRef.current;
    void explorerClient.locations(refresh).then(locs => {
      if (generation !== generationRef.current) return;
      setLocations(locs);
      const auth = authRef.current;
      if (locs.volume_generation > auth.volumeGeneration) {
        authRef.current = {
          ...auth, volumeGeneration: locs.volume_generation,
          generation: `${auth.recentEpoch}:${locs.volume_generation}`,
        };
      }
    }).catch(() => {});
  }, []);

  const fetchAuthorization = useCallback(async (): Promise<AuthorizationState> => {
    const generation = generationRef.current;
    const history = await docClient.historyGet().catch(() => null);
    const recentEpoch = history?.recent_epoch ?? authRef.current.recentEpoch;
    const volumeGeneration = authRef.current.volumeGeneration;
    const auth: AuthorizationState = {
      generation: `${recentEpoch}:${volumeGeneration}`,
      recentEpoch,
      volumeGeneration,
      privacy: !history?.record_recent_files,
    };
    if (generation !== generationRef.current) return auth;
    authRef.current = auth;
    // Clear-history epoch / privacy prunes recent locations; pinned
    // directories survive both (EXP-09).
    updateQuickAccess(state => pruneRecent(state, { privacy: auth.privacy, epoch: auth.recentEpoch }));
    return auth;
  }, []);

  /** Revalidation with the 1s hide deadline (EXP-06a). Timeout hides
   *  stale names; `changed` (EXP-06) triggers an in-place rescan. */
  const revalidate = useCallback(
    async (snapshotId: number) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const invalid = { valid: false, changed: false, volume_generation: -1 };
      const timeout = new Promise<typeof invalid>((resolve) => {
        timer = setTimeout(() => resolve(invalid), 1000);
      });
      try {
        return await Promise.race([
          explorerClient.snapshotRevalidate(snapshotId).catch(() => invalid),
          timeout,
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    },
    [],
  );

  const closePreviewDoc = useCallback(() => {
    const doc = previewDocRef.current;
    if (doc) {
      previewDocRef.current = null;
      void docClient.docClose(doc.doc_id).catch(() => {});
    }
    setPreviewDoc(null);
  }, []);

  const cancelPreviewRequest = useCallback(() => {
    previewGenRef.current += 1;
    if (previewTimerRef.current !== null) clearTimeout(previewTimerRef.current);
    previewTimerRef.current = null;
  }, []);

  const resetPreview = useCallback(() => {
    cancelPreviewRequest();
    previewGenerationRef.current = null;
    pinnedPreviewRef.current = null;
    setPinnedPreview(null);
    setPinnedNotice(false);
    setPreviewZoomed(false);
    setPreviewItem(null);
    setPreviewStatus('idle');
    closePreviewDoc();
  }, [cancelPreviewRequest, closePreviewDoc]);

  const withdraw = useCallback(() => {
    // Authorization lost: names come down immediately, cache dropped.
    resetPreview();
    clearLoadedFiles(viewId);
    searchGenRef.current++;
    if (searchIdRef.current !== null) {
      void explorerClient.searchCancel(searchIdRef.current).catch(() => {});
      searchIdRef.current = null;
    }
    searchHitsRef.current = [];
    setSearchHits([]);
    setSearchStats(null);
    setRecursive(false);
    setSelection(clearSelection());
    focusKeyRef.current = null;
    columnSeqRef.current++;
    setColumnItems(new Map());
    setColumnSelection(new Map());
    if (snapshotIdRef.current) {
      void explorerClient.snapshotClose(snapshotIdRef.current).catch(() => {});
      snapshotIdRef.current = 0;
    }
    cacheRef.current.clear();
    setMeta(null);
    setViewTotal(0);
    setSkeleton(false);
    setError(true);
    setLoading(false);
  }, [resetPreview, viewId]);

  /**
   * Reselection preview (EXP-08a): placeholder/reparse precheck before
   * any content read (never recalls cloud files), size budget card,
   * then an isolated preview open through the limiter. The preview doc
   * never enters tabs/recent/progress/closed stack/snapshot.
   */
  const openPreview = useCallback(
    async (item: ExplorerItem, force = false) => {
      cancelPreviewRequest();
      const generation = previewGenRef.current;
      const snapshotId = snapshotIdRef.current;
      setPreviewItem(item);
      if (previewHiddenRef.current) {
        closePreviewDoc();
        setPreviewStatus('idle');
        return;
      }
      if (item.kind === 'directory' || item.kind === 'volume') {
        closePreviewDoc();
        setPreviewStatus('idle');
        return;
      }
      if (item.attrs.cloud_placeholder || item.attrs.offline || item.attrs.unknown) {
        closePreviewDoc();
        setPreviewStatus('placeholder');
        return;
      }
      if (!force && item.size_bytes !== null && item.size_bytes > 256 * 1024 * 1024) {
        closePreviewDoc();
        setPreviewStatus('large');
        return;
      }
      setPreviewStatus('loading');
      const started = performance.now();
      const outcome = await requestPreviewOpen(viewId, async () => {
        if (generation !== previewGenRef.current) return null;
        let itemUri = item.uri;
        if (!itemUri && snapshotId) {
          const resolved = await explorerClient.snapshotResolve(
            snapshotId,
            item.name,
          );
          if (generation !== previewGenRef.current) return null;
          itemUri = resolved.item?.uri ?? null;
          // Reparse target recheck: an unresolved link target is
          // metadata-only, never an automatic read through it.
          const attrs = resolved.item?.attrs;
          if (attrs?.unknown || attrs?.cloud_placeholder || attrs?.offline) return null;
        }
        if (!itemUri) return null;
        return docClient.docOpen(itemUri, {
          // Preview opens are isolated from history. Reuse the visit's policy epoch.
          recentEpoch: authRef.current.recentEpoch || 1,
          preview: true,
        });
      });
      if (outcome.status === 'superseded') return;
      if (generation !== previewGenRef.current) {
        if (outcome.status === 'opened' && outcome.value) {
          void docClient.docClose(outcome.value.doc_id).catch(() => {});
        }
        return;
      }
      if (outcome.status === 'failed' || !outcome.value) {
        closePreviewDoc();
        setPreviewStatus('error');
        return;
      }
      const previous = previewDocRef.current;
      const doc = { ...outcome.value, preview: true };
      previewDocRef.current = doc;
      setPreviewDoc(doc);
      setPreviewStatus('ready');
      setPreviewMs(performance.now() - started);
      if (previous && previous.doc_id !== doc.doc_id) {
        void docClient.docClose(previous.doc_id).catch(() => {});
      }
    },
    [cancelPreviewRequest, closePreviewDoc, viewId],
  );

  /** Metadata follows the selection immediately. Only the settled item reads bytes. */
  const schedulePreview = useCallback(
    (item: ExplorerItem | null, delay = CLICK_PREVIEW_DELAY_MS) => {
      // EXP-15: while pinned, reselection moves only the list selection.
      if (
        pinnedPreviewRef.current &&
        item &&
        item.name !== pinnedPreviewRef.current.name
      ) {
        return;
      }
      cancelPreviewRequest();
      if (!item) {
        setPreviewItem(null);
        closePreviewDoc();
        setPreviewStatus('idle');
        return;
      }
      // Title/metadata update at once; the old body comes down. A
      // changed content generation (size/mtime) forces a fresh open
      // instead of reusing the stale preview body (EXP-08).
      const generation = JSON.stringify([item.uri, item.name, item.size_bytes, item.modified_at]);
      if (previewGenerationRef.current === generation && previewDocRef.current) return;
      previewGenerationRef.current = generation;
      closePreviewDoc();
      setPreviewZoomed(false);
      setPreviewItem(item);
      if (item.kind !== 'file' || previewHiddenRef.current) {
        setPreviewStatus('idle');
      } else if (!delay || item.attrs.cloud_placeholder || item.attrs.offline || item.attrs.unknown) {
        void openPreview(item);
      } else {
        setPreviewStatus('idle');
        previewTimerRef.current = setTimeout(() => void openPreview(item), delay);
      }
    },
    [cancelPreviewRequest, closePreviewDoc, openPreview],
  );

  const restoreSession = useCallback(
    async (cached: CachedExplorerSession, generation: number) => {
      const started = performance.now();
      snapshotIdRef.current = cached.snapshotId;
      cacheRef.current.clear();
      inflightRef.current = new Map();
      setMeta(cached.meta);
      setViewTotal(cached.meta.view_total ?? cached.meta.total_known);
      setSortState(cached.meta.sort_state ?? 'stable');
      setSortKey(cached.sortKey);
      setSortDesc(cached.sortDesc);
      setFilterQuery(cached.filterQuery);
      if (cached.recursiveSearch) setRecursive(true);
      setFilterKind(cached.filterKind);
      setShowHidden(cached.showHidden ?? true);
      setDensity(cached.density);
      setViewMode(cached.viewMode ?? 'list');
      setGridScrollTop(cached.gridScrollTop ?? 0);
      setSelection(cached.selection);
      setFocusIndex(cached.focusIndex);
      anchorIndexRef.current = cached.focusIndex;
      focusKeyRef.current = cached.focusKey;
      focusZoneRef.current = cached.focusZone;
      stateRef.current = {
        ...stateRef.current,
        sortKey: cached.sortKey,
        sortDesc: cached.sortDesc,
        filterQuery: cached.filterQuery,
        filterKind: cached.filterKind,
        showHidden: cached.showHidden ?? true,
        selection: cached.selection,
        focusIndex: cached.focusIndex,
      };
      setScrollTop(cached.scrollTop);
      setSkeleton(false);
      setLoading(false);
      await fetchChunk(Math.floor(cached.focusIndex / EXPLORER_WINDOW_CHUNK));
      if (generation !== generationRef.current) return;
      if (paneFocused.current && cached.focusZone === 'filter') filterInputRef.current?.focus();
      else if (paneFocused.current && document.activeElement?.getAttribute('role') === 'tab') {
        scrollRef.current?.focus({ preventScroll: true });
      }
      const focusItem = itemAt(cached.focusIndex);
      if (cached.pinnedPreview) {
        // EXP-15: reopen the pinned preview by record; a changed
        // content generation returns to the first screen with a notice
        // (no temporary position is migrated across versions).
        setPinnedPreview(cached.pinnedPreview);
        pinnedPreviewRef.current = cached.pinnedPreview;
        const resolved = await explorerClient
          .snapshotResolve(cached.snapshotId, cached.pinnedPreview.name)
          .catch(() => null);
        if (generation !== generationRef.current || pinnedPreviewRef.current !== cached.pinnedPreview) return;
        const pinnedItem = resolved?.item;
        if (pinnedItem) {
          const version = `${pinnedItem.name}|${pinnedItem.size_bytes ?? ''}|${pinnedItem.modified_at ?? ''}`;
          if (version !== cached.pinnedPreview.generation) {
            setPinnedNotice(true);
            const nextPin = { name: pinnedItem.name, generation: version };
            setPinnedPreview(nextPin);
            pinnedPreviewRef.current = nextPin;
          }
          schedulePreview(pinnedItem, 0);
        } else {
          setPinnedNotice(true);
          setPinnedPreview(null);
          pinnedPreviewRef.current = null;
          if (focusItem && cached.selection.keys.has(focusItem.name)) schedulePreview(focusItem);
        }
      } else if (focusItem && cached.selection.keys.has(focusItem.name)) schedulePreview(focusItem);
      // Name-restore time, reported separately from skeleton time.
      setRestoreMs(performance.now() - started);
    },
    [fetchChunk, itemAt, schedulePreview],
  );

  const loadFresh = useCallback(
    async (generation: number) => {
      const requestId = nextEngineRequestId();
      requestIdRef.current = requestId;
      let nextMeta: ExplorerSnapshotMeta;
      try {
        ({ meta: nextMeta } = await explorerClient.snapshotOpen({
          uri,
          // Per-directory snapshot identity: navigating away and back must
          // not let the engine replace the cached snapshot (EXP-04/06).
          viewId: `${viewId}\n${uri}`,
          generation,
          requestId,
          locale,
        }));
      } finally {
        if (requestIdRef.current === requestId) requestIdRef.current = 0;
      }
      if (generation !== generationRef.current) {
        void explorerClient.snapshotClose(nextMeta.snapshot_id).catch(() => {});
        return;
      }
      // The previous directory's snapshot stays alive in the session
      // cache for back/forward restore; eviction closes it.
      snapshotIdRef.current = nextMeta.snapshot_id;
      cacheRef.current.clear();
      inflightRef.current = new Map();
      setMeta(nextMeta);
      setViewTotal(nextMeta.view_total ?? nextMeta.total_known);
      setSortState(nextMeta.sort_state ?? 'stable');
      setSortKey(nextMeta.sort_key ?? 'name');
      setSortDesc(nextMeta.sort_desc ?? false);
      setFocusIndex(0);
      anchorIndexRef.current = 0;
      focusKeyRef.current = null;
      setSelection(clearSelection());
      setFilterQuery('');
      setFilterKind('all');
      stateRef.current = { ...stateRef.current, filterQuery: '', filterKind: 'all' };
      setScrollTop(0);
      setGridScrollTop(0);
      if (scrollRef.current) scrollRef.current.scrollTop = 0;
      // Large directories show the labelled temporary order first frame.
      await fetchChunk(0, nextMeta.sort_state === 'temporary' ? false : undefined);
      if (generation !== generationRef.current) return;
      // A focus anchor is not a selection. Passing through a folder is metadata-only.
      focusKeyRef.current = itemAt(0)?.name ?? null;
    },
    [uri, viewId, locale, fetchChunk, itemAt],
  );

  /** EXP-06: rescan in place after a detected change (or manual
   *  refresh), preserving sort/filter/selection/focus by position key. */
  const refreshPreservingScene = useCallback(async () => {
    const generation = generationRef.current;
    const requestId = nextEngineRequestId();
    requestIdRef.current = requestId;
    let nextMeta: ExplorerSnapshotMeta;
    try {
      ({ meta: nextMeta } = await explorerClient.snapshotOpen({
        uri,
        viewId: `${viewId}\n${uri}`,
        generation,
        requestId,
        locale,
      }));
    } finally {
      if (requestIdRef.current === requestId) requestIdRef.current = 0;
    }
    if (generation !== generationRef.current) {
      void explorerClient.snapshotClose(nextMeta.snapshot_id).catch(() => {});
      return;
    }
    snapshotIdRef.current = nextMeta.snapshot_id;
    setMeta(nextMeta);
    setSortState(nextMeta.sort_state ?? 'stable');
    await restoreFocusByKey(
      focusKeyRef.current,
      stateRef.current.sortKey,
      stateRef.current.sortDesc,
    );
  }, [uri, viewId, locale, restoreFocusByKey]);

  const load = useCallback(async () => {
    // External activation (locate/return-to-source/open) of a different
    // directory counts as a new navigation, still commit-on-success.
    if (uri !== navCurrentUri(navHistoryRef.current) && navHistoryRef.current.pending?.uri !== uri) {
      applyNavHistory(beginNavigation(navHistoryRef.current, uri));
    }
    const generation = ++generationRef.current;
    setError(false);
    setBudgetNotice(false);
    if (requestIdRef.current) void explorerClient.cancel(requestIdRef.current).catch(() => {});
    const cached = peekExplorerSession(viewId, uri);
    const visit = visitRef.current;
    const recordLocation = () => {
      if (!visit?.isCurrent()) return;
      const { privacy, recentEpoch } = authRef.current;
      const now = Date.now();
      updateQuickAccess(state => noteRecent(state, uri, { privacy, epoch: recentEpoch, now }));
    };
    try {
      loadLocations();
      const authorization = fetchAuthorization();
      setLoading(true);
      setSkeleton(cached?.tier === 'other');
      // Start the snapshot immediately. Revisit checks run in parallel with
      // history policy; only a matching live target can restore cached names.
      const [auth, check] = await Promise.all([
        authorization,
        cached ? revalidate(cached.snapshotId) : loadFresh(generation).then(() => null),
      ]);
      if (generation !== generationRef.current) return;
      if (auth.privacy) {
        // Privacy switch on: every cached name comes down at once.
        clearExplorerSessions(null, (evicted) => {
          void explorerClient.snapshotClose(evicted.snapshotId).catch(() => {});
        });
      }
      if (cached && check) {
        const current = {
          ...auth, volumeGeneration: check.volume_generation,
          generation: `${auth.recentEpoch}:${check.volume_generation}`,
        };
        authRef.current = current;
        const retained = takeExplorerSession(viewId, uri);
        if (check.valid && check.volume_generation !== cached.authorization.volumeGeneration) {
          loadLocations(true);
        }
        if (retained === cached && check.valid && decideRestore(cached, current) !== 'drop') {
          await restoreSession(cached, generation);
          if (generation !== generationRef.current) return;
          if (check.changed) void refreshPreservingScene().catch(() => {
            if (generation === generationRef.current) withdraw();
          });
        } else {
          if (retained) void explorerClient.snapshotClose(retained.snapshotId).catch(() => {});
          setSkeleton(false);
          setLoading(true);
          await loadFresh(generation);
        }
      }
      if (generation === generationRef.current) {
        applyNavHistory(commitPending(navHistoryRef.current, uri));
        recordLocation();
      }
    } catch {
      if (generation === generationRef.current) {
        // Failed/cancelled navigation never swallows history: clear the
        // pending target and return to the committed entry.
        const history = navHistoryRef.current;
        const wasPending = history.pending?.uri === uri;
        applyNavHistory(failPending(history, uri));
        if (wasPending && navCurrentUri(history) !== uri) {
          setNavFailed(true);
          onNavigate(viewId, navCurrentUri(history));
          return;
        }
        withdraw();
      }
    } finally {
      if (generation === generationRef.current) setLoading(false);
    }
  }, [uri, viewId, loadLocations, fetchAuthorization, loadFresh, restoreSession, revalidate, refreshPreservingScene, withdraw, applyNavHistory, onNavigate]);

  /** EXP-19: every change hint (focus/visibility/reactivate/manual,
   *  future watcher events) coalesces into one revalidation; a changed
   *  directory rescans preserving selection/viewport by position key
   *  and shows a directory-specific notice (separate from document
   *  change notices). */
  const handleDirectoryChangeHint = useCallback(
    async (event: DirectoryChangeEvent) => {
      if (event.uri !== uri || !snapshotIdRef.current) return;
      const generation = generationRef.current;
      await refreshCoalescerRef.current
        .run(async () => {
          loadLocations(true);
          const [, check] = await Promise.all([fetchAuthorization(), revalidate(snapshotIdRef.current)]);
          if (generation !== generationRef.current) return;
          if (!check.valid) {
            withdraw();
          } else if (check.changed) {
            await refreshPreservingScene();
            setDirChangedNotice(true);
          }
        })
        .catch(() => {
          if (generation === generationRef.current) withdraw();
        });
    },
    [uri, loadLocations, fetchAuthorization, revalidate, withdraw, refreshPreservingScene],
  );
  const changeHintRef = useRef(handleDirectoryChangeHint);
  changeHintRef.current = handleDirectoryChangeHint;

  /** Refresh: revalidate authorization, rescan preserving the scene;
   *  a directory that vanished falls back to the error state. Bursts
   *  coalesce and transient failures retry (EXP-19). */
  const refresh = useCallback(async () => {
    const generation = generationRef.current;
    try {
      await refreshCoalescerRef.current.run(async () => {
        loadLocations(true);
        await fetchAuthorization();
        if (generation !== generationRef.current) return;
        await refreshPreservingScene();
      });
      if (generation !== generationRef.current) return;
      setError(false);
      setDirChangedNotice(false);
    } catch {
      if (generation === generationRef.current) withdraw();
    }
  }, [loadLocations, fetchAuthorization, refreshPreservingScene, withdraw]);

  useEffect(() => {
    const visit = visitRef.current;
    void load();
    return () => {
      generationRef.current += 1;
      const pin = pinnedPreviewRef.current;
      resetPreview();
      columnSeqRef.current += 1;
      if (requestIdRef.current) void explorerClient.cancel(requestIdRef.current).catch(() => {});
      // Switching away caches the scene (EXP-06a) instead of closing the
      // snapshot; privacy mode clears on switch-away. Tab close clears
      // through clearExplorerSessions in the shell.
      const scene = sceneRef.current;
      if (snapshotIdRef.current && scene.meta && visit?.isCurrent() && !authRef.current.privacy) {
        const state = stateRef.current;
        saveExplorerSession(
          {
            viewId,
            uri,
            snapshotId: snapshotIdRef.current,
            meta: scene.meta,
            sortKey: state.sortKey,
            sortDesc: state.sortDesc,
            filterQuery: state.filterQuery,
            filterKind: state.filterKind,
            showHidden: state.showHidden,
            density: scene.density,
            focusKey: focusKeyRef.current,
            focusIndex: state.focusIndex,
            selection: state.selection,
            scrollTop: scene.scrollTop,
            gridScrollTop: scene.gridScrollTop,
            viewMode: scene.viewMode,
            focusZone: focusZoneRef.current,
            tier: sourceTier(uri),
            authorization: authRef.current,
            savedAt: Date.now(),
            pinnedPreview: pin,
            recursiveSearch: recursiveRef.current,
          },
          (evicted) => {
            void explorerClient.snapshotClose(evicted.snapshotId).catch(() => {});
          },
        );
      } else if (snapshotIdRef.current) {
        void explorerClient.snapshotClose(snapshotIdRef.current).catch(() => {});
      }
      snapshotIdRef.current = 0;
      inflightRef.current = new Map();
    };
  }, [load, uri, viewId, resetPreview]);

  // Focus return revalidates authorization (external revocation and
  // volume removal are discovered here when no signal fired).
  useEffect(() => {
    const onFocus = () => {
      void changeHintRef.current({ uri, source: 'focus' });
    };
    const onVisibility = () => {
      if (document.visibilityState === 'visible') {
        void changeHintRef.current({ uri, source: 'visibility' });
      }
    };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [uri]);

  // EXP-20: load display prefs for this directory (per-directory
  // override wins, else global) and persist edits to the chosen scope.
  useEffect(() => {
    let alive = true;
    prefsLoadedForRef.current = null;
    restoredFromCacheRef.current = peekExplorerSession(viewId, uri) !== null;
    void systemClient
      .prefsGet(DISPLAY_PREFS_KEY)
      .catch(() => null)
      .then((raw) => {
        if (!alive) return;
        const store = parseDisplayPrefsStore(raw);
        prefsStoreRef.current = store;
        const { prefs, scope } = resolveDisplayPrefs(store, uri);
        setPrefScope(scope);
        if (!restoredFromCacheRef.current) {
          setViewMode(prefs.viewMode);
          setDensity(prefs.density);
          const validSortKey: ExplorerSortKey =
            prefs.sortKey === 'modified' || prefs.sortKey === 'size' || prefs.sortKey === 'kind'
              ? prefs.sortKey
              : 'name';
          const changed =
            validSortKey !== stateRef.current.sortKey ||
            prefs.sortDesc !== stateRef.current.sortDesc ||
            prefs.showHidden !== stateRef.current.showHidden;
          setSortKey(validSortKey);
          setSortDesc(prefs.sortDesc);
          setShowHidden(prefs.showHidden);
          stateRef.current = {
            ...stateRef.current,
            sortKey: validSortKey,
            sortDesc: prefs.sortDesc,
            showHidden: prefs.showHidden,
          };
          if (changed && snapshotIdRef.current) {
            void restoreFocusByKey(
              focusKeyRef.current,
              validSortKey,
              prefs.sortDesc,
              stateRef.current.filterQuery,
              stateRef.current.filterKind,
              prefs.showHidden,
            );
          }
        }
        prefsLoadedForRef.current = uri;
      });
    return () => {
      alive = false;
    };
  }, [uri, viewId, restoreFocusByKey]);

  useEffect(() => {
    if (prefsLoadedForRef.current !== uri || !prefsStoreRef.current) return;
    const next = withDisplayPrefs(prefsStoreRef.current, prefScope, uri, {
      viewMode,
      density,
      sortKey,
      sortDesc,
      showHidden,
    });
    prefsStoreRef.current = next;
    void systemClient.prefsSet(DISPLAY_PREFS_KEY, next).catch(() => {});
  }, [uri, prefScope, viewMode, density, sortKey, sortDesc, showHidden]);

  // Stabilize a large directory's temporary order after the first frame.
  useEffect(() => {
    if (loading || sortState !== 'temporary' || !meta) return;
    void restoreFocusByKey(focusKeyRef.current, sortKey, sortDesc);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loading, sortState, meta]);


  // explorer.locate: select the requested position key once loaded.
  const locateDoneSeqRef = useRef(0);
  useEffect(() => {
    if (!locateKey || !locateSeq || locateDoneSeqRef.current === locateSeq) return;
    if (loading || !meta || !snapshotIdRef.current) return;
    locateDoneSeqRef.current = locateSeq;
    void (async () => {
      try {
        const located = await explorerClient.snapshotLocate(snapshotIdRef.current, locateKey, {
          sortKey: stateRef.current.sortKey,
          sortDesc: stateRef.current.sortDesc,
          filterQuery: '',
          filterKind: 'all',
        });
        if (located.index === null) return;
        if (stateRef.current.filterQuery || stateRef.current.filterKind !== 'all') {
          applyFilter('', 'all');
        }
        setFocusIndex(located.index);
        anchorIndexRef.current = located.index;
        focusKeyRef.current = locateKey;
        applySelection(selectSingle(stateRef.current.selection, locateKey));
        ensureRange(located.index, located.index + 1);
        await fetchChunk(Math.floor(located.index / EXPLORER_WINDOW_CHUNK));
        scrollToIndex(located.index);
        const item = itemAt(located.index);
        if (item) schedulePreview(item);
        scrollRef.current?.focus();
      } catch {
        /* locate is best-effort; the directory itself is open */
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [locateKey, locateSeq, loading, meta]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const measure = () => setViewportHeight(el.clientHeight || 560);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [loading, viewMode, skeleton, error, viewTotal === 0]);

  // The scroller may not exist yet when the cached window resolves. Apply
  // the saved viewport after the surface mounts, before the first paint.
  useLayoutEffect(() => {
    if (loading || skeleton || error || !scrollRef.current) return;
    const scene = sceneRef.current;
    scrollRef.current.scrollTop = scene.viewMode === 'grid' ? scene.gridScrollTop : scene.scrollTop;
  }, [loading, skeleton, error, viewMode, meta?.snapshot_id]);

  // A new directory replaces the old list DOM. Restore keyboard focus only
  // for the foreground pane, never over an input, menu or another pane.
  useEffect(() => {
    if (loading || skeleton || error || !isFocusedPane || document.activeElement !== document.body) return;
    const surface = scrollRef.current ?? contentRef.current?.querySelector<HTMLElement>('[role=listbox]:last-child');
    surface?.focus({ preventScroll: true });
  }, [loading, skeleton, error, isFocusedPane, viewMode, uri, viewTotal === 0]);

  const gridVisibleStart = Math.max(
    0,
    Math.floor(gridScrollTop / gridRowHeight) * gridCols - gridCols,
  );
  const gridVisibleEnd = Math.min(
    viewTotal,
    gridVisibleStart + gridCols * (Math.ceil(viewportHeight / gridRowHeight) + 3),
  );
  const visibleStart = Math.max(0, Math.floor(scrollTop / rowHeight) - OVERSCAN_ROWS);
  const visibleEnd = Math.min(
    viewTotal,
    Math.ceil((scrollTop + viewportHeight) / rowHeight) + OVERSCAN_ROWS,
  );
  useEffect(() => {
    if (viewMode === 'list' && !loading && viewTotal > 0) ensureRange(visibleStart, visibleEnd);
  }, [viewMode, loading, viewTotal, visibleStart, visibleEnd, ensureRange]);

  useEffect(() => {
    if (viewMode === 'grid') ensureRange(gridVisibleStart, gridVisibleEnd);
  }, [viewMode, gridVisibleStart, gridVisibleEnd, ensureRange]);

  const applySelection = useCallback(
    (result: ReturnType<typeof selectSingle>) => {
      setSelection(result.selection);
      setBudgetNotice(!result.ok);
    },
    [],
  );

  const fetchKeys = useCallback(async (from: number, to: number): Promise<string[]> => {
    const keys: string[] = [];
    const snapshotId = snapshotIdRef.current;
    if (!snapshotId) return keys;
    for (let offset = from; offset <= to; offset += 1000) {
      const window = await explorerClient.snapshotWindow(
        snapshotId,
        offset,
        Math.min(1000, to - offset + 1),
        {
          sortKey: stateRef.current.sortKey,
          sortDesc: stateRef.current.sortDesc,
          filterQuery: stateRef.current.filterQuery,
          filterKind: stateRef.current.filterKind,
        },
      );
      keys.push(...window.items.map((item) => item.name));
    }
    return keys;
  }, []);

  const moveFocus = useCallback(
    async (nextIndex: number, extend: boolean) => {
      const { viewTotal: total, selection: current } = stateRef.current;
      if (total === 0) return;
      const index = Math.max(0, Math.min(total - 1, nextIndex));
      const requests = inflightRef.current;
      stateRef.current.focusIndex = index;
      setFocusIndex(index);
      scrollToIndex(index);
      let item = itemAt(index);
      if (!item) {
        await fetchChunk(Math.floor(index / EXPLORER_WINDOW_CHUNK));
        if (requests !== inflightRef.current || stateRef.current.focusIndex !== index) return;
        item = itemAt(index);
      }
      if (!item) return;
      focusKeyRef.current = item.name;
      schedulePreview(item, KEY_PREVIEW_DELAY_MS);
      if (extend && current.anchorKey !== null) {
        const from = Math.min(anchorIndexRef.current, index);
        const to = Math.max(anchorIndexRef.current, index);
        if (to - from + 1 > SELECTION_MAX_ITEMS) {
          setBudgetNotice(true);
          return;
        }
        const keys = await fetchKeys(from, to);
        if (requests !== inflightRef.current || stateRef.current.focusIndex !== index) return;
        applySelection(selectRange(current, keys, item.name));
      } else {
        anchorIndexRef.current = index;
        applySelection(selectSingle(current, item.name));
      }
    },
    [applySelection, fetchChunk, fetchKeys, itemAt, scrollToIndex, schedulePreview],
  );

  const openItem = useCallback(
    async (item: ExplorerItem) => {
      if (columnStateRef.current.viewMode === 'columns') columnSeqRef.current++;
      // Cancel the click's deferred preview before the first asynchronous resolve.
      const pending = !previewDocRef.current && previewItemRef.current?.name === item.name;
      if (pending) cancelPreviewRequest();
      const request = previewGenRef.current;
      const visit = generationRef.current;
      if (item.kind === 'directory') {
        navigateRef.current(item.uri ?? logicalChildUri(uri, item.name));
        return;
      }
      let itemUri = item.uri;
      if (!itemUri && snapshotIdRef.current) {
        const resolved = await explorerClient
          .snapshotResolve(snapshotIdRef.current, item.name)
          .catch(() => null);
        itemUri = resolved?.item?.uri ?? null;
      }
      if (visit !== generationRef.current) return;
      if (!itemUri) {
        if (pending && request === previewGenRef.current) setPreviewStatus('error');
        return;
      }
      if (item.kind === 'volume') {
        navigateRef.current(itemUri);
        return;
      }
      // Double-click/Enter promotion (EXP-08): reopen through the
      // formal path, close the preview only after success; failure
      // keeps the directory, selection and preview untouched. An
      // already-open formal instance is preferred by the shell and
      // keeps its reading position.
      const preview = previewDocRef.current;
      const promotion =
        preview && previewItemRef.current?.name === item.name
          ? { previewDocId: preview.doc_id, fingerprint: preview.fast_fingerprint }
          : undefined;
      const opened = await onOpenDocument(itemUri, { viewId, uri }, promotion);
      if (request !== previewGenRef.current) return;
      if (opened === false && pending) schedulePreview(item, 0);
      if (opened !== false && promotion) {
        previewGenRef.current += 1;
        closePreviewDoc();
        setPreviewItem(null);
        setPreviewStatus('idle');
        setPreviewZoomed(false);
      }
    },
    [cancelPreviewRequest, closePreviewDoc, onOpenDocument, schedulePreview, viewId, uri],
  );

  /** Middle-click: background tab, previous location untouched. */
  const openItemBackground = useCallback(
    async (item: ExplorerItem) => {
      if (!onOpenBackground) return;
      if (item.kind === 'directory') {
        onOpenBackground(item.uri ?? logicalChildUri(uri, item.name), 'directory');
        return;
      }
      let itemUri = item.uri;
      if (!itemUri && snapshotIdRef.current) {
        const resolved = await explorerClient
          .snapshotResolve(snapshotIdRef.current, item.name)
          .catch(() => null);
        itemUri = resolved?.item?.uri ?? null;
      }
      if (!itemUri) return;
      onOpenBackground(
        itemUri,
        item.kind === 'volume' ? 'directory' : 'document',
      );
    },
    [onOpenBackground, uri],
  );

  // EXP-11 multi-column browsing. Each column is a bounded window of a
  // throwaway snapshot; changing an ancestor bumps the generation so
  // in-flight requests for the old branch are revoked (cancelled and
  // discarded) instead of landing as stale columns.
  const fetchColumnItems = useCallback(
    async (dirUri: string, seq: number) => {
      const requestId = nextEngineRequestId();
      columnRequestIdsRef.current.add(requestId);
      let colMeta: ExplorerSnapshotMeta;
      try {
        ({ meta: colMeta } = await explorerClient.snapshotOpen({
          uri: dirUri,
          viewId: `col-${viewId}-${seq}`,
          generation: seq,
          requestId,
          locale,
        }));
      } catch {
        columnRequestIdsRef.current.delete(requestId);
        if (seq === columnSeqRef.current) {
          setColumnItems((prev) => new Map(prev).set(dirUri, []));
        }
        return;
      } finally {
        columnRequestIdsRef.current.delete(requestId);
      }
      try {
        if (seq !== columnSeqRef.current) {
          return;
        }
        const window = await explorerClient.snapshotWindow(colMeta.snapshot_id, 0, 500, {});
        if (seq !== columnSeqRef.current) return;
        setColumnItems((prev) => new Map(prev).set(dirUri, window.items));
      } catch {
        if (seq === columnSeqRef.current) {
          setColumnItems((prev) => new Map(prev).set(dirUri, []));
        }
      } finally {
        void explorerClient.snapshotClose(colMeta.snapshot_id).catch(() => {});
      }
    },
    [locale, viewId],
  );

  useEffect(() => {
    if (viewMode !== 'columns' || error) return;
    const seq = columnSeqRef.current;
    for (const dirUri of columnChain(branchUri)) {
      if (!columnItems.has(dirUri)) void fetchColumnItems(dirUri, seq);
    }
    // columnItems intentionally read once per branch/mode change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [viewMode, branchUri, fetchColumnItems, error]);

  const selectColumnItem = useCallback(
    (columnUri: string, item: ExplorerItem, focusColumn: number) => {
      const isDir = item.kind === 'directory' || item.kind === 'volume';
      const seq = ++columnSeqRef.current; // revoke old-branch requests
      for (const id of columnRequestIdsRef.current) {
        void explorerClient.cancel(id).catch(() => {});
      }
      columnRequestIdsRef.current.clear();
      setColumnSelection((prev) => new Map(prev).set(columnUri, item.name));
      setBranchUri(isDir && item.uri ? item.uri : branchAfterSelect(columnUri, item.name, isDir));
      setColumnFocus(isDir ? focusColumn + 1 : focusColumn);
      if (isDir) {
        schedulePreview(item);
      } else {
        // Resolve identity through the exact-name lookup of the owning
        // directory (bounded, no path fragments), then preview.
        void explorerClient
          .lookup(columnUri, item.name)
          .then((found) => {
            const resolved = found.item?.uri
              ? { ...item, uri: found.item.uri }
              : { ...item, uri: columnChildUri(columnUri, item.name, false) };
            if (seq === columnSeqRef.current) schedulePreview(resolved);
          })
          .catch(() => { if (seq === columnSeqRef.current) setPreviewStatus('error'); });
      }
    },
    [schedulePreview],
  );
  const columnStateRef = useRef({ viewMode, branchUri, columnItems, columnSelection, columnFocus });
  columnStateRef.current = { viewMode, branchUri, columnItems, columnSelection, columnFocus };

  const resolveItemUri = useCallback(async (item: ExplorerItem): Promise<string | null> => {
    if (item.uri) return item.uri;
    if (!snapshotIdRef.current) return null;
    const resolved = await explorerClient
      .snapshotResolve(snapshotIdRef.current, item.name)
      .catch(() => null);
    return resolved?.item?.uri ?? null;
  }, []);

  const runContextAction = useCallback(
    async (action: ExplorerContextActionId, item: ExplorerItem) => {
      setContextMenu(null);
      switch (action) {
        case 'open':
          await openItem(item);
          break;
        case 'reveal': {
          const itemUri = await resolveItemUri(item);
          if (itemUri) await systemClient.revealInFileManager(itemUri).catch(() => {});
          break;
        }
        case 'copy_name': {
          const names = [...stateRef.current.selection.keys];
          const text = names.length > 0 ? names.join('\n') : item.name;
          await navigator.clipboard?.writeText(text).catch(() => {});
          break;
        }
        case 'copy_path': {
          // Host boundary: only the canonical URI crosses; the bare
          // system path is materialized and copied inside the shell.
          const itemUri = await resolveItemUri(item);
          if (itemUri) await systemClient.copySystemPath(itemUri).catch(() => {});
          break;
        }
        case 'collect': {
          const names = [...stateRef.current.selection.keys];
          const toAdd: { uri: string; name: string; dirUri: string }[] = [];
          for (const name of names.length > 0 ? names : [item.name]) {
            const itemUri = await resolveItemUri({ name } as ExplorerItem);
            if (itemUri) toAdd.push({ uri: itemUri, name, dirUri: uri });
          }
          addToCollection(toAdd);
          break;
        }
        case 'properties':
          // Metadata only — never creates a document session.
          setPropertiesItem(item);
          break;
      }
    },
    [openItem, resolveItemUri, uri],
  );

  const verifyCollectionEntry = useCallback(async (entry: CollectionEntry) => {
    const found = await explorerClient.lookup(entry.dirUri, entry.name).catch(() => null);
    setCollectionStatus(entry.uri, found?.found ? 'ok' : 'missing');
    return found?.found ?? false;
  }, []);

  const onItemContextMenu = (
    index: number,
    item: ExplorerItem,
    e: React.MouseEvent,
  ) => {
    e.preventDefault();
    if (!stateRef.current.selection.keys.has(item.name)) {
      setFocusIndex(index);
      focusKeyRef.current = item.name;
      anchorIndexRef.current = index;
      applySelection(selectSingle(stateRef.current.selection, item.name));
      // Right-click requests actions on metadata, not a document read.
      if (!pinnedPreviewRef.current) schedulePreview(null);
    }
    setContextMenu({ x: e.clientX, y: e.clientY, item, index });
  };

  const stopRecursiveSearch = useCallback(() => {
    searchGenRef.current += 1;
    if (searchIdRef.current !== null) {
      void explorerClient.searchCancel(searchIdRef.current).catch(() => {});
      searchIdRef.current = null;
    }
    setSearchStats((prev) =>
      prev && !prev.done ? { ...prev, done: true, cancelled: true, complete: false } : prev,
    );
  }, []);

  const runRecursiveSearch = useCallback(
    async (query: string) => {
      const gen = ++searchGenRef.current;
      if (searchIdRef.current !== null) {
        void explorerClient.searchCancel(searchIdRef.current).catch(() => {});
        searchIdRef.current = null;
      }
      searchHitsRef.current = [];
      setSearchHits([]);
      setSearchShowCount(200);
      setSearchStats(null);
      if (!query.trim()) return;
      try {
        const started = await explorerClient.searchStart(uri, query);
        if (gen !== searchGenRef.current) {
          void explorerClient.searchCancel(started.search_id).catch(() => {});
          return;
        }
        searchIdRef.current = started.search_id;
        // Incremental steps: accumulate in a ref and publish a shallow slice
        // so every step never re-copies all previous hits via [...prev, ...].
        for (;;) {
          const step = await explorerClient.searchStep(started.search_id);
          if (gen !== searchGenRef.current) return;
          if (step.hits.length > 0) {
            searchHitsRef.current.push(...step.hits);
            setSearchHits(searchHitsRef.current.slice());
          }
          setSearchStats({
            dirs: step.dirs_scanned,
            examined: step.examined,
            matched: step.matched,
            skipped: step.skipped,
            done: step.done,
            complete: step.complete,
            cancelled: step.cancelled,
          });
          if (step.done) break;
        }
      } catch {
        if (gen === searchGenRef.current) {
          setSearchStats({
            dirs: 0, examined: 0, matched: 0, skipped: 0,
            done: true, complete: false, cancelled: false,
          });
        }
      } finally {
        if (gen === searchGenRef.current) searchIdRef.current = null;
      }
    },
    [uri],
  );

  const compareSelected = useCallback(async () => {
    const names = [...stateRef.current.selection.keys];
    const mode = compareModeFor(names);
    if (!mode || !onCompareSelected) return;
    const targets: CompareTarget[] = [];
    for (const name of names) {
      const itemUri = await resolveItemUri({ name } as ExplorerItem);
      if (!itemUri) return;
      targets.push({ uri: itemUri, name });
    }
    onCompareSelected(mode, targets as [CompareTarget, CompareTarget]);
  }, [onCompareSelected, resolveItemUri]);

  const knownItems = useMemo(() => {
    const map = new Map<string, ExplorerItem>();
    for (const chunk of cacheRef.current.values()) {
      for (const item of chunk) map.set(item.name, item);
    }
    return map;
    // cacheVersion increments whenever cacheRef is mutated.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cacheVersion]);
  const selectionSummary = useMemo(
    () => summarizeSelection(selection.keys, knownItems),
    [knownItems, selection.keys],
  );

  const changeSort = useCallback(
    (key: ExplorerSortKey) => {
      const nextDesc = key === sortKey ? !sortDesc : false;
      setSortKey(key);
      setSortDesc(nextDesc);
      stateRef.current = { ...stateRef.current, sortKey: key, sortDesc: nextDesc };
      void restoreFocusByKey(focusKeyRef.current, key, nextDesc);
    },
    [restoreFocusByKey, sortDesc, sortKey],
  );

  const applyFilter = useCallback(
    (query: string, kind: ExplorerFilterKind, nextShowHidden?: boolean) => {
      const hidden = nextShowHidden ?? stateRef.current.showHidden;
      setFilterQuery(query);
      setFilterKind(kind);
      setShowHidden(hidden);
      stateRef.current = {
        ...stateRef.current, filterQuery: query, filterKind: kind, showHidden: hidden,
      };
      void restoreFocusByKey(focusKeyRef.current, sortKey, sortDesc, query, kind, hidden);
    },
    [restoreFocusByKey, sortDesc, sortKey],
  );

  /** Clearing locates the previously selected item in the full list. */
  const clearFilter = useCallback(() => {
    applyFilter('', 'all');
    if (recursiveRef.current) {
      stopRecursiveSearch();
      setRecursive(false);
      setSearchHits([]);
    }
  }, [applyFilter, stopRecursiveSearch]);

  const selectAllInView = useCallback(async () => {
    const { viewTotal: total, selection: current } = stateRef.current;
    if (total === 0) return;
    const keys = await fetchKeys(0, Math.min(total, SELECTION_MAX_ITEMS + 1) - 1);
    applySelection(selectAll(current, keys, focusKeyRef.current));
  }, [applySelection, fetchKeys]);

  const addressOpenRef = useRef(addressOpen);
  addressOpenRef.current = addressOpen;

  const togglePreviewHidden = useCallback(() => {
    const next = !previewHiddenRef.current;
    previewHiddenRef.current = next;
    setPreviewHidden(next);
    if (next) {
      cancelPreviewRequest();
      closePreviewDoc();
      setPreviewZoomed(false);
    } else if (previewItemRef.current) {
      void openPreview(previewItemRef.current);
    }
  }, [cancelPreviewRequest, closePreviewDoc, openPreview]);

  // Register open popovers with the Escape dismissible stack (inner-to-outer).
  useEffect(() => {
    if (!contextMenu) return;
    return registerDismissible(DISMISS_PRIORITY.CONTEXT_MENU, () => {
      setContextMenu(null);
      return true;
    });
  }, [contextMenu]);
  useEffect(() => {
    if (!propertiesItem) return;
    return registerDismissible(DISMISS_PRIORITY.POPOVER, () => {
      setPropertiesItem(null);
      return true;
    });
  }, [propertiesItem]);
  useEffect(() => {
    if (!siblingMenu) return;
    return registerDismissible(DISMISS_PRIORITY.POPOVER, () => {
      setSiblingMenu(null);
      return true;
    });
  }, [siblingMenu]);
  useEffect(() => {
    if (!viewOptionsOpen) return;
    return registerDismissible(DISMISS_PRIORITY.POPOVER, () => {
      setViewOptionsOpen(false);
      return true;
    });
  }, [viewOptionsOpen]);
  useEffect(() => {
    if (!advancedOpen) return;
    return registerDismissible(DISMISS_PRIORITY.POPOVER, () => {
      setAdvancedOpen(false);
      return true;
    });
  }, [advancedOpen]);
  useEffect(() => {
    if (!contextMenu && !siblingMenu && !viewOptionsOpen && !advancedOpen) return;
    const onPointerDown = () => {
      setContextMenu(null);
      setSiblingMenu(null);
      setViewOptionsOpen(false);
      setAdvancedOpen(false);
    };
    window.addEventListener('pointerdown', onPointerDown);
    return () => window.removeEventListener('pointerdown', onPointerDown);
  }, [advancedOpen, contextMenu, siblingMenu, viewOptionsOpen]);

  // Own active key mode only when this pane holds focus (split-pane safe).
  useEffect(() => {
    if (!isFocusedPane) {
      if (getActiveKeyMode()?.viewId === viewId) setActiveKeyMode(null);
      return;
    }
    setActiveKeyMode('mode:explorer', viewId);
    return () => {
      if (getActiveKeyMode()?.viewId === viewId) setActiveKeyMode(null);
    };
  }, [isFocusedPane, viewId]);

  // mode:explorer keyboard dimension.
  useEffect(() => {
    const unregister = registerModeKeyHandler('mode:explorer', viewId, (e, ctx) => {
      // Preview body focus: keys belong to the viewer (Ctrl+F find,
      // arrows scroll), except Esc which returns to the list. EPUB
      // iframe keys arrive forwarded with their origin marked.
      const origin = ctx.originTarget as {
        closest?: (sel: string) => unknown;
        ownerDocument?: unknown;
      } | null;
      // A forwarded origin in another realm (EPUB sandbox iframe)
      // cannot closest() across the frame boundary; while the
      // explorer mode is active such keys come from the preview body.
      const inPreview =
        Boolean(origin?.closest?.('[data-explorer-preview]')) ||
        Boolean(
          origin?.ownerDocument && origin.ownerDocument !== document,
        );
      if (inPreview && e.key !== 'Escape') return false;
      const target = ctx.originTarget === window || ctx.originTarget === document
        ? document.activeElement : ctx.originTarget;
      const onSurface = target instanceof HTMLElement && contentRef.current?.contains(target) &&
        target.getAttribute('role') === 'listbox' && !inPreview;
      if (e.key === 'Escape') {
        if (addressOpenRef.current) { setAddressOpen(false); return true; }
        if (previewZoomedRef.current) {
          setPreviewZoomed(false);
          scrollRef.current?.focus();
          return true;
        }
      }
      const { focusIndex: focus, viewTotal: total } = stateRef.current;
      const page = columnStateRef.current.viewMode === 'grid'
        ? Math.max(1, Math.floor(viewportHeight / gridLayout.current.gridRowHeight) - 1) * gridLayout.current.gridCols
        : Math.max(1, Math.floor(viewportHeight / rowHeight) - 1);
      if ((e.ctrlKey || e.metaKey) && !e.altKey && ['+', '=', '-', '0'].includes(e.key)) {
        setZoom((prev) =>
          e.key === '0'
            ? 1
            : Math.min(1.6, Math.max(0.8, Math.round((prev + (e.key === '-' ? -0.1 : 0.1)) * 10) / 10)),
        );
        return true;
      }
      if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 'a') {
        if (!onSurface) return false;
        void selectAllInView();
        return true;
      }
      if (e.key === 'F5' && !ctx.mod && !e.altKey && !e.shiftKey) {
        void refresh();
        return true;
      }
      if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 'l') {
        setAddressOpen(true);
        setAddressText('');
        setAddressInvalid(false);
        requestAnimationFrame(() => addressInputRef.current?.focus());
        return true;
      }
      if (e.altKey && !e.ctrlKey && !e.metaKey) {
        if (ctx.isEditable) return false;
        if (e.key === 'ArrowLeft') { goBack(); return true; }
        if (e.key === 'ArrowRight') { goForward(); return true; }
        if (e.key === 'ArrowUp') {
          const parent = parentDirectoryUri(uri);
          if (parent) navigateRef.current(parent);
          return true;
        }
        if (e.key.toLowerCase() === 'p') {
          togglePreviewHidden();
          return true;
        }
        return false;
      }
      if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 'f') {
        filterInputRef.current?.focus();
        filterInputRef.current?.select();
        return true;
      }
      const { filterQuery: query, filterKind: kind } = stateRef.current;
      const active = query.trim() !== '' || kind !== 'all';
      if (e.key === 'Escape' && active && (onSurface || target === filterInputRef.current || target === document.body)) {
        clearFilter();
        return true;
      }
      // Never interpret activation of a toolbar button, menu or tree as a list action.
      if (!onSurface || e.ctrlKey || e.metaKey || e.altKey) return false;
      // EXP-13 grid: arrows move by one cell / one row.
      if (columnStateRef.current.viewMode === 'grid') {
        const cols = gridLayout.current.gridCols;
        if (e.key === 'ArrowRight') { void moveFocus(focus + 1, e.shiftKey); return true; }
        if (e.key === 'ArrowLeft') { void moveFocus(focus - 1, e.shiftKey); return true; }
        if (e.key === 'ArrowDown') { void moveFocus(focus + cols, e.shiftKey); return true; }
        if (e.key === 'ArrowUp') { void moveFocus(focus - cols, e.shiftKey); return true; }
      }
      // EXP-11 columns: Left/Right cross layers (logical direction),
      // Up/Down change the item in the focused column.
      if (columnStateRef.current.viewMode === 'columns') {
        const cols = columnStateRef.current;
        const chain = columnChain(cols.branchUri);
        const rtl = document.documentElement.dir === 'rtl';
        const deeper = rtl ? 'ArrowLeft' : 'ArrowRight';
        const shallower = rtl ? 'ArrowRight' : 'ArrowLeft';
        if (e.key === deeper || e.key === shallower) {
          const delta = e.key === deeper ? 1 : -1;
          setColumnFocus(Math.max(0, Math.min(chain.length - 1, cols.columnFocus + delta)));
          return true;
        }
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
          const columnUri = chain[Math.min(cols.columnFocus, chain.length - 1)];
          const items = cols.columnItems.get(columnUri) ?? [];
          if (items.length === 0) return true;
          const current = items.findIndex(
            (it) => it.name === cols.columnSelection.get(columnUri),
          );
          const next = Math.max(
            0,
            Math.min(items.length - 1, (current < 0 ? 0 : current) + (e.key === 'ArrowDown' ? 1 : -1)),
          );
          selectColumnItem(columnUri, items[next], cols.columnFocus);
          return true;
        }
        if (e.key === 'Enter') {
          const columnUri = chain[Math.min(cols.columnFocus, chain.length - 1)];
          const selected = (cols.columnItems.get(columnUri) ?? []).find(
            (it) => it.name === cols.columnSelection.get(columnUri),
          );
          if (selected) {
            const isDir = selected.kind === 'directory' || selected.kind === 'volume';
            if (isDir) navigateRef.current(selected.uri ?? columnChildUri(columnUri, selected.name, true));
            else void openItem({ ...selected, uri: selected.uri ?? columnChildUri(columnUri, selected.name, false) });
          }
          return true;
        }
      }
      if (e.key === 'Backspace' && active) {
        applyFilter(query.slice(0, -1), kind);
        return true;
      }
      // Type-ahead: bare printable characters filter the current
      // directory. Space is an input space only while a filter is
      // active (keyword intersection separator); otherwise it is the
      // preview-zoom key (EXP-08a). IME composition never reaches here
      // (dispatcher layer 1) and composition in the filter input is
      // deferred until compositionend.
      if (e.key === ' ' && !active && !previewHiddenRef.current) {
        const item = previewItemRef.current ?? itemAt(focus);
        if (item?.kind !== 'file') return true;
        if (!previewItemRef.current || previewTimerRef.current !== null) schedulePreview(item, 0);
        setPreviewZoomed((z) => !z);
        return true;
      }
      if (e.key.length === 1 && (e.key !== ' ' || active)) {
        applyFilter(query + e.key, kind);
        return true;
      }
      switch (e.key) {
        case 'ArrowDown':
          void moveFocus(focus + 1, e.shiftKey);
          return true;
        case 'ArrowUp':
          void moveFocus(focus - 1, e.shiftKey);
          return true;
        case 'PageDown':
          void moveFocus(focus + page, e.shiftKey);
          return true;
        case 'PageUp':
          void moveFocus(focus - page, e.shiftKey);
          return true;
        case 'Home':
          void moveFocus(0, e.shiftKey);
          return true;
        case 'End':
          void moveFocus(total - 1, e.shiftKey);
          return true;
        case 'Enter': {
          const item = itemAt(focus);
          if (item) void openItem(item);
          return true;
        }
        case 'Backspace': {
          const parent = parentDirectoryUri(uri);
          if (parent) navigateRef.current(parent);
          return true;
        }
        default:
          return false;
      }
    });
    return () => {
      unregister();
    };
  }, [viewId, uri, moveFocus, openItem, itemAt, schedulePreview, selectAllInView, viewportHeight, rowHeight, applyFilter, clearFilter, refresh, goBack, goForward, selectColumnItem, togglePreviewHidden]);

  useEffect(
    () =>
      registerViewCommandProvider(viewId, 'mode:explorer', () => [
        {
          id: 'explorer.refresh',
          label: t('explorer.refresh'),
          run: () => void refresh(),
        },
        {
          id: 'explorer.filter',
          label: t('explorer.filter'),
          run: () => filterInputRef.current?.focus(),
        },
        {
          id: 'explorer.filter_clear',
          label: t('explorer.filter_clear'),
          run: () => clearFilter(),
        },
        {
          id: 'explorer.nav_back',
          label: t('explorer.back'),
          run: () => goBack(),
        },
        {
          id: 'explorer.nav_forward',
          label: t('explorer.forward'),
          run: () => goForward(),
        },
        {
          id: 'explorer.address',
          label: t('explorer.address'),
          run: () => {
            setAddressOpen(true);
            requestAnimationFrame(() => addressInputRef.current?.focus());
          },
        },
        {
          id: 'explorer.up',
          label: t('explorer.up'),
          run: () => {
            const parent = parentDirectoryUri(uri);
            if (parent) navigateRef.current(parent);
          },
        },
      ]),
    [viewId, uri, t, clearFilter, goBack, goForward, refresh],
  );

  const continueScan = useCallback(async () => {
    if (!snapshotIdRef.current) return;
    try {
      const nextMeta = await explorerClient.snapshotContinue(snapshotIdRef.current);
      if (!nextMeta) return;
      snapshotIdRef.current = nextMeta.snapshot_id;
      setMeta(nextMeta);
      setViewTotal(nextMeta.view_total ?? nextMeta.total_known);
      setSortState(nextMeta.sort_state ?? 'stable');
      await restoreFocusByKey(focusKeyRef.current, sortKey, sortDesc);
    } catch {
      setError(true);
    }
  }, [restoreFocusByKey, sortDesc, sortKey]);

  const onRowClick = (index: number, item: ExplorerItem, e: React.MouseEvent) => {
    setFocusIndex(index);
    focusKeyRef.current = item.name;
    if (e.detail < 2) schedulePreview(item);
    const current = stateRef.current.selection;
    if (e.shiftKey && current.anchorKey !== null) {
      const from = Math.min(anchorIndexRef.current, index);
      const to = Math.max(anchorIndexRef.current, index);
      if (to - from + 1 > SELECTION_MAX_ITEMS) {
        setBudgetNotice(true);
        return;
      }
      void fetchKeys(from, to).then((keys) =>
        applySelection(selectRange(current, keys, item.name)),
      );
    } else if (e.ctrlKey || e.metaKey) {
      anchorIndexRef.current = index;
      applySelection(toggleKey(current, item.name));
    } else {
      anchorIndexRef.current = index;
      applySelection(selectSingle(current, item.name));
    }
  };

  const crumbs = uri === VOLUMES_URI ? [{ uri, label: t('explorer.location_this_pc') }] : breadcrumbSegments(uri);
  const chain = columnChain(branchUri);
  const showPreview = previewItem?.kind === 'file' && !skeleton && !previewHidden;
  const shownColumns = visibleColumns(
    chain,
    Math.max(COLUMN_WIDTH_PX, contentWidth - (showPreview ? contentWidth * (previewWidthPct / 100) : 0)),
  );
  const parent = parentDirectoryUri(uri);
  const columns: { key: ExplorerSortKey; label: string; className: string }[] = [
    { key: 'name', label: t('explorer.name'), className: 'min-w-0 flex-1 text-start' },
    ...(density === 'detailed'
      ? [
          { key: 'modified' as ExplorerSortKey, label: t('explorer.modified'), className: 'w-36 shrink-0 text-start' },
          { key: 'kind' as ExplorerSortKey, label: t('explorer.kind'), className: 'w-20 shrink-0 text-start' },
          { key: 'size' as ExplorerSortKey, label: t('explorer.size'), className: 'w-24 shrink-0 text-end' },
        ]
      : []),
  ];

  const startResizerDrag = (kind: 'sidebar' | 'preview', startX: number) => {
    setDraggingResizer(kind);
    const startSidebar = sidebarWidth;
    const startPreview = previewWidthPct;
    const stageWidth = Math.max(320, contentRef.current?.clientWidth || contentWidth || 960);
    const onMove = (ev: PointerEvent) => {
      const rtl = document.documentElement.dir === 'rtl';
      const dx = (ev.clientX - startX) * (rtl ? -1 : 1);
      if (kind === 'sidebar') {
        setSidebarWidth(Math.max(168, Math.min(320, Math.round(startSidebar + dx))));
      } else {
        const nextPct = startPreview - (dx / stageWidth) * 100;
        setPreviewWidthPct(Math.max(26, Math.min(62, Math.round(nextPct))));
      }
    };
    const onUp = () => {
      setDraggingResizer(null);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };

  const rows = [];
  for (let index = visibleStart; index < visibleEnd; index += 1) {
    const item = itemAt(index);
    if (!item) {
      rows.push(
        <div
          key={`pending-${index}`}
          aria-hidden="true"
          className="absolute inset-x-1.5"
          style={{ top: index * rowHeight, height: rowHeight }}
        />,
      );
      continue;
    }
    const selected = selection.keys.has(item.name);
    const isDir = item.kind === 'directory' || item.kind === 'volume';
    const ext = !isDir && item.name.includes('.')
      ? item.name.split('.').pop()?.toLowerCase() ?? ''
      : '';
    const kindLabel = isDir
      ? t('explorer.folder_kind')
      : ext
        ? ext.slice(0, 6).toUpperCase()
        : t('explorer.file_kind');
    rows.push(
      <div
        key={item.name}
        id={`${viewId}-row-${index}`}
        role="option"
        aria-selected={selected}
        aria-posinset={index + 1}
        aria-setsize={viewTotal}
        data-testid="explorer-item"
        data-focused={index === focusIndex || undefined}
        onClick={(e) => onRowClick(index, item, e)}
        onContextMenu={(e) => onItemContextMenu(index, item, e)}
        onMouseDown={(e) => {
          if (e.button === 1) {
            e.preventDefault();
            void openItemBackground(item);
          }
        }}
        onDoubleClick={() => void openItem(item)}
        className={`ov-explorer-row group absolute inset-x-1.5 flex min-w-0 cursor-default items-center gap-2 px-2 ${
          item.attrs.hidden ? 'opacity-60' : ''
        }`}
        style={{ top: index * rowHeight, height: rowHeight - 2 }}
      >
        <span className="flex min-w-0 flex-1 items-center gap-2">
          {isDir ? (
            <IconFolderFilled size={15} className="text-[var(--ov-syn-number)]" />
          ) : (
            <FileTypeBadgeIcon ext={ext} size={15} />
          )}
          <span className="min-w-0 truncate text-[var(--ov-fg)]" title={item.name}>
            {item.name}
          </span>
          {item.is_link && (
            <span className="shrink-0 rounded bg-[var(--ov-surface)] px-1.5 py-0.5 text-[10px] text-[var(--ov-muted)]">
              {t('explorer.link')}
            </span>
          )}
          {item.attrs.cloud_placeholder && (
            <span className="shrink-0 rounded bg-[var(--ov-surface)] px-1.5 py-0.5 text-[10px] text-[var(--ov-muted)]">
              {t('explorer.cloud_placeholder')}
            </span>
          )}
          {item.attrs.hidden && (
            <span className="shrink-0 rounded bg-[var(--ov-surface)] px-1.5 py-0.5 text-[10px] text-[var(--ov-muted)]">
              {t('explorer.hidden')}
            </span>
          )}
        </span>
        <span className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity focus-within:opacity-100 group-hover:opacity-100">
          <button
            type="button"
            tabIndex={-1}
            title={t('explorer.action_open')}
            aria-label={t('explorer.action_open')}
            onClick={(e) => {
              e.stopPropagation();
              void openItem(item);
            }}
            className="ov-btn-ghost h-5 w-5 px-0 text-[var(--ov-muted)]"
          >
            <IconExternalLink size={11} />
          </button>
          <button
            type="button"
            tabIndex={-1}
            title={t('explorer.collect_add')}
            aria-label={t('explorer.collect_add')}
            onClick={(e) => {
              e.stopPropagation();
              void runContextAction('collect', item);
            }}
            className="ov-btn-ghost h-5 w-5 px-0 text-[var(--ov-muted)]"
          >
            <IconCollection size={11} />
          </button>
        </span>
        {density === 'detailed' && (
          <>
            <span className="ov-num w-36 shrink-0 truncate text-[11px] text-[var(--ov-muted)]">
              {formatModified(item.modified_at, locale)}
            </span>
            <span className="w-20 shrink-0 truncate text-[11px] text-[var(--ov-muted)]">
              {kindLabel}
            </span>
            <span className="ov-num w-24 shrink-0 truncate text-end text-[11px] text-[var(--ov-muted)]">
              {formatSize(item.size_bytes, locale)}
            </span>
          </>
        )}
      </div>,
    );
  }

  const renderTreeNode = (
    nodeUri: string,
    label: string,
    depth: number,
    options?: TreeNodeOptions,
  ): React.ReactNode => {
    const expandable = options?.expandable !== false;
    const expanded = expandable && treeExpanded.has(nodeUri);
    const children = treeChildren.get(nodeUri);
    const active = sameDirectoryUri(nodeUri, uri);
    const ancestor = isAncestorDirectoryUri(nodeUri, uri);
    const isPinned = quickAccess.pinned.some((p) => sameDirectoryUri(p, nodeUri));
    const canPin = nodeUri !== VOLUMES_URI;
    const tooltip = options?.tooltip ?? label;
    return (
      <div key={nodeUri} className="min-w-0">
        <div
          data-active={active || undefined}
          data-ancestor={ancestor || undefined}
          className="ov-explorer-nav-item group/node flex min-w-0 items-center gap-0.5"
        >
          {expandable ? (
            <button
              type="button"
              aria-label={t(expanded ? 'explorer.collapse' : 'explorer.expand')}
              aria-expanded={expanded}
              data-testid={`explorer-tree-toggle-${nodeUri}`}
              onClick={() => toggleTreeNode(nodeUri)}
              className={`shrink-0 rounded p-1 text-[var(--ov-muted)] transition-opacity hover:bg-[var(--ov-surface-hover)] hover:text-[var(--ov-fg)] focus-visible:opacity-100 ${
                expanded || active ? 'opacity-100' : 'opacity-45 group-hover/node:opacity-100'
              }`}
            >
              <IconChevronRight
                size={10}
                className={`ov-dir-glyph transition-transform duration-150 ${expanded ? 'rotate-90' : ''}`}
              />
            </button>
          ) : (
            <span aria-hidden="true" className="inline-block w-5 shrink-0" />
          )}
          <div className="flex min-w-0 flex-1 flex-col py-1 pe-1.5">
            <div className="flex min-w-0 items-center gap-1.5">
              <button
                type="button"
                title={tooltip}
                aria-current={active ? 'page' : undefined}
                onClick={() => navigate(nodeUri)}
                onDoubleClick={() => {
                  if (expandable) toggleTreeNode(nodeUri);
                }}
                onKeyDown={(e) => {
                  if (!expandable) return;
                  const rtl = document.documentElement.dir === 'rtl';
                  const openKey = rtl ? 'ArrowLeft' : 'ArrowRight';
                  const closeKey = rtl ? 'ArrowRight' : 'ArrowLeft';
                  if (e.key === openKey && !expanded) {
                    e.preventDefault();
                    toggleTreeNode(nodeUri);
                  } else if (e.key === closeKey && expanded) {
                    e.preventDefault();
                    toggleTreeNode(nodeUri);
                  }
                }}
                className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 text-start"
              >
                <span
                  className={`shrink-0 ${
                    active
                      ? 'text-[var(--ov-log-info)]'
                      : ancestor
                        ? 'text-[var(--ov-log-info)]/80'
                        : depth > 0
                          ? 'text-[var(--ov-syn-number)]'
                          : 'text-[var(--ov-muted)]'
                  }`}
                >
                  {options?.icon ?? <IconFolderFilled size={13} />}
                </span>
                <span className="min-w-0 flex-1 truncate">{label}</span>
                {options?.badge && (
                  <span className="ov-num shrink-0 rounded bg-[var(--ov-surface)] px-1 py-0 font-mono text-[9.5px] font-medium text-[var(--ov-muted)]">
                    {options.badge}
                  </span>
                )}
                {ancestor && !active && (
                  <span
                    aria-hidden="true"
                    className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--ov-log-info)]"
                  />
                )}
              </button>
              {canPin && (
                <button
                  type="button"
                  aria-label={t(isPinned ? 'explorer.unpin_directory' : 'explorer.pin_directory')}
                  title={t(isPinned ? 'explorer.unpin_directory' : 'explorer.pin_directory')}
                  onClick={(e) => {
                    e.stopPropagation();
                    updateQuickAccess(state => togglePinned(state, nodeUri));
                  }}
                  className={`shrink-0 cursor-pointer rounded p-0.5 transition-opacity hover:bg-[var(--ov-surface-hover)] focus-visible:opacity-100 group-focus-within/node:opacity-100 group-hover/node:opacity-100 ${
                    isPinned
                      ? 'text-amber-500 opacity-100'
                      : 'text-[var(--ov-muted)] opacity-0 hover:text-amber-500'
                  }`}
                >
                  <IconStar size={11} />
                </button>
              )}
            </div>
            {options?.subtitleBar}
          </div>
        </div>
        {expanded && (
          <div className="ov-explorer-tree-branch flex flex-col gap-0.5 pt-0.5">
            {children === undefined ? (
              <div className="px-2 py-0.5 text-[11px] text-[var(--ov-muted)]">{t('explorer.loading')}</div>
            ) : children.length === 0 ? (
              <div className="px-2 py-0.5 text-[11px] text-[var(--ov-muted)]">{t('explorer.empty')}</div>
            ) : (
              children.map((child) => renderTreeNode(child.uri, child.name, depth + 1))
            )}
          </div>
        )}
      </div>
    );
  };

  /** Restricted address completion (EXP-04 re-review): native temporary
   *  input still costs a new native control + IME/focus plumbing, so the
   *  address field accepts only relative directory names under the
   *  current canonical URI (`..` = logical parent). Absolute/drive/UNC/
   *  backslash input is rejected; no bare OS path ever enters state,
   *  IPC or logs — suggestions come from the bounded child listing. */
  const submitAddress = () => {
    const text = addressText.trim();
    if (uri === VOLUMES_URI) {
      const volume = knownItems.get(text);
      if (volume?.kind !== 'volume' || !volume.uri) { setAddressInvalid(true); return; }
      setAddressOpen(false);
      navigate(volume.uri);
      return;
    }
    if (!text || text.includes('\\') || text.includes(':') || text.startsWith('/')) {
      setAddressInvalid(true);
      return;
    }
    let target: string | null = uri;
    for (const segment of text.split('/')) {
      if (!target) break;
      if (segment === '' || segment === '.') continue;
      if (segment === '..') target = parentDirectoryUri(target);
      else target = logicalChildUri(target, segment);
    }
    if (!target) {
      setAddressInvalid(true);
      return;
    }
    setAddressOpen(false);
    setAddressInvalid(false);
    navigate(target);
  };

  const updateAddressSuggestions = (text: string) => {
    if (uri === VOLUMES_URI) {
      const suggestions = [...knownItems.values()].flatMap(item =>
        item.kind === 'volume' && item.uri && item.name.toLowerCase().includes(text.toLowerCase())
          ? [{ uri: item.uri, name: item.name }] : [],
      );
      setAddressSuggestions(suggestions.slice(0, 8));
      return;
    }
    const last = text.split('/').pop() ?? '';
    if (!last || last === '..') {
      setAddressSuggestions([]);
      return;
    }
    void fetchChildDirs(uri)
      .then((dirs) =>
        setAddressSuggestions(
          dirs.filter((d) => d.name.toLowerCase().startsWith(last.toLowerCase())).slice(0, 8),
        ),
      )
      .catch(() => setAddressSuggestions([]));
  };

  return (
    <div
      data-testid="explorer-view"
      data-restore-ms={restoreMs ?? undefined}
      className="flex min-h-0 min-w-0 flex-1 overflow-hidden"
      onMouseDown={(e) => {
        // Mouse side buttons: back / forward within this directory tab.
        if (e.button === 3) { e.preventDefault(); goBack(); }
        else if (e.button === 4) { e.preventDefault(); goForward(); }
      }}
    >
      {sidebarOpen && (
        <>
          <ExplorerSidebar
            uri={uri}
            locale={locale}
            width={sidebarWidth}
            collapsed={collapsedSections}
            onToggleSection={(key) => setCollapsedSections(prev => {
              const next = new Set(prev);
              if (!next.delete(key)) next.add(key);
              return next;
            })}
            quickAccess={quickAccess}
            locations={locations}
            onNavigate={navigate}
            renderTreeNode={renderTreeNode}
          />
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label={t('explorer.locations')}
            tabIndex={0}
            data-dragging={draggingResizer === 'sidebar' || undefined}
            onPointerDown={(e) => {
              e.preventDefault();
              startResizerDrag('sidebar', e.clientX);
            }}
            onKeyDown={(e) => {
              const rtl = document.documentElement.dir === 'rtl';
              if (e.key === 'ArrowRight') setSidebarWidth((w) => Math.max(168, Math.min(320, w + (rtl ? -16 : 16))));
              else if (e.key === 'ArrowLeft') setSidebarWidth((w) => Math.max(168, Math.min(320, w + (rtl ? 16 : -16))));
            }}
            className="ov-explorer-resizer -ms-[2px] -me-[3px] z-10"
          />
        </>
      )}

      <section className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-[var(--ov-bg)]">
        <div className="ov-docbar ov-explorer-toolbar min-w-0">
        <ExplorerToolbar
          uri={uri}
          parent={parent}
          crumbs={crumbs}
          canBack={canGoBack(navHistory)}
          canForward={canGoForward(navHistory)}
          onGoBack={goBack}
          onGoForward={goForward}
          onNavigate={navigate}
          isCurrentPinned={quickAccess.pinned.some((p) => sameDirectoryUri(p, uri))}
          onTogglePinCurrent={() => updateQuickAccess(state => togglePinned(state, uri))}
          siblingMenu={siblingMenu}
          onToggleSiblingMenu={(crumbUri) => {
            if (siblingMenu?.crumbUri === crumbUri) {
              setSiblingMenu(null);
              return;
            }
            const crumbParent = parentDirectoryUri(crumbUri);
            if (!crumbParent) return;
            void fetchChildDirs(crumbParent)
              .then((items) => setSiblingMenu({ crumbUri, items }))
              .catch(() => setSiblingMenu({ crumbUri, items: [] }));
          }}
          sortState={sortState}
          onRefresh={() => void refresh()}
          density={density}
          onSetDensity={setDensity}
          showHidden={showHidden}
          onToggleShowHidden={() => applyFilter(filterQuery, filterKind, !showHidden)}
          prefScope={prefScope}
          onSetPrefScope={setPrefScope}
          viewOptionsOpen={viewOptionsOpen}
          onToggleViewOptions={() => {
            setAdvancedOpen(false);
            setSiblingMenu(null);
            setViewOptionsOpen((prev) => !prev);
          }}
          viewMode={viewMode}
          onSelectList={() => {
            setViewMode('list');
            requestAnimationFrame(() => scrollToIndex(stateRef.current.focusIndex));
          }}
          onSelectColumns={() => {
            setBranchUri(uri);
            setColumnFocus(Math.max(0, columnChain(uri).length - 1));
            setViewMode('columns');
          }}
          onSelectGrid={() => setViewMode('grid')}
          sidebarOpen={sidebarOpen}
          onToggleSidebar={() => {
            sidebarUserToggledRef.current = true;
            setSidebarOpen((prev) => !prev);
          }}
          previewHidden={previewHidden}
          onTogglePreview={togglePreviewHidden}
          canCompareSelected={Boolean(onCompareSelected && selection.keys.size === 2)}
          onCompareSelected={() => void compareSelected()}
          meta={meta}
          addressOpen={addressOpen}
          addressInputRef={addressInputRef}
          addressText={addressText}
          addressInvalid={addressInvalid}
          addressSuggestions={addressSuggestions}
          onOpenAddress={() => {
            setAddressText('');
            setAddressInvalid(false);
            setAddressSuggestions([]);
            setAddressOpen(true);
            requestAnimationFrame(() => addressInputRef.current?.focus());
          }}
          onAddressChange={(value) => {
            setAddressText(value);
            setAddressInvalid(false);
            updateAddressSuggestions(value);
          }}
          onAddressSubmit={submitAddress}
          onAddressClose={() => setAddressOpen(false)}
        />
        <ExplorerFilterBar
          allowRecursive={uri !== VOLUMES_URI}
          filterInputRef={filterInputRef}
          onFilterFocus={() => {
            focusZoneRef.current = 'filter';
          }}
          filterQuery={filterQuery}
          filterKind={filterKind}
          filterActive={filterActive}
          recursive={recursive}
          advancedOpen={advancedOpen}
          onToggleAdvanced={() => {
            setViewOptionsOpen(false);
            setSiblingMenu(null);
            setAdvancedOpen((prev) => !prev);
          }}
          condSizeOp={condSizeOp}
          condSizeValue={condSizeValue}
          condSizeUnit={condSizeUnit}
          condDateOp={condDateOp}
          condDateValue={condDateValue}
          parsedFilter={parsedFilter}
          meta={meta}
          viewTotal={viewTotal}
          onCompositionStart={() => {
            composingRef.current = true;
          }}
          onCompositionEnd={(value) => {
            composingRef.current = false;
            applyFilter(value, filterKind);
          }}
          onFilterQueryChange={(value) => {
            setFilterQuery(value);
            if (!composingRef.current) {
              applyFilter(value, filterKind);
              if (recursive) void runRecursiveSearch(value);
            }
          }}
          onFilterKeyDown={(e) => {
            if (composingRef.current || e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229 || e.altKey) return;
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
              e.preventDefault();
              void moveFocus(
                stateRef.current.focusIndex + (e.key === 'ArrowDown' ? 1 : -1),
                e.shiftKey,
              );
            } else if (e.key === 'Enter') {
              const item = itemAt(stateRef.current.focusIndex);
              if (item) void openItem(item);
            }
          }}
          onApplyFilter={applyFilter}
          onClearFilter={clearFilter}
          onToggleRecursive={() => {
            const next = !recursive;
            setRecursive(next);
            if (next) void runRecursiveSearch(filterQuery);
            else stopRecursiveSearch();
          }}
          onSetCondSizeOp={setCondSizeOp}
          onSetCondSizeValue={setCondSizeValue}
          onSetCondSizeUnit={setCondSizeUnit}
          onSetCondDateOp={setCondDateOp}
          onSetCondDateValue={setCondDateValue}
          onSetFilterQuery={setFilterQuery}
        />
        </div>

        {navFailed && (
          <div role="alert" className="flex items-center justify-between gap-2 border-b border-[var(--ov-border-subtle)] bg-[var(--ov-log-error-bg)] px-3 py-1.5 text-xs text-[var(--ov-fg)]">
            <span>{t('explorer.nav_failed')}</span>
            <button type="button" onClick={() => setNavFailed(false)} className="ov-btn-ghost h-6 px-2">
              {t('entitlement.close')}
            </button>
          </div>
        )}
        {meta?.status === 'truncated' && (
          <div role="status" className="flex items-center justify-between gap-2 border-b border-[var(--ov-border-subtle)] bg-[var(--ov-surface)] px-3 py-1.5 text-xs text-[var(--ov-muted)]">
            <span>{t('explorer.truncated', { count: meta.total_known })}</span>
            {meta.can_continue && (
              <button type="button" onClick={() => void continueScan()} className="ov-btn-ghost ov-btn-ghost-active h-6 px-2.5">
                {t('explorer.continue_scan')}
              </button>
            )}
          </div>
        )}
        {meta?.status === 'partial' && (
          <div role="status" className="border-b border-[var(--ov-border-subtle)] bg-[var(--ov-surface)] px-3 py-1.5 text-xs text-[var(--ov-muted)]">
            {t('explorer.partial', { count: meta.skipped })}
          </div>
        )}
        {dirChangedNotice && (
          <div role="status" data-testid="explorer-dir-changed" className="flex items-center justify-between gap-2 border-b border-[var(--ov-border-subtle)] bg-[var(--ov-surface)] px-3 py-1.5 text-xs text-[var(--ov-muted)]">
            <span>{t('explorer.directory_changed')}</span>
            <button type="button" onClick={() => setDirChangedNotice(false)} className="ov-btn-ghost h-6 px-2">
              {t('entitlement.close')}
            </button>
          </div>
        )}
        {budgetNotice && (
          <div role="status" className="border-b border-[var(--ov-border-subtle)] bg-[var(--ov-surface)] px-3 py-1.5 text-xs text-[var(--ov-muted)]">
            {t('explorer.selection_budget')}
          </div>
        )}

        {recursive && uri !== VOLUMES_URI && (
          <ExplorerSearchResultsPanel
            uri={uri}
            searchHits={searchHits}
            searchShowCount={searchShowCount}
            searchStats={searchStats}
            onStopSearch={stopRecursiveSearch}
            onPreviewHit={(item) => {
              setPinnedPreview(null);
              pinnedPreviewRef.current = null;
              schedulePreview(item);
            }}
            onOpenHit={(hit) => {
              if (hit.item.kind === 'directory' || hit.item.kind === 'volume') {
                if (hit.item.uri) navigate(hit.item.uri);
              } else if (hit.item.uri) void openItem(hit.item);
            }}
            onShowMore={() => setSearchShowCount((count) => count + 200)}
          />
        )}

        <div ref={contentRef} data-explorer-zoom={zoom} style={{ fontSize: `${zoom}rem` }} className="flex min-h-0 min-w-0 flex-1 overflow-hidden">
          <div className="ov-explorer-results flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
            {viewMode === 'grid' && !skeleton && !error ? (
              <ExplorerGridView
                surfaceRef={scrollRef}
                viewId={viewId}
                locale={locale}
                meta={meta}
                viewTotal={viewTotal}
                focusIndex={focusIndex}
                gridCols={gridCols}
                gridRowHeight={gridRowHeight}
                gridVisibleStart={gridVisibleStart}
                gridVisibleEnd={gridVisibleEnd}
                selectedKeys={selection.keys}
                thumbFailed={thumbFailed}
                itemAt={itemAt}
                onScroll={setGridScrollTop}
                onRowClick={onRowClick}
                onItemContextMenu={onItemContextMenu}
                onOpenItem={(item) => void openItem(item)}
                onThumbError={(thumbKey) =>
                  setThumbFailed((prev) => new Set(prev).add(thumbKey))
                }
              />
            ) : viewMode === 'columns' && !skeleton && !error ? (
              <ExplorerColumnsView
                viewId={viewId}
                chain={chain}
                shownColumns={shownColumns}
                columnItems={columnItems}
                columnSelection={columnSelection}
                columnFocus={columnFocus}
                onFocusColumn={setColumnFocus}
                onSelectColumnItem={selectColumnItem}
                onNavigate={navigate}
                onOpenItem={(item) => void openItem(item)}
              />
            ) : skeleton ? (
              <div
                data-testid="explorer-skeleton"
                aria-busy="true"
                aria-label={t('explorer.loading')}
                className="flex flex-1 flex-col gap-2.5 p-4"
              >
                {Array.from({ length: 8 }, (_, i) => (
                  <div key={i} aria-hidden="true" className="flex items-center gap-3">
                    <div className="h-4 w-4 shrink-0 animate-pulse rounded bg-[var(--ov-surface-hover)]" />
                    <div className="h-3.5 flex-1 animate-pulse rounded bg-[var(--ov-surface-hover)]" />
                    <div className="h-3.5 w-24 shrink-0 animate-pulse rounded bg-[var(--ov-surface)]" />
                    <div className="h-3.5 w-16 shrink-0 animate-pulse rounded bg-[var(--ov-surface)]" />
                  </div>
                ))}
              </div>
            ) : loading ? (
              <div className="flex flex-1 items-center justify-center p-8 text-xs text-[var(--ov-muted)]">
                {t('explorer.loading')}
              </div>
            ) : error ? (
              <div className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center text-xs text-[var(--ov-muted)]">
                <IconInfo size={28} className="opacity-45" />
                <span>{t('explorer.error')}</span>
                <button type="button" onClick={() => void load()} className="ov-btn-ghost ov-btn-ghost-active px-3">
                  {t('explorer.retry')}
                </button>
              </div>
            ) : viewTotal === 0 ? (
              <div ref={scrollRef} role="listbox" aria-label={t('explorer.directory')} tabIndex={0}
                className="ov-explorer-surface flex flex-1 flex-col items-center justify-center gap-2.5 p-8 text-center text-xs text-[var(--ov-muted)]">
                {filterActive ? (
                  <IconSearch size={28} className="opacity-40" />
                ) : (
                  <IconFolderOpen size={30} className="opacity-40" />
                )}
                <span>
                  {filterActive
                    ? meta && meta.status !== 'complete'
                      ? t('explorer.found_scanning', { count: 0 })
                      : t('explorer.no_results')
                    : t('explorer.empty')}
                </span>
                {filterActive && (
                  <button type="button" onClick={clearFilter} className="ov-btn-ghost ov-btn-ghost-active px-3">
                    {t('explorer.filter_clear')}
                  </button>
                )}
              </div>
            ) : (
              <>
                <div className="ov-explorer-header flex min-w-0 shrink-0 items-center gap-2 px-3.5 py-1.5 text-[11px] font-medium text-[var(--ov-muted)]">
                  {columns.map((column) => (
                    <button
                      key={column.key}
                      type="button"
                      aria-label={column.label}
                      onClick={() => changeSort(column.key)}
                      className={`${column.className} inline-flex min-w-0 cursor-pointer items-center gap-1 truncate transition-colors hover:text-[var(--ov-fg)] ${
                        column.key === 'size' ? 'justify-end' : ''
                      }`}
                    >
                      <span className="truncate">{column.label}</span>
                      {sortKey === column.key && (
                        <IconChevronDown
                          size={10}
                          className={`shrink-0 transition-transform ${sortDesc ? '' : 'rotate-180'}`}
                        />
                      )}
                    </button>
                  ))}
                </div>
                <div
                  ref={scrollRef}
                  data-testid="explorer-list"
                  role="listbox"
                  aria-label={t('explorer.directory')}
                  aria-activedescendant={`${viewId}-row-${focusIndex}`}
                  aria-multiselectable="true"
                  tabIndex={0}
                  onFocus={() => {
                    focusZoneRef.current = 'list';
                  }}
                  onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}
                  className="ov-explorer-surface relative min-h-0 flex-1 overflow-auto py-1 text-xs"
                >
                  <div className="relative min-w-0" style={{ height: viewTotal * rowHeight }}>
                    {rows}
                  </div>
                </div>
              </>
            )}
          </div>
          {showPreview && (
            <>
              {!previewZoomed && (
                <div
                  role="separator"
                  aria-orientation="vertical"
                  aria-label={t('explorer.preview')}
                  tabIndex={0}
                  data-dragging={draggingResizer === 'preview' || undefined}
                  onPointerDown={(e) => {
                    e.preventDefault();
                    startResizerDrag('preview', e.clientX);
                  }}
                  onKeyDown={(e) => {
                    const rtl = document.documentElement.dir === 'rtl';
                    if (e.key === 'ArrowRight') setPreviewWidthPct((p) => Math.max(26, Math.min(62, p + (rtl ? 3 : -3))));
                    else if (e.key === 'ArrowLeft') setPreviewWidthPct((p) => Math.max(26, Math.min(62, p + (rtl ? -3 : 3))));
                  }}
                  className="ov-explorer-resizer -ms-[2px] -me-[3px] z-10"
                />
              )}
              <ExplorerPreviewPane
                viewId={viewId}
                uri={uri}
                locale={locale}
                widthPct={previewWidthPct}
                previewItem={previewItem}
                previewDoc={previewDoc}
                previewStatus={previewStatus}
                previewMs={previewMs}
                previewZoomed={previewZoomed}
                pinnedPreviewName={pinnedPreview?.name ?? null}
                pinnedNotice={pinnedNotice}
                onTogglePin={() => {
                  if (pinnedPreview?.name === previewItem.name) {
                    setPinnedPreview(null);
                    pinnedPreviewRef.current = null;
                    const current = itemAt(stateRef.current.focusIndex);
                    if (current && current.name !== previewItem.name) {
                      schedulePreview(current, 0);
                    }
                  } else {
                    const generation = `${previewItem.name}|${previewItem.size_bytes ?? ''}|${previewItem.modified_at ?? ''}`;
                    setPinnedPreview({ name: previewItem.name, generation });
                    pinnedPreviewRef.current = { name: previewItem.name, generation };
                  }
                }}
                onToggleZoom={() => {
                  setPreviewZoomed((z) => !z);
                  if (previewZoomed) scrollRef.current?.focus();
                }}
                onOpenItem={(item) => void openItem(item)}
                onDismissPinnedNotice={() => setPinnedNotice(false)}
                onLoadAnyway={(item) => void openPreview(item, true)}
                onOpenDocument={onOpenDocument}
                onClosePreviewDoc={() => closePreviewDoc()}
                onHidePreview={togglePreviewHidden}
              />
            </>
          )}
        </div>

        <div role="status" className="ov-statusbar flex-nowrap gap-2 text-[11px]">
          <div className="flex min-w-0 items-center gap-2 overflow-hidden">
            {meta && (
              <span className="ov-num shrink-0">
                {t('explorer.showing', { shown: viewTotal, total: meta.total_known })}
              </span>
            )}
            <span className="ov-num truncate">
              {t('explorer.selected_count', { count: selectionSummary.count })}
              {selectionSummary.count > 0 &&
                ` · ${t('explorer.selected_known_size', {
                  size: formatSize(selectionSummary.knownBytes, locale),
                })}`}
              {selectionSummary.missingCount > 0 &&
                ` · ${t('explorer.selected_unknown_size', {
                  count: selectionSummary.missingCount,
                })}`}
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            {onOpenInSplit && (
              <button
                type="button"
                data-testid="explorer-open-in-split"
                onClick={() => onOpenInSplit(uri)}
                className="ov-btn-ghost h-5 gap-1 px-2 text-[11px] text-[var(--ov-muted)] hover:text-[var(--ov-fg)]"
              >
                <IconSplitPane size={11} />
                <span>{t('explorer.open_in_split')}</span>
              </button>
            )}
            <button
              type="button"
              aria-pressed={collectionOpen}
              data-testid="explorer-collection-toggle"
              onClick={() => {
                const next = !collectionOpen;
                setCollectionOpen(next);
                if (next) {
                  for (const entry of getCollection()) {
                    void verifyCollectionEntry(entry);
                  }
                }
              }}
              className={`ov-btn-ghost h-5 gap-1 px-2 text-[11px] ${
                collectionOpen || collection.length > 0
                  ? 'ov-btn-ghost-active'
                  : 'text-[var(--ov-muted)] hover:text-[var(--ov-fg)]'
              }`}
            >
              <IconCollection size={11} />
              <span>{t('explorer.collection', { count: collection.length })}</span>
            </button>
          </div>
        </div>
      </section>
      <ExplorerOverlays
        locale={locale}
        collectionOpen={collectionOpen}
        collection={collection}
        onCloseCollection={() => setCollectionOpen(false)}
        onPreviewCollectionEntry={(entry) => {
          void explorerClient
            .lookup(entry.dirUri, entry.name)
            .then((found) => {
              if (found.item) {
                setCollectionStatus(entry.uri, 'ok');
                setPinnedPreview(null);
                pinnedPreviewRef.current = null;
                schedulePreview({ ...found.item, uri: entry.uri });
              } else {
                setCollectionStatus(entry.uri, 'missing');
              }
            })
            .catch(() => setCollectionStatus(entry.uri, 'missing'));
        }}
        onVerifyCollectionEntry={(entry) => void verifyCollectionEntry(entry)}
        onOpenCollectionEntry={(entry) => void onOpenDocument(entry.uri, { viewId, uri })}
        contextMenu={contextMenu}
        selectedCount={selection.keys.size}
        surfaceRef={scrollRef}
        onRunContextAction={(actionId, item) => void runContextAction(actionId, item)}
        propertiesItem={propertiesItem}
        onCloseProperties={() => setPropertiesItem(null)}
      />
    </div>
  );
}
