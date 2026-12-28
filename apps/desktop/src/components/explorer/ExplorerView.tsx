import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type DragEvent as ReactDragEvent } from 'react';
import { flushSync } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { ViewerStatusItems } from '../ShellSlots';
import type {
  ExplorerItem,
  ExplorerLocations,
  ExplorerFilterKind,
  ExplorerSnapshotMeta,
  ExplorerSortKey,
  FsTransferConflict,
  FsTransferFailure,
  FsTransferItemResult,
} from '../../generated/core';
import { docClient } from '../../services/docClient';
import {
  subscribeFileOpProgress,
  subscribeResourceMutated,
} from '../../services/resourceMutationBus';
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
  COLLECTION_MAX,
  collectionHasAll,
  getCollection,
  verifyCollectionEntry,
  subscribeCollection,
  type CollectionEntry,
} from './collection';
import {
  summarizeSelection,
  type ExplorerContextActionId,
  type ExplorerFolderActionId,
} from './contextActions';
import { formatFileOpErrorKey } from './fileOps';
import {
  canDropExplorerItems,
  dragUrisFor,
  cutUriKeySet,
  EXPLORER_DRAG_MIME,
  getActiveExplorerDrag,
  getFileClipboard,
  isWritableDirUri,
  setActiveExplorerDrag,
  setFileClipboard,
  settleCutPaste,
  subscribeFileClipboard,
  type CutPaste,
  type ExplorerDragPayload,
  type FileClipboardEntry,
} from './fileClipboard';
import { ExplorerFileOpDialogs, type ExplorerFileOpDialogState } from './ExplorerFileOpDialogs';
import { BatchRenameModal } from './BatchRenameModal';
import {
  runBatchRename,
  type BatchRenameItemInput,
  type BatchRenamePlanEntry,
} from './batchRename';
import { formatClock, formatSize } from './formatters';
import { ExplorerColumnsView } from './ExplorerColumnsView';
import { ExplorerFilterBar } from './ExplorerFilterBar';
import { GRID_CARD_WIDTH } from './ExplorerGridView';
import { ExplorerViewport, type InlineRenameState } from './ExplorerViewport';
import { getExplorerUndoStack } from './fileUndoStack';
import { validateClientEntryName } from './fileOps';
import { ExplorerWindowCache, EXPLORER_WINDOW_CHUNK } from './windowCache';
import { columnWidthStyle, ExplorerListHeader } from './ExplorerListHeader';
import { ExplorerOverlays } from './ExplorerOverlays';
import { ExplorerSearchResults, type ExplorerSearchHandle } from './ExplorerSearchResults';
import { ExplorerPreviewPane } from './ExplorerPreviewPane';
import { FocusFolders } from './FocusFolders';
import { ExplorerSidebar, type TreeNodeOptions } from './ExplorerSidebar';
import { ExplorerToolbar } from './ExplorerToolbar';
import { registerViewCommandProvider } from '../../utils/commandRegistry';
import { setPendingFragment } from '../../utils/pendingFragments';
import {
  DISMISS_PRIORITY,
  getActiveKeyMode,
  registerDismissible,
  registerModeKeyHandler,
  setActiveKeyMode,
} from '../../utils/shortcut';
import {
  IconChevronRight,
  IconCollection,
  IconFolderFilled,
  IconFolderOpen,
  IconInfo,
  IconSearch,
  IconSplitPane,
  IconStar,
} from '../Icons';
import {
  breadcrumbSegments,
  childOnPath,
  fileDisplayName,
  isAncestorDirectoryUri,
  isDirectoryUri,
  logicalChildUri,
  normalizeResourceUriKey,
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
  const [contextMenu, setContextMenu] = useState<{
    x: number;
    y: number;
    /** null is the folder itself. */
    item: ExplorerItem | null;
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
  const fileUndoRef = useRef(getExplorerUndoStack(viewId));
  fileUndoRef.current = getExplorerUndoStack(viewId);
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
  const [fileOpDialog, setFileOpDialog] = useState<ExplorerFileOpDialogState | null>(null);
  const fileOpDialogRef = useRef<ExplorerFileOpDialogState | null>(null);
  fileOpDialogRef.current = fileOpDialog;
  const [fileOpBusy, setFileOpBusy] = useState(false);
  const [fileOpError, setFileOpError] = useState<string | null>(null);
  const [fileOpNotice, setNotice] = useState<{ text: string; failed: boolean } | null>(null);
  const setFileOpNotice = useCallback((text: string | null, failed = false) => {
    setNotice(text === null ? null : { text, failed });
  }, []);
  const [batchRenameItems, setBatchRenameItems] = useState<BatchRenameItemInput[] | null>(null);
  const [osClipboardReady, setOsClipboardReady] = useState(false);
  const [dropTargetUri, setDropTargetUri] = useState<string | null>(null);
  const [activeTransfer, setActiveTransfer] = useState<{
    requestId: number;
    mode: 'move' | 'copy';
    itemsDone: number;
    totalItems: number;
    bytesCopied: number;
  } | null>(null);
  const fileClipboard = useSyncExternalStore(subscribeFileClipboard, getFileClipboard);
  const cutUris = useMemo(() => cutUriKeySet(fileClipboard), [fileClipboard]);
  const pendingConflictRef = useRef<{
    mode: 'move' | 'copy';
    destDirUri: string;
    conflicts: FsTransferConflict[];
    conflictIndex: number;
    nonConflictUris: string[];
    nonConflictDone: boolean;
    cut: CutPaste | null;
    completed: FsTransferItemResult[];
    skipped: string[];
    failed: FsTransferFailure[];
    cancelled: boolean;
  } | null>(null);
  const [filterQuery, setFilterQuery] = useState('');
  const [filterKind, setFilterKind] = useState<ExplorerFilterKind>('all');
  const [showHidden, setShowHidden] = useState(true);
  const [skeleton, setSkeleton] = useState(false);
  const [previewZoomed, setPreviewZoomed] = useState(false);
  const [previewHidden, setPreviewHidden] = useState(initialScene?.previewHidden ?? false);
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
    useExplorerPreview(viewId, snapshotIdRef, authRef, previewHiddenRef);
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

  useEffect(() => {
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

  const formatFsErr = useCallback((err: unknown): string => {
    const mapped = formatFileOpErrorKey(err);
    return t(mapped.key, mapped.params);
  }, [t]);

  const resolveOpTargets = useCallback(
    async (
      primary?: ExplorerItem,
      // Compressing reads through a link. Everything else acts on the entry.
      follow: 'entry' | 'target' = 'entry',
    ): Promise<{ uris: string[]; names: string[]; isDirs: boolean[]; hasLinks: boolean } | null> => {
      const snapshotId = snapshotIdRef.current;
      const selected = stateRef.current.selection.keys;
      const generation = generationRef.current;
      const range = rangeRows.current?.snapshotId === snapshotId ? rangeRows.current.items : null;
      const current = () => canWriteRef.current && !searchingRef.current && shownUriRef.current === uri &&
        generationRef.current === generation && snapshotIdRef.current === snapshotId &&
        stateRef.current.selection.keys === selected;
      const abort = () => {
        setFileOpNotice(t('explorer.fs_err_generic'), true);
        return null;
      };
      if (!current()) return abort();
      const targetNames = primary
        ? (!searchingRef.current && selected.has(primary.name) ? [...selected] : [primary.name])
        : [...selected];
      if (targetNames.length === 0) {
        const focused = itemAt(stateRef.current.focusIndex);
        if (!focused) return null;
        targetNames.push(focused.name);
      }
      const uris: string[] = [];
      const names: string[] = [];
      const isDirs: boolean[] = [];
      let hasLinks = false;
      for (const name of targetNames) {
        const inRange = range?.get(name);
        const known = inRange ?? (primary?.name === name ? primary : cache.findByName(name));
        const item = known ?? (snapshotId
          ? (await explorerClient.snapshotResolve(snapshotId, name).catch(() => null))?.item
          : null);
        if (!current() || !item || item.name !== name) return abort();
        if (item.is_link || item.attrs?.reparse) hasLinks = true;
        const resolved = follow === 'entry' && (item.is_link || inRange)
          ? entryUri(item) ?? logicalChildUri(uri, name, item.kind === 'directory')
          : item.uri ?? (known ? await resolveItemUri(item, snapshotId) : null);
        if (!resolved || !current()) return abort();
        uris.push(resolved);
        names.push(name);
        isDirs.push(item.kind === 'directory');
      }
      return { uris, names, isDirs, hasLinks };
    },
    [cache, entryUri, itemAt, resolveItemUri, setFileOpNotice, t, uri],
  );

  const executeDelete = useCallback(
    async (uris: string[], names: string[], permanent: boolean, hasLinks: boolean) => {
      setFileOpBusy(true);
      setFileOpError(null);
      try {
        const res = await explorerClient.deleteEntries(uris, permanent, nextEngineRequestId());
        if (res.status === 'trash_unsupported') {
          setFileOpDialog({
            kind: 'delete_confirm',
            reason: 'trash_unsupported',
            uris,
            names,
            hasLinks,
          });
          return;
        }
        setFileOpDialog(null);
        const deletedSet = new Set(res.deleted);
        const remainingKeys = new Set(stateRef.current.selection.keys);
        for (let i = 0; i < uris.length; i += 1) {
          if (deletedSet.has(uris[i])) remainingKeys.delete(names[i]);
        }
        if (res.failed.length > 0) {
          const firstErr = formatFsErr(res.failed[0].error);
          setFileOpNotice(
            t('explorer.delete_partial_notice', {
              deleted: res.deleted.length,
              failed: res.failed.length,
              reason: firstErr,
            }),
            true,
          );
        } else if (res.deleted.length > 0) {
          setFileOpNotice(null);
        }
        if (res.deleted.length > 0) {
          if (remainingKeys.size > 0 && res.failed.length > 0) {
            setSelection({
              ...stateRef.current.selection,
              keys: remainingKeys,
            });
          } else {
            setSelection(emptySelection);
          }
          setFileOpBusy(false);
          await runSerializedRefresh();
          returnFocus();
        }
      } catch (err) {
        const message = formatFsErr(err);
        if (fileOpDialogRef.current === null) {
          setFileOpNotice(message, true);
        } else {
          setFileOpError(message);
        }
      } finally {
        setFileOpBusy(false);
      }
    },
    [returnFocus, formatFsErr, runSerializedRefresh, t],
  );

  const openPermanentDeleteConfirm = useCallback(
    async (primary?: ExplorerItem) => {
      const targets = await resolveOpTargets(primary);
      if (!targets) return;
      setFileOpError(null);
      setFileOpDialog({
        kind: 'delete_confirm',
        reason: 'permanent',
        uris: targets.uris,
        names: targets.names,
        hasLinks: targets.hasLinks,
      });
    },
    [resolveOpTargets],
  );

  const triggerTrashDelete = useCallback(
    async (primary?: ExplorerItem) => {
      const targets = await resolveOpTargets(primary);
      if (!targets) return;
      await executeDelete(targets.uris, targets.names, false, targets.hasLinks);
    },
    [executeDelete, resolveOpTargets],
  );

  const submitCreateDir = useCallback(
    async (name: string) => {
      setFileOpBusy(true);
      setFileOpError(null);
      try {
        const res = await explorerClient.createDir(uri, name);
        setFileOpBusy(false);
        setFileOpDialog(null);
        focusKeyRef.current = res.name;
        applySelection(selectSingle(emptySelection, res.name), new Map());
        await runSerializedRefresh();
        returnFocus();
      } catch (err) {
        setFileOpBusy(false);
        setFileOpError(formatFsErr(err));
      }
    },
    [applySelection, returnFocus, formatFsErr, runSerializedRefresh, uri],
  );

  const submitCreateFile = useCallback(
    async (name: string, initialText: string, openEdit?: boolean) => {
      setFileOpBusy(true);
      setFileOpError(null);
      try {
        const res = await explorerClient.createFile(uri, name, initialText);
        setFileOpBusy(false);
        setFileOpDialog(null);
        focusKeyRef.current = res.name;
        applySelection(selectSingle(emptySelection, res.name), new Map());
        await runSerializedRefresh();
        if (openEdit && res.uri && onEditDocument) {
          await onEditDocument(res.uri, { viewId, uri });
          return;
        }
        returnFocus();
      } catch (err) {
        setFileOpBusy(false);
        setFileOpError(formatFsErr(err));
      }
    },
    [applySelection, returnFocus, formatFsErr, onEditDocument, runSerializedRefresh, uri, viewId],
  );

  const submitRename = useCallback(
    async (targetUri: string, newName: string, previousName?: string) => {
      setFileOpBusy(true);
      setFileOpError(null);
      try {
        const res = await explorerClient.rename(targetUri, newName);
        if (previousName && previousName !== res.name && res.uri) {
          fileUndoRef.current.push({
            kind: 'rename',
            currentUri: res.uri,
            previousName,
            label: `${previousName} → ${res.name}`,
          });
        }
        setFileOpBusy(false);
        setFileOpDialog(null);
        setInlineRename(null);
        focusKeyRef.current = res.name;
        applySelection(selectSingle(emptySelection, res.name), new Map());
        await runSerializedRefresh();
        returnFocus();
      } catch (err) {
        setFileOpBusy(false);
        setFileOpError(formatFsErr(err));
      }
    },
    [applySelection, returnFocus, formatFsErr, runSerializedRefresh],
  );

  const commitInlineRename = useCallback(async () => {
    const cur = inlineRenameRef.current;
    if (!cur || inlineCommittingRef.current) return;
    const trimmed = cur.value;
    if (trimmed === cur.originalName) {
      setInlineRename(null);
      focusSurface();
      return;
    }
    const validation = validateClientEntryName(trimmed);
    if (validation === 'empty') {
      setInlineRename((prev) => (prev ? { ...prev, error: t('explorer.fs_err_empty_name') } : null));
      return;
    }
    if (validation === 'invalid') {
      setInlineRename((prev) =>
        prev ? { ...prev, error: t('explorer.fs_err_invalid_name', { name: trimmed }) } : null,
      );
      return;
    }
    inlineCommittingRef.current = true;
    try {
      const res = await explorerClient.rename(cur.uri, trimmed);
      if (res.uri) {
        fileUndoRef.current.push({
          kind: 'rename',
          currentUri: res.uri,
          previousName: cur.originalName,
          label: `${cur.originalName} → ${res.name}`,
        });
      }
      setInlineRename(null);
      focusKeyRef.current = res.name;
      applySelection(selectSingle(emptySelection, res.name), new Map());
      focusSurface();
      await runSerializedRefresh();
      returnFocus();
      window.requestAnimationFrame(() => returnFocus());
    } catch (err) {
      setInlineRename((prev) => (prev ? { ...prev, error: formatFsErr(err) } : null));
    } finally {
      inlineCommittingRef.current = false;
    }
  }, [applySelection, focusSurface, returnFocus, formatFsErr, runSerializedRefresh, t]);

  const uriLeafName = (targetUri: string): string | null => {
    const seg = targetUri.split(/[?#]/)[0]?.replace(/\/+$/, '').split('/').pop();
    if (!seg) return null;
    try {
      return decodeURIComponent(seg);
    } catch {
      return seg;
    }
  };

  const batchBusyRef = useRef(false);
  const undoLastFileOp = useCallback(async () => {
    if (batchBusyRef.current) return;
    const entry = fileUndoRef.current.pop();
    if (!entry) {
      setFileOpNotice(t('explorer.undo_nothing'));
      return;
    }
    try {
      if (entry.kind === 'rename') {
        const res = await explorerClient.rename(entry.currentUri, entry.previousName);
        if (res.uri) {
          const prevName = entry.currentUri.split(/[?#]/)[0]?.split('/').pop();
          let decodedPrev = entry.previousName;
          if (prevName) {
            try {
              decodedPrev = decodeURIComponent(prevName);
            } catch {
              decodedPrev = prevName;
            }
          }
          fileUndoRef.current.pushRedo({
            kind: 'rename',
            currentUri: res.uri,
            previousName: decodedPrev,
            label: `${res.name} → ${decodedPrev}`,
          });
        }
        focusKeyRef.current = res.name;
        applySelection(selectSingle(emptySelection, res.name), new Map());
        await runSerializedRefresh();
        setFileOpNotice(t('explorer.undo_done', { name: entry.previousName }));
      } else if (entry.kind === 'move') {
        let hadFailure = false;
        const redoMoves: Array<{
          currentUri: string;
          originalParentUri: string;
          name: string;
          originalName?: string;
        }> = [];
        for (const m of entry.moves) {
          const res = await explorerClient.transferEntries({
            uris: [m.currentUri],
            destDirUri: m.originalParentUri,
            mode: 'move',
            policy: 'auto_rename',
            requestId: nextEngineRequestId(),
          });
          if (res.failed.length > 0 || res.status === 'cancelled') {
            hadFailure = true;
          } else if (res.completed[0]?.dest_uri) {
            const completed = res.completed[0];
            let restoredUri = completed.dest_uri;
            let restoredName = completed.name;
            if (m.originalName && completed.name !== m.originalName) {
              try {
                const renamed = await explorerClient.rename(completed.dest_uri, m.originalName);
                if (renamed.uri) {
                  restoredUri = renamed.uri;
                  restoredName = renamed.name;
                }
              } catch {
                // Keep the moved file under its auto-renamed name if originalName is now occupied.
              }
            }
            const nextParent = parentDirectoryUri(m.currentUri);
            if (nextParent) {
              redoMoves.push({
                currentUri: restoredUri,
                originalParentUri: nextParent,
                name: restoredName,
                originalName: m.name,
              });
            }
          }
        }
        if (redoMoves.length > 0) {
          fileUndoRef.current.pushRedo({
            kind: 'move',
            destDirUri: entry.destDirUri,
            moves: redoMoves,
            label: entry.label,
          });
        }
        await runSerializedRefresh();
        setFileOpNotice(
          hadFailure
            ? t('explorer.undo_failed')
            : t('explorer.undo_done', { name: entry.label }),
          hadFailure,
        );
      } else if (entry.kind === 'batch_rename') {
        const reversePairs = entry.pairs.map((p) => ({
          uri: p.currentUri,
          oldName: p.newName,
          newName: p.previousName,
        }));
        batchBusyRef.current = true;
        let liveUris: string[];
        try {
          liveUris = await runBatchRename(reversePairs, (from, to) => explorerClient.rename(from, to));
        } catch (error) {
          // Only retry when rollback restored the entire original batch.
          if (!(error instanceof AggregateError)) fileUndoRef.current.pushFromRedo(entry);
          await runSerializedRefresh().catch(() => {});
          throw error;
        } finally {
          batchBusyRef.current = false;
        }
        fileUndoRef.current.pushRedo({
          kind: 'batch_rename',
          pairs: entry.pairs.map((p, idx) => ({
            currentUri: liveUris[idx] ?? p.currentUri,
            previousName: p.previousName,
            newName: p.newName,
          })),
          label: entry.label,
        });
        await runSerializedRefresh();
        setFileOpNotice(t('explorer.undo_done', { name: entry.label }));
      }
      returnFocus();
    } catch {
      setFileOpNotice(t('explorer.undo_failed'), true);
    }
  }, [applySelection, returnFocus, runSerializedRefresh, t]);

  const redoLastFileOp = useCallback(async () => {
    if (batchBusyRef.current) return;
    const entry = fileUndoRef.current.popRedo();
    if (!entry) return;
    try {
      if (entry.kind === 'rename') {
        const res = await explorerClient.rename(entry.currentUri, entry.previousName);
        if (res.uri) {
          const prevName = entry.currentUri.split(/[?#]/)[0]?.split('/').pop();
          let decodedPrev = entry.previousName;
          if (prevName) {
            try {
              decodedPrev = decodeURIComponent(prevName);
            } catch {
              decodedPrev = prevName;
            }
          }
          fileUndoRef.current.pushFromRedo({
            kind: 'rename',
            currentUri: res.uri,
            previousName: decodedPrev,
            label: `${decodedPrev} → ${res.name}`,
          });
        }
        focusKeyRef.current = res.name;
        applySelection(selectSingle(emptySelection, res.name), new Map());
        await runSerializedRefresh();
        setFileOpNotice(t('explorer.undo_done', { name: entry.previousName }));
      } else if (entry.kind === 'move') {
        let hadFailure = false;
        const undoMoves: Array<{
          currentUri: string;
          originalParentUri: string;
          name: string;
          originalName?: string;
        }> = [];
        for (const m of entry.moves) {
          const res = await explorerClient.transferEntries({
            uris: [m.currentUri],
            destDirUri: m.originalParentUri,
            mode: 'move',
            policy: 'auto_rename',
            requestId: nextEngineRequestId(),
          });
          if (res.failed.length > 0 || res.status === 'cancelled') {
            hadFailure = true;
          } else if (res.completed[0]?.dest_uri) {
            const nextParent = parentDirectoryUri(m.currentUri);
            if (nextParent) {
              undoMoves.push({
                currentUri: res.completed[0].dest_uri,
                originalParentUri: nextParent,
                name: res.completed[0].name,
                originalName: m.name,
              });
            }
          }
        }
        if (undoMoves.length > 0) {
          fileUndoRef.current.pushFromRedo({
            kind: 'move',
            destDirUri: entry.destDirUri,
            moves: undoMoves,
            label: entry.label,
          });
        }
        await runSerializedRefresh();
        setFileOpNotice(
          hadFailure
            ? t('explorer.undo_failed')
            : t('explorer.undo_done', { name: entry.label }),
          hadFailure,
        );
      } else if (entry.kind === 'batch_rename') {
        const forwardPairs = entry.pairs.map((p) => ({
          uri: p.currentUri,
          oldName: p.previousName,
          newName: p.newName,
        }));
        batchBusyRef.current = true;
        let liveUris: string[];
        try {
          liveUris = await runBatchRename(forwardPairs, (from, to) => explorerClient.rename(from, to));
        } catch (error) {
          // Only retry when rollback restored the entire original batch.
          if (!(error instanceof AggregateError)) fileUndoRef.current.pushRedo(entry);
          await runSerializedRefresh().catch(() => {});
          throw error;
        } finally {
          batchBusyRef.current = false;
        }
        fileUndoRef.current.pushFromRedo({
          kind: 'batch_rename',
          pairs: entry.pairs.map((p, idx) => ({
            currentUri: liveUris[idx] ?? p.currentUri,
            previousName: p.previousName,
            newName: p.newName,
          })),
          label: entry.label,
        });
        await runSerializedRefresh();
        setFileOpNotice(t('explorer.undo_done', { name: entry.label }));
      }
      returnFocus();
    } catch {
      setFileOpNotice(t('explorer.undo_failed'), true);
    }
  }, [applySelection, returnFocus, runSerializedRefresh, t]);

  const openRenameForItem = useCallback(
    async (item: ExplorerItem) => {
      const targetUri = item.is_link
        ? entryUri(item)
        : await resolveItemUri(item, snapshotIdRef.current);
      if (!targetUri) return;
      const isDir = item.kind === 'directory' || item.kind === 'volume';
      if (viewMode === 'list' && !searching) {
        setInlineRename({
          uri: targetUri,
          originalName: item.name,
          isDir,
          value: item.name,
          error: null,
        });
        return;
      }
      setFileOpError(null);
      setFileOpDialog({
        kind: 'rename',
        uri: targetUri,
        name: item.name,
        isDir,
      });
    },
    [entryUri, resolveItemUri, searching, viewMode],
  );

  // False while the system clipboard does not hold the last cut or copy made here.
  const osClipSyncedRef = useRef<boolean>(true);

  const settleCut = useCallback(async (cut: CutPaste, doneUris: string[]) => {
    const osNow = await systemClient.readOsFileClipboard().catch(() => undefined);
    const settled = settleCutPaste(cut, doneUris, osNow);
    if (!settled) return;
    const { rest, writeOs } = settled;
    setFileClipboard(rest);
    if (!writeOs) return;
    osClipSyncedRef.current = false;
    setOsClipboardReady(rest !== null);
    void systemClient.writeOsFileClipboard(rest?.uris ?? [], rest !== null)
      .then(() => { osClipSyncedRef.current = true; })
      .catch(() => {});
  }, []);

  const finalizeTransferSummary = useCallback(
    async (summary: {
      mode: 'move' | 'copy';
      destDirUri: string;
      completed: FsTransferItemResult[];
      skipped: string[];
      failed: FsTransferFailure[];
      cancelled: boolean;
      cut: CutPaste | null;
    }) => {
      if (summary.cut) {
        await settleCut(summary.cut, [...summary.completed.map((item) => item.src_uri), ...summary.skipped]);
      }
      if (summary.cancelled) {
        setFileOpNotice(
          t('explorer.transfer_cancelled_notice', {
            completed: summary.completed.length,
          }),
        );
      } else if (summary.failed.length > 0) {
        const firstErr = formatFsErr(summary.failed[0].error);
        setFileOpNotice(
          t('explorer.transfer_partial_notice', {
            completed: summary.completed.length,
            failed: summary.failed.length,
            reason: firstErr,
          }),
          true,
        );
      } else if (summary.completed.length > 0 || summary.skipped.length > 0) {
        setFileOpNotice(null);
      }
      if (summary.completed.length > 0) {
        if (summary.mode === 'move') {
          const moves = summary.completed
            .map((item) => {
              const originalParentUri = parentDirectoryUri(item.src_uri);
              return originalParentUri && item.dest_uri
                ? {
                    currentUri: item.dest_uri,
                    originalParentUri,
                    name: item.name,
                    originalName: uriLeafName(item.src_uri) ?? item.name,
                  }
                : null;
            })
            .filter(
              (
                x,
              ): x is {
                currentUri: string;
                originalParentUri: string;
                name: string;
                originalName: string;
              } => x !== null,
            );
          if (moves.length > 0) {
            fileUndoRef.current.push({
              kind: 'move',
              destDirUri: summary.destDirUri,
              moves,
              label: moves.length === 1 ? moves[0].name : `${moves.length}`,
            });
          }
        }
        if (sameDirectoryUri(summary.destDirUri, uri) && summary.completed.length === 1) {
          focusKeyRef.current = summary.completed[0].name;
          applySelection(selectSingle(emptySelection, summary.completed[0].name), new Map());
        } else if (summary.mode === 'move') {
          setSelection(emptySelection);
        }
        setFileOpBusy(false);
        await runSerializedRefresh();
        returnFocus();
      }
    },
    [applySelection, returnFocus, formatFsErr, runSerializedRefresh, settleCut, t, uri],
  );

  const runTransfer = useCallback(
    async (
      uris: string[],
      destDirUri: string,
      mode: 'move' | 'copy',
      policy: 'ask' | 'skip' | 'auto_rename' | 'overwrite',
      cut: CutPaste | null = null,
    ) => {
      if (uris.length === 0 || !isWritableDirUri(destDirUri)) return;
      const requestId = nextEngineRequestId();
      setFileOpBusy(true);
      setFileOpError(null);
      setActiveTransfer({
        requestId,
        mode,
        itemsDone: 0,
        totalItems: uris.length,
        bytesCopied: 0,
      });
      try {
        const res = await explorerClient.transferEntries({
          uris,
          destDirUri,
          mode,
          policy,
          requestId,
        });
        if (res.status === 'conflicts_detected' && res.conflicts.length > 0) {
          const conflictSrcSet = new Set(
            res.conflicts.map((c) => normalizeResourceUriKey(c.src_uri)),
          );
          const nonConflictUris = uris.filter(
            (u) => !conflictSrcSet.has(normalizeResourceUriKey(u)),
          );
          pendingConflictRef.current = {
            mode,
            destDirUri,
            conflicts: res.conflicts,
            conflictIndex: 0,
            nonConflictUris,
            nonConflictDone: false,
            cut,
            completed: [],
            skipped: [],
            failed: [],
            cancelled: false,
          };
          setFileOpDialog({
            kind: 'transfer_conflict',
            mode,
            destDirUri,
            conflict: res.conflicts[0],
            remainingCount: res.conflicts.length,
          });
          return;
        }
        await finalizeTransferSummary({
          mode,
          destDirUri,
          completed: res.completed,
          skipped: res.skipped,
          failed: res.failed,
          cancelled: res.status === 'cancelled',
          cut,
        });
      } catch (err) {
        setFileOpError(formatFsErr(err));
        setFileOpNotice(formatFsErr(err), true);
      } finally {
        setActiveTransfer(null);
        setFileOpBusy(false);
      }
    },
    [finalizeTransferSummary, formatFsErr],
  );

  const resolveTransferConflict = useCallback(
    async (chosenPolicy: 'skip' | 'auto_rename' | 'overwrite', applyToAll: boolean) => {
      const pending = pendingConflictRef.current;
      if (!pending) {
        setFileOpDialog(null);
        return;
      }
      const remainingConflicts = pending.conflicts.slice(pending.conflictIndex);
      const batchUris: string[] = [];
      if (!pending.nonConflictDone && pending.nonConflictUris.length > 0) {
        batchUris.push(...pending.nonConflictUris);
      }
      if (applyToAll || remainingConflicts.length <= 1) {
        batchUris.push(...remainingConflicts.map((c) => c.src_uri));
      } else {
        batchUris.push(remainingConflicts[0].src_uri);
      }

      const requestId = nextEngineRequestId();
      setFileOpBusy(true);
      setFileOpError(null);
      setActiveTransfer({
        requestId,
        mode: pending.mode,
        itemsDone: 0,
        totalItems: batchUris.length,
        bytesCopied: 0,
      });
      try {
        const res = await explorerClient.transferEntries({
          uris: batchUris,
          destDirUri: pending.destDirUri,
          mode: pending.mode,
          policy: chosenPolicy,
          requestId,
        });
        pending.nonConflictDone = true;
        pending.completed.push(...res.completed);
        pending.skipped.push(...res.skipped);
        pending.failed.push(...res.failed);
        if (res.status === 'cancelled') {
          pending.cancelled = true;
        }
        if (pending.cancelled || applyToAll || remainingConflicts.length <= 1) {
          pendingConflictRef.current = null;
          setFileOpDialog(null);
          await finalizeTransferSummary(pending);
          return;
        }
        pending.conflictIndex += 1;
        setFileOpDialog({
          kind: 'transfer_conflict',
          mode: pending.mode,
          destDirUri: pending.destDirUri,
          conflict: pending.conflicts[pending.conflictIndex],
          remainingCount: pending.conflicts.length - pending.conflictIndex,
        });
      } catch (err) {
        setFileOpError(formatFsErr(err));
      } finally {
        setActiveTransfer(null);
        setFileOpBusy(false);
      }
    },
    [finalizeTransferSummary, formatFsErr],
  );

  const clipboardSequence = useRef(0);
  const pendingClipboardOpRef = useRef<Promise<boolean> | null>(null);

  const copyOrCutSelected = useCallback(
    async (mode: 'cut' | 'copy', primary?: ExplorerItem): Promise<void> => {
      if (!canWriteRef.current || shownUriRef.current !== uri) return;
      const sequence = ++clipboardSequence.current;
      // Fast synchronous path: when every selected item's URI is already cached,
      // populate the clipboard immediately so a rapid Ctrl+C -> Ctrl+V never races.
      const selected = stateRef.current.selection.keys;
      const targetNames = primary
        ? (!searchingRef.current && selected.has(primary.name) ? [...selected] : [primary.name])
        : [...selected];
      if (targetNames.length === 0) {
        const focused = itemAt(stateRef.current.focusIndex);
        if (!focused) return Promise.resolve();
        targetNames.push(focused.name);
      }
      const syncUris: string[] = [];
      const syncNames: string[] = [];
      let allCached = true;
      for (const name of targetNames) {
        const known = primary && primary.name === name ? primary : cache.findByName(name);
        if (!known?.uri) {
          allCached = false;
          break;
        }
        // The row itself, so a copied link keeps the name shown here.
        syncUris.push(entryUri(known) ?? known.uri);
        syncNames.push(name);
      }
      if (allCached && syncUris.length > 0) {
        pendingClipboardOpRef.current = null;
        setFileClipboard({
          mode,
          uris: syncUris,
          names: syncNames,
          sourceDirUri: uri,
        });
        osClipSyncedRef.current = false;
        void systemClient
          .writeOsFileClipboard(syncUris, mode === 'cut')
          .then(() => {
            osClipSyncedRef.current = true;
          })
          .catch(() => {
            osClipSyncedRef.current = false;
          });
        return Promise.resolve();
      }
      const op: Promise<boolean> = (async () => {
        const targets = await resolveOpTargets(primary);
        if (!targets || sequence !== clipboardSequence.current) return false;
        setFileClipboard({
          mode,
          uris: targets.uris,
          names: targets.names,
          sourceDirUri: uri,
        });
        osClipSyncedRef.current = false;
        void systemClient
          .writeOsFileClipboard(targets.uris, mode === 'cut')
          .then(() => {
            osClipSyncedRef.current = true;
          })
          .catch(() => {
            osClipSyncedRef.current = false;
          });
        return true;
      })().finally(() => {
        if (pendingClipboardOpRef.current === op) {
          pendingClipboardOpRef.current = null;
        }
      });
      pendingClipboardOpRef.current = op;
      await op;
    },
    [cache, entryUri, itemAt, resolveOpTargets, uri],
  );

  const pasteInto = useCallback(
    async (destDirUri: string) => {
      if (pendingClipboardOpRef.current && !await pendingClipboardOpRef.current) return;
      const osClip = await systemClient.readOsFileClipboard().catch(() => null);
      const inApp = getFileClipboard();
      const preferInApp = Boolean(inApp && inApp.uris.length > 0 && !osClipSyncedRef.current);
      const clip: FileClipboardEntry | null =
        !preferInApp && osClip && osClip.uris.length > 0
          ? {
              mode: (osClip.mode === 'cut' ? 'cut' : 'copy') as 'cut' | 'copy',
              uris: osClip.uris,
              names: osClip.uris.map((u) => {
                const raw = u.split(/[?#]/)[0]?.split('/').filter(Boolean).pop() ?? '';
                try {
                  return decodeURIComponent(raw);
                } catch {
                  return raw;
                }
              }),
              sourceDirUri: parentDirectoryUri(osClip.uris[0]!) ?? '',
            }
          : inApp;
      if (!clip || clip.uris.length === 0) return;
      if (!canDropExplorerItems(clip, destDirUri, clip.mode === 'cut' ? 'move' : 'copy')) return;
      const cut = clip.mode === 'cut' ? { clip, inApp, os: osClip } : null;
      await runTransfer(clip.uris, destDirUri, cut ? 'move' : 'copy', 'ask', cut);
    },
    [runTransfer],
  );

  const uniqueSiblingName = useCallback(
    (baseStem: string, ext: string): string => {
      const existing = new Set<string>();
      for (const name of cache.allLoadedNames()) existing.add(name.toLowerCase());
      const first = `${baseStem}${ext}`;
      if (!existing.has(first.toLowerCase())) return first;
      for (let i = 2; i < 10_000; i += 1) {
        const candidate = `${baseStem} (${i})${ext}`;
        if (!existing.has(candidate.toLowerCase())) return candidate;
      }
      return `${baseStem} (${Date.now()})${ext}`;
    },
    [cache],
  );

  const compressSelectedToZip = useCallback(
    async (primary: ExplorerItem) => {
      const targets = await resolveOpTargets(primary, 'target');
      if (!targets || targets.uris.length === 0) return;
      const firstName = targets.names[0] ?? 'archive';
      const dirTail = uri.split(/[?#]/)[0]?.split('/').filter(Boolean).pop() ?? 'archive';
      let baseStem = firstName;
      if (targets.names.length > 1) {
        try {
          baseStem = decodeURIComponent(dirTail);
        } catch {
          baseStem = dirTail;
        }
      } else {
        const dot = firstName.lastIndexOf('.');
        if (dot > 0) baseStem = firstName.slice(0, dot);
      }
      const zipName = uniqueSiblingName(baseStem || 'archive', '.zip');
      const destZipUri = logicalChildUri(uri, zipName, false);
      const reqId = nextEngineRequestId();
      setFileOpBusy(true);
      setActiveTransfer({ requestId: reqId, mode: 'copy', itemsDone: 0, totalItems: targets.uris.length, bytesCopied: 0 });
      try {
        const res = await explorerClient.compressZip({ uris: targets.uris, destZipUri, requestId: reqId });
        if (res.status === 'cancelled') {
          setFileOpNotice(t('explorer.archive_cancelled'));
        } else {
          await runSerializedRefresh();
          setFileOpNotice(t('explorer.compress_done', { name: zipName, count: res.files_added }));
        }
      } catch {
        setFileOpNotice(t('explorer.archive_failed'), true);
      } finally {
        setActiveTransfer(null);
        setFileOpBusy(false);
      }
    },
    [resolveOpTargets, runSerializedRefresh, t, uniqueSiblingName, uri],
  );

  const extractZipEntry = useCallback(
    async (item: ExplorerItem, intoSubfolder: boolean) => {
      const zipUri = item.uri ?? (await resolveItemUri(item, snapshotIdRef.current));
      if (!zipUri) return;
      let destDirUri = uri;
      let label = item.name;
      if (intoSubfolder) {
        const dot = item.name.lastIndexOf('.');
        const stem = dot > 0 ? item.name.slice(0, dot) : `${item.name}_extracted`;
        const folderName = uniqueSiblingName(stem, '');
        destDirUri = logicalChildUri(uri, folderName, true);
        label = folderName;
      }
      const reqId = nextEngineRequestId();
      setFileOpBusy(true);
      setActiveTransfer({ requestId: reqId, mode: 'copy', itemsDone: 0, totalItems: 1, bytesCopied: 0 });
      try {
        const res = await explorerClient.extractZip({ zipUri, destDirUri, requestId: reqId });
        if (res.status === 'cancelled') {
          setFileOpNotice(t('explorer.archive_cancelled'));
        } else {
          await runSerializedRefresh();
          setFileOpNotice(
            res.skipped > 0
              ? t('explorer.extract_done_skipped', { name: label, count: res.files_extracted, skipped: res.skipped })
              : t('explorer.extract_done', { name: label, count: res.files_extracted }),
          );
        }
      } catch {
        setFileOpNotice(t('explorer.archive_failed'), true);
      } finally {
        setActiveTransfer(null);
        setFileOpBusy(false);
      }
    },
    [resolveItemUri, runSerializedRefresh, t, uniqueSiblingName, uri],
  );

  const openBatchRename = useCallback(
    async (primary?: ExplorerItem) => {
      const targets = await resolveOpTargets(primary);
      if (!targets || targets.uris.length < 2) return;
      const items: BatchRenameItemInput[] = targets.uris.map((u, idx) => ({
        uri: u,
        name: targets.names[idx] ?? '',
        isDir: targets.isDirs[idx] ?? false,
      }));
      setBatchRenameItems(items);
    },
    [resolveOpTargets],
  );

  const applyBatchRename = useCallback(
    async (entries: BatchRenamePlanEntry[]) => {
      if (entries.length === 0 || batchBusyRef.current) return;
      setFileOpBusy(true);
      const pairs = entries.map((e) => ({ uri: e.uri, oldName: e.oldName, newName: e.newName }));
      batchBusyRef.current = true;
      try {
        const liveUris = await runBatchRename(pairs, (from, to) => explorerClient.rename(from, to));
        fileUndoRef.current.push({
          kind: 'batch_rename',
          pairs: pairs.map((p, idx) => ({
            currentUri: liveUris[idx] ?? p.uri,
            previousName: p.oldName,
            newName: p.newName,
          })),
          label: t('explorer.batch_rename_undo_label', { count: pairs.length }),
        });
        // The batch is done and undoable. Holding the lock through the refresh would
        // silently drop a Ctrl+Z pressed as soon as the new names appear.
        batchBusyRef.current = false;
        setFileOpBusy(false);
        setBatchRenameItems(null);
        await runSerializedRefresh();
        setFileOpNotice(t('explorer.batch_rename_done', { count: pairs.length }));
        returnFocus();
      } catch (err) {
        batchBusyRef.current = false;
        await runSerializedRefresh().catch(() => {});
        setFileOpNotice(formatFsErr(err), true);
      } finally {
        setFileOpBusy(false);
      }
    },
    [returnFocus, formatFsErr, runSerializedRefresh, t],
  );

  const buildDragPayload = useCallback(
    (item: ExplorerItem): ExplorerDragPayload | null => {
      if (item.kind === 'volume') return null;
      const selected = stateRef.current.selection.keys;
      const names =
        !searchingRef.current && selected.has(item.name) ? [...selected] : [item.name];
      const uris: string[] = [];
      const entryUris: string[] = [];
      const finalNames: string[] = [];
      for (const name of names) {
        const known = name === item.name ? item : cache.findByName(name);
        if (known?.kind === 'volume') continue;
        const isDir = known?.kind === 'directory';
        const own = logicalChildUri(uri, name, Boolean(isDir));
        uris.push(known?.uri ?? own);
        entryUris.push(known ? entryUri(known) ?? own : own);
        finalNames.push(name);
      }
      if (uris.length === 0) return null;
      return { uris, entryUris, names: finalNames, sourceDirUri: uri };
    },
    [cache, entryUri, uri],
  );

  const handleItemDragStart = useCallback(
    (item: ExplorerItem, e: ReactDragEvent) => {
      if (!canWriteRef.current) return;
      const payload = buildDragPayload(item);
      if (!payload) {
        e.preventDefault();
        return;
      }
      setActiveExplorerDrag(payload);
      e.dataTransfer.effectAllowed = 'copyMove';
      e.dataTransfer.setData(EXPLORER_DRAG_MIME, JSON.stringify(payload));
    },
    [buildDragPayload],
  );

  const handleItemDragEnd = useCallback(() => {
    setActiveExplorerDrag(null);
    setDropTargetUri(null);
  }, []);

  const readDragPayload = (e: ReactDragEvent): ExplorerDragPayload | null => {
    const active = getActiveExplorerDrag();
    if (active) return active;
    try {
      const raw = e.dataTransfer?.getData?.(EXPLORER_DRAG_MIME);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as ExplorerDragPayload;
      if (parsed && Array.isArray(parsed.uris) && parsed.uris.length > 0) return parsed;
    } catch {
      return null;
    }
    return null;
  };

  const handleTargetDragOver = useCallback((targetDirUri: string, e: ReactDragEvent) => {
    if (!isWritableDirUri(targetDirUri)) return;
    const types = e.dataTransfer?.types;
    const hasInternal =
      getActiveExplorerDrag() !== null ||
      (types ? Array.from(types).includes(EXPLORER_DRAG_MIME) : false);
    if (!hasInternal) return;
    const payload = getActiveExplorerDrag();
    const mode = e.ctrlKey ? 'copy' : 'move';
    if (payload && !canDropExplorerItems(payload, targetDirUri, mode)) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.dataTransfer) e.dataTransfer.dropEffect = mode;
    setDropTargetUri(targetDirUri);
  }, []);

  const handleTargetDragLeave = useCallback(() => {
    setDropTargetUri(null);
  }, []);

  const handleTargetDrop = useCallback(
    (targetDirUri: string, e: ReactDragEvent) => {
      const payload = readDragPayload(e);
      setActiveExplorerDrag(null);
      setDropTargetUri(null);
      if (!payload) return;
      const mode = e.ctrlKey ? 'copy' : 'move';
      if (!canDropExplorerItems(payload, targetDirUri, mode)) return;
      e.preventDefault();
      e.stopPropagation();
      void runTransfer(dragUrisFor(payload), targetDirUri, mode, 'ask');
    },
    [runTransfer],
  );

  const handleFolderItemDragOver = useCallback(
    (item: ExplorerItem, e: ReactDragEvent) => {
      if (item.kind !== 'directory') return;
      const targetUri = item.uri ?? logicalChildUri(uri, item.name, true);
      handleTargetDragOver(targetUri, e);
    },
    [handleTargetDragOver, uri],
  );

  const handleFolderItemDrop = useCallback(
    (item: ExplorerItem, e: ReactDragEvent) => {
      if (item.kind !== 'directory') return;
      const targetUri = item.uri ?? logicalChildUri(uri, item.name, true);
      handleTargetDrop(targetUri, e);
    },
    [handleTargetDrop, uri],
  );

  useEffect(() => {
    return subscribeFileOpProgress((evt) => {
      setActiveTransfer((prev) => {
        if (!prev || prev.requestId !== evt.request_id) return prev;
        return {
          ...prev,
          itemsDone: evt.items_done,
          totalItems: evt.total_items ?? prev.totalItems,
          bytesCopied: evt.bytes_copied,
        };
      });
    });
  }, []);

  useEffect(() => {
    setInlineRename(null);
  }, [uri, viewMode]);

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

  const runContextAction = useCallback(
    async (action: ExplorerContextActionId, item: ExplorerItem) => {
      setContextMenu(null);
      // A search hit lives in another folder: the selection here says nothing about it.
      const home = item.uri ? parentOfFileUri(item.uri) : null;
      if (action === 'collect' && item.uri && home && !sameDirectoryUri(home, uri)) {
        collect([{ uri: item.uri, name: item.name, dirUri: home }]);
        return;
      }
      // An action on a row outside the selection means that row, not the selection.
      const selected = stateRef.current.selection.keys;
      const targets = !searchingRef.current && selected.has(item.name) ? [...selected] : [item.name];
      switch (action) {
        case 'open':
          await openItem(item);
          break;
        case 'edit': {
          if (onEditDocument) {
            const targetUri = item.uri ?? (await resolveItemUri(item, snapshotIdRef.current));
            if (targetUri) {
              await onEditDocument(targetUri, { viewId, uri });
            }
          } else {
            await openItem(item);
          }
          break;
        }
        case 'open_default':
          return runSystemAction(item, openWithDefaultApp);
        case 'cut':
          await copyOrCutSelected('cut', item);
          break;
        case 'copy':
          await copyOrCutSelected('copy', item);
          break;
        case 'paste_into': {
          const targetUri = item.uri ?? (await resolveItemUri(item, snapshotIdRef.current));
          if (targetUri) await pasteInto(targetUri);
          break;
        }
        case 'rename':
          await openRenameForItem(item);
          break;
        case 'batch_rename':
          await openBatchRename(item);
          break;
        case 'compress_zip':
          await compressSelectedToZip(item);
          break;
        case 'extract_here':
          await extractZipEntry(item, false);
          break;
        case 'extract_to_folder':
          await extractZipEntry(item, true);
          break;
        case 'delete_trash':
          await triggerTrashDelete(item);
          break;
        case 'delete_permanent':
          await openPermanentDeleteConfirm(item);
          break;
        case 'reveal':
          return runSystemAction(item, systemClient.revealInFileManager);
        case 'copy_name':
          return runSystemAction(uri, () => navigator.clipboard.writeText(targets.join('\n')));
        case 'copy_path':
          // The host alone materializes the system path.
          return runSystemAction(item, systemClient.copySystemPath);
        case 'collect': {
          // The user can enter another folder before the host finishes resolving names.
          const snapshotId = snapshotIdRef.current;
          const toAdd: { uri: string; name: string; dirUri: string }[] = [];
          for (const name of targets) {
            const itemUri = await resolveItemUri(name === item.name ? item : { name }, snapshotId);
            if (itemUri) toAdd.push({ uri: itemUri, name, dirUri: uri });
          }
          collect(toAdd);
          break;
        }
        case 'add_to_canvas': {
          const snapshotId = snapshotIdRef.current;
          const entries: { uri: string; isDir: boolean }[] = [];
          for (const name of targets) {
            const known = name === item.name ? item : cache.findByName(name);
            const found = known?.uri ? known
              : (snapshotId && (await explorerClient.snapshotResolve(snapshotId, name).catch(() => null))?.item) || null;
            // One that is gone by now is counted as left out, like a folder.
            entries.push(found?.uri
              ? { uri: found.uri, isDir: found.kind !== 'file' }
              : { uri: '', isDir: true });
          }
          const added = await import('../canvas/addFiles')
            .then(({ addFilesToCanvas }) => addFilesToCanvas(entries, {
              defaultNotebookTitle: t('notes.default_notebook'),
              defaultSectionTitle: t('notes.default_section'),
              defaultPageTitle: t('notes.default_page'),
            }))
            .catch(() => false);
          if (!added) setFileOpNotice(t('explorer.add_to_canvas_failed'), true);
          break;
        }
        case 'properties':
          // Metadata only — never creates a document session.
          setPropertiesItem(item);
          break;
      }
    },
    [
      cache,
      collect,
      setFileOpNotice,
      t,
      compressSelectedToZip,
      copyOrCutSelected,
      extractZipEntry,
      onEditDocument,
      openBatchRename,
      openItem,
      openPermanentDeleteConfirm,
      openRenameForItem,
      openWithDefaultApp,
      pasteInto,
      resolveItemUri,
      runSystemAction,
      triggerTrashDelete,
      uri,
      viewId,
    ],
  );

  const runFolderAction = (action: ExplorerFolderActionId) => {
    setContextMenu(null);
    switch (action) {
      case 'new_folder':
        setFileOpError(null);
        setFileOpDialog({ kind: 'create_dir' });
        break;
      case 'new_file':
        setFileOpError(null);
        setFileOpDialog({ kind: 'create_file' });
        break;
      case 'paste': void pasteInto(uri); break;
      case 'refresh': void refresh(); break;
      case 'paste_path': void pasteLocation(); break;
      case 'reveal': void runSystemAction(uri, systemClient.revealInFileManager); break;
      case 'copy_path': void runSystemAction(uri, systemClient.copySystemPath); break;
    }
  };

  const activateCollectionEntry = async (entry: CollectionEntry, action: 'open' | 'preview') => {
    const visit = collectionVisit.current;
    cancelPreviewRequest();
    if (previewStatus === 'loading') setPreviewStatus('idle');
    const intent = previewGenRef.current;
    const item = await verifyCollectionEntry(entry);
    if (!item || visit !== collectionVisit.current || intent !== previewGenRef.current) return;
    if (item.kind === 'directory' || item.kind === 'volume') {
      setCollectionOpen(false);
      navigate(entry.uri);
    } else if (action === 'open') {
      void onOpenDocument(entry.uri, { viewId, uri });
    } else {
      setPinnedPreview(null);
      pinnedPreviewRef.current = null;
      schedulePreview(item);
    }
  };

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
      applySelection(selectSingle(stateRef.current.selection, item.name), item);
      // Right-click requests actions on metadata, not a document read.
      if (!pinnedPreviewRef.current) schedulePreview(null);
    }
    setContextMenu({ x: e.clientX, y: e.clientY, item });
    void systemClient.readOsFileClipboard().then((res) => {
      setOsClipboardReady(Boolean(res && res.uris.length > 0));
    }).catch(() => setOsClipboardReady(false));
  };

  const compareSelected = useCallback(async () => {
    const keys = stateRef.current.selection.keys;
    const names = [...keys];
    const mode = compareModeFor(names);
    if (!mode || !onCompareSelected) return;
    const targets: CompareTarget[] = [];
    for (const name of names) {
      const itemUri = await resolveItemUri({ name });
      if (!itemUri || searchingRef.current || keys !== stateRef.current.selection.keys) return;
      targets.push({ uri: itemUri, name });
    }
    onCompareSelected(mode, targets as [CompareTarget, CompareTarget]);
  }, [onCompareSelected, resolveItemUri]);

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
    saveLayoutPrefs();
    if (next) {
      if (pendingGridItem.current) setPreviewItem(pendingGridItem.current);
      cancelPreviewRequest();
      closePreviewDoc();
      setPreviewZoomed(false);
    } else if (previewItemRef.current) {
      void openPreview(previewItemRef.current);
    }
  }, [cancelPreviewRequest, closePreviewDoc, openPreview, saveLayoutPrefs]);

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
        if (addressOpenRef.current) { setAddressOpen(false); focusSurface(); return true; }
        if (previewZoomedRef.current) {
          setPreviewZoomed(false);
          focusSurface();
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
        // Recursive results are single-select. Never mutate the hidden folder selection.
        if (searchingRef.current || orderPendingRef.current) return true;
        void selectAllInView();
        return true;
      }
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && onSurface && !ctx.isEditable && !e.isComposing && !searchingRef.current) {
        const lower = e.key.toLowerCase();
        if (lower === 'x' && canWriteRef.current && fileOpDialogRef.current === null) {
          const item = itemAt(focus);
          if (item || stateRef.current.selection.keys.size > 0) {
            void copyOrCutSelected('cut', item ?? undefined);
            return true;
          }
        } else if (lower === 'c' && canWriteRef.current && fileOpDialogRef.current === null) {
          const selText = typeof window !== 'undefined' ? window.getSelection?.()?.toString() ?? '' : '';
          if (!selText) {
            const item = itemAt(focus);
            if (item || stateRef.current.selection.keys.size > 0) {
              void copyOrCutSelected('copy', item ?? undefined);
              return true;
            }
          }
        } else if (lower === 'v' && canWriteRef.current && fileOpDialogRef.current === null) {
          void pasteInto(uri);
          return true;
        }
      }
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !ctx.isEditable && !e.isComposing && !searchingRef.current && (onSurface || target === document.body) && canWriteRef.current && fileOpDialogRef.current === null && inlineRenameRef.current === null) {
        const k = e.key.toLowerCase();
        if (k === 'z' && !e.shiftKey) {
          void undoLastFileOp();
          return true;
        }
        if ((k === 'y' && !e.shiftKey) || (k === 'z' && e.shiftKey)) {
          void redoLastFileOp();
          return true;
        }
      }
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && !e.altKey && !ctx.isEditable && !e.isComposing && e.key.toLowerCase() === 'n' && canWriteRef.current && fileOpDialogRef.current === null) {
        setFileOpError(null);
        setFileOpDialog({ kind: 'create_dir' });
        return true;
      }
      if (e.key === 'F5' && !ctx.mod && !e.altKey && !e.shiftKey) {
        void refresh();
        return true;
      }
      if (!e.shiftKey && (((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 'l') ||
          (e.altKey && !e.ctrlKey && !e.metaKey && e.key.toLowerCase() === 'd'))) {
        openAddress();
        return true;
      }
      if (e.altKey && !e.ctrlKey && !e.metaKey) {
        if (ctx.isEditable) return false;
        if (e.key === 'ArrowLeft') { goBack(); return true; }
        if (e.key === 'ArrowRight') { goForward(); return true; }
        if (e.key === 'ArrowUp') {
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
      if (e.key.length !== 1 || (e.key === ' ' && !typeJump.current.active)) typeJump.current.reset();
      if (shownUriRef.current !== uri || (orderPendingRef.current && !searchingRef.current)) return true;
      // The results handle their own movement; only Space zooms the preview here.
      if (searchingRef.current) {
        if (e.key === ' ' && previewItemRef.current?.kind === 'file') setPreviewZoomed((z) => !z);
        return e.key.length === 1;
      }
      // EXP-13 grid: arrows move by one cell / one row.
      if (columnStateRef.current.viewMode === 'grid') {
        const cols = gridLayout.current.gridCols;
        if (e.key === 'ArrowRight') { void stepFocus(1, e.shiftKey); return true; }
        if (e.key === 'ArrowLeft') { void stepFocus(-1, e.shiftKey); return true; }
        if (e.key === 'ArrowDown') { void stepFocus(cols, e.shiftKey); return true; }
        if (e.key === 'ArrowUp') { void stepFocus(-cols, e.shiftKey); return true; }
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
      // Bare characters jump to a name; filtering has its own field (Ctrl+F).
      // Space belongs to the word being typed, otherwise it zooms the preview
      // (EXP-08a). IME composition never reaches here (dispatcher layer 1).
      if (e.key.length === 1 && (e.key !== ' ' || typeJump.current.active)) {
        void jumpTo(e.key);
        return true;
      }
      if (e.key === ' ' && !previewHiddenRef.current) {
        const item = pendingGridItem.current ?? previewItemRef.current ?? itemAt(focus);
        if (item?.kind !== 'file') return true;
        if (!previewItemRef.current || previewTimerRef.current !== null) schedulePreview(item, 0);
        setPreviewZoomed((z) => !z);
        return true;
      }
      switch (e.key) {
        case 'ArrowDown':
          void stepFocus(1, e.shiftKey);
          return true;
        case 'ArrowUp':
          void stepFocus(-1, e.shiftKey);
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
        case 'F2': {
          if (ctx.isEditable || e.isComposing || !canWriteRef.current || fileOpDialogRef.current !== null || e.shiftKey) {
            return false;
          }
          if (!searchingRef.current && stateRef.current.selection.keys.size >= 2) {
            void openBatchRename();
            return true;
          }
          const item = itemAt(focus);
          if (item) void openRenameForItem(item);
          return true;
        }
        case 'Delete': {
          if (ctx.isEditable || e.isComposing || !canWriteRef.current || fileOpDialogRef.current !== null) {
            return false;
          }
          const item = itemAt(focus);
          if (e.shiftKey) void openPermanentDeleteConfirm(item ?? undefined);
          else void triggerTrashDelete(item ?? undefined);
          return true;
        }
        case 'Backspace': {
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
  }, [viewId, uri, parent, moveFocus, stepFocus, openItem, itemAt, schedulePreview, selectAllInView, viewportHeight, rowHeight, jumpTo, clearFilter, refresh, goBack, goForward, selectColumnItem, togglePreviewHidden, copyOrCutSelected, pasteInto, openRenameForItem, undoLastFileOp, redoLastFileOp, openPermanentDeleteConfirm, triggerTrashDelete, viewMode]);

  useEffect(
    () =>
      registerViewCommandProvider(viewId, 'mode:explorer', () => [
        {
          id: 'explorer.refresh',
          label: t('explorer.refresh'),
          shortcut: 'F5 / Ctrl+R',
          run: () => void refresh(),
        },
        {
          id: 'explorer.filter',
          label: t('explorer.filter'),
          shortcut: 'Ctrl+F',
          run: () => filterInputRef.current?.focus(),
        },
        {
          id: 'explorer.filter_clear',
          label: t('explorer.filter_clear'),
          shortcut: 'Esc',
          run: () => clearFilter(),
        },
        {
          id: 'explorer.nav_back',
          label: t('explorer.back'),
          shortcut: 'Alt+←',
          run: () => goBack(),
        },
        {
          id: 'explorer.nav_forward',
          label: t('explorer.forward'),
          shortcut: 'Alt+→',
          run: () => goForward(),
        },
        {
          id: 'explorer.address',
          label: t('explorer.address'),
          shortcut: 'Ctrl+L',
          run: openAddress,
        },
        {
          id: 'explorer.paste_path',
          label: t('explorer.paste_path'),
          run: () => void pasteLocation(),
        },
        {
          id: 'explorer.up',
          label: t('explorer.up'),
          shortcut: 'Alt+↑',
          run: () => {
            if (parent) navigateRef.current(parent);
          },
        },
      ]),
    [viewId, uri, parent, t, clearFilter, goBack, goForward, refresh, pasteLocation, openAddress],
  );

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

  const crumbs = uri === VOLUMES_URI ? [{ uri, label: t('explorer.location_this_pc') }] : breadcrumbSegments(uri)
    .filter(crumb => !workRoot || sameDirectoryUri(workRoot, crumb.uri) || isAncestorDirectoryUri(workRoot, crumb.uri));
  const chain = columnChain(branchUri);
  const showPreview = !previewHidden && !skeleton && !error &&
    (fixedPreview || previewItem?.kind === 'file');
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
  ): React.ReactNode => {
    const expandable = options?.expandable !== false;
    const expanded = expandable && treeExpanded.has(nodeUri);
    const children = treeChildren.get(nodeUri);
    const active = sameDirectoryUri(nodeUri, uri);
    const ancestor = isAncestorDirectoryUri(nodeUri, uri);
    const isPinned = quickAccess.pinned.some((p) => sameDirectoryUri(p, nodeUri));
    const canPin = nodeUri !== VOLUMES_URI;
    const tooltip = options?.tooltip ?? label;
    const isDropTarget = Boolean(dropTargetUri && sameDirectoryUri(dropTargetUri, nodeUri));
    return (
      <div key={nodeUri} data-explorer-node className="min-w-0">
        <div
          data-active={active || undefined}
          data-ancestor={ancestor || undefined}
          data-drop-target={isDropTarget || undefined}
          onDragOver={(e) => handleTargetDragOver(nodeUri, e)}
          onDragLeave={handleTargetDragLeave}
          onDrop={(e) => handleTargetDrop(nodeUri, e)}
          className={`ov-explorer-nav-item group/node flex min-w-0 items-center gap-0.5 ${
            isDropTarget ? 'ring-1 ring-[var(--ov-accent)] bg-[var(--ov-accent-soft)]' : ''
          }`}
        >
          {expandable ? (
            <button
              type="button"
              aria-label={t(expanded ? 'explorer.collapse' : 'explorer.expand')}
              aria-description={label}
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
                data-tree-link
                aria-expanded={expandable ? expanded : undefined}
                aria-current={active ? 'page' : undefined}
                onClick={() => navigate(nodeUri)}
                onDoubleClick={() => {
                  if (expandable) toggleTreeNode(nodeUri);
                }}
                onKeyDown={(e) => {
                  if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
                  const node = e.currentTarget.closest('[data-explorer-node]');
                  if (['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(e.key)) {
                    const links = [...(node?.closest('nav')?.querySelectorAll<HTMLButtonElement>('[data-tree-link]') ?? [])];
                    const index = links.indexOf(e.currentTarget);
                    const target = e.key === 'Home' ? 0 : e.key === 'End' ? links.length - 1 :
                      index + (e.key === 'ArrowUp' ? -1 : 1);
                    e.preventDefault();
                    links[target]?.focus();
                    return;
                  }
                  if (!expandable) return;
                  const rtl = document.documentElement.dir === 'rtl';
                  const openKey = rtl ? 'ArrowLeft' : 'ArrowRight';
                  const closeKey = rtl ? 'ArrowRight' : 'ArrowLeft';
                  if (e.key === openKey) {
                    e.preventDefault();
                    if (!expanded) toggleTreeNode(nodeUri);
                    else node?.querySelector<HTMLButtonElement>('.ov-explorer-tree-branch [data-tree-link]')?.focus();
                  } else if (e.key === closeKey) {
                    e.preventDefault();
                    if (expanded) toggleTreeNode(nodeUri);
                    else node?.parentElement?.closest('[data-explorer-node]')?.querySelector<HTMLButtonElement>('[data-tree-link]')?.focus();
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
          <div aria-busy={children === undefined} className="ov-explorer-tree-branch flex flex-col gap-0.5 pt-0.5">
            {children === undefined ? (
              <div className="px-2 py-0.5 text-[11px] text-[var(--ov-muted)]">{t('explorer.loading')}</div>
            ) : children === null ? (
              <div className="flex min-w-0 flex-wrap items-center gap-1 px-2 text-[11px] text-[var(--ov-muted)]">
                <span className="min-w-0 wrap-anywhere">{t('explorer.error')}</span>
                <button type="button" data-testid="explorer-tree-retry" className="ov-btn-ghost"
                  onClick={() => refreshTreeNode(nodeUri)}>{t('explorer.retry')}</button>
              </div>
            ) : children.items.length === 0 ? (
              <div className="px-2 py-0.5 text-[11px] text-[var(--ov-muted)]">{t('explorer.empty')}</div>
            ) : (
              children.items.map((child) => renderTreeNode(child.uri, child.name, depth + 1))
            )}
            {children?.incomplete && <span className="min-w-0 wrap-anywhere px-2 text-[11px] text-[var(--ov-muted)]">
              {t('explorer.search_incomplete')}
            </span>}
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
  };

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

  return (
    <div
      data-testid="explorer-view"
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
            focusPanel={sidebarMode === 'focus' && (
              <FocusFolders key={JSON.stringify([uri, workRoot])} uri={uri} locale={locale} root={workRoot} parent={parent}
                locations={locations} quickAccess={quickAccess} onNavigate={navigate}
                showHidden={showHidden} cache={cache} fetchFolders={fetchChildDirs}
                meta={!loading && !error && meta?.uri === uri ? meta : null} />
            )}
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
            dropTargetUri={dropTargetUri}
            onFolderDragOver={handleTargetDragOver}
            onFolderDragLeave={handleTargetDragLeave}
            onFolderDrop={handleTargetDrop}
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
          onToggleShowHidden={() => applyFilter(filterQuery, filterKind, !showHidden)}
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
          canCompareSelected={Boolean(!searching && !orderPending && onCompareSelected && selection.keys.size === 2)}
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
          dropTargetUri={dropTargetUri}
          onCrumbDragOver={handleTargetDragOver}
          onCrumbDragLeave={handleTargetDragLeave}
          onCrumbDrop={handleTargetDrop}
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
            setFilterQuery(value);
            if (!composingRef.current) {
              applyFilter(value, filterKind);
            }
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

        {activeTransfer && (
          <div
            role="status"
            data-testid="explorer-transfer-progress"
            className="order-last flex min-w-0 shrink-0 items-center justify-between gap-2 border-b border-[var(--ov-border-subtle)] bg-[var(--ov-surface)] px-3 py-1.5 text-xs text-[var(--ov-fg)]"
          >
            <span className="min-w-0 truncate">
              {t(activeTransfer.mode === 'move' ? 'explorer.transfer_moving' : 'explorer.transfer_copying')}
              {' · '}
              {t('explorer.transfer_progress', {
                done: activeTransfer.itemsDone,
                total: activeTransfer.totalItems,
                size: formatSize(activeTransfer.bytesCopied, locale),
              })}
            </span>
            <button
              type="button"
              data-testid="explorer-transfer-cancel"
              onClick={() => void explorerClient.cancel(activeTransfer.requestId)}
              className="ov-btn-ghost h-6 shrink-0 px-2"
            >
              {t('explorer.transfer_cancel')}
            </button>
          </div>
        )}
        {fileOpNotice && (
          <div
            role="status"
            data-testid="explorer-file-op-notice"
            data-failed={fileOpNotice.failed || undefined}
            className={`order-last flex min-w-0 shrink-0 items-center justify-between gap-2 border-b border-[var(--ov-border-subtle)] px-3 py-1.5 text-xs ${
              fileOpNotice.failed ? 'bg-[var(--ov-log-error-bg)] text-[var(--ov-danger)]' : 'bg-[var(--ov-surface)] text-[var(--ov-fg)]'}`}
          >
            <span className="min-w-0 wrap-anywhere">{fileOpNotice.text}</span>
            <button
              type="button"
              onClick={() => setFileOpNotice(null)}
              className="ov-btn-ghost h-6 shrink-0 px-2"
            >
              {t('entitlement.close')}
            </button>
          </div>
        )}
        {navFailed && (
          <div role="alert" className="flex items-center justify-between gap-2 border-b border-[var(--ov-border-subtle)] bg-[var(--ov-log-error-bg)] px-3 py-1.5 text-xs text-[var(--ov-fg)]">
            <span>{t('explorer.nav_failed')}</span>
            <button type="button" onClick={() => setNavFailed(false)} className="ov-btn-ghost h-6 px-2">
              {t('entitlement.close')}
            </button>
          </div>
        )}
        {systemActionFailed && (
          <div role="alert" data-testid="explorer-system-error" className="flex items-center justify-between gap-2 border-b border-[var(--ov-border-subtle)] bg-[var(--ov-surface)] px-3 py-1.5 text-xs text-[var(--ov-fg)]">
            <span className="min-w-0 wrap-anywhere">{t('explorer.system_action_failed')}</span>
            <button type="button" onClick={() => setSystemActionFailed(false)} className="ov-btn-ghost h-6 shrink-0 px-2">
              {t('entitlement.close')}
            </button>
          </div>
        )}
        {pasteFailed && (
          <div role="alert" className="flex items-center justify-between gap-2 border-b border-[var(--ov-border-subtle)] bg-[var(--ov-surface)] px-3 py-1.5 text-xs text-[var(--ov-fg)]">
            <span className="min-w-0">{t('explorer.paste_path_failed')}</span>
            <button type="button" onClick={() => setPasteFailed(false)} className="ov-btn-ghost h-6 shrink-0 px-2">
              {t('entitlement.close')}
            </button>
          </div>
        )}
        {!searching && meta?.status === 'truncated' && (
          <div role="status" className="flex items-center justify-between gap-2 border-b border-[var(--ov-border-subtle)] bg-[var(--ov-surface)] px-3 py-1.5 text-xs text-[var(--ov-muted)]">
            <span className="min-w-0">
              {t(meta.can_continue ? 'explorer.truncated' : 'explorer.truncated_limit', { count: meta.total_known })}
            </span>
            {meta.can_continue && (
              <button type="button" onClick={() => void continueScan()} className="ov-btn-ghost ov-btn-ghost-active h-6 px-2.5">
                {t('explorer.continue_scan')}
              </button>
            )}
          </div>
        )}
        {!searching && meta?.status === 'partial' && (
          <div role="status" className="border-b border-[var(--ov-border-subtle)] bg-[var(--ov-surface)] px-3 py-1.5 text-xs text-[var(--ov-muted)]">
            {t('explorer.partial', { count: meta.skipped })}
          </div>
        )}
        {slowCheck && (
          <div role="status" data-testid="explorer-slow-check" className="border-b border-[var(--ov-border-subtle)] bg-[var(--ov-surface)] px-3 py-1.5 text-xs text-[var(--ov-muted)]">
            {t('explorer.recheck_slow')}
          </div>
        )}
        {collectionFull && (
          <div role="status" data-testid="explorer-collection-full" className="flex items-center justify-between gap-2 border-b border-[var(--ov-border-subtle)] bg-[var(--ov-surface)] px-3 py-1.5 text-xs text-[var(--ov-fg)]">
            <span className="min-w-0 wrap-anywhere">{t('explorer.collection_full', { max: COLLECTION_MAX })}</span>
            <button type="button" onClick={() => setCollectionFull(false)} className="ov-btn-ghost h-6 shrink-0 px-2">
              {t('entitlement.close')}
            </button>
          </div>
        )}
        {!searching && budgetNotice && (
          <div role="status" className="border-b border-[var(--ov-border-subtle)] bg-[var(--ov-surface)] px-3 py-1.5 text-xs text-[var(--ov-muted)]">
            {t('explorer.selection_budget')}
          </div>
        )}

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
                {viewMode === 'list' && (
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
                )}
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
                  canWrite={canWrite}
                  cutUris={cutUris}
                  dropTargetUri={dropTargetUri}
                  onItemDragStart={handleItemDragStart}
                  onItemDragEnd={handleItemDragEnd}
                  onFolderDragOver={handleFolderItemDragOver}
                  onFolderDragLeave={handleTargetDragLeave}
                  onFolderDrop={handleFolderItemDrop}
                  onSurfaceDragOver={(e) => handleTargetDragOver(uri, e)}
                  onSurfaceDragLeave={handleTargetDragLeave}
                  onSurfaceDrop={(e) => handleTargetDrop(uri, e)}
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
                onHidePreview={togglePreviewHidden}
              />
            </>
          )}
        </div>

        <ViewerStatusItems>
        <div role="status" className="flex min-w-0 flex-1 flex-nowrap items-center justify-between gap-2 text-[11px]">
          {searching ? (
            <div ref={setSearchStatusTarget} className="flex min-w-0 items-center gap-2 overflow-hidden" />
          ) : (
            <div className="flex min-w-0 items-center gap-2 overflow-hidden">
              {meta && (
                <span className="ov-num shrink-0">
                  {t('explorer.showing', { shown: viewTotal, total: meta.total_known })}
                </span>
              )}
              <span className="ov-num min-w-0 truncate">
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
          )}
          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              aria-pressed={autoRefresh}
              data-testid="explorer-auto-refresh"
              onClick={() => {
                autoRefreshRef.current = !autoRefresh;
                setAutoRefresh(!autoRefresh);
                saveLayoutPrefs();
                if (!autoRefresh) void refresh();
              }}
              className={`ov-btn-ghost ov-num h-5 px-2 text-[11px] ${
                autoRefresh ? 'text-[var(--ov-fg)]' : 'text-[var(--ov-muted)]'
              }`}
            >
              {t(autoRefresh ? 'explorer.auto_refresh_on' : 'explorer.auto_refresh_off')}
              {updatedAt !== null && ` · ${t('explorer.auto_refresh_updated', { time: formatClock(updatedAt, locale) })}`}
            </button>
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
              ref={collectionPanel.triggerRef}
              aria-expanded={collectionOpen}
              aria-controls={collectionOpen ? collectionPanel.panelId : undefined}
              aria-haspopup="dialog"
              data-testid="explorer-collection-toggle"
              onClick={() => setCollectionOpen(open => !open)}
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
        </ViewerStatusItems>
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
