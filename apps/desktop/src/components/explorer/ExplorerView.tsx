import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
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
import { getViewerComponent } from '../../viewers/registry';
import {
  setPreviewBodyFocused,
  ViewerHostModeProvider,
} from '../../viewers/ViewerHostModeContext';
import { requestPreviewOpen } from './previewLimiter';
import { explorerClient } from '../../services/explorerClient';
import { buildExplorerThumbUrl } from '../../services/assets';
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
  clearCollection,
  getCollection,
  removeFromCollection,
  setCollectionStatus,
  subscribeCollection,
  type CollectionEntry,
} from './collection';
import {
  buildExplorerContextActions,
  summarizeSelection,
  type ExplorerContextActionId,
} from './contextActions';
import { registerViewCommandProvider } from '../../utils/commandRegistry';
import { registerModeKeyHandler, setActiveKeyMode } from '../../utils/shortcut';
import { IconFolderOpen } from '../Icons';
import { breadcrumbSegments, directoryDisplayName, parentDirectoryUri } from './directoryUri';
import {
  clearExplorerSessions,
  decideRestore,
  peekExplorerSession,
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
import {
  correctionFor,
  literalizeFilterToken,
  parseFilterQuery,
  removeFilterToken,
  replaceFilterToken,
} from './filterSyntax';
import {
  beginBack,
  beginForward,
  beginNavigation,
  canGoBack,
  canGoForward,
  commitPending,
  createNavHistory,
  currentUri as navCurrentUri,
  failPending,
  type NavHistory,
} from './navHistory';
import { registerLoadedFiles } from './loadedFiles';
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
const ROW_HEIGHT = { detailed: 28, compact: 22 } as const;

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
}

function formatSize(bytes: number | null, locale: string): string {
  if (bytes === null) return '';
  return new Intl.NumberFormat(locale, {
    style: 'unit',
    unit: bytes < 1024 ? 'byte' : bytes < 1024 ** 2 ? 'kilobyte' : bytes < 1024 ** 3 ? 'megabyte' : 'gigabyte',
    maximumFractionDigits: 1,
  }).format(bytes < 1024 ? bytes : bytes / 1024 ** (bytes < 1024 ** 2 ? 1 : bytes < 1024 ** 3 ? 2 : 3));
}

function formatModified(epochMs: number | null, locale: string): string {
  if (epochMs === null) return '';
  return new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' }).format(
    new Date(epochMs),
  );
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
export function ExplorerView({ viewId, uri, locale, onNavigate, onOpenDocument, onOpenBackground, onOpenDirectory, onOpenInSplit, onCompareSelected, lockedRootUri, locateKey, locateSeq }: ExplorerViewProps) {
  const { t } = useTranslation('common');
  const [meta, setMeta] = useState<ExplorerSnapshotMeta | null>(null);
  const [locations, setLocations] = useState<ExplorerLocations>({ locations: [], volumes: [], volume_generation: 0 });
  const [error, setError] = useState(false);
  const [loading, setLoading] = useState(true);
  const [density, setDensity] = useState<ExplorerDensity>('detailed');
  // EXP-11 multi-column / EXP-13 grid share the view-mode switch.
  const [viewMode, setViewMode] = useState<'list' | 'columns' | 'grid'>('list');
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
  const [zoom, setZoom] = useState(1);
  recursiveRef.current = recursive;
  const columnSeqRef = useRef(0);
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
  const [previewMs, setPreviewMs] = useState<number | null>(null);
  const [restoreMs, setRestoreMs] = useState<number | null>(null);
  const [viewportHeight, setViewportHeight] = useState(560);
  // EXP-04 navigation history: owned here, committed only on load success.
  const [navHistory, setNavHistory] = useState<NavHistory>(() => createNavHistory(uri));
  const navHistoryRef = useRef(navHistory);
  navHistoryRef.current = navHistory;
  const [navFailed, setNavFailed] = useState(false);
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
  }, [uri]);
  useEffect(() => {
    const el = contentRef.current;
    if (!el) return;
    const measure = () => setContentWidth(el.clientWidth || 960);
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
              uri: `${parentUri}${encodeURIComponent(item.name)}/`,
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

  const [, setCacheVersion] = useState(0);

  const generationRef = useRef(0);
  const snapshotIdRef = useRef(0);
  const requestIdRef = useRef(0);
  const cacheRef = useRef(new Map<number, ExplorerItem[]>());
  const inflightRef = useRef(new Set<number>());
  const focusKeyRef = useRef<string | null>(null);
  const anchorIndexRef = useRef(0);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const filterInputRef = useRef<HTMLInputElement | null>(null);
  const composingRef = useRef(false);
  const authRef = useRef<AuthorizationState>({
    generation: '0:0', recentEpoch: 0, volumeGeneration: 0, privacy: false,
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

  // Report preview demand tier (EXP-08) without disturbing formal
  // demand: the shell's formal reports keep preview demand (None).
  useEffect(() => {
    if (!previewDoc) return;
    void docClient
      .docSetActive(null, undefined, [previewDoc.doc_id])
      .catch(() => {});
    return () => {
      void docClient.docSetActive(null, undefined, []).catch(() => {});
    };
  }, [previewDoc]);
  const sceneRef = useRef<{
    meta: ExplorerSnapshotMeta | null;
    density: ExplorerDensity;
    scrollTop: number;
  }>({ meta: null, density: 'detailed', scrollTop: 0 });
  sceneRef.current = { meta, density, scrollTop };
  const uriRef = useRef(uri);
  uriRef.current = uri;
  const stateRef = useRef({
    viewTotal, focusIndex, selection, sortKey, sortDesc, filterQuery, filterKind, showHidden,
  });
  stateRef.current = {
    viewTotal, focusIndex, selection, sortKey, sortDesc, filterQuery, filterKind, showHidden,
  };
  const filterActive = filterQuery.trim() !== '' || filterKind !== 'all' || !showHidden;
  const parsedFilter = useMemo(() => parseFilterQuery(filterQuery), [filterQuery]);

  const rowHeight = Math.round(ROW_HEIGHT[density] * zoom);

  const itemAt = useCallback((index: number): ExplorerItem | null => {
    const chunk = cacheRef.current.get(Math.floor(index / EXPLORER_WINDOW_CHUNK));
    return chunk?.[index % EXPLORER_WINDOW_CHUNK] ?? null;
  }, []);

  const fetchChunk = useCallback(
    async (chunkIndex: number, applySort?: boolean) => {
      const snapshotId = snapshotIdRef.current;
      if (!snapshotId || cacheRef.current.has(chunkIndex) || inflightRef.current.has(chunkIndex)) {
        return;
      }
      inflightRef.current.add(chunkIndex);
      const generation = generationRef.current;
      try {
        const window = await explorerClient.snapshotWindow(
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
        );
        if (generation !== generationRef.current || snapshotId !== snapshotIdRef.current) return;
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
      } catch {
        if (generation === generationRef.current) setError(true);
      } finally {
        inflightRef.current.delete(chunkIndex);
      }
    },
    [],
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
      const top = index * ROW_HEIGHT[density];
      if (top < el.scrollTop) el.scrollTop = top;
      else if (top + ROW_HEIGHT[density] > el.scrollTop + el.clientHeight) {
        el.scrollTop = top + ROW_HEIGHT[density] - el.clientHeight;
      }
      setScrollTop(el.scrollTop);
    },
    [density],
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
      inflightRef.current.clear();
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
          setViewTotal(located.view_total);
          setSortState(located.sort_state ?? 'stable');
          if (located.index !== null) index = located.index;
        } catch {
          /* keep index 0; selection keys are untouched either way */
        }
      }
      setFocusIndex(index);
      anchorIndexRef.current = index;
      if (!key) {
        // No anchor key: still refresh view_total under the new filter.
        await fetchChunk(0);
      }
      ensureRange(index, index + EXPLORER_WINDOW_CHUNK);
      scrollToIndex(index);
      setCacheVersion((v) => v + 1);
    },
    [ensureRange, fetchChunk, scrollToIndex],
  );

  /** Current authorization: history epoch (clear-history signal),
   *  volume generation (device signal), unified privacy switch
   *  (existing record-recent setting). */
  const fetchAuthorization = useCallback(async (): Promise<AuthorizationState> => {
    const [history, locs] = await Promise.all([
      docClient.historyGet().catch(() => null),
      explorerClient.locations().catch(() => null),
    ]);
    if (locs) setLocations(locs);
    const recentEpoch = history?.recent_epoch ?? authRef.current.recentEpoch;
    const volumeGeneration = locs?.volume_generation ?? authRef.current.volumeGeneration;
    const auth: AuthorizationState = {
      generation: `${recentEpoch}:${volumeGeneration}`,
      recentEpoch,
      volumeGeneration,
      privacy: history ? !history.record_recent_files : authRef.current.privacy,
    };
    authRef.current = auth;
    // Clear-history epoch / privacy prunes recent locations; pinned
    // directories survive both (EXP-09).
    updateQuickAccess(
      pruneRecent(getQuickAccess(), { privacy: auth.privacy, epoch: auth.recentEpoch }),
    );
    return auth;
  }, []);

  /** Revalidation with the 1s hide deadline (EXP-06a). Timeout hides
   *  stale names; `changed` (EXP-06) triggers an in-place rescan. */
  const revalidate = useCallback(
    async (snapshotId: number): Promise<{ valid: boolean; changed: boolean }> => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<{ valid: boolean; changed: boolean }>((resolve) => {
        timer = setTimeout(() => resolve({ valid: false, changed: false }), 1000);
      });
      try {
        return await Promise.race([
          explorerClient
            .snapshotRevalidate(snapshotId)
            .then((r) => ({ valid: r.valid, changed: r.changed }))
            .catch(() => ({ valid: false, changed: false })),
          timeout,
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    },
    [],
  );

  const withdraw = useCallback(() => {
    // Authorization lost: names come down immediately, cache dropped.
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
  }, []);

  const closePreviewDoc = useCallback(() => {
    const doc = previewDocRef.current;
    if (doc) {
      previewDocRef.current = null;
      void docClient.docClose(doc.doc_id).catch(() => {});
    }
    setPreviewDoc(null);
  }, []);

  /**
   * Reselection preview (EXP-08a): placeholder/reparse precheck before
   * any content read (never recalls cloud files), size budget card,
   * then an isolated preview open through the limiter. The preview doc
   * never enters tabs/recent/progress/closed stack/snapshot.
   */
  const openPreview = useCallback(
    async (item: ExplorerItem, force = false) => {
      const generation = ++previewGenRef.current;
      setPreviewItem(item);
      setPreviewZoomed(false);
      if (item.kind === 'directory' || item.kind === 'volume') {
        closePreviewDoc();
        setPreviewStatus('idle');
        return;
      }
      if (item.attrs.cloud_placeholder || item.attrs.offline) {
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
        let itemUri = item.uri;
        if (!itemUri && snapshotIdRef.current) {
          const resolved = await explorerClient.snapshotResolve(
            snapshotIdRef.current,
            item.name,
          );
          itemUri = resolved.item?.uri ?? null;
          // Reparse target recheck: an unresolved link target is
          // metadata-only, never an automatic read through it.
          if (resolved.item?.attrs.unknown) return null;
        }
        if (!itemUri) return null;
        const history = await docClient.historyGet().catch(() => null);
        return docClient.docOpen(itemUri, {
          recentEpoch: history?.recent_epoch ?? 1,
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
    [closePreviewDoc, viewId],
  );

  /** Arrow reselection debounces 100ms; a click requests immediately. */
  const schedulePreview = useCallback(
    (item: ExplorerItem | null, immediate: boolean) => {
      // EXP-15: while pinned, reselection moves only the list selection.
      if (
        pinnedPreviewRef.current &&
        item &&
        item.name !== pinnedPreviewRef.current.name
      ) {
        return;
      }
      if (previewTimerRef.current) clearTimeout(previewTimerRef.current);
      if (!item) {
        setPreviewItem(null);
        closePreviewDoc();
        setPreviewStatus('idle');
        return;
      }
      // Title/metadata update at once; the old body comes down. A
      // changed content generation (size/mtime) forces a fresh open
      // instead of reusing the stale preview body (EXP-08).
      const generation = `${item.name}|${item.size_bytes ?? ''}|${item.modified_at ?? ''}`;
      if (previewGenerationRef.current !== generation) {
        previewGenerationRef.current = generation;
        closePreviewDoc();
      }
      setPreviewItem(item);
      if (immediate) {
        void openPreview(item);
      } else {
        previewTimerRef.current = setTimeout(() => void openPreview(item), 100);
      }
    },
    [closePreviewDoc, openPreview],
  );

  const restoreSession = useCallback(
    async (cached: CachedExplorerSession, generation: number) => {
      const started = performance.now();
      snapshotIdRef.current = cached.snapshotId;
      cacheRef.current.clear();
      inflightRef.current.clear();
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
      if (scrollRef.current) scrollRef.current.scrollTop = cached.scrollTop;
      if (cached.focusZone === 'filter') filterInputRef.current?.focus();
      else scrollRef.current?.focus();
      const focusItem = itemAt(cached.focusIndex);
      if (cached.pinnedPreview) {
        // EXP-15: reopen the pinned preview by record; a changed
        // content generation returns to the first screen with a notice
        // (no temporary position is migrated across versions).
        setPinnedPreview(cached.pinnedPreview);
        pinnedPreviewRef.current = cached.pinnedPreview;
        const located = await explorerClient
          .snapshotLocate(cached.snapshotId, cached.pinnedPreview.name, {
            sortKey: cached.sortKey,
            sortDesc: cached.sortDesc,
            filterQuery: '',
            filterKind: 'all',
          })
          .catch(() => null);
        if (located?.index !== null && located?.index !== undefined) {
          await fetchChunk(Math.floor(located.index / EXPLORER_WINDOW_CHUNK));
          const pinnedItem = itemAt(located.index);
          if (pinnedItem) {
            const generation = `${pinnedItem.name}|${pinnedItem.size_bytes ?? ''}|${pinnedItem.modified_at ?? ''}`;
            if (generation !== cached.pinnedPreview.generation) {
              setPinnedNotice(true);
              setPinnedPreview({ name: pinnedItem.name, generation });
              pinnedPreviewRef.current = { name: pinnedItem.name, generation };
            }
            schedulePreview(pinnedItem, true);
          }
        } else {
          setPinnedNotice(true);
          setPinnedPreview(null);
          pinnedPreviewRef.current = null;
          if (focusItem) schedulePreview(focusItem, true);
        }
      } else if (focusItem) schedulePreview(focusItem, true);
      // Name-restore time, reported separately from skeleton time.
      setRestoreMs(performance.now() - started);
    },
    [fetchChunk, itemAt, schedulePreview],
  );

  const loadFresh = useCallback(
    async (generation: number) => {
      const { meta: nextMeta, requestId } = await explorerClient.snapshotOpen({
        uri,
        // Per-directory snapshot identity: navigating away and back must
        // not let the engine replace the cached snapshot (EXP-04/06).
        viewId: `${viewId}\n${uri}`,
        generation,
        locale,
      });
      requestIdRef.current = requestId;
      if (generation !== generationRef.current) {
        void explorerClient.snapshotClose(nextMeta.snapshot_id).catch(() => {});
        return;
      }
      // The previous directory's snapshot stays alive in the session
      // cache for back/forward restore; eviction closes it.
      snapshotIdRef.current = nextMeta.snapshot_id;
      cacheRef.current.clear();
      inflightRef.current.clear();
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
      if (scrollRef.current) scrollRef.current.scrollTop = 0;
      // Large directories show the labelled temporary order first frame.
      await fetchChunk(0, nextMeta.sort_state === 'temporary' ? false : undefined);
      const first = itemAt(0);
      if (first) {
        focusKeyRef.current = first.name;
        setSelection(selectSingle(emptySelection, first.name).selection);
        schedulePreview(first, true);
      }
    },
    [uri, viewId, locale, fetchChunk, itemAt, schedulePreview],
  );

  /** EXP-06: rescan in place after a detected change (or manual
   *  refresh), preserving sort/filter/selection/focus by position key. */
  const refreshPreservingScene = useCallback(async () => {
    const generation = generationRef.current;
    const { meta: nextMeta, requestId } = await explorerClient.snapshotOpen({
      uri,
      viewId: `${viewId}\n${uri}`,
      generation,
      locale,
    });
    requestIdRef.current = requestId;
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
  const refreshPreservingRef = useRef(refreshPreservingScene);
  refreshPreservingRef.current = refreshPreservingScene;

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
    try {
      const auth = await fetchAuthorization();
      if (generation !== generationRef.current) return;
      if (auth.privacy) {
        // Privacy switch on: every cached name comes down at once.
        clearExplorerSessions(null, (evicted) => {
          void explorerClient.snapshotClose(evicted.snapshotId).catch(() => {});
        });
      }
      if (cached && !auth.privacy) {
        const decision = decideRestore(cached, auth);
        if (decision === 'drop') {
          takeExplorerSession(viewId, uri);
          void explorerClient.snapshotClose(cached.snapshotId).catch(() => {});
        } else if (decision === 'skeleton_recheck') {
          // No names or counts until revalidation passes.
          setSkeleton(true);
          setLoading(false);
          const check = await revalidate(cached.snapshotId);
          if (generation !== generationRef.current) return;
          takeExplorerSession(viewId, uri);
          if (check.valid) {
            await restoreSession(cached, generation);
            applyNavHistory(commitPending(navHistoryRef.current, uri));
            updateQuickAccess(
              noteRecent(getQuickAccess(), uri, {
                privacy: authRef.current.privacy,
                epoch: authRef.current.recentEpoch,
              }),
            );
            if (check.changed) void refreshPreservingRef.current().catch(() => {});
            return;
          }
          void explorerClient.snapshotClose(cached.snapshotId).catch(() => {});
          setSkeleton(false);
        } else {
          takeExplorerSession(viewId, uri);
          await restoreSession(cached, generation);
          applyNavHistory(commitPending(navHistoryRef.current, uri));
            updateQuickAccess(
              noteRecent(getQuickAccess(), uri, {
                privacy: authRef.current.privacy,
                epoch: authRef.current.recentEpoch,
              }),
            );
          // Async recheck: external revocation withdraws immediately;
          // a changed directory rescans in place, scene preserved.
          void revalidate(cached.snapshotId).then((check) => {
            if (generation !== generationRef.current) return;
            if (!check.valid) withdraw();
            else if (check.changed) void refreshPreservingRef.current().catch(() => {});
          });
          return;
        }
      }
      setLoading(true);
      await loadFresh(generation);
      if (generation === generationRef.current) {
        applyNavHistory(commitPending(navHistoryRef.current, uri));
            updateQuickAccess(
              noteRecent(getQuickAccess(), uri, {
                privacy: authRef.current.privacy,
                epoch: authRef.current.recentEpoch,
              }),
            );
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
        setError(true);
        setMeta(null);
        setViewTotal(0);
        setSkeleton(false);
      }
    } finally {
      if (generation === generationRef.current) setLoading(false);
    }
  }, [uri, viewId, fetchAuthorization, loadFresh, restoreSession, revalidate, withdraw, applyNavHistory, onNavigate]);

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
          await fetchAuthorization();
          const check = await revalidate(snapshotIdRef.current);
          if (generation !== generationRef.current) return;
          if (!check.valid) {
            withdraw();
          } else if (check.changed) {
            await refreshPreservingScene();
            setDirChangedNotice(true);
          }
        })
        .catch(() => {
          if (generation === generationRef.current) setError(true);
        });
    },
    [uri, fetchAuthorization, revalidate, withdraw, refreshPreservingScene],
  );
  const changeHintRef = useRef(handleDirectoryChangeHint);
  changeHintRef.current = handleDirectoryChangeHint;

  /** Refresh: revalidate authorization, rescan preserving the scene;
   *  a directory that vanished falls back to the error state. Bursts
   *  coalesce and transient failures retry (EXP-19). */
  const refresh = useCallback(async () => {
    try {
      await refreshCoalescerRef.current.run(async () => {
        await fetchAuthorization();
        await refreshPreservingScene();
      });
      setError(false);
      setDirChangedNotice(false);
    } catch {
      setError(true);
    }
  }, [fetchAuthorization, refreshPreservingScene]);

  useEffect(() => {
    void load();
    return () => {
      generationRef.current += 1;
      previewGenRef.current += 1;
      if (previewTimerRef.current) clearTimeout(previewTimerRef.current);
      closePreviewDoc();
      if (requestIdRef.current) void explorerClient.cancel(requestIdRef.current).catch(() => {});
      // Switching away caches the scene (EXP-06a) instead of closing the
      // snapshot; privacy mode clears on switch-away. Tab close clears
      // through clearExplorerSessions in the shell.
      const scene = sceneRef.current;
      if (snapshotIdRef.current && scene.meta && !authRef.current.privacy) {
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
            focusZone: focusZoneRef.current,
            tier: sourceTier(uri),
            authorization: authRef.current,
            savedAt: Date.now(),
            pinnedPreview: pinnedPreviewRef.current,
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
    };
  }, [load, uri, viewId, closePreviewDoc]);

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
    void systemClient
      .prefsGet(DISPLAY_PREFS_KEY)
      .catch(() => null)
      .then((raw) => {
        if (!alive) return;
        const store = parseDisplayPrefsStore(raw);
        prefsStoreRef.current = store;
        const { prefs, scope } = resolveDisplayPrefs(store, uri);
        setPrefScope(scope);
        setViewMode(prefs.viewMode);
        setDensity(prefs.density);
        setShowHidden(prefs.showHidden);
        prefsLoadedForRef.current = uri;
      });
    return () => {
      alive = false;
    };
  }, [uri]);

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
        if (item) schedulePreview(item, true);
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
  }, [loading]);

  const gridCols = Math.max(1, Math.floor(contentWidth / 132));
  const gridRowHeight = 132;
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
    if (!loading && viewTotal > 0) ensureRange(visibleStart, visibleEnd);
  }, [loading, viewTotal, visibleStart, visibleEnd, ensureRange]);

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
      setFocusIndex(index);
      scrollToIndex(index);
      ensureRange(index, index + 1);
      let item = itemAt(index);
      if (!item) {
        await fetchChunk(Math.floor(index / EXPLORER_WINDOW_CHUNK));
        item = itemAt(index);
      }
      if (!item) return;
      focusKeyRef.current = item.name;
      schedulePreview(item, false);
      if (extend && current.anchorKey !== null) {
        const from = Math.min(anchorIndexRef.current, index);
        const to = Math.max(anchorIndexRef.current, index);
        if (to - from + 1 > SELECTION_MAX_ITEMS) {
          setBudgetNotice(true);
          return;
        }
        const keys = await fetchKeys(from, to);
        applySelection(selectRange(current, keys, item.name));
      } else {
        anchorIndexRef.current = index;
        applySelection(selectSingle(current, item.name));
      }
    },
    [applySelection, ensureRange, fetchChunk, fetchKeys, itemAt, scrollToIndex, schedulePreview],
  );

  const openItem = useCallback(
    async (item: ExplorerItem) => {
      let itemUri = item.uri;
      if (!itemUri && snapshotIdRef.current) {
        const resolved = await explorerClient
          .snapshotResolve(snapshotIdRef.current, item.name)
          .catch(() => null);
        itemUri = resolved?.item?.uri ?? null;
      }
      if (!itemUri) return;
      if (item.kind === 'directory' || item.kind === 'volume') {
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
      if (opened !== false && promotion) {
        previewGenRef.current += 1;
        closePreviewDoc();
        setPreviewItem(null);
        setPreviewStatus('idle');
        setPreviewZoomed(false);
      }
    },
    [closePreviewDoc, onOpenDocument, viewId, uri],
  );

  /** Middle-click: background tab, previous location untouched. */
  const openItemBackground = useCallback(
    async (item: ExplorerItem) => {
      if (!onOpenBackground) return;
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
        item.kind === 'directory' || item.kind === 'volume' ? 'directory' : 'document',
      );
    },
    [onOpenBackground],
  );

  // EXP-11 multi-column browsing. Each column is a bounded window of a
  // throwaway snapshot; changing an ancestor bumps the generation so
  // in-flight requests for the old branch are revoked (cancelled and
  // discarded) instead of landing as stale columns.
  const fetchColumnItems = useCallback(
    async (dirUri: string, seq: number) => {
      const { meta: colMeta, requestId } = await explorerClient.snapshotOpen({
        uri: dirUri,
        viewId: `col-${viewId}-${seq}`,
        generation: seq,
        locale,
      });
      try {
        if (seq !== columnSeqRef.current) {
          void explorerClient.cancel(requestId).catch(() => {});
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
    if (viewMode !== 'columns') return;
    const seq = columnSeqRef.current;
    for (const dirUri of columnChain(branchUri)) {
      if (!columnItems.has(dirUri)) void fetchColumnItems(dirUri, seq);
    }
    // columnItems intentionally read once per branch/mode change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [viewMode, branchUri, fetchColumnItems]);

  const selectColumnItem = useCallback(
    (columnUri: string, item: ExplorerItem, focusColumn: number) => {
      const isDir = item.kind === 'directory' || item.kind === 'volume';
      columnSeqRef.current += 1; // revoke old-branch requests
      setColumnSelection((prev) => new Map(prev).set(columnUri, item.name));
      setBranchUri(branchAfterSelect(columnUri, item.name, isDir));
      setColumnFocus(isDir ? focusColumn + 1 : focusColumn);
      if (isDir) {
        setPreviewItem(null);
        closePreviewDoc();
        setPreviewStatus('idle');
      } else {
        // Resolve identity through the exact-name lookup of the owning
        // directory (bounded, no path fragments), then preview.
        void explorerClient
          .lookup(columnUri, item.name)
          .then((found) => {
            const resolved = found.item?.uri
              ? { ...item, uri: found.item.uri }
              : { ...item, uri: columnChildUri(columnUri, item.name, false) };
            schedulePreview(resolved, true);
          })
          .catch(() => schedulePreview(item, true));
      }
    },
    [closePreviewDoc, schedulePreview],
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
      schedulePreview(item, true);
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
        // Incremental steps: each returns only new hits; stopping is
        // cancelling and not stepping further.
        for (;;) {
          const step = await explorerClient.searchStep(started.search_id);
          if (gen !== searchGenRef.current) return;
          if (step.hits.length > 0) {
            setSearchHits((prev) => [...prev, ...step.hits]);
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

  const knownItems = new Map<string, ExplorerItem>();
  for (const chunk of cacheRef.current.values()) {
    for (const item of chunk) knownItems.set(item.name, item);
  }
  const selectionSummary = summarizeSelection(selection.keys, knownItems);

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
    applyFilter('', 'all', true);
  }, [applyFilter]);

  const selectAllInView = useCallback(async () => {
    const { viewTotal: total, selection: current } = stateRef.current;
    if (total === 0) return;
    const keys = await fetchKeys(0, Math.min(total, SELECTION_MAX_ITEMS + 1) - 1);
    applySelection(selectAll(current, keys, focusKeyRef.current));
  }, [applySelection, fetchKeys]);

  // mode:explorer keyboard dimension.
  useEffect(() => {
    setActiveKeyMode('mode:explorer', viewId);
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
      if (e.key === 'Escape' && previewZoomedRef.current) {
        setPreviewZoomed(false);
        scrollRef.current?.focus();
        return true;
      }
      const { focusIndex: focus, viewTotal: total } = stateRef.current;
      const page = Math.max(1, Math.floor(viewportHeight / rowHeight) - 1);
      if ((e.ctrlKey || e.metaKey) && !e.altKey && ['+', '=', '-', '0'].includes(e.key)) {
        e.preventDefault();
        setZoom((prev) =>
          e.key === '0'
            ? 1
            : Math.min(1.6, Math.max(0.8, Math.round((prev + (e.key === '-' ? -0.1 : 0.1)) * 10) / 10)),
        );
        return true;
      }
      if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 'a') {
        void selectAllInView();
        return true;
      }
      if (e.key === 'F5' || ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'r')) {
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
        if (e.key === 'ArrowLeft') { goBack(); return true; }
        if (e.key === 'ArrowRight') { goForward(); return true; }
        if (e.key === 'ArrowUp') {
          const parent = parentDirectoryUri(uri);
          if (parent) navigateRef.current(parent);
          return true;
        }
        return false;
      }
      if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 'f') {
        filterInputRef.current?.focus();
        filterInputRef.current?.select();
        return true;
      }
      // EXP-13 grid: arrows move by one cell / one row.
      if (columnStateRef.current.viewMode === 'grid') {
        const cols = Math.max(1, Math.floor(contentWidth / 132));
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
            if (isDir) navigateRef.current(columnChildUri(columnUri, selected.name, true));
            else {
              void explorerClient
                .lookup(columnUri, selected.name)
                .then((found) =>
                  openItem(
                    found.item?.uri ? { ...selected, uri: found.item.uri } : selected,
                  ),
                )
                .catch(() => void openItem(selected));
            }
          }
          return true;
        }
      }
      if (e.ctrlKey || e.metaKey || e.altKey) return false;
      const { filterQuery: query, filterKind: kind } = stateRef.current;
      const active = query.trim() !== '' || kind !== 'all';
      if (e.key === 'Escape' && active) {
        clearFilter();
        return true;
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
      if (e.key === ' ' && !active && previewItemRef.current) {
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
      setActiveKeyMode(null);
    };
  }, [viewId, uri, onNavigate, moveFocus, openItem, itemAt, selectAllInView, viewportHeight, rowHeight, applyFilter, clearFilter, refresh, goBack, goForward, selectColumnItem, contentWidth]);

  useEffect(
    () =>
      registerViewCommandProvider(viewId, 'mode:explorer', () => [
        {
          id: 'explorer.open_folder',
          label: t('explorer.open_folder'),
          run: () => {},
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
    [viewId, uri, onNavigate, t, clearFilter, goBack, goForward],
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
    schedulePreview(item, true);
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

  const crumbs = breadcrumbSegments(uri);
  const chain = columnChain(branchUri);
  const shownColumns = visibleColumns(
    chain,
    Math.max(COLUMN_WIDTH_PX, contentWidth - (previewItem ? contentWidth * 0.45 : 0)),
  );
  const parent = parentDirectoryUri(uri);
  const columns: { key: ExplorerSortKey; label: string; className: string }[] = [
    { key: 'name', label: t('explorer.name'), className: 'min-w-0 flex-1 text-start' },
    ...(density === 'detailed'
      ? [
          { key: 'modified' as ExplorerSortKey, label: t('explorer.modified'), className: 'w-36 shrink-0 text-start' },
          { key: 'kind' as ExplorerSortKey, label: t('explorer.kind'), className: 'w-24 shrink-0 text-start' },
          { key: 'size' as ExplorerSortKey, label: t('explorer.size'), className: 'w-24 shrink-0 text-end' },
        ]
      : []),
  ];

  const rows = [];
  for (let index = visibleStart; index < visibleEnd; index += 1) {
    const item = itemAt(index);
    if (!item) {
      rows.push(
        <div
          key={`pending-${index}`}
          aria-hidden="true"
          className="absolute inset-x-0"
          style={{ top: index * rowHeight, height: rowHeight }}
        />,
      );
      continue;
    }
    const selected = selection.keys.has(item.name);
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
        className={`absolute inset-x-0 flex min-w-0 cursor-default items-center gap-2 px-3 ${
          selected ? 'bg-[var(--ov-accent-soft)]' : ''
        } ${item.attrs.hidden ? 'opacity-60' : ''} ${
          index === focusIndex ? 'outline outline-1 -outline-offset-1 outline-[var(--ov-accent)]' : ''
        }`}
        style={{ top: index * rowHeight, height: rowHeight }}
      >
        <span className="flex min-w-0 flex-1 items-center gap-1.5">
          {(item.kind === 'directory' || item.kind === 'volume') && (
            <IconFolderOpen size={13} className="shrink-0" />
          )}
          <span className="min-w-0 truncate" title={item.name}>
            {item.name}
          </span>
          {item.is_link && (
            <span className="shrink-0 text-[10px] text-[var(--ov-muted)]">{t('explorer.link')}</span>
          )}
          {item.attrs.cloud_placeholder && (
            <span className="shrink-0 text-[10px] text-[var(--ov-muted)]">
              {t('explorer.cloud_placeholder')}
            </span>
          )}
          {item.attrs.hidden && (
            <span className="shrink-0 text-[10px] text-[var(--ov-muted)]">{t('explorer.hidden')}</span>
          )}
        </span>
        {density === 'detailed' && (
          <>
            <span className="w-36 shrink-0 truncate text-[var(--ov-muted)]">
              {formatModified(item.modified_at, locale)}
            </span>
            <span className="w-24 shrink-0 truncate text-[var(--ov-muted)]">
              {item.kind === 'directory' || item.kind === 'volume'
                ? t('explorer.folder_kind')
                : t('explorer.file_kind')}
            </span>
            <span className="w-24 shrink-0 truncate text-end text-[var(--ov-muted)]">
              {formatSize(item.size_bytes, locale)}
            </span>
          </>
        )}
      </div>,
    );
  }

  const renderTreeNode = (nodeUri: string, label: string, depth: number): React.ReactNode => {
    const expanded = treeExpanded.has(nodeUri);
    const children = treeChildren.get(nodeUri);
    return (
      <div key={nodeUri} className="min-w-0">
        <div
          className="flex min-w-0 items-center gap-0.5"
          style={{ paddingInlineStart: depth * 12 }}
        >
          <button
            type="button"
            aria-label={t(expanded ? 'explorer.collapse' : 'explorer.expand')}
            aria-expanded={expanded}
            data-testid={`explorer-tree-toggle-${nodeUri}`}
            onClick={() => toggleTreeNode(nodeUri)}
            className="shrink-0 rounded px-0.5 text-[var(--ov-muted)] hover:bg-[var(--ov-surface-hover)]"
          >
            {expanded ? '▾' : '▸'}
          </button>
          <button
            type="button"
            title={label}
            aria-current={nodeUri === uri ? 'page' : undefined}
            onClick={() => navigate(nodeUri)}
            className={`min-w-0 flex-1 truncate rounded px-1.5 py-1 text-start hover:bg-[var(--ov-surface-hover)] ${
              nodeUri === uri ? 'bg-[var(--ov-accent-soft)]' : ''
            }`}
          >
            {label}
          </button>
        </div>
        {expanded &&
          (children === undefined ? (
            <div className="px-6 py-0.5 text-[var(--ov-muted)]">{t('explorer.loading')}</div>
          ) : (
            children.map((child) => renderTreeNode(child.uri, child.name, depth + 1))
          ))}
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
    if (!text || text.includes('\\') || text.includes(':') || text.startsWith('/')) {
      setAddressInvalid(true);
      return;
    }
    let target: string | null = uri;
    for (const segment of text.split('/')) {
      if (!target) break;
      if (segment === '' || segment === '.') continue;
      if (segment === '..') target = parentDirectoryUri(target);
      else target = `${target}${encodeURIComponent(segment)}/`;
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
      <nav
        aria-label={t('explorer.locations')}
        className="flex w-44 shrink-0 flex-col gap-0.5 overflow-y-auto border-e border-[var(--ov-border-subtle)] p-2 text-xs"
      >
        <div className="flex items-center justify-between px-1 pb-1">
          <span className="font-medium text-[var(--ov-muted)]">{t('explorer.quick_access')}</span>
          <button
            type="button"
            aria-pressed={quickAccess.pinned.includes(uri)}
            title={t(quickAccess.pinned.includes(uri) ? 'explorer.unpin_directory' : 'explorer.pin_directory')}
            aria-label={t(quickAccess.pinned.includes(uri) ? 'explorer.unpin_directory' : 'explorer.pin_directory')}
            data-testid="explorer-pin-current"
            onClick={() => updateQuickAccess(togglePinned(getQuickAccess(), uri))}
            className="shrink-0 rounded px-1 hover:bg-[var(--ov-surface-hover)]"
          >
            {quickAccess.pinned.includes(uri) ? '★' : '☆'}
          </button>
        </div>
        {quickAccess.pinned.map((pinnedUri) => (
          <div key={pinnedUri} className="flex min-w-0 items-center gap-0.5">
            <span aria-hidden="true" className="shrink-0 px-0.5">★</span>
            <button
              type="button"
              title={directoryDisplayName(pinnedUri)}
              aria-current={pinnedUri === uri ? 'page' : undefined}
              onClick={() => navigate(pinnedUri)}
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
              onClick={() => navigate(recent.uri)}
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

      <section className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        <div className="relative flex min-w-0 items-center gap-1 border-b border-[var(--ov-border-subtle)] px-2 py-1.5 text-xs">
          <button
            type="button"
            aria-label={t('explorer.back')}
            title={t('explorer.back')}
            disabled={!canGoBack(navHistory)}
            onClick={goBack}
            className="ov-btn-ghost shrink-0 disabled:opacity-40"
          >
            ←
          </button>
          <button
            type="button"
            aria-label={t('explorer.forward')}
            title={t('explorer.forward')}
            disabled={!canGoForward(navHistory)}
            onClick={goForward}
            className="ov-btn-ghost shrink-0 disabled:opacity-40"
          >
            →
          </button>
          <button
            type="button"
            aria-label={t('explorer.up')}
            title={t('explorer.up')}
            disabled={!parent}
            onClick={() => parent && navigate(parent)}
            className="ov-btn-ghost shrink-0 disabled:opacity-40"
          >
            ↑
          </button>
          <div className="flex min-w-0 flex-1 items-center gap-0.5 overflow-hidden">
            {crumbs.map((crumb, index) => (
              <span key={crumb.uri} className="flex min-w-0 items-center gap-0.5">
                {index > 0 && <span className="shrink-0 text-[var(--ov-muted)]">/</span>}
                <button
                  type="button"
                  title={crumb.label}
                  onClick={() => navigate(crumb.uri)}
                  className="min-w-0 truncate rounded px-1 py-0.5 hover:bg-[var(--ov-surface-hover)]"
                >
                  {crumb.label}
                </button>
                {parentDirectoryUri(crumb.uri) && (
                  <button
                    type="button"
                    aria-label={t('explorer.siblings')}
                    aria-haspopup="menu"
                    aria-expanded={siblingMenu?.crumbUri === crumb.uri}
                    data-testid={`explorer-siblings-${crumb.uri}`}
                    onClick={() => {
                      if (siblingMenu?.crumbUri === crumb.uri) {
                        setSiblingMenu(null);
                        return;
                      }
                      const crumbParent = parentDirectoryUri(crumb.uri);
                      if (!crumbParent) return;
                      void fetchChildDirs(crumbParent)
                        .then((items) => setSiblingMenu({ crumbUri: crumb.uri, items }))
                        .catch(() => setSiblingMenu({ crumbUri: crumb.uri, items: [] }));
                    }}
                    className="shrink-0 rounded px-0.5 text-[var(--ov-muted)] hover:bg-[var(--ov-surface-hover)]"
                  >
                    ▾
                  </button>
                )}
              </span>
            ))}
          </div>
          {sortState === 'temporary' && (
            <span role="status" className="shrink-0 text-[var(--ov-muted)]">
              {t('explorer.sorting')}
            </span>
          )}
          <button
            type="button"
            aria-label={t('explorer.refresh')}
            title={t('explorer.refresh')}
            onClick={() => void refresh()}
            className="ov-btn-ghost shrink-0"
          >
            ↻
          </button>
          <button
            type="button"
            aria-pressed={density === 'detailed'}
            onClick={() => setDensity('detailed')}
            className="ov-btn-ghost shrink-0"
          >
            {t('explorer.view_detailed')}
          </button>
          <button
            type="button"
            aria-pressed={density === 'compact'}
            onClick={() => setDensity('compact')}
            className="ov-btn-ghost shrink-0"
          >
            {t('explorer.view_compact')}
          </button>
          <button
            type="button"
            aria-pressed={viewMode === 'list'}
            data-testid="explorer-view-list"
            onClick={() => {
              setViewMode('list');
              // EXP-13: switching back locates the same resource.
              requestAnimationFrame(() => scrollToIndex(stateRef.current.focusIndex));
            }}
            className="ov-btn-ghost shrink-0"
          >
            {t('explorer.view_list')}
          </button>
          <button
            type="button"
            aria-pressed={viewMode === 'columns'}
            data-testid="explorer-view-columns"
            onClick={() => {
              setBranchUri(uri);
              setColumnFocus(Math.max(0, columnChain(uri).length - 1));
              setViewMode('columns');
            }}
            className="ov-btn-ghost shrink-0"
          >
            {t('explorer.view_columns')}
          </button>
          <button
            type="button"
            aria-pressed={viewMode === 'grid'}
            data-testid="explorer-view-grid"
            onClick={() => setViewMode('grid')}
            className="ov-btn-ghost shrink-0"
          >
            {t('explorer.view_grid')}
          </button>
          {onOpenInSplit && (
            <button
              type="button"
              data-testid="explorer-open-in-split"
              onClick={() => onOpenInSplit(uri)}
              className="ov-btn-ghost shrink-0"
            >
              {t('explorer.open_in_split')}
            </button>
          )}
          {onCompareSelected && selection.keys.size === 2 && (
            <button
              type="button"
              data-testid="explorer-compare-selected"
              onClick={() => void compareSelected()}
              className="ov-btn-ghost shrink-0"
            >
              {t('explorer.compare_selected')}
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
            className="ov-btn-ghost shrink-0"
          >
            {t('explorer.collection', { count: collection.length })}
          </button>
          {meta && (
            <span className="shrink-0 text-[var(--ov-muted)]">
              {t('explorer.showing', { shown: viewTotal, total: meta.total_known })}
            </span>
          )}
        </div>

        {siblingMenu && (
          <div
            role="menu"
            aria-label={t('explorer.siblings')}
            data-testid="explorer-sibling-menu"
            className="ov-popover absolute start-24 top-9 z-30 flex max-h-64 w-56 flex-col overflow-y-auto rounded-lg p-1 text-xs"
          >
            {siblingMenu.items.length === 0 ? (
              <span className="px-2 py-1 text-[var(--ov-muted)]">{t('explorer.empty')}</span>
            ) : (
              siblingMenu.items.map((item) => (
                <button
                  key={item.uri}
                  type="button"
                  role="menuitem"
                  title={item.name}
                  onClick={() => navigate(item.uri)}
                  className="min-w-0 truncate rounded px-2 py-1 text-start hover:bg-[var(--ov-surface-hover)]"
                >
                  {item.name}
                </button>
              ))
            )}
          </div>
        )}
        {addressOpen && (
          <div className="relative flex min-w-0 items-center gap-1 border-b border-[var(--ov-border-subtle)] px-2 py-1 text-xs">
            <label className="flex min-w-0 flex-1 items-center gap-1">
              <span className="shrink-0 text-[var(--ov-muted)]">{t('explorer.address')}</span>
              <input
                ref={addressInputRef}
                data-testid="explorer-address-input"
                value={addressText}
                placeholder={t('explorer.address_placeholder')}
                aria-label={t('explorer.address')}
                aria-invalid={addressInvalid || undefined}
                onChange={(e) => {
                  setAddressText(e.target.value);
                  setAddressInvalid(false);
                  updateAddressSuggestions(e.target.value);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') submitAddress();
                  else if (e.key === 'Escape') setAddressOpen(false);
                }}
                className="min-w-0 flex-1 rounded border border-[var(--ov-border-subtle)] bg-transparent px-1.5 py-0.5 outline-none"
              />
            </label>
            {addressInvalid && (
              <span role="alert" className="shrink-0 text-[var(--ov-muted)]">
                {t('explorer.address_invalid')}
              </span>
            )}
            {addressSuggestions.length > 0 && (
              <div
                role="listbox"
                aria-label={t('explorer.address')}
                data-testid="explorer-address-suggestions"
                className="ov-popover absolute start-16 top-full z-30 flex w-56 flex-col rounded-lg p-1"
              >
                {addressSuggestions.map((item) => (
                  <button
                    key={item.uri}
                    type="button"
                    role="option"
                    aria-selected="false"
                    title={item.name}
                    onClick={() => {
                      setAddressOpen(false);
                      navigate(item.uri);
                    }}
                    className="min-w-0 truncate rounded px-2 py-1 text-start hover:bg-[var(--ov-surface-hover)]"
                  >
                    {item.name}
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
        {navFailed && (
          <div role="alert" className="flex items-center gap-2 px-3 py-1 text-xs text-[var(--ov-muted)]">
            <span>{t('explorer.nav_failed')}</span>
            <button type="button" onClick={() => setNavFailed(false)} className="ov-btn-ghost">
              {t('explorer.filter_clear')}
            </button>
          </div>
        )}
        {meta?.status === 'truncated' && (
          <div role="status" className="flex items-center gap-2 px-3 py-1 text-xs text-[var(--ov-muted)]">
            <span>{t('explorer.truncated', { count: meta.total_known })}</span>
            {meta.can_continue && (
              <button type="button" onClick={() => void continueScan()} className="ov-btn-ghost">
                {t('explorer.continue_scan')}
              </button>
            )}
          </div>
        )}
        {meta?.status === 'partial' && (
          <div role="status" className="px-3 py-1 text-xs text-[var(--ov-muted)]">
            {t('explorer.partial', { count: meta.skipped })}
          </div>
        )}
        {dirChangedNotice && (
          <div role="status" data-testid="explorer-dir-changed" className="flex items-center gap-2 px-3 py-1 text-xs text-[var(--ov-muted)]">
            <span>{t('explorer.directory_changed')}</span>
            <button type="button" onClick={() => setDirChangedNotice(false)} className="ov-btn-ghost">
              {t('explorer.split_cancel')}
            </button>
          </div>
        )}
        {budgetNotice && (
          <div role="status" className="px-3 py-1 text-xs text-[var(--ov-muted)]">
            {t('explorer.selection_budget')}
          </div>
        )}

        <div className="flex min-w-0 flex-wrap items-center gap-1 border-b border-[var(--ov-border-subtle)] px-2 py-1 text-xs">
          <label className="flex min-w-0 items-center gap-1">
            <span className="shrink-0 text-[var(--ov-muted)]">{t('explorer.filter')}</span>
            <input
              ref={filterInputRef}
              onFocus={() => {
                focusZoneRef.current = 'filter';
              }}
              data-testid="explorer-filter-input"
              value={filterQuery}
              placeholder={t('explorer.filter_placeholder')}
              aria-label={t('explorer.filter')}
              onCompositionStart={() => {
                composingRef.current = true;
              }}
              onCompositionEnd={(e) => {
                composingRef.current = false;
                applyFilter(e.currentTarget.value, filterKind);
              }}
              onChange={(e) => {
                setFilterQuery(e.target.value);
                if (!composingRef.current) {
                  applyFilter(e.target.value, filterKind);
                  if (recursive) void runRecursiveSearch(e.target.value);
                }
              }}
              onKeyDown={(e) => {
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
              className="w-40 min-w-0 rounded border border-[var(--ov-border-subtle)] bg-transparent px-1.5 py-0.5 outline-none"
            />
          </label>
          {filterActive && (
            <button type="button" onClick={clearFilter} className="ov-btn-ghost shrink-0">
              {t('explorer.filter_clear')}
            </button>
          )}
          {(['all', 'folders', 'documents', 'images', 'pdf', 'office'] as ExplorerFilterKind[]).map(
            (kind) => (
              <button
                key={kind}
                type="button"
                aria-pressed={filterKind === kind}
                onClick={() => applyFilter(filterQuery, kind)}
                className={`ov-btn-ghost shrink-0 ${filterKind === kind ? 'ov-btn-ghost-active' : ''}`}
              >
                {t(`explorer.filter_${kind}`)}
              </button>
            ),
          )}
          <button
            type="button"
            aria-pressed={recursive}
            data-testid="explorer-recursive-toggle"
            onClick={() => {
              const next = !recursive;
              setRecursive(next);
              if (next) void runRecursiveSearch(filterQuery);
              else stopRecursiveSearch();
            }}
            className={`ov-btn-ghost shrink-0 ${recursive ? 'ov-btn-ghost-active' : ''}`}
          >
            {t('explorer.search_recursive')}
          </button>
          <button
            type="button"
            aria-pressed={showHidden}
            data-testid="explorer-show-hidden"
            onClick={() => applyFilter(filterQuery, filterKind, !showHidden)}
            className={`ov-btn-ghost shrink-0 ${showHidden ? 'ov-btn-ghost-active' : ''}`}
          >
            {t('explorer.show_hidden')}
          </button>
          <label className="flex shrink-0 items-center gap-1 text-[var(--ov-muted)]">
            <span>{t('explorer.pref_scope')}</span>
            <select
              data-testid="explorer-pref-scope"
              aria-label={t('explorer.pref_scope')}
              value={prefScope}
              onChange={(e) =>
                setPrefScope(e.target.value === 'directory' ? 'directory' : 'global')
              }
              className="rounded border border-[var(--ov-border-subtle)] bg-transparent px-1 py-0.5"
            >
              <option value="global">{t('explorer.pref_scope_global')}</option>
              <option value="directory">{t('explorer.pref_scope_directory')}</option>
            </select>
          </label>
          <span className="flex shrink-0 items-center gap-1" data-testid="explorer-condition-builder">
            <span className="text-[var(--ov-muted)]">{t('explorer.condition_size')}</span>
            <select
              aria-label={t('explorer.condition_size')}
              value={condSizeOp}
              onChange={(e) => setCondSizeOp(e.target.value)}
              className="rounded border border-[var(--ov-border-subtle)] bg-transparent px-0.5 py-0.5"
            >
              {['>', '>=', '<', '<=', '='].map((op) => (
                <option key={op} value={op}>{op}</option>
              ))}
            </select>
            <input
              aria-label={t('explorer.condition_size_value')}
              inputMode="decimal"
              value={condSizeValue}
              onChange={(e) => setCondSizeValue(e.target.value)}
              className="w-14 rounded border border-[var(--ov-border-subtle)] bg-transparent px-1 py-0.5"
            />
            <select
              aria-label={t('explorer.condition_size_unit')}
              value={condSizeUnit}
              onChange={(e) => setCondSizeUnit(e.target.value)}
              className="rounded border border-[var(--ov-border-subtle)] bg-transparent px-0.5 py-0.5"
            >
              {['b', 'kb', 'mb', 'gb'].map((unit) => (
                <option key={unit} value={unit}>{unit.toUpperCase()}</option>
              ))}
            </select>
            <button
              type="button"
              data-testid="explorer-condition-add-size"
              disabled={!/^\d+(\.\d+)?$/.test(condSizeValue.trim())}
              onClick={() => {
                const token = `size:${condSizeOp}${condSizeValue.trim()}${condSizeUnit}`;
                const next = filterQuery.trim() ? `${filterQuery.trim()} ${token}` : token;
                setFilterQuery(next);
                applyFilter(next, filterKind);
              }}
              className="ov-btn-ghost disabled:opacity-40"
            >
              {t('explorer.condition_add')}
            </button>
            <span className="text-[var(--ov-muted)]">{t('explorer.condition_modified')}</span>
            <select
              aria-label={t('explorer.condition_modified')}
              value={condDateOp}
              onChange={(e) => setCondDateOp(e.target.value)}
              className="rounded border border-[var(--ov-border-subtle)] bg-transparent px-0.5 py-0.5"
            >
              {['>', '>=', '<', '<=', '='].map((op) => (
                <option key={op} value={op}>{op}</option>
              ))}
            </select>
            <input
              type="date"
              aria-label={t('explorer.condition_modified_value')}
              value={condDateValue}
              onChange={(e) => setCondDateValue(e.target.value)}
              className="rounded border border-[var(--ov-border-subtle)] bg-transparent px-1 py-0.5"
            />
            <button
              type="button"
              data-testid="explorer-condition-add-date"
              disabled={!/^\d{4}-\d{2}-\d{2}$/.test(condDateValue)}
              onClick={() => {
                const token = `modified:${condDateOp}${condDateValue}`;
                const next = filterQuery.trim() ? `${filterQuery.trim()} ${token}` : token;
                setFilterQuery(next);
                applyFilter(next, filterKind);
              }}
              className="ov-btn-ghost disabled:opacity-40"
            >
              {t('explorer.condition_add')}
            </button>
          </span>
          {parsedFilter.conditions.some(
            (condition) => condition.key === 'size' || condition.key === 'modified',
          ) && (
            <span role="status" data-testid="explorer-unknown-pending" className="shrink-0 text-[var(--ov-muted)]">
              {t('explorer.unknown_pending')}
            </span>
          )}
          {parsedFilter.conditions.map((condition) => (
            <span
              key={condition.raw}
              data-testid="explorer-filter-condition"
              className="flex shrink-0 items-center gap-1 rounded-full bg-[var(--ov-accent-soft)] px-2 py-0.5"
            >
              <span className="font-mono">{condition.raw}</span>
              <button
                type="button"
                aria-label={t('explorer.filter_condition_remove', { condition: condition.raw })}
                onClick={() => applyFilter(removeFilterToken(filterQuery, condition.raw), filterKind)}
                className="shrink-0"
              >
                ×
              </button>
            </span>
          ))}
          {parsedFilter.invalid.map((raw) => {
            const correction = correctionFor(raw);
            return (
              <span
                key={raw}
                data-testid="explorer-filter-invalid"
                role="alert"
                className="flex shrink-0 items-center gap-1 rounded-full bg-[var(--ov-surface-hover)] px-2 py-0.5"
              >
                <span>{t('explorer.filter_invalid', { condition: raw })}</span>
                {correction && (
                  <button
                    type="button"
                    className="ov-btn-ghost shrink-0"
                    onClick={() =>
                      applyFilter(replaceFilterToken(filterQuery, raw, correction), filterKind)
                    }
                  >
                    {t('explorer.filter_correct', { condition: correction })}
                  </button>
                )}
                <button
                  type="button"
                  className="ov-btn-ghost shrink-0"
                  onClick={() =>
                    applyFilter(literalizeFilterToken(filterQuery, raw), filterKind)
                  }
                >
                  {t('explorer.filter_literal')}
                </button>
              </span>
            );
          })}
          {filterActive && meta && meta.status !== 'complete' && (
            <span role="status" className="shrink-0 text-[var(--ov-muted)]">
              {t('explorer.found_scanning', { count: viewTotal })}
            </span>
          )}
        </div>

        {recursive && (
          <div
            data-testid="explorer-search-results"
            className="flex max-h-[45%] min-w-0 flex-col border-b border-[var(--ov-border-subtle)] text-xs"
          >
            <div role="status" className="flex min-w-0 flex-wrap items-center gap-2 px-3 py-1 text-[var(--ov-muted)]">
              <span className="min-w-0 truncate">
                {t('explorer.search_scope', { dir: directoryDisplayName(uri) })}
              </span>
              {searchStats && (
                <span>
                  {t('explorer.search_stats', {
                    dirs: searchStats.dirs,
                    examined: searchStats.examined,
                    matched: searchStats.matched,
                    skipped: searchStats.skipped,
                  })}
                  {' · '}
                  {searchStats.cancelled
                    ? t('explorer.search_cancelled')
                    : searchStats.done
                      ? searchStats.complete
                        ? t('explorer.search_complete')
                        : t('explorer.search_incomplete')
                      : t('explorer.search_running')}
                </span>
              )}
              {searchStats && !searchStats.done && (
                <button
                  type="button"
                  data-testid="explorer-search-stop"
                  onClick={stopRecursiveSearch}
                  className="ov-btn-ghost shrink-0"
                >
                  {t('explorer.search_stop')}
                </button>
              )}
            </div>
            <div className="min-h-0 overflow-y-auto px-2 pb-1" role="listbox" aria-label={t('explorer.search_recursive')}>
              {searchHits.slice(0, searchShowCount).map((hit) => (
                <button
                  key={`${hit.dir_uri}|${hit.item.name}`}
                  type="button"
                  role="option"
                  aria-selected="false"
                  data-testid="explorer-search-hit"
                  title={hit.item.name}
                  onClick={() => {
                    setPinnedPreview(null);
                    pinnedPreviewRef.current = null;
                    schedulePreview(hit.item, true);
                  }}
                  onDoubleClick={() => {
                    if (hit.item.kind === 'directory' || hit.item.kind === 'volume') {
                      if (hit.item.uri) navigate(hit.item.uri);
                    } else if (hit.item.uri) {
                      void onOpenDocument(hit.item.uri, { viewId, uri });
                    }
                  }}
                  className="flex min-w-0 w-full items-center gap-2 rounded px-1 py-0.5 text-start hover:bg-[var(--ov-surface-hover)]"
                >
                  <span className="min-w-0 flex-1 truncate">{hit.item.name}</span>
                  <span className="min-w-0 shrink truncate text-[var(--ov-muted)]">
                    {directoryDisplayName(hit.dir_uri)}
                  </span>
                </button>
              ))}
              {searchHits.length > searchShowCount && (
                <button
                  type="button"
                  onClick={() => setSearchShowCount((count) => count + 200)}
                  className="ov-btn-ghost"
                >
                  {t('explorer.search_more', { count: searchHits.length - searchShowCount })}
                </button>
              )}
            </div>
          </div>
        )}

        <div ref={contentRef} data-explorer-zoom={zoom} style={{ fontSize: `${zoom}rem` }} className="flex min-h-0 min-w-0 flex-1 overflow-hidden">
        <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        {viewMode === 'grid' && !skeleton ? (
          <div
            data-testid="explorer-grid"
            role="listbox"
            aria-label={t('explorer.directory')}
            aria-activedescendant={`${viewId}-grid-${focusIndex}`}
            aria-multiselectable="true"
            tabIndex={0}
            onScroll={(e) => setGridScrollTop(e.currentTarget.scrollTop)}
            className="ov-explorer-surface relative min-h-0 flex-1 overflow-auto text-xs"
          >
            <div
              className="relative min-w-0"
              style={{ height: Math.ceil(viewTotal / gridCols) * gridRowHeight }}
            >
              {Array.from(
                { length: Math.max(0, gridVisibleEnd - gridVisibleStart) },
                (_, offset) => gridVisibleStart + offset,
              ).map((index) => {
                const item = itemAt(index);
                if (!item) return null;
                const selected = selection.keys.has(item.name);
                const isDir = item.kind === 'directory' || item.kind === 'volume';
                const ext = item.name.split('.').pop()?.toLowerCase() ?? '';
                const thumbable =
                  !isDir &&
                  !item.attrs.cloud_placeholder &&
                  !item.attrs.offline &&
                  ['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp', 'ico', 'pdf'].includes(ext);
                // Source-change key: a new snapshot/item never reuses the
                // previous image element (no stale thumbnail).
                const thumbKey = `${meta?.snapshot_id ?? 0}:${index}:${item.name}:${item.size_bytes ?? ''}:${item.modified_at ?? ''}`;
                const showThumb = thumbable && meta && !thumbFailed.has(thumbKey);
                return (
                  <div
                    key={thumbKey}
                    id={`${viewId}-grid-${index}`}
                    role="option"
                    aria-selected={selected}
                    aria-posinset={index + 1}
                    aria-setsize={viewTotal}
                    data-testid="explorer-grid-item"
                    onClick={(e) => onRowClick(index, item, e)}
                    onContextMenu={(e) => onItemContextMenu(index, item, e)}
                    onDoubleClick={() => void openItem(item)}
                    className={`absolute flex min-w-0 flex-col items-center gap-1 p-2 ${
                      selected ? 'bg-[var(--ov-accent-soft)]' : ''
                    } ${
                      index === focusIndex
                        ? 'outline outline-1 -outline-offset-1 outline-[var(--ov-accent)]'
                        : ''
                    }`}
                    style={{
                      top: Math.floor(index / gridCols) * gridRowHeight,
                      insetInlineStart: (index % gridCols) * 132,
                      width: 132,
                      height: gridRowHeight,
                    }}
                  >
                    {showThumb ? (
                      <img
                        key={thumbKey}
                        data-testid="explorer-thumb"
                        src={buildExplorerThumbUrl(meta.snapshot_id, index)}
                        alt=""
                        loading="lazy"
                        // PDF first page is low priority; without a pdfium
                        // port it errors and falls back to the format icon.
                        {...(ext === 'pdf' ? { fetchPriority: 'low' as const } : {})}
                        onError={() =>
                          setThumbFailed((prev) => new Set(prev).add(thumbKey))
                        }
                        className="h-20 w-24 shrink-0 object-contain"
                      />
                    ) : (
                      <span
                        data-testid="explorer-thumb-fallback"
                        className="flex h-20 w-24 shrink-0 items-center justify-center text-[var(--ov-muted)]"
                      >
                        {isDir ? (
                          <IconFolderOpen size={32} />
                        ) : (
                          <span className="rounded border border-[var(--ov-border-subtle)] px-1.5 py-0.5 font-mono text-[10px] uppercase">
                            {ext || t('explorer.file_kind')}
                          </span>
                        )}
                      </span>
                    )}
                    <span className="w-full min-w-0 truncate text-center" title={item.name}>
                      {item.name}
                    </span>
                    {item.attrs.cloud_placeholder && (
                      <span className="shrink-0 text-[10px] text-[var(--ov-muted)]">
                        {t('explorer.cloud_placeholder')}
                      </span>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        ) : viewMode === 'columns' && !skeleton ? (
          <div
            data-testid="explorer-columns"
            className="flex min-h-0 min-w-0 flex-1 overflow-hidden"
          >
            {shownColumns.map((columnUri) => {
              const columnIndex = chain.indexOf(columnUri);
              const items = columnItems.get(columnUri);
              return (
                <div
                  key={columnUri}
                  data-testid="explorer-column"
                  data-column-uri={columnUri}
                  role="listbox"
                  aria-label={directoryDisplayName(columnUri) || t('explorer.directory')}
                  aria-activedescendant={
                    columnSelection.get(columnUri)
                      ? `${viewId}-col-${columnIndex}-${columnSelection.get(columnUri)}`
                      : undefined
                  }
                  tabIndex={0}
                  onFocus={() => setColumnFocus(columnIndex)}
                  className={`flex min-h-0 w-56 shrink-0 flex-col overflow-y-auto border-e border-[var(--ov-border-subtle)] text-xs outline-none ${
                    columnIndex === columnFocus
                      ? 'outline outline-1 -outline-offset-1 outline-[var(--ov-accent)]'
                      : ''
                  }`}
                >
                  {items === undefined ? (
                    <div className="px-3 py-2 text-[var(--ov-muted)]">{t('explorer.loading')}</div>
                  ) : items.length === 0 ? (
                    <div className="px-3 py-2 text-[var(--ov-muted)]">{t('explorer.empty')}</div>
                  ) : (
                    items.map((item) => {
                      const selected = columnSelection.get(columnUri) === item.name;
                      const isDir = item.kind === 'directory' || item.kind === 'volume';
                      return (
                        <div
                          key={item.name}
                          id={`${viewId}-col-${columnIndex}-${item.name}`}
                          role="option"
                          aria-selected={selected}
                          data-testid="explorer-column-item"
                          onClick={() => selectColumnItem(columnUri, item, columnIndex)}
                          onDoubleClick={() => {
                            if (isDir) navigate(columnChildUri(columnUri, item.name, true));
                            else void openItem(item);
                          }}
                          className={`flex min-w-0 cursor-default items-center gap-1.5 px-3 py-1 ${
                            selected ? 'bg-[var(--ov-accent-soft)]' : ''
                          }`}
                        >
                          {isDir && <IconFolderOpen size={13} className="shrink-0" />}
                          <span className="min-w-0 flex-1 truncate" title={item.name}>
                            {item.name}
                          </span>
                          {isDir && <span aria-hidden="true" className="shrink-0 text-[var(--ov-muted)]">›</span>}
                        </div>
                      );
                    })
                  )}
                </div>
              );
            })}
          </div>
        ) : skeleton ? (
          <div
            data-testid="explorer-skeleton"
            aria-busy="true"
            aria-label={t('explorer.loading')}
            className="flex flex-1 flex-col gap-2 p-4"
          >
            {Array.from({ length: 8 }, (_, i) => (
              <div key={i} aria-hidden="true" className="h-4 rounded bg-[var(--ov-surface-hover)]" />
            ))}
          </div>
        ) : loading ? (
          <div className="flex flex-1 items-center justify-center p-6 text-xs text-[var(--ov-muted)]">
            {t('explorer.loading')}
          </div>
        ) : error ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-xs text-[var(--ov-muted)]">
            <span>{t('explorer.error')}</span>
            <button type="button" onClick={() => void load()} className="ov-btn-ghost">
              {t('explorer.retry')}
            </button>
          </div>
        ) : viewTotal === 0 ? (
          <div className="flex flex-1 items-center justify-center p-6 text-xs text-[var(--ov-muted)]">
            {filterActive
              ? meta && meta.status !== 'complete'
                ? t('explorer.found_scanning', { count: 0 })
                : t('explorer.no_results')
              : t('explorer.empty')}
          </div>
        ) : (
          <>
            <div className="flex min-w-0 items-center gap-2 px-3 py-1 text-xs text-[var(--ov-muted)]">
              {columns.map((column) => (
                <button
                  key={column.key}
                  type="button"
                  aria-label={column.label}
                  onClick={() => changeSort(column.key)}
                  className={`${column.className} truncate font-medium hover:text-[var(--ov-fg)]`}
                >
                  {column.label}
                  {sortKey === column.key ? (sortDesc ? ' ↓' : ' ↑') : ''}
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
              className="ov-explorer-surface relative min-h-0 flex-1 overflow-auto text-xs"
            >
              <div className="relative min-w-0" style={{ height: viewTotal * rowHeight }}>
                {rows}
              </div>
            </div>
            <div role="status" className="border-t border-[var(--ov-border-subtle)] px-3 py-1 text-xs text-[var(--ov-muted)]">
              {t('explorer.selected_count', { count: selectionSummary.count })}
              {selectionSummary.count > 0 &&
                ` · ${t('explorer.selected_known_size', {
                  size: formatSize(selectionSummary.knownBytes, locale),
                })}`}
              {selectionSummary.missingCount > 0 &&
                ` · ${t('explorer.selected_unknown_size', {
                  count: selectionSummary.missingCount,
                })}`}
            </div>
          </>
        )}
        </div>
        {previewItem && !skeleton && (
          <aside
            data-testid="explorer-preview"
            data-explorer-preview="true"
            data-preview-ms={previewMs ?? undefined}
            aria-label={t('explorer.preview')}
            onFocus={() => {
              if (previewDoc) setPreviewBodyFocused(previewDoc.doc_id, true);
            }}
            onBlur={() => {
              if (previewDoc) setPreviewBodyFocused(previewDoc.doc_id, false);
            }}
            className={
              previewZoomed
                ? 'absolute inset-0 z-10 flex min-h-0 min-w-0 flex-col overflow-hidden bg-[var(--ov-bg)]'
                : 'flex min-h-0 w-[45%] min-w-0 shrink-0 flex-col overflow-hidden border-s border-[var(--ov-border-subtle)]'
            }
          >
            <div className="flex min-w-0 items-center gap-1 border-b border-[var(--ov-border-subtle)] px-2 py-1.5 text-xs">
              <span className="min-w-0 flex-1 truncate font-medium" title={previewItem.name}>
                {previewItem.name}
                {pinnedPreview?.name === previewItem.name &&
                  ` · ${t('explorer.preview_pinned')}`}
              </span>
              <button
                type="button"
                aria-pressed={pinnedPreview?.name === previewItem.name}
                data-testid="explorer-pin-preview"
                onClick={() => {
                  if (pinnedPreview?.name === previewItem.name) {
                    setPinnedPreview(null);
                    pinnedPreviewRef.current = null;
                    // Unpin: follow the current selection again.
                    const current = itemAt(stateRef.current.focusIndex);
                    if (current && current.name !== previewItem.name) {
                      schedulePreview(current, true);
                    }
                  } else {
                    const generation = `${previewItem.name}|${previewItem.size_bytes ?? ''}|${previewItem.modified_at ?? ''}`;
                    setPinnedPreview({ name: previewItem.name, generation });
                    pinnedPreviewRef.current = { name: previewItem.name, generation };
                  }
                }}
                className="ov-btn-ghost shrink-0"
              >
                {t(
                  pinnedPreview?.name === previewItem.name
                    ? 'explorer.preview_unpin'
                    : 'explorer.preview_pin',
                )}
              </button>
              <button
                type="button"
                aria-label={t(previewZoomed ? 'explorer.preview_restore' : 'explorer.preview_zoom')}
                title={t(previewZoomed ? 'explorer.preview_restore' : 'explorer.preview_zoom')}
                onClick={() => {
                  setPreviewZoomed((z) => !z);
                  if (previewZoomed) scrollRef.current?.focus();
                }}
                className="ov-btn-ghost shrink-0"
              >
                {previewZoomed ? '⤡' : '⤢'}
              </button>
              <button
                type="button"
                onClick={() => void openItem(previewItem)}
                className="ov-btn-ghost shrink-0"
              >
                {t('explorer.preview_open')}
              </button>
            </div>
            {pinnedNotice && (
              <div role="status" className="flex items-center gap-2 px-3 py-1 text-xs text-[var(--ov-muted)]">
                <span>{t('explorer.preview_pinned_changed')}</span>
                <button type="button" onClick={() => setPinnedNotice(false)} className="ov-btn-ghost">
                  {t('explorer.split_cancel')}
                </button>
              </div>
            )}
            <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
              {previewStatus === 'placeholder' ? (
                <div role="status" className="flex flex-1 items-center justify-center p-6 text-xs text-[var(--ov-muted)]">
                  {t('explorer.preview_placeholder')}
                </div>
              ) : previewStatus === 'large' ? (
                <div className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-xs text-[var(--ov-muted)]">
                  <span>{t('explorer.preview_large')}</span>
                  <button
                    type="button"
                    onClick={() => void openPreview(previewItem, true)}
                    className="ov-btn-ghost"
                  >
                    {t('explorer.preview_load_anyway')}
                  </button>
                </div>
              ) : previewStatus === 'error' ? (
                <div role="status" className="flex flex-1 items-center justify-center p-6 text-xs text-[var(--ov-muted)]">
                  {t('explorer.preview_unavailable')}
                </div>
              ) : previewStatus === 'loading' || !previewDoc ? (
                <div className="flex flex-1 items-center justify-center p-6 text-xs text-[var(--ov-muted)]">
                  {previewItem.kind === 'directory' || previewItem.kind === 'volume'
                    ? t('explorer.folder_kind')
                    : t('explorer.preview_loading')}
                </div>
              ) : (
                (() => {
                  const Viewer = getViewerComponent(previewDoc.viewer_kind);
                  if (!Viewer) {
                    return (
                      <div role="status" className="flex flex-1 items-center justify-center p-6 text-xs text-[var(--ov-muted)]">
                        {t('explorer.preview_unavailable')}
                      </div>
                    );
                  }
                  return (
                    <ViewerHostModeProvider mode="preview" docId={previewDoc.doc_id}>
                      <Viewer
                        key={previewDoc.doc_id}
                        tab={previewDoc}
                        onOpenUri={(docUri) => onOpenDocument(docUri, { viewId, uri })}
                        onCloseTab={() => closePreviewDoc()}
                      />
                    </ViewerHostModeProvider>
                  );
                })()
              )}
            </div>
          </aside>
        )}
        </div>
        {viewMode !== 'list' && (
          <div role="status" className="border-t border-[var(--ov-border-subtle)] px-3 py-1 text-xs text-[var(--ov-muted)]">
            {t('explorer.selected_count', { count: selectionSummary.count })}
            {selectionSummary.count > 0 &&
              ` · ${t('explorer.selected_known_size', {
                size: formatSize(selectionSummary.knownBytes, locale),
              })}`}
            {selectionSummary.missingCount > 0 &&
              ` · ${t('explorer.selected_unknown_size', {
                count: selectionSummary.missingCount,
              })}`}
          </div>
        )}
      </section>
      {collectionOpen && (
        <div
          role="dialog"
          aria-label={t('explorer.collection', { count: collection.length })}
          data-testid="explorer-collection"
          className="ov-popover fixed end-4 top-16 z-40 flex max-h-[70vh] w-80 flex-col gap-1 overflow-y-auto rounded-xl p-2 text-xs"
        >
          <div className="flex min-w-0 items-center justify-between gap-2 px-1">
            <span className="font-medium">
              {t('explorer.collection', { count: collection.length })}
            </span>
            <span className="flex shrink-0 gap-1">
              <button
                type="button"
                data-testid="explorer-collection-clear"
                disabled={collection.length === 0}
                onClick={() => clearCollection()}
                className="ov-btn-ghost disabled:opacity-40"
              >
                {t('explorer.collection_clear')}
              </button>
              <button
                type="button"
                aria-label={t('explorer.split_cancel')}
                onClick={() => setCollectionOpen(false)}
                className="rounded px-1 hover:bg-[var(--ov-popover-hover)]"
              >
                ×
              </button>
            </span>
          </div>
          {collection.length === 0 ? (
            <div className="px-2 py-3 text-[var(--ov-muted)]">
              {t('explorer.collection_empty')}
            </div>
          ) : (
            collection.map((entry) => (
              <div
                key={entry.uri}
                data-testid="explorer-collection-entry"
                className="flex min-w-0 items-center gap-1 rounded px-1 py-0.5 hover:bg-[var(--ov-popover-hover)]"
              >
                <button
                  type="button"
                  title={entry.name}
                  onClick={() => {
                    void explorerClient
                      .lookup(entry.dirUri, entry.name)
                      .then((found) => {
                        if (found.item) {
                          setCollectionStatus(entry.uri, 'ok');
                          setPinnedPreview(null);
                          pinnedPreviewRef.current = null;
                          schedulePreview(
                            { ...found.item, uri: entry.uri },
                            true,
                          );
                        } else {
                          setCollectionStatus(entry.uri, 'missing');
                        }
                      })
                      .catch(() => setCollectionStatus(entry.uri, 'missing'));
                  }}
                  className="min-w-0 flex-1 truncate text-start"
                >
                  {entry.name}
                  {entry.status === 'missing' &&
                    ` · ${t('explorer.collection_missing')}`}
                </button>
                {entry.status === 'missing' && (
                  <button
                    type="button"
                    data-testid="explorer-collection-retry"
                    onClick={() => void verifyCollectionEntry(entry)}
                    className="ov-btn-ghost shrink-0"
                  >
                    {t('explorer.retry')}
                  </button>
                )}
                <button
                  type="button"
                  data-testid="explorer-collection-open"
                  disabled={entry.status === 'missing'}
                  onClick={() => void onOpenDocument(entry.uri, { viewId, uri })}
                  className="ov-btn-ghost shrink-0 disabled:opacity-40"
                >
                  {t('explorer.action_open')}
                </button>
                <button
                  type="button"
                  aria-label={t('explorer.collection_remove')}
                  data-testid="explorer-collection-remove"
                  onClick={() => removeFromCollection(entry.uri)}
                  className="shrink-0 rounded px-1 text-[var(--ov-muted)] hover:bg-[var(--ov-popover-hover)]"
                >
                  ×
                </button>
              </div>
            ))
          )}
        </div>
      )}
      {contextMenu && (
        <div
          role="menu"
          aria-label={contextMenu.item.name}
          data-testid="explorer-context-menu"
          className="ov-popover fixed z-50 flex w-52 flex-col rounded-lg p-1 text-xs"
          style={{ left: contextMenu.x, top: contextMenu.y }}
          onMouseLeave={() => setContextMenu(null)}
        >
          {buildExplorerContextActions({ selectedCount: selection.keys.size }).map(
            (action) => (
              <button
                key={action.id}
                type="button"
                role="menuitem"
                data-testid={`explorer-context-${action.id}`}
                disabled={!action.enabled}
                onClick={() => void runContextAction(action.id, contextMenu.item)}
                className="min-w-0 truncate rounded px-2 py-1 text-start hover:bg-[var(--ov-popover-hover)] disabled:opacity-40"
              >
                {t(action.labelKey)}
              </button>
            ),
          )}
        </div>
      )}
      {propertiesItem && (
        <div
          role="dialog"
          aria-label={t('explorer.properties')}
          data-testid="explorer-properties"
          className="ov-popover fixed end-4 top-16 z-50 flex w-72 flex-col gap-1 rounded-xl p-3 text-xs"
        >
          <div className="flex min-w-0 items-center justify-between gap-2">
            <span className="min-w-0 truncate font-medium" title={propertiesItem.name}>
              {propertiesItem.name}
            </span>
            <button
              type="button"
              aria-label={t('explorer.split_cancel')}
              onClick={() => setPropertiesItem(null)}
              className="shrink-0 rounded px-1 hover:bg-[var(--ov-popover-hover)]"
            >
              ×
            </button>
          </div>
          <dl className="flex flex-col gap-0.5 text-[var(--ov-muted)]">
            <div className="flex min-w-0 justify-between gap-2">
              <dt>{t('explorer.kind')}</dt>
              <dd className="min-w-0 truncate">
                {propertiesItem.kind === 'directory' || propertiesItem.kind === 'volume'
                  ? t('explorer.folder_kind')
                  : t('explorer.file_kind')}
              </dd>
            </div>
            <div className="flex min-w-0 justify-between gap-2">
              <dt>{t('explorer.size')}</dt>
              <dd>
                {propertiesItem.size_bytes === null
                  ? t('explorer.size_unknown')
                  : formatSize(propertiesItem.size_bytes, locale)}
              </dd>
            </div>
            <div className="flex min-w-0 justify-between gap-2">
              <dt>{t('explorer.modified')}</dt>
              <dd>{formatModified(propertiesItem.modified_at, locale) || t('explorer.size_unknown')}</dd>
            </div>
            {propertiesItem.is_link && <div>{t('explorer.link')}</div>}
            {propertiesItem.attrs.hidden && <div>{t('explorer.hidden')}</div>}
            {propertiesItem.attrs.cloud_placeholder && (
              <div>{t('explorer.cloud_placeholder')}</div>
            )}
          </dl>
        </div>
      )}
    </div>
  );
}
