import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { flushSync } from 'react-dom';
import { useTranslation } from 'react-i18next';
import type {
  ExplorerItem,
  ExplorerLocations,
  ExplorerFilterKind,
  ExplorerSnapshotMeta,
  ExplorerSortKey,
} from '../../generated/core';
import { docClient } from '../../services/docClient';
import { subscribeResourceMutated } from '../../services/resourceMutationBus';
import { isAppError } from '../../utils/appError';
import { TypeJump } from './typeJump';
import { useDirectoryAutoRefresh } from './useDirectoryAutoRefresh';
import { useExplorerTree } from './useExplorerTree';
import { useExplorerPopover } from './useExplorerPopover';
import { useExplorerPreview } from './useExplorerPreview';
import { explorerClient } from '../../services/explorerClient';
import { nextEngineRequestId } from '../../services/transport';
import { systemClient } from '../../services/systemClient';
import { compareModeFor, type CompareMode, type CompareTarget } from './compare';
import { RefreshCoalescer, type DirectoryChangeEvent } from './directoryChange';
import {
  clampPreviewWidth,
  DEFAULT_LAYOUT_PREFS,
  PREVIEW_WIDTH,
  resolveDisplayPrefs,
  loadDisplayPrefs,
  saveDisplayPrefsChange,
  withDisplayPrefs,
  type DisplayPrefsChange,
  type ExplorerLayoutPrefs,
  type DisplayPrefsStore,
  type ExplorerDisplayPrefs,
} from './displayPrefs';
import {
  addToCollection,
  collectionHasAll,
  getCollection,
  verifyCollectionEntry,
  subscribeCollection,
} from './collection';
import { summarizeSelection } from './contextActions';
import { ExplorerFileOpDialogs } from './ExplorerFileOpDialogs';
import { BatchRenameModal } from './BatchRenameModal';
import { ExplorerBanners } from './ExplorerBanners';
import { ExplorerStatusBar } from './ExplorerStatusBar';
import { ExplorerTreeNode } from './ExplorerTreeNode';
import { useExplorerFileOps } from './useExplorerFileOps';
import { useExplorerShortcuts } from './useExplorerShortcuts';
import {
  useExplorerContextActions,
  type ExplorerContextMenuState,
} from './useExplorerContextActions';
import { ExplorerColumnsView } from './ExplorerColumnsView';
import { ExplorerFilterBar } from './ExplorerFilterBar';
import { GRID_CARD_WIDTH } from './ExplorerGridView';
import { ExplorerViewport, type InlineRenameState } from './ExplorerViewport';
import { ExplorerWindowCache, EXPLORER_WINDOW_CHUNK } from './windowCache';
import { columnWidthStyle, ExplorerListHeader } from './ExplorerListHeader';
import { ExplorerOverlays } from './ExplorerOverlays';
import { ExplorerSearchResults, type ExplorerSearchHandle } from './ExplorerSearchResults';
import { ExplorerPreviewPane } from './ExplorerPreviewPane';
import { FocusFolders } from './FocusFolders';
import { ExplorerSidebar, type TreeNodeOptions } from './ExplorerSidebar';
import { ExplorerToolbar } from './ExplorerToolbar';
import { setPendingFragment } from '../../utils/pendingFragments';
import {
  DISMISS_PRIORITY,
  getActiveKeyMode,
  registerDismissible,
  setActiveKeyMode,
} from '../../utils/shortcut';
import { IconFolderOpen, IconInfo, IconSearch } from '../Icons';
import {
  breadcrumbSegments,
  childOnPath,
  fileDisplayName,
  isAncestorDirectoryUri,
  isDirectoryUri,
  logicalChildUri,
  parentDirectoryUri,
  parentOfFileUri,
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
import { cancelPending, canGoBack, canGoForward, currentUri } from './navHistory';
import { useExplorerNavigation } from './useExplorerNavigation';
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
  reconcileSelection,
  selectAll,
  selectRange,
  selectSingle,
  toggleKey,
  withObservedSizes,
  type SelectionSizes,
  SELECTION_MAX_ITEMS,
  type SelectionModel,
} from './selection';

export { EXPLORER_WINDOW_CHUNK } from './windowCache';
const ROW_HEIGHT = { detailed: 32, compact: 24 } as const;
const ignoreRows = () => {};
const CLICK_PREVIEW_DELAY_MS = 150;
const KEY_PREVIEW_DELAY_MS = 100;
/** A folder that opens faster than this never shows a loading state. */
const LOADING_DELAY_MS = 150;
/** Below this width an empty preview pane would only squeeze the list. */
const FIXED_PREVIEW_MIN_WIDTH = 560;
// As in the engine: EXPLORER_DEFAULT_MAX_EXAMINED and EXPLORER_MAX_EXAMINED.
const DEFAULT_MAX_EXAMINED = 200_000;
const MAX_EXAMINED = 1_000_000;

/** A file reached through a link is not a row of the list: only its URI is known. */
function linkedPreviewItem(uri: string): ExplorerItem {
  return {
    name: fileDisplayName(uri), uri, kind: 'file', is_link: false, size_bytes: null, modified_at: null,
    attrs: {
      hidden: false, system: false, reparse: false, cloud_placeholder: false, offline: false, unknown: false,
    },
    item_index: null,
  };
}

function gridClickInterval(): number {
  const value = (window as Window & { __OV_DOUBLE_CLICK_MS__?: number }).__OV_DOUBLE_CLICK_MS__;
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 500;
}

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
  /** P2-04: open a lightweight-editable file directly in edit mode. */
  onEditDocument?: (uri: string, source?: { viewId: string; uri: string }) => Promise<boolean> | boolean | void;
  /** Middle-click background open (EXP-05): never steals focus. */
  onOpenBackground?: (uri: string, kind: 'directory' | 'document') => void;
  /** Open a new directory tab (locked-root escape, EXP-05). */
  onOpenDirectory?: (uri: string) => void;
  /** Locked root URI; navigating outside it opens a new tab. */
  lockedRootUri?: string | null;
  /** explorer.locate: position key to select once loaded. */
  /** EXP-12: open this directory in a split pane (chooser in shell). */
  onOpenInSplit?: (uri: string) => void;
  /** The shell reports a refused or failed launch; without it failures are silent. */
  onOpenWithDefaultApp?: (uri: string) => void;
  /** EXP-15: compare exactly two selected files. */
  onCompareSelected?: (mode: CompareMode, targets: [CompareTarget, CompareTarget]) => void;
  locateKey?: string | null;
  locateSeq?: number;
  /** Whether this explorer pane owns keyboard focus in split-pane layouts. */
  isFocusedPane?: boolean;
  /** EXP-37: withheld until the view follows filter, sort, hidden files and refresh. */
  columnsView?: boolean;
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
export function ExplorerView({ viewId, uri, locale, onNavigate, onOpenDocument, onEditDocument, onOpenBackground, onOpenDirectory, onOpenInSplit, onOpenWithDefaultApp, onCompareSelected, lockedRootUri, locateKey, locateSeq, isFocusedPane = true, columnsView = false }: ExplorerViewProps) {
  const { t } = useTranslation('common');
  const initialScene = useMemo(() => peekTabScene(viewId), [viewId]);
  const [meta, setMeta] = useState<ExplorerSnapshotMeta | null>(null);
  const examinedRef = useRef(0);
  examinedRef.current = meta?.examined ?? 0;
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
  const [gridWidth, setGridWidth] = useState(0);
  const [contextMenu, setContextMenu] = useState<ExplorerContextMenuState | null>(null);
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
  const collectionPanel = useExplorerPopover(collectionOpen, () => setCollectionOpen(false));
  const collectionVisit = useRef(0);
  useLayoutEffect(() => {
    if (!isFocusedPane) setCollectionOpen(false);
  }, [isFocusedPane]);
  useEffect(() => {
    if (!collectionOpen) return;
    const visit = ++collectionVisit.current;
    const entries = getCollection().values();
    const checkNext = async () => {
      while (collectionVisit.current === visit) {
        const entry = entries.next();
        if (entry.done) break;
        await verifyCollectionEntry(entry.value);
      }
    };
    void checkNext();
    void checkNext();
    return () => { collectionVisit.current++; };
  }, [collectionOpen, uri, viewId]);
  // EXP-17 recursive filename search (explicit opt-in).
  const [recursive, setRecursive] = useState(false);
  const [composing, setComposing] = useState(false);
  const recursiveRef = useRef(false);
  const refreshCoalescerRef = useRef(new RefreshCoalescer());
  const [inlineRename, setInlineRename] = useState<InlineRenameState | null>(null);
  const inlineRenameRef = useRef<InlineRenameState | null>(null);
  inlineRenameRef.current = inlineRename;
  const inlineCommittingRef = useRef(false);
  // EXP-35: when the list last changed by itself or by a manual refresh.
  const [updatedAt, setUpdatedAt] = useState<number | null>(null);
  const [autoRefresh, setAutoRefresh] = useState(true);
  const autoRefreshRef = useRef(autoRefresh);
  autoRefreshRef.current = autoRefresh;
  const previewReloadTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(previewReloadTimer.current), []);
  const [slowCheck, setSlowCheck] = useState(false);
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
  const [collectionFull, setCollectionFull] = useState(false);
  const [filterQuery, setFilterQuery] = useState('');
  const [filterKind, setFilterKind] = useState<ExplorerFilterKind>('all');
  const [showHidden, setShowHidden] = useState(true);
  const [skeleton, setSkeleton] = useState(false);
  const [previewZoomed, setPreviewZoomed] = useState(false);
  const [previewHidden, setPreviewHidden] = useState(initialScene?.previewHidden ?? false);
  const [quickLookOpen, setQuickLookOpen] = useState(false);
  const [sidebarOpen, setSidebarOpen] = useState(initialScene?.sidebarOpen ?? true);
  const [sidebarMode, setSidebarMode] = useState(initialScene?.sidebarMode ?? 'focus');
  const [workRoot, setWorkRoot] = useState(initialScene?.workRoot ?? null);
  const atRoot = !!workRoot && sameDirectoryUri(workRoot, uri);
  const parent = atRoot ? null : parentDirectoryUri(uri);
  const [sidebarWidth, setSidebarWidth] = useState(initialScene?.sidebarWidth ?? 208);
  const [collapsedSections, setCollapsedSections] = useState<ReadonlySet<string>>(
    () => initialScene?.collapsedSections ?? new Set(),
  );
  const [previewWidthPct, setPreviewWidthPct] = useState(initialScene?.previewWidthPct ?? PREVIEW_WIDTH.default);
  const previewWidthRef = useRef(previewWidthPct);
  previewWidthRef.current = previewWidthPct;
  // EXP-34: files visited through links in the pane, most recent last.
  const [previewTrail, setPreviewTrail] = useState<ExplorerItem[]>([]);
  const previewTrailRef = useRef(previewTrail);
  previewTrailRef.current = previewTrail;
  const [viewOptionsOpen, setViewOptionsOpen] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const closeAdvanced = useCallback(() => setAdvancedOpen(false), []);
  useLayoutEffect(closeAdvanced, [closeAdvanced, viewId, uri, isFocusedPane]);
  const [draggingResizer, setDraggingResizer] = useState<'sidebar' | 'preview' | null>(null);
  const sidebarUserToggledRef = useRef(initialScene?.sidebarUserToggled ?? false);
  const previewHiddenRef = useRef(false);
  previewHiddenRef.current = previewHidden;
  const quickLookOpenRef = useRef(false);
  quickLookOpenRef.current = quickLookOpen;
  const previewPaneHiddenRef = useRef(false);
  previewPaneHiddenRef.current = previewHidden && !quickLookOpen;
  useEffect(() => {
    setQuickLookOpen(false);
  }, [uri]);
  const [restoreMs, setRestoreMs] = useState<number | null>(null);
  const [viewportHeight, setViewportHeight] = useState(560);
  const { navHistory, navFailed, setNavFailed, siblingMenu, setSiblingMenu, navigate,
    goBack, goForward, beginLoad, commitLoad, rollbackLoad } = useExplorerNavigation(
    viewId, uri, initialScene?.history, onNavigate, lockedRootUri, onOpenDirectory);
  const visitRef = useRef<ReturnType<typeof beginExplorerVisit> | null>(null);
  const paneFocused = useRef(isFocusedPane);
  paneFocused.current = isFocusedPane;
  useLayoutEffect(() => {
    visitRef.current = beginExplorerVisit(viewId);
  }, [viewId, uri]);
  // A work folder limits visible navigation, not access. Only a successful
  // jump outside it exits the scope; failed loads keep the previous scene.
  const committed = currentUri(navHistory);
  useEffect(() => {
    if (workRoot && !sameDirectoryUri(workRoot, committed) && !isAncestorDirectoryUri(workRoot, committed)) {
      setWorkRoot(null);
    }
  }, [workRoot, committed]);
  const treeRoots = useMemo(() => workRoot ? [workRoot] : [
    ...locations.locations.filter((location) => location.kind !== 'this_pc').map((location) => location.uri),
    ...locations.volumes.map((volume) => volume.uri),
  ], [locations, workRoot]);
  const { expanded: treeExpanded, children: treeChildren, fetchChildDirs, toggleTreeNode, refreshTreeNode, clearTree } = useExplorerTree({
    viewId, locale, uri, roots: treeRoots, scope: workRoot, initial: initialScene?.tree,
    visible: sidebarMode === 'tree' && sidebarOpen, ready: !loading && !error,
  });
  useLayoutEffect(() => {
    visitRef.current?.remember({
      history: cancelPending(navHistory), sidebarOpen, sidebarMode, workRoot, sidebarWidth, collapsedSections,
      sidebarUserToggled: sidebarUserToggledRef.current, previewHidden, previewWidthPct, zoom,
      tree: { expanded: treeExpanded },
    });
  }, [viewId, uri, navHistory, sidebarOpen, sidebarMode, workRoot, sidebarWidth, collapsedSections, previewHidden, previewWidthPct, zoom, treeExpanded]);
  const quickAccess = useSyncExternalStore(subscribeQuickAccess, getQuickAccess);
  useEffect(() => {
    void loadQuickAccess();
  }, []);
  const [addressOpen, setAddressOpen] = useState(false);
  const [addressPrefix, setAddressPrefix] = useState('');
  const [addressSuggestions, setAddressSuggestions] = useState<{ name: string; uri: string }[]>([]);
  const [addressInvalid, setAddressInvalid] = useState(false);
  const [pasteFailed, setPasteFailed] = useState(false);
  const addressInputRef = useRef<HTMLInputElement | null>(null);
  const submittedAddress = useRef<{ target: string; relative: string } | null>(null);
  const retryAddress = useRef<string | null>(null);
  const openAddress = useCallback(() => {
    setAddressOpen(true);
    setAddressInvalid(false);
    setSiblingMenu(null);
    addressInputRef.current?.focus();
    addressInputRef.current?.select();
  }, [setSiblingMenu]);
  useLayoutEffect(() => {
    const input = addressInputRef.current;
    if (addressOpen && input) {
      if (retryAddress.current !== null) input.value = retryAddress.current;
      retryAddress.current = null;
      input.focus();
      input.select();
    } else if (!addressOpen) {
      setAddressPrefix('');
      setAddressSuggestions([]);
    }
  }, [addressOpen]);
  const [columnWidths, setColumnWidths] = useState(DEFAULT_LAYOUT_PREFS.columnWidths);
  const columnWidthsRef = useRef(columnWidths);
  columnWidthsRef.current = columnWidths;
  // The folder whose rows are on screen; it trails `uri` while the next one loads.
  const shownUriRef = useRef<string | null>(null);
  const committedUriRef = useRef<string | null>(null);
  // A file to select once its folder has loaded.
  const arrivalRef = useRef<{ uri: string; name: string } | null>(null);
  const typeJump = useRef(new TypeJump());
  useLayoutEffect(() => {
    typeJump.current.reset();
  }, [uri, viewId, isFocusedPane, filterQuery, filterKind, showHidden, sortKey, sortDesc, viewMode, recursive]);
  const [slowLoad, setSlowLoad] = useState(false);
  useEffect(() => {
    if (!loading) { setSlowLoad(false); return; }
    const timer = setTimeout(() => setSlowLoad(true), LOADING_DELAY_MS);
    return () => clearTimeout(timer);
  }, [loading, uri]);

  useEffect(() => {
    setBranchUri(uri);
    columnSeqRef.current += 1;
    for (const id of columnRequestIdsRef.current) {
      void explorerClient.cancel(id).catch(() => {});
    }
    columnRequestIdsRef.current.clear();
  }, [uri]);
  // Collapsing the sidebar can cross the fixed preview breakpoint. Measure that
  // layout before paint so a late ResizeObserver cannot move a row mid-click.
  useLayoutEffect(() => {
    const el = contentRef.current;
    if (!el) return;
    const measure = () => {
      const width = el.clientWidth || 960;
      setContentWidth(width);
      if (!sidebarUserToggledRef.current && width < FIXED_PREVIEW_MIN_WIDTH) {
        setSidebarOpen(false);
      }
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [sidebarOpen]);

  const navigateRef = useRef(navigate);
  navigateRef.current = navigate;

  const generationRef = useRef(0);
  const initialLoad = useRef<Promise<void> | null>(null);
  const snapshotIdRef = useRef(0);
  const requestIdRef = useRef(0);
  const [cache] = useState(() => new ExplorerWindowCache());
  // The map identity also scopes outstanding keyboard requests to one sort/filter order.
  const inflightRef = useRef(new Map<number, Promise<void>>());
  const [pendingOrder, setPendingOrder] = useState<typeof inflightRef.current | null>(null);
  const orderPending = pendingOrder === inflightRef.current;
  const orderPendingRef = useRef(false);
  orderPendingRef.current = orderPending;
  const focusKeyRef = useRef<string | null>(null);
  const beforeFilterRef = useRef<SelectionModel | null>(null);
  const reconciledKeysRef = useRef<ReadonlySet<string> | null>(null);
  const anchorIndexRef = useRef(0);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const filterInputRef = useRef<HTMLInputElement | null>(null);
  const composingRef = useRef(false);
  const authRef = useRef<AuthorizationState>({
    generation: '0:0', recentEpoch: 0, volumeGeneration: 0, privacy: true,
  });
  const focusZoneRef = useRef<'list' | 'filter'>('list');
  const { previewItem, setPreviewItem, previewDoc, previewStatus, setPreviewStatus, previewMs,
    previewDocRef, previewGenRef, previewTimerRef, pendingGridItem, closePreviewDoc, cancelPreviewRequest, openPreview } =
    useExplorerPreview(viewId, snapshotIdRef, authRef, previewPaneHiddenRef);
  useLayoutEffect(() => () => {
    if (pendingGridItem.current) cancelPreviewRequest();
  }, [viewMode, uri, meta?.snapshot_id, sortKey, sortDesc, filterQuery, filterKind, showHidden,
    previewHidden, pinnedPreview, pendingGridItem, cancelPreviewRequest]);
  const previewZoomedRef = useRef(false);
  previewZoomedRef.current = previewZoomed;
  const previewItemRef = useRef<ExplorerItem | null>(null);
  previewItemRef.current = previewItem;
  // Content generation of the previewed item (EXP-08): reselection
  // after the file changed on disk reopens instead of showing stale.
  const previewGenerationRef = useRef<string | null>(null);

  const sceneRef = useRef({ meta, density, viewMode });
  sceneRef.current = { meta, density, viewMode };
  const uriRef = useRef(uri);
  uriRef.current = uri;
  const stateRef = useRef({
    viewTotal, focusIndex, selection, sortKey, sortDesc, filterQuery, filterKind, showHidden,
  });
  stateRef.current = {
    viewTotal, focusIndex, selection, sortKey, sortDesc, filterQuery, filterKind, showHidden,
  };
  const filterActive = filterQuery.trim() !== '' || filterKind !== 'all';
  // EXP-37: results of a search below this folder stand in for its own list.
  const searching = recursive && filterActive && !composing && !loading && !error && !skeleton && uri !== VOLUMES_URI;
  const searchingRef = useRef(searching);
  searchingRef.current = searching;
  const searchHandle = useRef<ExplorerSearchHandle>(null);
  const searchSurfaceRef = useRef<HTMLDivElement | null>(null);
  const [searchStatusTarget, setSearchStatusTarget] = useState<HTMLDivElement | null>(null);
  const searchKey = searching ? JSON.stringify([uri, filterQuery, filterKind, showHidden]) : null;
  useLayoutEffect(() => { setContextMenu(null); }, [searchKey]);
  const focusSurface = useCallback(() => (searchSurfaceRef.current ?? scrollRef.current)?.focus(), []);
  // For work that ends after a refresh. By then the user may be typing in the next dialog,
  // and taking the focus away would send the new name to the list instead. For the same
  // reason operations stop being busy before their refresh: busy dialogs take no input.
  const returnFocus = useCallback(() => {
    if (fileOpDialogRef.current !== null) return;
    if (!document.activeElement?.closest('input, textarea, [role="dialog"]')) focusSurface();
  }, [focusSurface]);
  const parsedFilter = useMemo(() => parseFilterQuery(filterQuery), [filterQuery]);

  const rowHeight = Math.round(ROW_HEIGHT[density] * zoom);
  // Changing density/zoom must not recreate the directory loader or re-read the old
  // preferences while the new per-directory value is still being written.
  const rowHeightRef = useRef(rowHeight);
  rowHeightRef.current = rowHeight;
  const zoomRef = useRef(zoom);
  zoomRef.current = zoom;
  const gridCols = Math.max(1, Math.floor((gridWidth ? gridWidth - 16 : contentWidth) / GRID_CARD_WIDTH));
  const gridRowHeight = Math.round(164 * zoom);
  const gridLayout = useRef({ gridCols, gridRowHeight });
  gridLayout.current = { gridCols, gridRowHeight };

  const itemAt = cache.itemAt;

  const fetchChunk = useCallback(
    (chunkIndex: number, prefetch = false): Promise<void> => {
      const snapshotId = snapshotIdRef.current;
      if (!snapshotId || cache.has(chunkIndex)) return Promise.resolve();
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
        },
      ).then((window) => {
        if (!isCurrent()) return;
        if (!cache.store(chunkIndex, window.items, stateRef.current.focusIndex)) return;
        if (visitRef.current?.isCurrent()) registerLoadedFiles(viewId, uriRef.current, window.items);
        const selection = stateRef.current.selection;
        const observed = withObservedSizes(selection, window.items);
        if (observed !== selection) {
          stateRef.current.selection = observed;
          setSelection(observed);
        }
        // The locate and window replies can share a React batch. Comparing to
        // a render-time ref here would miss a queued total/order change.
        setViewTotal(window.view_total ?? window.total_known);
        setSortState(window.sort_state ?? 'stable');
      }).catch(() => {
        if (isCurrent() && (!prefetch || cache.visible(chunkIndex))) setError(true);
      }).finally(() => requests.delete(chunkIndex));
      requests.set(chunkIndex, request);
      return request;
    },
    [viewId, cache],
  );

  const ensureRange = useCallback(
    (start: number, end: number, prefetch = false) => {
      if (prefetch && inflightRef.current.size) return;
      const first = Math.max(0, Math.floor(start / EXPLORER_WINDOW_CHUNK));
      const last = Math.floor(Math.max(start, end - 1) / EXPLORER_WINDOW_CHUNK);
      for (let chunk = first; chunk <= last; chunk += 1) void fetchChunk(chunk, prefetch);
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
      cache.scroll(grid ? 'grid' : 'list', el.scrollTop, rowHeight);
    },
    [cache],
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
    generationRef.current += 1;
    inflightRef.current = new Map();
    beforeFilterRef.current = null;
    setContextMenu(null);
    setPropertiesItem(null);
    clearTree();
    resetPreview();
    clearLoadedFiles(viewId);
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
    cache.clear();
    setMeta(null);
    setViewTotal(0);
    setSkeleton(false);
    setError(true);
    setLoading(false);
  }, [cache, clearTree, resetPreview, viewId]);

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
      setPreviewTrail((trail) => (trail.length ? [] : trail));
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
      if (item.kind !== 'file' || previewPaneHiddenRef.current) {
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

  /** Reads the rows around some positions of a snapshot that is not on screen yet. */
  const readChunks = useCallback(async (
    snapshotId: number, view: Parameters<typeof explorerClient.snapshotWindow>[3],
    positions: readonly number[], applySort?: boolean,
  ) => {
    const items = new Map<number, ExplorerItem[]>();
    let total = 0;
    let order: 'stable' | 'temporary' = 'stable';
    const wanted = new Set(positions.map((index) => Math.floor(Math.max(0, index) / EXPLORER_WINDOW_CHUNK)));
    for (const chunk of [...wanted].sort((a, b) => a - b)) {
      const page = await explorerClient.snapshotWindow(
        snapshotId, chunk * EXPLORER_WINDOW_CHUNK, EXPLORER_WINDOW_CHUNK,
        { ...view, ...(applySort !== undefined ? { applySort } : {}) },
      );
      items.set(chunk, page.items);
      total = page.view_total ?? page.total_known;
      order = page.sort_state ?? 'stable';
    }
    return { items, total, order };
  }, []);

  /** The in-flight map identifies one query in one pane. Stage its rows outside
   * the visible cache so an older locate or window cannot publish over it. */
  const restoreFocusByKey = useCallback(async (
    key: string | null,
    sortKey: ExplorerSortKey,
    sortDesc: boolean,
    filterQuery = stateRef.current.filterQuery,
    filterKind = stateRef.current.filterKind,
    showHidden = stateRef.current.showHidden,
  ) => {
    const snapshotId = snapshotIdRef.current;
    if (!snapshotId) return false;
    const view = { sortKey, sortDesc, filterQuery, filterKind, showHidden };
    const requests = new Map<number, Promise<void>>();
    inflightRef.current = requests;
    const current = () => requests === inflightRef.current && snapshotId === snapshotIdRef.current;
    setPendingOrder(requests);
    setContextMenu(null);
    clearLoadedFiles(viewId);
    try {
      const located = key ? await explorerClient.snapshotLocate(snapshotId, key, view) : null;
      if (!current()) return false;
      const index = located?.index ?? 0;
      const grid = columnStateRef.current.viewMode === 'grid';
      const mode = grid ? 'grid' : 'list';
      const cols = grid ? gridLayout.current.gridCols : 1;
      const height = grid ? gridLayout.current.gridRowHeight : rowHeightRef.current;
      const viewport = scrollRef.current?.clientHeight || 560;
      const top = Math.floor(index / cols) * height;
      const offset = Math.max(0, Math.min(top, Math.max(cache.offsets[mode], top + height - viewport)));
      const first = Math.floor(offset / height) * cols;
      const last = Math.min((located?.view_total ?? stateRef.current.viewTotal) - 1,
        Math.ceil((offset + viewport) / height) * cols - 1);
      const staged = await readChunks(snapshotId, view, [first, index, Math.max(0, last)]);
      if (!current()) return false;
      anchorIndexRef.current = index;
      flushSync(() => {
        cache.offsets[mode] = offset;
        stateRef.current = { ...stateRef.current, focusIndex: index, viewTotal: staged.total };
        setPendingOrder(null);
        setFocusIndex(index);
        setViewTotal(staged.total);
        setSortState(staged.order);
        cache.replace(staged.items);
      });
      if (visitRef.current?.isCurrent()) {
        for (const items of staged.items.values()) registerLoadedFiles(viewId, uriRef.current, items);
      }
      return true;
    } catch {
      if (current()) withdraw();
      return false;
    }
  }, [cache, viewId, readChunks, withdraw]);

  const restoreSession = useCallback(
    async (cached: CachedExplorerSession, generation: number) => {
      const started = performance.now();
      const view = {
        sortKey: cached.sortKey, sortDesc: cached.sortDesc, filterQuery: cached.filterQuery,
        filterKind: cached.filterKind, showHidden: cached.showHidden ?? true,
      };
      const top = cached.viewMode === 'grid'
        ? Math.floor((cached.gridScrollTop ?? 0) / gridLayout.current.gridRowHeight) * gridLayout.current.gridCols
        : Math.floor(cached.scrollTop / Math.round(ROW_HEIGHT[cached.density] * zoomRef.current));
      const chunks = await readChunks(cached.snapshotId, view, [cached.focusIndex, top, top + 60]);
      if (generation !== generationRef.current) return;
      // Time until the names are ready to show, as before; drawing them is not included.
      const restoredIn = performance.now() - started;
      flushSync(() => {
      snapshotIdRef.current = cached.snapshotId;
      shownUriRef.current = uri;
      inflightRef.current = new Map();
      cache.offsets.list = cached.scrollTop;
      cache.offsets.grid = cached.gridScrollTop ?? 0;
      setMeta(cached.meta);
      setViewTotal(chunks.total);
      setSortState(chunks.order);
      setSortKey(cached.sortKey);
      setSortDesc(cached.sortDesc);
      setFilterQuery(cached.filterQuery);
      setRecursive(Boolean(cached.recursiveSearch));
      setFilterKind(cached.filterKind);
      setShowHidden(cached.showHidden ?? true);
      setDensity(cached.density);
      setViewMode(cached.viewMode ?? 'list');
      setSelection(cached.selection);
      setFocusIndex(cached.focusIndex);
      anchorIndexRef.current = cached.focusIndex;
      focusKeyRef.current = cached.focusKey;
      focusZoneRef.current = cached.focusZone;
      stateRef.current = {
        ...stateRef.current,
        ...view,
        viewTotal: chunks.total,
        selection: cached.selection,
        focusIndex: cached.focusIndex,
      };
      cache.replace(chunks.items);
      setSkeleton(false);
      setLoading(false);
      });
      if (visitRef.current?.isCurrent()) {
        for (const items of chunks.items.values()) registerLoadedFiles(viewId, uri, items);
      }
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
      setRestoreMs(restoredIn);
    },
    [cache, itemAt, readChunks, schedulePreview, uri, viewId],
  );

  const loadFresh = useCallback(
    async (generation: number) => {
      const requestId = nextEngineRequestId();
      requestIdRef.current = requestId;
      // The engine only knows its own default order. Asking for the current one
      // keeps a preference that loaded before this scan finished (EXP-33).
      const { sortKey, sortDesc, showHidden } = stateRef.current;
      const view = { sortKey, sortDesc, showHidden, filterQuery: '', filterKind: 'all' as const };
      let nextMeta: ExplorerSnapshotMeta;
      try {
        ({ meta: nextMeta } = await explorerClient.snapshotOpen({
          uri,
          // Per-directory snapshot identity: navigating away and back must
          // not let the engine replace the cached snapshot (EXP-04/06).
          viewId: `${viewId}\n${uri}`,
          // Request IDs keep increasing across component remounts.
          generation: requestId,
          requestId,
          locale,
          sortKey,
          sortDesc,
          showHidden,
        }));
      } finally {
        if (requestIdRef.current === requestId) requestIdRef.current = 0;
      }
      const nextId = nextMeta.snapshot_id;
      const discard = () => { void explorerClient.snapshotClose(nextId).catch(() => {}); };
      if (generation !== generationRef.current) return discard();

      // Arriving for a certain file, or going up from a child: that row is the place to be.
      const arrival = arrivalRef.current;
      const asked = arrival && sameDirectoryUri(arrival.uri, uri) ? arrival.name : null;
      const wanted = asked ?? childOnPath(uri, committedUriRef.current);
      const total = nextMeta.view_total ?? nextMeta.total_known;
      let at: number | null = null;
      let chunks: Awaited<ReturnType<typeof readChunks>>;
      try {
        if (wanted !== null) at = (await explorerClient.snapshotLocate(nextId, wanted, view)).index;
        // Large directories show the labelled temporary order first frame.
        const applySort = at === null && nextMeta.sort_state === 'temporary' ? false : undefined;
        chunks = await readChunks(nextId, view, [0, at ?? 0, Math.min(total - 1, (at ?? 0) + 60)], applySort);
      } catch (error) {
        discard();
        throw error;
      }
      if (generation !== generationRef.current) return discard();
      if (asked !== null) {
        arrivalRef.current = null;
        if (at === null) void openUnlistedRef.current(uri, asked);
      }

      const grid = sceneRef.current.viewMode === 'grid';
      const { gridCols, gridRowHeight } = gridLayout.current;
      const height = grid ? gridRowHeight : rowHeightRef.current;
      const row = Math.floor((at ?? 0) / (grid ? gridCols : 1));
      const offset = Math.max(0, (row + 0.5) * height - (scrollRef.current?.clientHeight || 560) / 2);
      const nextSelection = at === null ? clearSelection() : selectSingle(emptySelection, wanted!).selection;
      // The rows of the last folder stay on screen until this point, then everything
      // changes in one frame. Its snapshot lives on in the session cache for back/forward.
      flushSync(() => {
        snapshotIdRef.current = nextId;
        shownUriRef.current = uri;
        inflightRef.current = new Map();
        cache.offsets.list = grid ? 0 : offset;
        cache.offsets.grid = grid ? offset : 0;
        setMeta(nextMeta);
        setViewTotal(chunks.total);
        setSortState(chunks.order);
        setFocusIndex(at ?? 0);
        setSelection(nextSelection);
        setFilterQuery('');
        setFilterKind('all');
        setRecursive(false);
        stateRef.current = {
          ...stateRef.current, filterQuery: '', filterKind: 'all', viewTotal: chunks.total,
          focusIndex: at ?? 0, selection: nextSelection,
        };
        cache.replace(chunks.items);
        setLoading(false);
      });
      if (visitRef.current?.isCurrent()) {
        for (const items of chunks.items.values()) registerLoadedFiles(viewId, uri, items);
      }
      anchorIndexRef.current = at ?? 0;
      // A focus anchor is not a selection. Passing through a folder is metadata-only.
      const item = itemAt(at ?? 0);
      focusKeyRef.current = item?.name ?? null;
      if (at !== null && item) schedulePreview(item);
      const latest = stateRef.current;
      if (latest.sortKey !== sortKey || latest.sortDesc !== sortDesc || latest.showHidden !== showHidden) {
        await restoreFocusByKey(focusKeyRef.current, latest.sortKey, latest.sortDesc);
      }
    },
    [cache, uri, viewId, locale, itemAt, readChunks, restoreFocusByKey, schedulePreview],
  );

  /** Drops selected names the current view no longer shows, so a count, a copy or
   *  a compare never covers rows the user cannot see (EXP-33). */
  const reconcileVisibleSelection = useCallback(async () => {
    const requests = inflightRef.current;
    const snapshotId = snapshotIdRef.current;
    const selection = stateRef.current.selection;
    const { sortKey, sortDesc, filterQuery, filterKind, showHidden, viewTotal: total } = stateRef.current;
    if (!snapshotId || selection.keys.size === 0) return;
    const view = { sortKey, sortDesc, filterQuery, filterKind, showHidden };
    const visible = new Set<string>();
    if (selection.keys.size <= 20) {
      await Promise.all([...selection.keys].map(async (key) => {
        // An unanswered check keeps the key: only a clear "not here" drops it.
        const located = await explorerClient.snapshotLocate(snapshotId, key, view).catch(() => null);
        if (!located || located.index !== null) visible.add(key);
      }));
    } else {
      for (let offset = 0; offset < Math.min(total, SELECTION_MAX_ITEMS); offset += 1000) {
        const page = await explorerClient.snapshotWindow(snapshotId, offset, 1000, view).catch(() => null);
        if (!page || requests !== inflightRef.current) return;
        for (const item of page.items) visible.add(item.name);
      }
      if (total > SELECTION_MAX_ITEMS) return;
    }
    if (requests !== inflightRef.current || selection.keys !== stateRef.current.selection.keys) return;
    const next = reconcileSelection(stateRef.current.selection, (key) => visible.has(key));
    if (next === stateRef.current.selection) return;
    stateRef.current.selection = next;
    reconciledKeysRef.current = next.keys;
    setSelection(next);
  }, []);

  /** Reloads the previewed file after it changed on disk. Waits for the writes to
   *  settle, and never pulls a page away while the user is inside it. */
  const syncPreviewWithDisk = useCallback(async () => {
    const item = previewItemRef.current;
    const snapshotId = snapshotIdRef.current;
    if (!item || previewTrailRef.current.length > 0) return;
    if (item.uri && item.kind === 'file' && !sameDirectoryUri(parentOfFileUri(item.uri) ?? '', uri)) return;
    const found = await explorerClient.snapshotResolve(snapshotId, item.name).catch(() => null);
    if (!found || snapshotId !== snapshotIdRef.current || previewItemRef.current !== item) return;
    if (!found.item) {
      if (!pinnedPreviewRef.current) schedulePreview(null);
      return;
    }
    if (found.item.size_bytes === item.size_bytes && found.item.modified_at === item.modified_at) return;
    const fresh = { ...found.item, uri: item.uri };
    const generation = generationRef.current;
    const reload = () => {
      if (generation !== generationRef.current || previewItemRef.current !== item) return;
      const pane = contentRef.current?.querySelector('[data-explorer-preview]');
      if (pane?.contains(document.activeElement)) {
        previewReloadTimer.current = setTimeout(reload, 2000);
        return;
      }
      previewGenerationRef.current = JSON.stringify([fresh.uri, fresh.name, fresh.size_bytes, fresh.modified_at]);
      if (fresh.kind === 'file') void openPreview(fresh, false, true);
      else setPreviewItem(fresh);
    };
    clearTimeout(previewReloadTimer.current);
    previewReloadTimer.current = setTimeout(reload, 1000);
  }, [openPreview, schedulePreview, setPreviewItem, uri]);

  /** EXP-06/35: rescan and swap the rows in one step. The old list stays on screen
   *  and usable until the new one is ready; order, filter, selection, focus and the
   *  first visible row are kept by name, never by row number. */
  const refreshPreservingScene = useCallback(async () => {
    const generation = generationRef.current;
    const previousId = snapshotIdRef.current;
    const isCurrent = () => generation === generationRef.current && previousId === snapshotIdRef.current;
    if (!previousId) return;
    const requestId = nextEngineRequestId();
    requestIdRef.current = requestId;
    const { sortKey, sortDesc, filterQuery, filterKind, showHidden } = stateRef.current;
    const view = { sortKey, sortDesc, filterQuery, filterKind, showHidden };
    let nextMeta: ExplorerSnapshotMeta;
    try {
      ({ meta: nextMeta } = await explorerClient.snapshotOpen({
        uri,
        // Stage against the source snapshot, even when returning to a cached tab.
        viewId: `${viewId}\n${uri}\nlive${snapshotIdRef.current}`,
        generation: requestId,
        requestId,
        locale,
        ...view,
        // "Load more" went past the default. A refresh must not take those rows away again.
        ...(examinedRef.current > DEFAULT_MAX_EXAMINED ? { maxExamined: MAX_EXAMINED } : {}),
      }));
    } catch (error) {
      if (!isCurrent()) return;
      if (isAppError(error) && (error.code === 'PERMISSION_DENIED' || error.code === 'FILE_NOT_FOUND')) {
        withdraw();
        return;
      }
      throw error;
    } finally {
      if (requestIdRef.current === requestId) requestIdRef.current = 0;
    }
    const nextId = nextMeta.snapshot_id;
    const discard = () => { void explorerClient.snapshotClose(nextId).catch(() => {}); };

    // Reuse the completed scan if the user changes the view while pages are in flight.
    while (isCurrent()) {
      const requests = inflightRef.current;
      const { sortKey, sortDesc, filterQuery, filterKind, showHidden, selection, focusIndex } = stateRef.current;
      const view = { sortKey, sortDesc, filterQuery, filterKind, showHidden };
      const focusKey = focusKeyRef.current;
      const mode = columnStateRef.current.viewMode === 'grid' ? 'grid' : 'list';
      const cols = mode === 'grid' ? gridLayout.current.gridCols : 1;
      const height = mode === 'grid' ? gridLayout.current.gridRowHeight : rowHeightRef.current;
      const viewport = scrollRef.current?.clientHeight || 560;
      const offset = cache.offsets[mode];
      const topRow = Math.floor(offset / height);
      const unchanged = () => isCurrent() && requests === inflightRef.current &&
        focusKey === focusKeyRef.current && selection.keys === stateRef.current.selection.keys &&
        focusIndex === stateRef.current.focusIndex && offset === cache.offsets[mode] &&
        viewport === (scrollRef.current?.clientHeight || 560) &&
        (mode === 'grid' ? columnStateRef.current.viewMode === 'grid' &&
          cols === gridLayout.current.gridCols && height === gridLayout.current.gridRowHeight
          : columnStateRef.current.viewMode !== 'grid' && height === rowHeightRef.current);
      let total = nextMeta.view_total ?? nextMeta.total_known;
      const locate = async (name: string | null) => {
        if (name === null) return null;
        const found = await explorerClient.snapshotLocate(nextId, name, view);
        total = found.view_total;
        return found.index;
      };
      let shift = 0;
      let focusAt: number | null;
      let anchorAt: number | null;
      let staged: Awaited<ReturnType<typeof readChunks>>;
      try {
        // At the very top, stay there so new files that sort first appear.
        for (let step = 0; offset > 0 && step < 8 && unchanged(); step += 1) {
          const index = topRow * cols + step;
          const at = await locate(itemAt(index)?.name ?? null);
          if (at === null) continue;
          shift = (Math.floor(at / cols) - Math.floor(index / cols)) * height;
          break;
        }
        if (!unchanged()) continue;
        [focusAt, anchorAt] = await Promise.all([locate(focusKey), locate(selection.anchorKey)]);
        if (!unchanged()) continue;
        const firstRow = Math.max(0, Math.floor((offset + shift) / height) - 12);
        const lastRow = Math.ceil((offset + shift + viewport) / height) + 12;
        const last = Math.max(0, Math.min(total, (lastRow + 1) * cols) - 1);
        const positions = [last];
        for (let i = firstRow * cols; i < last; i += EXPLORER_WINDOW_CHUNK) positions.push(i);
        staged = await readChunks(nextId, view, positions);
      } catch (error) {
        discard();
        if (isCurrent()) throw error;
        return;
      }
      if (!unchanged()) continue;
      const { items: chunks, order } = staged;
      total = staged.total;
      const focus = Math.max(0, Math.min(total - 1, focusAt ?? focusIndex));
      flushSync(() => {
        snapshotIdRef.current = nextId;
        inflightRef.current = new Map();
        cache.offsets[mode] = Math.max(0, offset + shift);
        const nextSelection = { ...stateRef.current.selection, sizes: undefined };
        stateRef.current = { ...stateRef.current, viewTotal: total, focusIndex: focus, selection: nextSelection };
        setSelection(nextSelection);
        setMeta(nextMeta);
        setViewTotal(total);
        setSortState(order);
        setFocusIndex(focus);
        cache.replace(chunks);
      });
      if (focusAt === null) focusKeyRef.current = itemAt(focus)?.name ?? null;
      anchorIndexRef.current = anchorAt ?? focus;
      if (previousId !== nextId) void explorerClient.snapshotClose(previousId).catch(() => {});
      if (visitRef.current?.isCurrent()) {
        clearLoadedFiles(viewId);
        for (const items of chunks.values()) registerLoadedFiles(viewId, uri, items);
      }
      setUpdatedAt(Date.now());
      refreshTreeNode(uri);
      await reconcileVisibleSelection();
      await syncPreviewWithDisk();
      return;
    }
    discard();
  }, [cache, itemAt, uri, viewId, locale, reconcileVisibleSelection, syncPreviewWithDisk, refreshTreeNode, readChunks, withdraw]);

  const runSerializedRefresh = useCallback(
    () => refreshCoalescerRef.current.run(refreshPreservingScene, 1, 100),
    [refreshPreservingScene],
  );

  const load = useCallback(async () => {
    // External activation (locate/return-to-source/open) of a different
    // directory counts as a new navigation, still commit-on-success.
    beginLoad();
    const generation = ++generationRef.current;
    refreshCoalescerRef.current = new RefreshCoalescer();
    clearLoadedFiles(viewId);
    setError(false);
    setBudgetNotice(false);
    setCollectionFull(false);
    setUpdatedAt(null);
    setSlowCheck(false);
    setContextMenu(null);
    setPasteFailed(false);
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
        let restored = false;
        if (retained === cached && check.valid && decideRestore(cached, current) !== 'drop') {
          try {
            await restoreSession(cached, generation);
            restored = true;
          } catch { /* The engine has dropped this snapshot: read the folder again. */ }
          if (generation !== generationRef.current) return;
        }
        if (restored) {
          if (check.changed) void refreshCoalescerRef.current.run(refreshPreservingScene, 0).catch(() => {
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
        submittedAddress.current = null;
        commitLoad();
        recordLocation();
        committedUriRef.current = uri;
        const arrival = arrivalRef.current;
        if (arrival && sameDirectoryUri(arrival.uri, uri)) {
          arrivalRef.current = null;
          void selectByNameRef.current(arrival.name).then((selected) => {
            if (!selected && generation === generationRef.current) void openUnlistedRef.current(uri, arrival.name);
          });
        }
      }
    } catch {
      if (generation === generationRef.current) {
        // Failed/cancelled navigation never swallows history: clear the
        // pending target and return to the committed entry.
        const submitted = submittedAddress.current;
        submittedAddress.current = null;
        if (!rollbackLoad()) withdraw();
        else if (submitted?.target === uri && paneFocused.current) {
          retryAddress.current = submitted.relative;
          setAddressOpen(true);
        }
      }
    } finally {
      if (generation === generationRef.current) setLoading(false);
    }
  }, [uri, viewId, loadLocations, fetchAuthorization, loadFresh, restoreSession, revalidate, refreshPreservingScene, withdraw, beginLoad, commitLoad, rollbackLoad]);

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
          if (generation !== generationRef.current || !snapshotIdRef.current) return;
          const source = snapshotIdRef.current;
          if (event.source !== 'event' && event.source !== 'poll') loadLocations(true);
          // A disk that has to spin up is slow, not gone. Say so and keep the
          // list; only an actual answer may take it down (EXP-33).
          const slow = setTimeout(() => {
            if (generation === generationRef.current) setSlowCheck(true);
          }, 1000);
          const [, check] = await Promise.all([
            fetchAuthorization(),
            explorerClient.snapshotRevalidate(snapshotIdRef.current)
              .catch(() => ({ valid: false, changed: false, volume_generation: -1 })),
          ]).finally(() => clearTimeout(slow));
          if (generation !== generationRef.current) return;
          setSlowCheck(false);
          if (source !== snapshotIdRef.current) return;
          if (!check.valid) {
            withdraw();
          } else if (autoRefreshRef.current && (check.changed || event.source === 'event' || event.source === 'visibility')) {
            // The folder's own time does not move when a file inside only grows, so a
            // notification, or a return after nothing was watched, always rescans.
            await refreshPreservingScene();
          }
        })
        .catch(() => {
          if (generation === generationRef.current) withdraw();
        });
    },
    [uri, loadLocations, fetchAuthorization, withdraw, refreshPreservingScene],
  );
  const changeHintRef = useRef(handleDirectoryChangeHint);
  changeHintRef.current = handleDirectoryChangeHint;
  useDirectoryAutoRefresh(
    uri,
    autoRefresh && !loading && !skeleton && !error && meta !== null,
    (source) => changeHintRef.current({ uri, source }),
  );

  /** Refresh: revalidate authorization, rescan preserving the scene;
   *  a directory that vanished falls back to the error state. Bursts
   *  coalesce and transient failures retry (EXP-19). */
  const refresh = useCallback(async () => {
    const generation = generationRef.current;
    try {
      // A restored directory can show the toolbar before its cached snapshot is bound.
      if (!snapshotIdRef.current && initialLoad.current) await initialLoad.current;
      if (generation !== generationRef.current) return;
      await refreshCoalescerRef.current.run(async () => {
        if (generation !== generationRef.current || !snapshotIdRef.current) return;
        loadLocations(true);
        await fetchAuthorization();
        if (generation !== generationRef.current) return;
        await refreshPreservingScene();
      });
      if (generation !== generationRef.current || !snapshotIdRef.current) return;
      setError(false);
    } catch {
      if (generation === generationRef.current) withdraw();
    }
  }, [loadLocations, fetchAuthorization, refreshPreservingScene, withdraw]);

  useEffect(() => {
    const visit = visitRef.current;
    initialLoad.current = load();
    return () => {
      initialLoad.current = null;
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
            scrollTop: cache.offsets.list,
            gridScrollTop: cache.offsets.grid,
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
      if (authRef.current.privacy || !visit?.isCurrent()) clearLoadedFiles(viewId);
      snapshotIdRef.current = 0;
      inflightRef.current = new Map();
    };
  }, [cache, load, uri, viewId, resetPreview]);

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
    void loadDisplayPrefs()
      .then((store) => {
        if (!alive) return;
        prefsStoreRef.current = store;
        const { prefs, scope } = resolveDisplayPrefs(store, uri);
        setPrefScope(scope);
        autoRefreshRef.current = store.layout.autoRefresh;
        setAutoRefresh(store.layout.autoRefresh);
        // A tab that already has a layout keeps it; a new one starts from the saved one.
        columnWidthsRef.current = store.layout.columnWidths;
        setColumnWidths(store.layout.columnWidths);
        if (!initialScene) {
          setPreviewWidthPct(store.layout.previewWidthPct);
          previewHiddenRef.current = store.layout.previewHidden;
          setPreviewHidden(store.layout.previewHidden);
        }
        if (!restoredFromCacheRef.current) {
          setViewMode(prefs.viewMode === 'columns' && !columnsView ? 'list' : prefs.viewMode);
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
  }, [uri, viewId, restoreFocusByKey, initialScene, columnsView]);

  const savePrefs = useCallback((change: DisplayPrefsChange) => {
    const known = prefsStoreRef.current;
    if (!known) return;
    prefsStoreRef.current = change(known);
    void saveDisplayPrefsChange(known, change).catch(() => {});
  }, []);

  const saveLayoutPrefs = useCallback(() => {
    const known = prefsStoreRef.current?.layout;
    if (!known) return;
    const layout: ExplorerLayoutPrefs = {
      previewWidthPct: previewWidthRef.current,
      previewHidden: previewHiddenRef.current,
      autoRefresh: autoRefreshRef.current,
      columnWidths: columnWidthsRef.current,
    };
    // Another pane may have changed the rest since this one read it.
    const changed = Object.fromEntries((Object.keys(layout) as (keyof ExplorerLayoutPrefs)[])
      .filter((key) => JSON.stringify(layout[key]) !== JSON.stringify(known[key]))
      .map((key) => [key, layout[key]]));
    if (Object.keys(changed).length === 0) return;
    savePrefs((store) => ({ ...store, layout: { ...store.layout, ...changed } }));
  }, [savePrefs]);

  /** Saves only what the user just changed. A view that restores its own cached
   *  order must not write that order over the shared default (EXP-33). */
  const saveDisplayPrefs = useCallback((
    change: Partial<ExplorerDisplayPrefs>, scope: 'global' | 'directory' = prefScope,
  ) => {
    if (prefsLoadedForRef.current !== uri) return;
    savePrefs((store) => withDisplayPrefs(store, scope, uri, {
      ...(scope === 'global' ? store.global : resolveDisplayPrefs(store, uri).prefs), ...change,
    }));
  }, [uri, prefScope, savePrefs]);
  const changeViewMode = useCallback((mode: 'list' | 'columns' | 'grid') => {
    setViewMode(mode);
    saveDisplayPrefs({ viewMode: mode });
  }, [saveDisplayPrefs]);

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
        if (stateRef.current.selection.keys.has(locateKey) && focusKeyRef.current === locateKey) {
          scrollRef.current?.focus({ preventScroll: true });
          return;
        }
        const { sortKey, sortDesc, filterQuery, filterKind, showHidden } = stateRef.current;
        const snapshotId = snapshotIdRef.current;
        let requests = inflightRef.current;
        let selected = stateRef.current.selection.keys;
        const current = () => snapshotId === snapshotIdRef.current && requests === inflightRef.current &&
          locateDoneSeqRef.current === locateSeq && selected === stateRef.current.selection.keys;
        // Keep the user's filter when the file is inside it; drop it only to show the file.
        let located = await explorerClient.snapshotLocate(snapshotId, locateKey, {
          sortKey, sortDesc, filterQuery, filterKind, showHidden,
        });
        if (!current()) return;
        if (located.index === null && (filterQuery || filterKind !== 'all')) {
          applyFilter('', 'all');
          requests = inflightRef.current;
          selected = stateRef.current.selection.keys;
          located = await explorerClient.snapshotLocate(snapshotId, locateKey, {
            sortKey, sortDesc, filterQuery: '', filterKind: 'all', showHidden,
          });
        }
        if (!current() || located.index === null) return;
        await fetchChunk(Math.floor(located.index / EXPLORER_WINDOW_CHUNK));
        if (!current()) return;
        const item = itemAt(located.index);
        if (item?.name !== locateKey) return;
        setFocusIndex(located.index);
        anchorIndexRef.current = located.index;
        focusKeyRef.current = locateKey;
        scrollToIndex(located.index);
        applySelection(selectSingle(stateRef.current.selection, locateKey), item);
        schedulePreview(item);
        scrollRef.current?.focus();
      } catch {
        /* locate is best-effort; the directory itself is open */
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [locateKey, locateSeq, loading, meta]);

  // The grid initially estimates columns from the wider content area. Measure
  // the actual surface before paint so cards don't move under a pointer press.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const measure = () => {
      setViewportHeight(el.clientHeight || 560);
      if (viewMode === 'grid' && el.clientWidth) setGridWidth(el.clientWidth);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [loading, viewMode, skeleton, error, viewTotal === 0, searching]);

  // A new directory replaces the old list DOM. Restore keyboard focus only
  // for the foreground pane, never over an input, menu or another pane.
  useEffect(() => {
    if (loading || skeleton || error || !isFocusedPane || document.activeElement !== document.body) return;
    const surface = scrollRef.current ?? contentRef.current?.querySelector<HTMLElement>('[role=listbox]:last-child');
    surface?.focus({ preventScroll: true });
  }, [loading, skeleton, error, isFocusedPane, viewMode, uri, viewTotal === 0, searching]);

  const applySelection = useCallback(
    (result: ReturnType<typeof selectSingle>, source: ExplorerItem | SelectionSizes) => {
      setBudgetNotice(!result.ok);
      if (!result.ok) return;
      const next = source instanceof Map
        ? { ...result.selection, sizes: source }
        : withObservedSizes(result.selection, [source]);
      stateRef.current.selection = next;
      setSelection(next);
    },
    [],
  );

  // Keep only the latest bounded range. Its names are direct children, including links.
  const rangeRows = useRef<{ snapshotId: number; items: Map<string, ExplorerItem> } | null>(null);
  const fetchKeys = useCallback(async (from: number, to: number) => {
    const items = new Map<string, ExplorerItem>();
    const keys: string[] = [];
    const sizes: SelectionSizes = new Map();
    const requests = inflightRef.current;
    const selection = stateRef.current.selection;
    const snapshotId = snapshotIdRef.current;
    if (!snapshotId) return null;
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
          showHidden: stateRef.current.showHidden,
        },
      ).catch(() => null);
      if (!window || window.snapshot_id !== snapshotId || snapshotIdRef.current !== snapshotId ||
        searchingRef.current || requests !== inflightRef.current || selection.keys !== stateRef.current.selection.keys ||
        window.items.length !== Math.min(1000, to - offset + 1)) return null;
      for (const item of window.items) {
        items.set(item.name, item);
        keys.push(item.name);
        if (item.size_bytes !== null) sizes.set(item.name, { size_bytes: item.size_bytes });
      }
    }
    if (items.size !== keys.length) return null;
    rangeRows.current = { snapshotId, items };
    return { keys, sizes };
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
        const range = await fetchKeys(from, to);
        if (!range || requests !== inflightRef.current || stateRef.current.focusIndex !== index) return;
        applySelection(selectRange(current, range.keys, item.name), range.sizes);
      } else {
        anchorIndexRef.current = index;
        applySelection(selectSingle(current, item.name), item);
      }
    },
    [applySelection, fetchChunk, fetchKeys, itemAt, scrollToIndex, schedulePreview],
  );

  /** Arrow keys. With nothing selected, the first press takes the row that already
   *  holds the focus instead of skipping it (EXP-33). */
  const stepFocus = useCallback((delta: number, extend: boolean) => {
    const { focusIndex, selection } = stateRef.current;
    return moveFocus(selection.keys.size === 0 ? focusIndex : focusIndex + delta, extend);
  }, [moveFocus]);

  const openItem = useCallback(
    async (item: ExplorerItem) => {
      // Rows of the previous folder may still be on screen: they are not this folder's.
      if (shownUriRef.current !== uri) return;
      if (columnStateRef.current.viewMode === 'columns') columnSeqRef.current++;
      // Cancel the click's deferred preview before the first asynchronous resolve.
      const pending = pendingGridItem.current?.name === item.name ||
        (!previewDocRef.current && previewItemRef.current?.name === item.name);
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
        if (pending && request === previewGenRef.current) {
          setPreviewItem(item);
          setPreviewStatus('error');
        }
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
    [cancelPreviewRequest, closePreviewDoc, onOpenDocument, pendingGridItem, schedulePreview, viewId, uri],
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
          generation: requestId,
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

  const resolveItemUri = useCallback(async (
    item: Pick<ExplorerItem, 'name'> & Partial<Pick<ExplorerItem, 'uri'>>,
    snapshotId = snapshotIdRef.current,
  ): Promise<string | null> => {
    if (item.uri) return item.uri;
    if (!snapshotId) return null;
    const resolved = await explorerClient
      .snapshotResolve(snapshotId, item.name)
      .catch(() => null);
    return resolved?.item?.uri ?? null;
  }, []);

  // A link row carries the address of its target. Moving, renaming or deleting must act on
  // the row itself, so those operations use its place in this folder instead.
  const entryUri = useCallback(
    (item: ExplorerItem): string | null =>
      item.is_link
        ? logicalChildUri(uri, item.name, item.kind === 'directory')
        : item.uri,
    [uri],
  );

  const [systemActionFailed, setSystemActionFailed] = useState(false);
  const systemActionSeq = useRef(0);
  useLayoutEffect(() => {
    setSystemActionFailed(false);
    return () => { systemActionSeq.current++; };
  }, [viewId, uri]);

  const runSystemAction = useCallback(async (
    target: string | ExplorerItem, action: (resource: string) => void | Promise<void>,
  ) => {
    const seq = ++systemActionSeq.current;
    setSystemActionFailed(false);
    try {
      const resource = typeof target === 'string' ? target : await resolveItemUri(target);
      if (seq !== systemActionSeq.current) return;
      if (!resource) {
        setSystemActionFailed(true);
        return;
      }
      await action(resource);
    } catch {
      if (seq === systemActionSeq.current) setSystemActionFailed(true);
    }
  }, [resolveItemUri]);

  const openWithDefaultApp = onOpenWithDefaultApp ?? systemClient.openWithDefaultApp;

  const collect = useCallback((items: Parameters<typeof addToCollection>[0]) => {
    addToCollection(items);
    setCollectionFull(!collectionHasAll(items));
  }, []);

  const canWrite = uri !== VOLUMES_URI && uri.startsWith('file://') && !searching;
  const canWriteRef = useRef(canWrite);
  canWriteRef.current = canWrite;

  const {
    fileOpDialog,
    fileOpDialogRef,
    setFileOpDialog,
    fileOpBusy,
    fileOpError,
    setFileOpError,
    fileOpNotice,
    setFileOpNotice,
    batchRenameItems,
    setBatchRenameItems,
    osClipboardReady,
    setOsClipboardReady,
    activeTransfer,
    fileClipboard,
    cutUris,
    pendingConflictRef,
    executeDelete,
    openPermanentDeleteConfirm,
    triggerTrashDelete,
    submitCreateDir,
    submitCreateFile,
    submitRename,
    commitInlineRename,
    undoLastFileOp,
    redoLastFileOp,
    openRenameForItem,
    finalizeTransferSummary,
    runTransfer,
    resolveTransferConflict,
    copyOrCutSelected,
    pasteInto,
    compressSelectedToZip,
    extractZipEntry,
    openBatchRename,
    applyBatchRename,
  } = useExplorerFileOps({
    viewId,
    uri,
    viewMode,
    searching,
    canWriteRef,
    searchingRef,
    shownUriRef,
    generationRef,
    snapshotIdRef,
    rangeRows,
    stateRef,
    focusKeyRef,
    cache,
    itemAt,
    entryUri,
    resolveItemUri,
    applySelection,
    setSelection,
    inlineRename,
    setInlineRename,
    inlineRenameRef,
    inlineCommittingRef,
    runSerializedRefresh,
    focusSurface,
    returnFocus,
    onEditDocument,
    t,
  });

  const dragReady = canWrite && !loading && !error && !skeleton && !orderPending &&
    !fileOpBusy && !activeTransfer && !fileOpDialog && !batchRenameItems && !inlineRename;

  useEffect(() => {
    return subscribeResourceMutated((evt) => {
      if (!uri || sameDirectoryUri(uri, VOLUMES_URI)) return;
      if (evt.is_dir && sameDirectoryUri(evt.uri, uri)) {
        if ((evt.kind === 'renamed' || evt.kind === 'moved') && evt.target_uri) {
          navigateRef.current(evt.target_uri);
          return;
        }
        if (evt.kind === 'deleted') {
          const parent = parentDirectoryUri(uri);
          if (parent) navigateRef.current(parent);
          return;
        }
      }
      const srcParent = parentOfFileUri(evt.uri);
      const dstParent = evt.target_uri ? parentOfFileUri(evt.target_uri) : null;
      const affectsHere =
        (srcParent && sameDirectoryUri(srcParent, uri)) ||
        (dstParent && sameDirectoryUri(dstParent, uri)) ||
        (evt.is_dir && (sameDirectoryUri(evt.uri, uri) || isAncestorDirectoryUri(evt.uri, uri)));
      if (!affectsHere) return;
      void runSerializedRefresh().catch(() => {});
    });
  }, [runSerializedRefresh, uri]);

  const selectionSummary = useMemo(
    () => summarizeSelection(selection.keys, selection.sizes ?? new Map()),
    [selection],
  );

  const changeSort = useCallback(
    (key: ExplorerSortKey) => {
      const nextDesc = key === sortKey ? !sortDesc : false;
      setSortKey(key);
      setSortDesc(nextDesc);
      stateRef.current = { ...stateRef.current, sortKey: key, sortDesc: nextDesc };
      saveDisplayPrefs({ sortKey: key, sortDesc: nextDesc });
      void restoreFocusByKey(focusKeyRef.current, key, nextDesc);
    },
    [restoreFocusByKey, saveDisplayPrefs, sortDesc, sortKey],
  );

  const applyFilter = useCallback(
    (query: string, kind: ExplorerFilterKind, nextShowHidden?: boolean) => {
      const hidden = nextShowHidden ?? stateRef.current.showHidden;
      const previous = stateRef.current;
      const wasActive = previous.filterQuery.trim() !== '' || previous.filterKind !== 'all';
      const active = query.trim() !== '' || kind !== 'all';
      if (!wasActive && active) beforeFilterRef.current = previous.selection;
      setFilterQuery(query);
      setFilterKind(kind);
      setShowHidden(hidden);
      stateRef.current = {
        ...stateRef.current, filterQuery: query, filterKind: kind, showHidden: hidden,
      };
      if (hidden !== previous.showHidden) saveDisplayPrefs({ showHidden: hidden });
      // Clearing the filter brings back what it had hidden, unless the user has
      // picked something else in the meantime.
      if (wasActive && !active) {
        const restored = beforeFilterRef.current;
        beforeFilterRef.current = null;
        const untouched = previous.selection.keys.size === 0 ||
          previous.selection.keys === reconciledKeysRef.current;
        if (restored?.keys.size && untouched) {
          stateRef.current.selection = restored;
          setSelection(restored);
        }
      }
      void restoreFocusByKey(focusKeyRef.current, sortKey, sortDesc, query, kind, hidden)
        .then(committed => { if (committed) void reconcileVisibleSelection(); });
    },
    [reconcileVisibleSelection, restoreFocusByKey, saveDisplayPrefs, sortDesc, sortKey],
  );

  /** Clearing locates the previously selected item in the full list. */
  const clearFilter = useCallback(() => {
    applyFilter('', 'all');
    setRecursive(false);
  }, [applyFilter]);

  const selectAllInView = useCallback(async () => {
    const { viewTotal: total, selection: current } = stateRef.current;
    if (total === 0) return;
    if (total > SELECTION_MAX_ITEMS) {
      setBudgetNotice(true);
      return;
    }
    const range = await fetchKeys(0, total - 1);
    if (range) applySelection(selectAll(current, range.keys, focusKeyRef.current), range.sizes);
  }, [applySelection, fetchKeys]);

  const addressOpenRef = useRef(addressOpen);
  addressOpenRef.current = addressOpen;

  const togglePreviewHidden = useCallback(() => {
    const next = !previewHiddenRef.current;
    previewHiddenRef.current = next;
    setPreviewHidden(next);
    if (!next) setQuickLookOpen(false);
    saveLayoutPrefs();
    if (next) {
      setQuickLookOpen(false);
      if (pendingGridItem.current) setPreviewItem(pendingGridItem.current);
      cancelPreviewRequest();
      closePreviewDoc();
      setPreviewZoomed(false);
    } else if (previewItemRef.current) {
      void openPreview(previewItemRef.current);
    }
  }, [cancelPreviewRequest, closePreviewDoc, openPreview, saveLayoutPrefs]);

  const closeQuickLook = useCallback(() => {
    setQuickLookOpen(false);
    setPreviewZoomed(false);
    cancelPreviewRequest();
    closePreviewDoc();
  }, [cancelPreviewRequest, closePreviewDoc]);

  const handleSpacePreview = useCallback((item: ExplorerItem | null) => {
    if (!previewHiddenRef.current) {
      const target = pendingGridItem.current ?? previewItemRef.current ?? item;
      if (target?.kind !== 'file') return;
      if (!previewItemRef.current || previewTimerRef.current !== null) schedulePreview(target, 0);
      setPreviewZoomed((z) => !z);
      return;
    }
    if (quickLookOpenRef.current) {
      closeQuickLook();
      focusSurface();
      return;
    }
    const target = item ?? itemAt(stateRef.current.focusIndex);
    if (target?.kind !== 'file') return;
    previewPaneHiddenRef.current = false;
    setQuickLookOpen(true);
    setPreviewZoomed(true);
    void openPreview(target);
  }, [closeQuickLook, focusSurface, itemAt, openPreview, schedulePreview]);

  /** Selects a file by name, scrolls to it and previews it. */
  const selectByName = useCallback(async (name: string, jump?: ReturnType<TypeJump['push']>) => {
    const snapshotId = snapshotIdRef.current;
    if (!snapshotId) return false;
    const requests = inflightRef.current;
    const current = () => snapshotId === snapshotIdRef.current && requests === inflightRef.current &&
      (!jump || jump.isCurrent());
    const { sortKey, sortDesc, filterQuery, filterKind, showHidden } = stateRef.current;
    const located = await explorerClient
      .snapshotLocate(snapshotId, name, { prefix: jump?.prefix, sortKey, sortDesc, filterQuery, filterKind, showHidden })
      .catch(() => null);
    if (!current() || !located || located.index === null) return false;
    if (!itemAt(located.index)) await fetchChunk(Math.floor(located.index / EXPLORER_WINDOW_CHUNK));
    if (!current()) return false;
    const item = itemAt(located.index);
    if (!item || (jump ? !jump.matches(item.name) : item.name !== name)) return false;
    await moveFocus(located.index, false);
    return true;
  }, [moveFocus, itemAt, fetchChunk]);
  const selectByNameRef = useRef(selectByName);
  selectByNameRef.current = selectByName;

  /** A folder too large to list in full leaves rows out. Such a file is opened instead of selected. */
  const openUnlisted = useCallback(async (folder: string, name: string) => {
    const generation = generationRef.current;
    const found = await explorerClient.lookup(folder, name).catch(() => null);
    if (generation !== generationRef.current) return;
    const target = found?.item?.uri;
    setPasteFailed(!target);
    if (!target) return;
    if (isDirectoryUri(target)) navigateRef.current(target);
    else void onOpenDocument(target, { viewId, uri: folder });
  }, [onOpenDocument, viewId]);
  const openUnlistedRef = useRef(openUnlisted);
  openUnlistedRef.current = openUnlisted;

  /** EXP-36: typing in the list goes to the next name that starts with it. */
  const jumpTo = useCallback(async (key: string) => {
    const jump = typeJump.current.push(key);
    const anchor = stateRef.current.selection.keys.size > 0 ? focusKeyRef.current : null;
    if (!jump.next && anchor && jump.matches(anchor)) return;
    await selectByName(jump.next ? anchor ?? '' : '', jump);
  }, [selectByName]);

  /** EXP-36: the shell reads the clipboard; only a canonical URI comes back. */
  const pasteLocation = useCallback(async () => {
    const target = await systemClient.pastedLocation().catch(() => null);
    const folder = target === null || isDirectoryUri(target) ? target : parentOfFileUri(target);
    setPasteFailed(folder === null);
    if (target === null || folder === null) return;
    setAddressOpen(false);
    if (target === folder) { navigateRef.current(folder); return; }
    const name = fileDisplayName(target);
    if (!sameDirectoryUri(folder, uri)) {
      arrivalRef.current = { uri: folder, name };
      navigateRef.current(folder);
    } else if (!await selectByName(name)) {
      const generation = generationRef.current;
      applyFilter('', 'all');
      if (!await selectByName(name) && generation === generationRef.current) await openUnlisted(folder, name);
    }
  }, [applyFilter, openUnlisted, selectByName, uri]);

  /** EXP-34: a link stays in the pane; Ctrl+click opens a tab as usual. */
  const followPreviewUri = useCallback((
    target: string, options: { fragment?: string | null; newTab: boolean },
  ) => {
    if (isDirectoryUri(target)) { navigateRef.current(target); return; }
    if (options.newTab) { void onOpenDocument(target, { viewId, uri }); return; }
    const from = previewItemRef.current;
    if (options.fragment) setPendingFragment(target, options.fragment);
    if (from) setPreviewTrail((trail) => [...trail, from].slice(-20));
    previewGenerationRef.current = null;
    void openPreview(linkedPreviewItem(target));
  }, [onOpenDocument, openPreview, uri, viewId]);

  const stepPreviewUri = useCallback(async (target: string) => {
    // Previous / next in a preview moves the list along, so both stay in step.
    const sameFolder = sameDirectoryUri(parentOfFileUri(target) ?? '', uri);
    if (sameFolder && !pinnedPreviewRef.current && await selectByName(fileDisplayName(target))) return;
    previewGenerationRef.current = null;
    void openPreview(linkedPreviewItem(target));
  }, [openPreview, selectByName, uri]);

  const previewGoBack = useCallback(() => {
    const previous = previewTrail.at(-1);
    if (!previous) return;
    setPreviewTrail(previewTrail.slice(0, -1));
    previewGenerationRef.current = null;
    void openPreview(previous);
  }, [openPreview, previewTrail]);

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
  useLayoutEffect(() => {
    setViewOptionsOpen(false);
    setSiblingMenu(null);
    if (!isFocusedPane) setAddressOpen(false);
  }, [viewId, uri, isFocusedPane, setSiblingMenu]);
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

  const {
    handleItemPointerDown,
    runContextAction,
    runFolderAction,
    activateCollectionEntry,
    onItemContextMenu,
    compareSelected,
  } = useExplorerContextActions({
    viewId,
    uri,
    cache,
    stateRef,
    searchingRef,
    shownUriRef,
    snapshotIdRef,
    inflightRef,
    rangeRows,
    focusKeyRef,
    anchorIndexRef,
    pinnedPreviewRef,
    collectionVisit,
    previewGenRef,
    previewStatus,
    entryUri,
    resolveItemUri,
    setContextMenu,
    setPropertiesItem,
    setOsClipboardReady,
    setFileOpNotice,
    setFileOpError,
    setFileOpDialog,
    setFocusIndex,
    setCollectionOpen,
    setPinnedPreview,
    setPreviewStatus,
    applySelection,
    collect,
    navigate,
    openItem,
    onOpenDocument,
    onEditDocument,
    openWithDefaultApp,
    runSystemAction,
    runTransfer,
    copyOrCutSelected,
    pasteInto,
    openRenameForItem,
    openBatchRename,
    compressSelectedToZip,
    extractZipEntry,
    triggerTrashDelete,
    openPermanentDeleteConfirm,
    refresh,
    pasteLocation,
    cancelPreviewRequest,
    schedulePreview,
    onCompareSelected,
    t,
  });

  useExplorerShortcuts({
    viewId,
    uri,
    parent,
    viewMode,
    viewportHeight,
    rowHeight,
    contentRef,
    filterInputRef,
    addressOpenRef,
    previewZoomedRef,
    quickLookOpenRef,
    previewHiddenRef,
    previewItemRef,
    previewTimerRef,
    pendingGridItem,
    stateRef,
    columnStateRef,
    gridLayout,
    searchingRef,
    orderPendingRef,
    canWriteRef,
    fileOpDialogRef,
    inlineRenameRef,
    shownUriRef,
    navigateRef,
    typeJump,
    setAddressOpen,
    setPreviewZoomed,
    setZoom,
    setFileOpError,
    setFileOpDialog,
    setColumnFocus,
    focusSurface,
    itemAt,
    moveFocus,
    stepFocus,
    openItem,
    schedulePreview,
    selectAllInView,
    jumpTo,
    clearFilter,
    refresh,
    goBack,
    goForward,
    openAddress,
    pasteLocation,
    selectColumnItem,
    togglePreviewHidden,
    onSpacePreview: handleSpacePreview,
    onCloseQuickLook: () => {
      closeQuickLook();
      focusSurface();
    },
    copyOrCutSelected,
    pasteInto,
    openRenameForItem,
    openBatchRename,
    undoLastFileOp,
    redoLastFileOp,
    openPermanentDeleteConfirm,
    triggerTrashDelete,
    t,
  });

  const continuing = useRef(0);
  const continueScan = useCallback(async () => {
    const source = snapshotIdRef.current;
    if (!source || continuing.current === source) return;
    continuing.current = source;
    const generation = generationRef.current;
    const current = () => generation === generationRef.current && snapshotIdRef.current === source;
    try {
      const nextMeta = await explorerClient.snapshotContinue(source);
      if (!nextMeta) return;
      if (!current()) {
        void explorerClient.snapshotClose(nextMeta.snapshot_id).catch(() => {});
        return;
      }
      snapshotIdRef.current = nextMeta.snapshot_id;
      setMeta(nextMeta);
      // Publish counts with the rows read using the latest filter and sort.
      await restoreFocusByKey(focusKeyRef.current, stateRef.current.sortKey, stateRef.current.sortDesc);
    } catch {
      if (current()) setError(true);
    } finally {
      if (continuing.current === source) continuing.current = 0;
    }
  }, [restoreFocusByKey]);

  const fixedPreview = contentWidth >= FIXED_PREVIEW_MIN_WIDTH && viewMode !== 'columns';
  const onRowClick = (index: number, item: ExplorerItem, e: React.MouseEvent) => {
    typeJump.current.reset();
    setFocusIndex(index);
    focusKeyRef.current = item.name;
    if (e.detail < 2) {
      // Only a change in pane presence can move the grid card between presses.
      // Selection stays immediate; ordinary file-to-file previews keep their short debounce.
      if (e.detail === 1 && viewMode === 'grid' && !previewHidden && !pinnedPreview && !fixedPreview &&
          (item.kind === 'file') !== (previewItem?.kind === 'file')) {
        cancelPreviewRequest();
        pendingGridItem.current = item;
        const settle = () => {
          // A second press can begin before the deadline but release after it.
          // Let the browser finish hit-testing the gesture before moving its target.
          if (scrollRef.current?.querySelector('[role="option"]:active')) {
            previewTimerRef.current = setTimeout(settle, CLICK_PREVIEW_DELAY_MS);
          } else {
            schedulePreview(item, 0);
          }
        };
        previewTimerRef.current = setTimeout(settle, gridClickInterval());
      } else {
        schedulePreview(item);
      }
    }
    const current = stateRef.current.selection;
    if (e.shiftKey && current.anchorKey !== null) {
      const from = Math.min(anchorIndexRef.current, index);
      const to = Math.max(anchorIndexRef.current, index);
      if (to - from + 1 > SELECTION_MAX_ITEMS) {
        setBudgetNotice(true);
        return;
      }
      void fetchKeys(from, to).then(range => {
        if (range && focusKeyRef.current === item.name) {
          applySelection(selectRange(current, range.keys, item.name), range.sizes);
        }
      });
    } else if (e.ctrlKey || e.metaKey) {
      anchorIndexRef.current = index;
      applySelection(toggleKey(current, item.name), item);
    } else {
      anchorIndexRef.current = index;
      applySelection(selectSingle(current, item.name), item);
    }
  };

  const crumbs = useMemo(() => uri === VOLUMES_URI
    ? [{ uri, label: t('explorer.location_this_pc') }]
    : breadcrumbSegments(uri).filter(crumb => !workRoot || sameDirectoryUri(workRoot, crumb.uri) ||
      isAncestorDirectoryUri(workRoot, crumb.uri)), [uri, workRoot, t]);
  const chain = useMemo(() => columnChain(branchUri), [branchUri]);
  const showPreview = quickLookOpen || (!previewHidden && !skeleton && !error &&
    (fixedPreview || previewItem?.kind === 'file'));
  const shownColumns = visibleColumns(
    chain,
    Math.max(COLUMN_WIDTH_PX, contentWidth - (showPreview ? contentWidth * (previewWidthPct / 100) : 0)),
  );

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
        setPreviewWidthPct(clampPreviewWidth(startPreview - (dx / stageWidth) * 100));
      }
    };
    const onUp = () => {
      setDraggingResizer(null);
      if (kind === 'preview') saveLayoutPrefs();
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };

  const renderTreeNode = (
    nodeUri: string,
    label: string,
    depth: number,
    options?: TreeNodeOptions,
  ): React.ReactNode => (
    <ExplorerTreeNode
      key={nodeUri}
      nodeUri={nodeUri}
      label={label}
      depth={depth}
      options={options}
      currentUri={uri}
      treeExpanded={treeExpanded}
      treeChildren={treeChildren}
      pinnedUris={quickAccess.pinned}
      onNavigate={navigate}
      onToggleNode={toggleTreeNode}
      onRefreshNode={refreshTreeNode}
    />
  );

  /** Restricted address completion (EXP-04 re-review): native temporary
   *  input still costs a new native control + IME/focus plumbing, so the
   *  address field accepts only relative directory names under the
   *  current canonical URI (`..` = logical parent). Absolute/drive/UNC/
   *  backslash input is rejected; no bare OS path ever enters state,
   *  IPC or logs — suggestions come from the bounded child listing. */
  const submitAddress = useCallback(() => {
    const text = addressInputRef.current?.value.trim() ?? '';
    if (uri === VOLUMES_URI) {
      const volume = [...cache.items()].find(item => item.name === text);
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
    if (target !== uri && (!lockedRootUri || target.startsWith(lockedRootUri))) {
      submittedAddress.current = { target, relative: text };
    }
    navigate(target);
  }, [cache, lockedRootUri, navigate, uri]);

  useEffect(() => {
    if (!addressOpen || !addressPrefix || error) return;
    const text = addressPrefix;
    if (uri === VOLUMES_URI) {
      const suggestions = [...cache.items()].flatMap(item =>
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
    // `a/b` completes inside `a`, not inside the current folder.
    let base: string | null = uri;
    for (const segment of text.split('/').slice(0, -1)) {
      if (!base || segment === '' || segment === '.') continue;
      base = segment === '..' ? parentDirectoryUri(base) : logicalChildUri(base, segment);
    }
    if (!base) { setAddressSuggestions([]); return; }
    const parent = base;
    let current = true;
    let pending: number | undefined;
    const timer = setTimeout(() => {
      pending = nextEngineRequestId();
      void fetchChildDirs(parent, pending).then(({ items: dirs }) => {
        if (current) setAddressSuggestions(
          dirs.filter(d => d.name.toLowerCase().startsWith(last.toLowerCase())).slice(0, 8),
        );
      }).catch(() => {}).finally(() => { pending = undefined; });
    }, 100);
    return () => {
      current = false;
      clearTimeout(timer);
      if (pending !== undefined) void explorerClient.cancel(pending).catch(() => {});
    };
  }, [addressOpen, addressPrefix, uri, cache, error, fetchChildDirs]);

  // Typing in the list filter updates the query and then commits the new rows.
  // Neither step needs to rebuild the navigation panel or the path toolbar.
  const focusPanel = useMemo(() => sidebarMode === 'focus' && sidebarOpen && (
    <FocusFolders key={JSON.stringify([uri, workRoot])} uri={uri} locale={locale} root={workRoot} parent={parent}
      locations={locations} quickAccess={quickAccess} onNavigate={navigate}
      showHidden={showHidden} cache={cache} fetchFolders={fetchChildDirs}
      meta={!loading && !error && meta?.uri === uri ? meta : null} />
  ), [sidebarMode, sidebarOpen, uri, workRoot, locale, parent, locations, quickAccess, navigate,
    showHidden, cache, fetchChildDirs, loading, error, meta]);

  const listHeader = useMemo(() => viewMode === 'list' && (
    <ExplorerListHeader
      detailed={density === 'detailed'}
      sortKey={sortKey}
      sortDesc={sortDesc}
      widths={columnWidths}
      onSort={changeSort}
      onResize={(column, width) => {
        columnWidthsRef.current = { ...columnWidthsRef.current, [column]: width };
        setColumnWidths(columnWidthsRef.current);
      }}
      onResizeEnd={saveLayoutPrefs}
    />
  ), [viewMode, density, sortKey, sortDesc, columnWidths, changeSort, saveLayoutPrefs]);
  const canCompare = Boolean(!searching && !orderPending && onCompareSelected && selection.keys.size === 2);
  const toolbar = useMemo(() => (
        <ExplorerToolbar
          uri={uri}
          parent={parent}
          crumbs={crumbs}
          workRoot={workRoot}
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
            setAdvancedOpen(false);
            setViewOptionsOpen(false);
            const request = { crumbUri, items: [], status: 'loading' as const };
            setSiblingMenu(request);
            void fetchChildDirs(crumbParent).then(
              listing => setSiblingMenu(current => current === request ? { crumbUri, ...listing, status: 'ready' } : current),
              () => setSiblingMenu(current => current === request ? { crumbUri, items: [], status: 'error' } : current),
            );
          }}
          sortState={sortState}
          onRefresh={() => void refresh()}
          density={density}
          onSetDensity={(next) => {
            setDensity(next);
            saveDisplayPrefs({ density: next });
          }}
          showHidden={showHidden}
          onToggleShowHidden={() => applyFilter(stateRef.current.filterQuery, stateRef.current.filterKind, !showHidden)}
          prefScope={prefScope}
          onSetPrefScope={(scope) => {
            setPrefScope(scope);
            // Choosing a scope applies everything on screen to it.
            const { sortKey, sortDesc, showHidden } = stateRef.current;
            saveDisplayPrefs({ viewMode, density, sortKey, sortDesc, showHidden }, scope);
          }}
          viewOptionsOpen={viewOptionsOpen}
          onToggleViewOptions={() => {
            setAdvancedOpen(false);
            setSiblingMenu(null);
            setViewOptionsOpen((prev) => !prev);
          }}
          viewMode={viewMode}
          onSelectList={() => {
            changeViewMode('list');
            requestAnimationFrame(() => scrollToIndex(stateRef.current.focusIndex));
          }}
          onSelectColumns={!columnsView ? undefined : () => {
            setBranchUri(uri);
            setColumnFocus(Math.max(0, columnChain(uri).length - 1));
            changeViewMode('columns');
          }}
          onSelectGrid={() => changeViewMode('grid')}
          sidebarOpen={sidebarOpen}
          onToggleSidebar={() => {
            sidebarUserToggledRef.current = true;
            setSidebarOpen((prev) => !prev);
          }}
          previewHidden={previewHidden}
          onTogglePreview={togglePreviewHidden}
          canCompareSelected={canCompare}
          onCompareSelected={() => void compareSelected()}
          meta={meta}
          addressOpen={addressOpen}
          addressInputRef={addressInputRef}
          addressInvalid={addressInvalid}
          addressSuggestions={addressSuggestions}
          onOpenAddress={openAddress}
          onAddressChange={(value) => {
            setAddressInvalid(false);
            setAddressSuggestions([]);
            // System paths are handled by the native paste command only.
            setAddressPrefix(/[\\:]/.test(value) || value.trimStart().startsWith('/') ? '' : value);
          }}
          onAddressSubmit={submitAddress}
          onAddressClose={() => { setAddressOpen(false); focusSurface(); }}
          onPastePath={() => void pasteLocation()}
          canWrite={canWrite}
          onNewFolder={() => { setFileOpError(null); setFileOpDialog({ kind: 'create_dir' }); }}
          onNewFile={() => { setFileOpError(null); setFileOpDialog({ kind: 'create_file' }); }}
        />
  ), [uri, parent, crumbs, workRoot, navHistory, goBack, goForward, navigate, quickAccess.pinned,
    siblingMenu, setSiblingMenu, fetchChildDirs, sortState, refresh, density, saveDisplayPrefs,
    showHidden, applyFilter, prefScope, viewOptionsOpen, viewMode, changeViewMode, scrollToIndex,
    columnsView, sidebarOpen, previewHidden, togglePreviewHidden, canCompare, compareSelected,
    meta, addressOpen, addressInvalid, addressSuggestions, openAddress, submitAddress,
    focusSurface, pasteLocation, canWrite]);

  return (
    <div
      data-testid="explorer-view"
      data-file-drop-ready={dragReady || undefined}
      onPointerDownCapture={() => typeJump.current.reset()}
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
            mode={sidebarMode}
            onMode={setSidebarMode}
            workRoot={workRoot}
            onWorkRoot={next => { setSiblingMenu(null); setWorkRoot(next); }}
            canSetRoot={!loading && !error && uri !== VOLUMES_URI && committed === uri}
            focusPanel={focusPanel}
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
        {toolbar}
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
          onCloseAdvanced={closeAdvanced}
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
          meta={searching ? null : meta}
          viewTotal={viewTotal}
          onCompositionStart={() => {
            composingRef.current = true;
            setComposing(true);
          }}
          onCompositionEnd={(value) => {
            composingRef.current = false;
            setComposing(false);
            applyFilter(value, filterKind);
          }}
          onFilterQueryChange={(value) => {
            if (composingRef.current) setFilterQuery(value);
            else applyFilter(value, filterKind);
          }}
          onFilterKeyDown={(e) => {
            if (composingRef.current || e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229 || e.altKey) return;
            if (orderPending && !searching) return;
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
              e.preventDefault();
              if (searching) searchHandle.current?.step(e.key === 'ArrowDown' ? 1 : -1);
              else void stepFocus(e.key === 'ArrowDown' ? 1 : -1, e.shiftKey);
            } else if (e.key === 'Enter' && searching) {
              searchHandle.current?.open();
            } else if (e.key === 'Enter') {
              const item = itemAt(stateRef.current.focusIndex);
              if (item) void openItem(item);
            }
          }}
          onApplyFilter={applyFilter}
          onClearFilter={clearFilter}
          onToggleRecursive={() => setRecursive(value => !value)}
          onSetCondSizeOp={setCondSizeOp}
          onSetCondSizeValue={setCondSizeValue}
          onSetCondSizeUnit={setCondSizeUnit}
          onSetCondDateOp={setCondDateOp}
          onSetCondDateValue={setCondDateValue}
          onSetFilterQuery={setFilterQuery}
        />
        </div>

        <ExplorerBanners
          locale={locale}
          searching={searching}
          meta={meta}
          activeTransfer={activeTransfer}
          fileOpNotice={fileOpNotice}
          onDismissFileOpNotice={() => setFileOpNotice(null)}
          navFailed={navFailed}
          onDismissNavFailed={() => setNavFailed(false)}
          systemActionFailed={systemActionFailed}
          onDismissSystemActionFailed={() => setSystemActionFailed(false)}
          pasteFailed={pasteFailed}
          onDismissPasteFailed={() => setPasteFailed(false)}
          onContinueScan={() => void continueScan()}
          slowCheck={slowCheck}
          collectionFull={collectionFull}
          onDismissCollectionFull={() => setCollectionFull(false)}
          budgetNotice={budgetNotice}
        />

        <div ref={contentRef} data-explorer-zoom={zoom} style={{ fontSize: `${zoom}rem` }} className="flex min-h-0 min-w-0 flex-1 overflow-hidden">
          <div
            style={columnWidthStyle(columnWidths)}
            aria-busy={loading || (orderPending && !searching) || undefined}
            onContextMenu={(e) => {
              // The empty area below or beside the rows stands for the folder itself.
              if (e.defaultPrevented || loading || error || orderPending) return;
              e.preventDefault();
              // No button: the menu key. It reports the list, which has the focus, but
              // means the current row.
              const surface = e.button === -1
                ? searchSurfaceRef.current ?? scrollRef.current : null;
              const current = document.getElementById(surface?.getAttribute('aria-activedescendant') ?? '');
              if (current) {
                const { left, bottom } = current.getBoundingClientRect();
                current.dispatchEvent(new MouseEvent('contextmenu', {
                  bubbles: true, cancelable: true, button: 2, clientX: left + 24, clientY: bottom,
                }));
                return;
              }
              setContextMenu({ x: e.clientX, y: e.clientY, item: null });
              void systemClient.readOsFileClipboard().then((res) => {
                setOsClipboardReady(Boolean(res && res.uris.length > 0));
              }).catch(() => setOsClipboardReady(false));
            }}
            className={`ov-explorer-results flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden ${
              loading && !slowLoad ? 'pointer-events-none' : ''
            } ${orderPending && !searching ? 'cursor-progress opacity-60' : ''}`}
          >
            {searching ? (
              <ExplorerSearchResults
                // Not tied to the snapshot: a live update must not start the search over.
                key={searchKey}
                handle={searchHandle}
                rowHeight={rowHeight}
                surfaceRef={searchSurfaceRef}
                statusTarget={searchStatusTarget}
                locale={locale}
                uri={uri}
                query={filterQuery}
                kind={filterKind}
                showHidden={showHidden}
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
                onHitContextMenu={(item, x, y) => setContextMenu({ x, y, item })}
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
            ) : loading && (slowLoad || !meta) ? (
              <div aria-busy="true" className="flex flex-1 items-center justify-center p-8 text-xs text-[var(--ov-muted)]">
                {slowLoad && t('explorer.loading')}
              </div>
            ) : error ? (
              <div className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center text-xs text-[var(--ov-muted)]">
                <IconInfo size={28} className="opacity-45" />
                <span>{t('explorer.error')}</span>
                <button type="button" onClick={() => void load()} className="ov-btn-ghost ov-btn-ghost-active px-3">
                  {t('explorer.retry')}
                </button>
                {uri.startsWith('file:') && (
                  <button type="button" data-testid="explorer-error-reveal"
                    onClick={() => runFolderAction('reveal')} className="ov-btn-ghost max-w-full whitespace-normal px-3 wrap-anywhere">
                    {t('explorer.reveal_in_system')}
                  </button>
                )}
              </div>
            ) : viewTotal === 0 ? (
              <div ref={scrollRef} role="listbox" aria-label={t('explorer.directory')} tabIndex={0}
                data-file-surface={dragReady ? uri : undefined}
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
                {listHeader}
                <ExplorerViewport
                  mode={viewMode === 'grid' ? 'grid' : 'list'}
                  surfaceRef={scrollRef}
                  viewId={viewId}
                  locale={locale}
                  meta={meta}
                  viewTotal={viewTotal}
                  focusIndex={focusIndex}
                  selectedKeys={selection.keys}
                  detailed={density === 'detailed'}
                  rowHeight={viewMode === 'grid' ? gridRowHeight : rowHeight}
                  columns={viewMode === 'grid' ? gridCols : 1}
                  viewportHeight={viewportHeight}
                  inlineRename={viewMode === 'list' ? inlineRename : null}
                  onInlineRenameChange={(val) =>
                    setInlineRename((prev) => (prev ? { ...prev, value: val, error: null } : null))
                  }
                  onInlineRenameCommit={() => void commitInlineRename()}
                  onInlineRenameCancel={() => {
                    setInlineRename(null);
                    focusSurface();
                  }}
                  cache={cache}
                  ensureRange={orderPending ? ignoreRows : ensureRange}
                  onListFocus={() => { focusZoneRef.current = 'list'; }}
                  onRowClick={orderPending ? ignoreRows : onRowClick}
                  onItemContextMenu={orderPending ? ignoreRows : onItemContextMenu}
                  onOpenItem={orderPending ? ignoreRows : openItem}
                  onOpenBackground={orderPending ? ignoreRows : openItemBackground}
                  canWrite={dragReady}
                  cutUris={cutUris}
                  onItemPointerDown={handleItemPointerDown}
                />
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
                    if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
                    const wider = (e.key === 'ArrowLeft') !== (document.documentElement.dir === 'rtl');
                    previewWidthRef.current = clampPreviewWidth(previewWidthRef.current + (wider ? 3 : -3));
                    setPreviewWidthPct(previewWidthRef.current);
                    saveLayoutPrefs();
                  }}
                  className="ov-explorer-resizer -ms-[2px] -me-[3px] z-10"
                />
              )}
              <ExplorerPreviewPane
                locale={locale}
                widthPct={previewWidthPct}
                previewItem={previewItem}
                previewDoc={previewDoc}
                previewStatus={previewStatus}
                previewMs={previewMs}
                previewZoomed={previewZoomed}
                pinnedPreviewName={pinnedPreview?.name ?? null}
                pinnedNotice={pinnedNotice}
                canGoBack={previewTrail.length > 0}
                onGoBack={previewGoBack}
                onFollowUri={followPreviewUri}
                onStepUri={(target) => void stepPreviewUri(target)}
                onReload={() => { if (previewItem) void openPreview(previewItem, true); }}
                onRevealUri={(target) => void runSystemAction(target, systemClient.revealInFileManager)}
                onOpenWithDefaultApp={(target) => void runSystemAction(target, openWithDefaultApp)}
                onTogglePin={() => {
                  if (!previewItem) return;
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
                  if (previewZoomed) focusSurface();
                }}
                onOpenItem={(item) => void openItem(item)}
                onDismissPinnedNotice={() => setPinnedNotice(false)}
                onLoadAnyway={(item) => void openPreview(item, true)}
                onClosePreviewDoc={() => closePreviewDoc()}
                onHidePreview={() => {
                  if (previewHidden && quickLookOpen) {
                    closeQuickLook();
                    focusSurface();
                  } else {
                    togglePreviewHidden();
                  }
                }}
              />
            </>
          )}
        </div>

        <ExplorerStatusBar
          locale={locale}
          uri={uri}
          searching={searching}
          setSearchStatusTarget={setSearchStatusTarget}
          meta={meta}
          viewTotal={viewTotal}
          selectionSummary={selectionSummary}
          autoRefresh={autoRefresh}
          updatedAt={updatedAt}
          onToggleAutoRefresh={() => {
            autoRefreshRef.current = !autoRefresh;
            setAutoRefresh(!autoRefresh);
            saveLayoutPrefs();
            if (!autoRefresh) void refresh();
          }}
          onOpenInSplit={onOpenInSplit}
          collectionCount={collection.length}
          collectionOpen={collectionOpen}
          collectionTriggerRef={collectionPanel.triggerRef}
          collectionPanelId={collectionPanel.panelId}
          onToggleCollection={() => setCollectionOpen((open) => !open)}
        />
      </section>
      <ExplorerOverlays
        locale={locale}
        collectionOpen={collectionOpen}
        collectionPanel={collectionPanel}
        collection={collection}
        onCloseCollection={() => {
          setCollectionOpen(false);
          collectionPanel.triggerRef.current?.focus();
        }}
        onPreviewCollectionEntry={entry => void activateCollectionEntry(entry, 'preview')}
        onVerifyCollectionEntry={(entry) => void verifyCollectionEntry(entry)}
        onOpenCollectionEntry={entry => void activateCollectionEntry(entry, 'open')}
        onSendCollectionToCanvas={async (entries) => {
          const targets: { uri: string; isDir: boolean }[] = [];
          for (const entry of entries) {
            if (entry.status === 'missing') continue;
            const item = await verifyCollectionEntry(entry);
            targets.push(
              item?.uri
                ? { uri: item.uri, isDir: item.kind !== 'file' }
                : { uri: '', isDir: true },
            );
          }
          const added = await import('../canvas/addFiles').then(({ addFilesToCanvas }) =>
            addFilesToCanvas(targets, {
              defaultNotebookTitle: t('notes.default_notebook'),
              defaultSectionTitle: t('notes.default_section'),
              defaultPageTitle: t('notes.default_page'),
            }),
          );
          return added ? targets.filter((it) => it.uri && !it.isDir).length : 0;
        }}
        onCompareCollection={
          onCompareSelected
            ? ([a, b]) => {
                void (async () => {
                  const ia = await verifyCollectionEntry(a);
                  const ib = await verifyCollectionEntry(b);
                  if (!ia || !ib || ia.kind !== 'file' || ib.kind !== 'file') return;
                  const mode = compareModeFor([a.name, b.name]);
                  if (!mode) return;
                  onCompareSelected(mode, [
                    { uri: a.uri, name: a.name },
                    { uri: b.uri, name: b.name },
                  ]);
                })();
              }
            : undefined
        }
        contextMenu={contextMenu}
        onCloseContextMenu={() => setContextMenu(null)}
        onRunFolderAction={runFolderAction}
        selectedCount={searching ? 1 : selection.keys.size}
        surfaceRef={searching ? searchSurfaceRef : scrollRef}
        onRunContextAction={(actionId, item) => void runContextAction(actionId, item)}
        propertiesItem={propertiesItem}
        onCloseProperties={() => setPropertiesItem(null)}
        writable={canWrite}
        hasClipboard={Boolean((fileClipboard && fileClipboard.uris.length > 0) || osClipboardReady)}
      />
      {batchRenameItems && (
        <BatchRenameModal
          items={batchRenameItems}
          existingSiblingNames={new Set(cache.allLoadedNames())}
          busy={fileOpBusy}
          onCancel={() => {
            if (!fileOpBusy) setBatchRenameItems(null);
          }}
          onApply={(entries) => void applyBatchRename(entries)}
        />
      )}
      <ExplorerFileOpDialogs
        dialog={fileOpDialog}
        busy={fileOpBusy}
        errorText={fileOpError}
        onClearError={() => setFileOpError(null)}
        onCancel={() => {
          if (fileOpBusy) return;
          if (fileOpDialog?.kind === 'transfer_conflict' && pendingConflictRef.current) {
            const pending = pendingConflictRef.current;
            pendingConflictRef.current = null;
            setFileOpDialog(null);
            if (pending.completed.length > 0 || pending.failed.length > 0) {
              void finalizeTransferSummary(pending);
            }
            return;
          }
          setFileOpDialog(null);
          setFileOpError(null);
          focusSurface();
        }}
        onSubmitCreateDir={(name) => void submitCreateDir(name)}
        onSubmitCreateFile={(name, initialText, openEdit) => void submitCreateFile(name, initialText, openEdit)}
        onSubmitRename={(targetUri, newName) =>
          void submitRename(
            targetUri,
            newName,
            fileOpDialog?.kind === 'rename' ? fileOpDialog.name : undefined,
          )
        }
        onConfirmPermanentDelete={(uris, names) =>
          void executeDelete(
            uris,
            names,
            true,
            fileOpDialog?.kind === 'delete_confirm' ? fileOpDialog.hasLinks : false,
          )
        }
        onResolveTransferConflict={(policy, applyToAll) =>
          void resolveTransferConflict(policy, applyToAll)
        }
      />
    </div>
  );
}
