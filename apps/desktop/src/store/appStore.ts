import { create } from 'zustand';
import type { DocIdentity } from '../generated/core';
import type { ResourceMutatedEvent } from '../services/resourceMutationBus';
import type {
  AdSlotConfig,
  AnchorCoordinate,
  AppErrorPayload,
  DocOpenResponse,
  EntitlementStatus,
  RecentFileSummary,
} from '../types/core';
import { formatResourceUriLocation } from '../utils/resourceUri';
import {
  removeHomeFavorite,
  toggleHomeFavorite,
  toggleHomeFavoritePinned,
  type HomeFavoriteEntry,
} from '../utils/favorites';
import type { ShortcutOverrides } from '../utils/customShortcuts';
import { allocateViewId, type ViewBinding } from '../utils/viewIdentity';
import {
  emptyPreviousLocation,
  noteActivation,
  previousTarget,
  pruneLocations,
  type LocationRef,
  type PreviousLocationState,
} from '../components/explorer/previousLocation';
import {
  fileDisplayName,
  parentOfFileUri,
  relocateUriOnMutation,
  sameDirectoryUri,
  uriMatchesMutation,
} from '../utils/directoryUri';

export type ThemeId = 'light' | 'paper' | 'sepia' | 'dark';
export type ThemePreference = 'system' | ThemeId;
export type DefaultViewportFitMode = 'auto' | 'fit_width' | 'fit_page' | 'actual_size';
export type TocSide = 'left' | 'right';

const MAX_CLOSED_TAB_HISTORY = 20;

export function resolveSystemTheme(): ThemeId {
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }
  return 'light';
}

export function resolveThemePreference(pref: ThemePreference): ThemeId {
  return pref === 'system' ? resolveSystemTheme() : pref;
}

function partitionPinnedTabs(tabs: DocOpenResponse[], pinnedDocIds: number[]): DocOpenResponse[] {
  if (pinnedDocIds.length === 0) return tabs;
  const pinnedSet = new Set(pinnedDocIds);
  const pinned: DocOpenResponse[] = [];
  const regular: DocOpenResponse[] = [];
  for (const tab of tabs) {
    if (pinnedSet.has(tab.doc_id)) pinned.push(tab);
    else regular.push(tab);
  }
  return [...pinned, ...regular];
}

/** Derived `pinnedUris` for the `workspace_session` snapshot: one entry per
 *  pinned instance (WS-04), so a repeated URI records how many instances of
 *  that file were pinned. Restoring maps each occurrence to the next
 *  still-unpinned instance of the URI (see `setPinnedUris`). */
function derivePinnedUris(tabs: DocOpenResponse[], pinnedDocIds: number[]): string[] {
  const pinnedSet = new Set(pinnedDocIds);
  return tabs.filter((tab) => pinnedSet.has(tab.doc_id)).map((tab) => tab.uri);
}

/** 1-based instance number when the same URI is open more than once, else null. */
export function duplicateInstanceIndex(
  tabs: readonly { doc_id: number; uri: string }[],
  docId: number,
): number | null {
  const target = tabs.find((tab) => tab.doc_id === docId);
  if (!target) return null;
  const sameUri = tabs.filter((tab) => tab.uri === target.uri);
  if (sameUri.length < 2) return null;
  return sameUri.findIndex((tab) => tab.doc_id === docId) + 1;
}

/** One closed tab, restorable with its own view state (WS-04 / ADR-008 #24).
 *  `wasDuplicate` marks an instance closed while another instance of the same
 *  URI stayed open, so reopening must not be deduplicated into that instance. */
export interface ClosedTabEntry {
  uri: string;
  viewState: Record<string, unknown> | null;
  anchor: AnchorCoordinate | null;
  zoomScale: number;
  wasDuplicate: boolean;
}

let nextDormantDocId = -1;

export function allocateDormantDocId(): number {
  const id = nextDormantDocId;
  nextDormantDocId -= 1;
  return id;
}

function inferViewerKindFromExt(ext: string): string {
  switch (ext) {
    case 'pdf':
      return 'pdf';
    case 'epub':
      return 'epub';
    case 'docx':
    case 'xlsx':
    case 'xlsm':
    case 'xlsb':
    case 'xls':
    case 'ods':
    case 'pptx':
    case 'doc':
    case 'ppt':
      return 'office';
    case 'png':
    case 'jpg':
    case 'jpeg':
    case 'webp':
    case 'gif':
    case 'bmp':
    case 'ico':
    case 'tif':
    case 'tiff':
    case 'svg':
    case 'avif':
      return 'image';
    default:
      return 'text';
  }
}

export function createDormantTabPlaceholder(uri: string, dormantDocId: number): DocOpenResponse {
  const title = formatResourceUriLocation(uri).fileName || uri;
  const dotIdx = title.lastIndexOf('.');
  const ext = dotIdx >= 0 ? title.slice(dotIdx + 1).toLowerCase() : '';
  return {
    doc_id: dormantDocId,
    file_id: `dormant:${uri}`,
    fast_fingerprint: '',
    canonical_key: null,
    identity_verified: false,
    uri,
    viewer_kind: inferViewerKindFromExt(ext),
    capabilities: {
      read: true,
      search: false,
      outline: false,
      text_extract: false,
      edit: false,
      export: false,
    },
    last_anchor: null,
    zoom_scale: 1,
    view_state: null,
    metadata: {
      title,
      mime_or_ext: ext,
      size_bytes: null,
    },
    open_ms: 0,
  };
}

export type ShellErrorRetryKind = 'open' | 'wake' | 'reload' | 'close' | 'pick' | 'pick_directory';

/** A shell-level error the banner can act on: retry the failed operation,
 *  reveal the file, or open it with the default app. */
export interface ShellError extends AppErrorPayload {
  id: number;
  uri?: string;
  docId?: number;
  retryKind?: ShellErrorRetryKind;
}

export type ShellErrorInput = AppErrorPayload & {
  uri?: string;
  docId?: number;
  retryKind?: ShellErrorRetryKind;
};

let nextShellErrorId = 1;

export interface DirectoryTab {
  /** Directory view identity in its own key space; never a doc_id. */
  viewId: string;
  /** Canonical directory URI. */
  uri: string;
  /** EXP-05: pinned against accidental close (middle-click / close btn). */
  pinned?: boolean;
  /** EXP-05: locked root; leaving it opens a new directory tab. */
  lockedRootUri?: string | null;
}

export interface ClosedDirectoryTab {
  uri: string;
  lockedRootUri: string | null;
}

/** EXP-05: where a formal document was opened from (return-to-source). */
export interface DocSource {
  viewId: string;
  uri: string;
}

export interface LocateRequest {
  viewId: string;
  /** Position key (raw item name) to select in the directory. */
  key: string;
  seq: number;
}

/** Normalized bar order: recorded open order for surviving views, then
 *  any views missing from it (restored documents) in tab order. */
export function normalizedViewOrder(state: {
  tabs: readonly Pick<DocOpenResponse, 'doc_id'>[];
  directoryTabs: DirectoryTab[];
  viewOrder: ViewRef[];
}): ViewRef[] {
  const docs = new Set(state.tabs.map(tab => tab.doc_id));
  const dirs = new Set(state.directoryTabs.map(tab => tab.viewId));
  const order = state.viewOrder.filter(ref =>
    ref.kind === 'document' ? docs.delete(ref.docId) : dirs.delete(ref.viewId),
  );
  for (const docId of docs) order.push({ kind: 'document', docId });
  for (const viewId of dirs) order.push({ kind: 'directory', viewId });
  return order;
}

/** Visual bar order is a projection, not a second persisted ordering. Both
 * documents and folders share the leading pinned partition. */
export function displayViewOrder(state: Parameters<typeof normalizedViewOrder>[0] & {
  pinnedDocIds?: readonly number[];
}): ViewRef[] {
  const order = normalizedViewOrder(state);
  const pinnedDocs = new Set(state.pinnedDocIds ?? []);
  const pinnedDirs = new Set(state.directoryTabs.filter(tab => tab.pinned).map(tab => tab.viewId));
  const pinned = (ref: ViewRef) => ref.kind === 'document' ? pinnedDocs.has(ref.docId) : pinnedDirs.has(ref.viewId);
  return [...order.filter(pinned), ...order.filter(ref => !pinned(ref))];
}

export function tabViewKey(ref: ViewRef): string {
  return ref.kind === 'document' ? `doc-${ref.docId}` : `dir-${ref.viewId}`;
}

function syncDocumentViewOrder(
  state: Pick<AppState, 'tabs' | 'directoryTabs' | 'viewOrder'>,
  nextTabs: DocOpenResponse[],
): ViewRef[] {
  const docQueue = nextTabs.map((t) => t.doc_id);
  let docIdx = 0;
  return normalizedViewOrder(state).map((ref) =>
    ref.kind === 'document'
      ? { kind: 'document' as const, docId: docQueue[docIdx++] }
      : ref,
  );
}

/** EXP-32: a file opened from a folder joins that folder's group in the bar
 *  instead of the far end. Pinned documents keep the leading document slots. */
function placeOpenedDocument(state: AppState, doc: DocOpenResponse, source?: DocSource): Pick<AppState, 'tabs' | 'viewOrder'> {
  const order = normalizedViewOrder(state);
  const ref: ViewRef = { kind: 'document', docId: doc.doc_id };
  const sourceAt = source
    ? order.findIndex((view) => view.kind === 'directory' && view.viewId === source.viewId)
    : -1;
  if (!source || sourceAt < 0) {
    return {
      tabs: partitionPinnedTabs([...state.tabs, doc], state.pinnedDocIds),
      viewOrder: [...order, ref],
    };
  }
  const byId = new Map([...state.tabs, doc].map((tab) => [tab.doc_id, tab]));
  let at = sourceAt + 1;
  while (at < order.length) {
    const next = order[at];
    if (next.kind !== 'document') break;
    if (state.docSources[state.viewBindings[next.docId]?.viewId]?.viewId !== source.viewId) break;
    at += 1;
  }
  order.forEach((view, index) => {
    if (view.kind === 'document' && state.pinnedDocIds.includes(view.docId)) at = Math.max(at, index + 1);
  });
  order.splice(at, 0, ref);
  return {
    viewOrder: order,
    tabs: order.flatMap((view) => {
      const tab = view.kind === 'document' ? byId.get(view.docId) : undefined;
      return tab ? [tab] : [];
    }),
  };
}

export type ViewRef =
  | { kind: 'document'; docId: number }
  | { kind: 'directory'; viewId: string };

/** Route commands and save focus using the foreground pane. */
export function focusedView(state: Pick<AppState,
  'focusedPane' | 'activeDocId' | 'activeDirectoryViewId' | 'secondaryDocId' | 'secondaryDirectoryViewId'
>): ViewRef | null {
  if (state.focusedPane === 'secondary') {
    if (state.secondaryDirectoryViewId) return { kind: 'directory', viewId: state.secondaryDirectoryViewId };
    if (state.secondaryDocId !== null) return { kind: 'document', docId: state.secondaryDocId };
  }
  if (state.activeDirectoryViewId) return { kind: 'directory', viewId: state.activeDirectoryViewId };
  return state.activeDocId === null ? null : { kind: 'document', docId: state.activeDocId };
}

export interface AppState {
  tabs: DocOpenResponse[];
  /** Directory tabs have their own snapshot entries, without document IDs. */
  directoryTabs: DirectoryTab[];
  /** While a directory is active, activeDocId keeps the previous document. */
  activeDirectoryViewId: string | null;
  /** Open order across documents and directories. */
  viewOrder: ViewRef[];
  /** EXP-05a previous-location round trip, by stable view identity. */
  previousLocation: PreviousLocationState;
  /** EXP-05: session-only closed directory tabs for reopen. */
  closedDirectoryTabs: ClosedDirectoryTab[];
  /** Stable reading view ID -> source directory view, local to this workspace. */
  docSources: Record<string, DocSource>;
  /** EXP-05: pending explorer.locate selection. */
  locateRequest: LocateRequest | null;
  activeDocId: number | null;
  /** Stable view identity & generation per currently bound `doc_id` (WS-05 / ADR-012). */
  viewBindings: Record<number, ViewBinding>;
  activeViewId: string | null;
  /** Cross-document split-pane layout (WS-02): always two distinct open documents when active. */
  secondaryDocId: number | null;
  /** EXP-12: secondary pane directory view (mutually exclusive with
   *  secondaryDocId). Each directory view keeps its own selection,
   *  history, focus and single active preview budget. */
  secondaryDirectoryViewId: string | null;
  splitRatio: number;
  focusedPane: 'primary' | 'secondary';
  viewerStates: Record<number, Record<string, unknown>>;
  /** Bumped when background hashing merges/splits a document identity;
   * bookmark/anchor consumers reload when their doc's revision changes. */
  identityRevisions: Record<number, number>;
  docStartPerf: Record<number, number>;
  recentFiles: RecentFileSummary[];
  /** Long-lived home favorites & pinned files (independent from session `pinnedUris`). */
  favorites: HomeFavoriteEntry[];
  /** Favorite URIs whose most recent explicit open attempt failed. */
  unavailableFavoriteUris: string[];
  /** Effective rendered theme (`light | paper | sepia | dark`). */
  theme: ThemeId;
  /** User preference (`system` follows OS light/dark automatically). */
  themePreference: ThemePreference;
  locale: string;
  defaultFitMode: DefaultViewportFitMode;
  pdfLosslessRender: boolean;
  tocSide: TocSide;
  setTocSide: (side: TocSide) => void;
  entitlement: EntitlementStatus;
  adConfig: AdSlotConfig;
  adDelayElapsed: boolean;
  lastError: ShellError | null;
  /** Every shell error still on screen; a new failure never silently
   *  overwrites an earlier one the user has not seen. */
  shellErrors: ShellError[];
  /** Wake-up failures by dormant/hibernated doc id: the tab stays as a
   *  placeholder the user can retry, reveal, or remove. */
  wakeErrors: Record<number, AppErrorPayload>;
  zenMode: boolean;
  alwaysOnTop: boolean;
  /** Pinned tab instances by doc_id (WS-04: same-URI instances pin independently). */
  pinnedDocIds: number[];
  /** Derived from `pinnedDocIds` (one entry per pinned instance) for snapshots. */
  pinnedUris: string[];
  /** Closed-tab history, most recent last, capped at 20 (WS-04). */
  closedTabs: ClosedTabEntry[];
  /** Derived URIs of `closedTabs`, kept for count/compat consumers. */
  closedTabUris: string[];
  trayHibernated: boolean;
  hibernatedDocIds: number[];
  protectedDocIds: number[];
  snapshotTriggerSeq: number;
  setLocale: (locale: string) => void;
  setTheme: (theme: ThemeId) => void;
  setThemePreference: (pref: ThemePreference) => void;
  syncSystemTheme: () => void;
  setDefaultFitMode: (mode: DefaultViewportFitMode) => void;
  setPdfLosslessRender: (lossless: boolean) => void;
  setZenMode: (enabled: boolean) => void;
  setAlwaysOnTop: (enabled: boolean) => void;
  setPinnedUris: (uris: string[]) => void;
  togglePinTab: (docId: number) => void;
  pushClosedTab: (entry: ClosedTabEntry) => void;
  popClosedTab: () => ClosedTabEntry | null;
  clearClosedTabs: () => void;
  setTrayHibernated: (hibernated: boolean) => void;
  markDocHibernated: (docId: number) => void;
  clearDocHibernated: (docId: number) => void;
  markDocProtected: (docId: number) => void;
  requestSnapshot: () => void;
  /** Custom remapped shell shortcuts persisted under `shortcuts.overrides` (KEY-02). */
  shortcutOverrides: ShortcutOverrides;
  setShortcutOverrides: (next: ShortcutOverrides) => void;
  setRecentFiles: (items: RecentFileSummary[]) => void;
  setFavorites: (items: HomeFavoriteEntry[]) => void;
  toggleFavorite: (input: { uri: string; displayName?: string; ext?: string }) => HomeFavoriteEntry[];
  toggleFavoritePinned: (uri: string) => HomeFavoriteEntry[];
  removeFavorite: (uri: string) => HomeFavoriteEntry[];
  markFavoriteUnavailable: (uri: string, unavailable: boolean) => void;
  setEntitlement: (status: EntitlementStatus) => void;
  setAdConfig: (cfg: AdSlotConfig) => void;
  setAdDelayElapsed: (ready: boolean) => void;
  setLastError: (err: ShellErrorInput | null) => void;
  dismissShellError: (id: number) => void;
  clearShellErrorsForUri: (uri: string) => void;
  clearShellErrorsForDocId: (docId: number) => void;
  setWakeError: (docId: number, err: AppErrorPayload | null) => void;
  openTab: (
    doc: DocOpenResponse,
    options?: {
      activate?: boolean;
      viewId?: string;
      source?: DocSource;
      /** WS-04: insert even when another instance of the same URI is open. */
      allowDuplicate?: boolean;
      /** WS-04: show the new instance in the secondary split pane. */
      openInSecondary?: boolean;
    },
  ) => boolean;
  appendDormantTabs: (dormantTabs: DocOpenResponse[], options?: { activateDocId?: number | null }) => void;
  restoreSessionTabs: (orderedTabs: DocOpenResponse[], activeDocId: number | null, dormantIds: number[]) => number[];
  replaceTab: (
    oldDocId: number,
    newDoc: DocOpenResponse,
    options?: { viewerState?: Record<string, unknown>; allowDuplicate?: boolean },
  ) => boolean;
  selectTab: (docId: number | null) => void;
  openDirectoryTab: (uri: string, options?: { activate?: boolean }) => string;
  togglePinDirectoryTab: (viewId: string) => void;
  toggleLockDirectoryTab: (viewId: string) => void;
  reopenClosedDirectoryTab: () => boolean;
  reorderView: (ref: ViewRef, toIndex: number) => void;
  setDocSource: (docId: number, source: DocSource) => void;
  /** explorer.return_to_source: activate the source directory view. */
  returnToSource: (docId: number) => boolean;
  /** explorer.locate: open the document's directory, select the file. */
  locateInExplorer: (docUri: string) => boolean;
  /** EXP-10: Ctrl+K loaded file — switch to its directory tab and locate. */
  locateLoadedFile: (viewId: string, key: string) => boolean;
  /** explorer.previous_location: swap to the previous valid location. */
  goPreviousLocation: () => boolean;
  selectDirectoryTab: (viewId: string) => void;
  closeDirectoryTab: (viewId: string) => void;
  navigateDirectoryTab: (viewId: string, uri: string) => void;
  toggleSplit: () => void;
  setSecondaryDoc: (docId: number | null) => void;
  /** EXP-12: put a directory view in the secondary pane. */
  setSecondaryDirectory: (viewId: string | null) => void;
  /** EXP-12: open/reuse a directory in an explicit target pane. When
   *  two documents are split, the chosen pane's view is replaced and
   *  its tab is retained. */
  openDirectoryInPane: (uri: string, pane: 'primary' | 'secondary') => string;
  /** Fills both panes at once, whatever was split before. False (and no
   *  change) when a view is gone or both are the same one. */
  showSideBySide: (left: ViewRef, right: ViewRef) => boolean;
  focusPane: (pane: 'primary' | 'secondary') => void;
  /** While split, sends the next open to the pane that does not show this document. */
  focusPaneBeside: (docId: number) => void;
  /** Shows an open document next to the focused view, splitting the window if needed. */
  showDocBeside: (docId: number) => void;
  swapSplitPanes: () => void;
  setSplitRatio: (ratio: number) => void;
  exitSplit: () => void;
  closeTab: (docId: number) => void;
  reorderTab: (fromDocId: number, toIndex: number) => void;
  setViewerState: (docId: number, viewState: Record<string, unknown>) => void;
  setDocStartPerf: (docId: number, startPerfMs: number) => void;
  consumeDocStartPerf: (docId: number) => number | undefined;
  updateTabOpenMs: (docId: number, openMs: number) => void;
  updateTabAnchor: (docId: number, anchor: AnchorCoordinate) => void;
  updateTabViewState: (
    docId: number,
    viewState: Record<string, unknown>,
    zoomScale?: number,
  ) => void;
  confirmIdentity: (identity: DocIdentity) => void;
  /** P2-03 / ADR-023: hot-rebind open tabs/directories on rename/move, and
   *  identify live tabs affected by deletion without closing them. */
  applyResourceMutation: (evt: ResourceMutatedEvent) => {
    updatedDocIds: number[];
    deletedDocIds: number[];
    updatedDirViewIds: string[];
    deletedDirViewIds: string[];
  };
}

function locationIsValid(state: AppState, ref: LocationRef): boolean {
  if (ref.kind === 'directory') {
    return state.directoryTabs.some((tab) => tab.viewId === ref.viewId);
  }
  return Object.values(state.viewBindings).some(
    (binding) =>
      binding.viewId === ref.viewId &&
      state.tabs.some((tab) => tab.doc_id === binding.docId && !tab.preview),
  );
}

/** The foreground location after an action, or null (home / preview). */
function foregroundLocation(state: AppState): LocationRef | null {
  const view = focusedView(state);
  if (!view || view.kind === 'directory') return view;
  const tab = state.tabs.find((tb) => tb.doc_id === view.docId);
  if (!tab || tab.preview) return null;
  const viewId = state.viewBindings[view.docId]?.viewId;
  return viewId ? { kind: 'document', viewId } : null;
}

type StoreGet = () => AppState;
type StoreSet = (partial: Partial<AppState>) => void;

/** EXP-05a: record the foreground location after a foreground action. */
function recordForeground(get: StoreGet, set: StoreSet): void {
  const state = get();
  const fg = foregroundLocation(state);
  if (!fg) return;
  const next = noteActivation(state.previousLocation, fg);
  if (next !== state.previousLocation) set({ previousLocation: next });
}

/** EXP-05a: after a close, drop dead references, then record fallback. */
function pruneAndRecord(get: StoreGet, set: StoreSet): void {
  const state = get();
  const pruned = pruneLocations(state.previousLocation, (ref) =>
    locationIsValid(state, ref),
  );
  if (pruned !== state.previousLocation) set({ previousLocation: pruned });
  recordForeground(get, set);
}

export const useAppStore = create<AppState>((set, get) => ({
  tabs: [],
  directoryTabs: [],
  activeDirectoryViewId: null,
  viewOrder: [],
  previousLocation: emptyPreviousLocation,
  closedDirectoryTabs: [],
  docSources: {},
  locateRequest: null,
  activeDocId: null,
  viewBindings: {},
  activeViewId: null,
  secondaryDocId: null,
  secondaryDirectoryViewId: null,
  splitRatio: 0.5,
  focusedPane: 'primary',
  viewerStates: {},
  identityRevisions: {},
  docStartPerf: {},
  recentFiles: [],
  favorites: [],
  unavailableFavoriteUris: [],
  shortcutOverrides: {},
  theme: 'light',
  themePreference: 'light',
  locale: 'en',
  defaultFitMode: 'auto',
  pdfLosslessRender: false,
  tocSide: 'left',
  // Writes that change nothing return the current state: Zustand then notifies no subscriber.
  setTocSide: (tocSide) => set((s) => (s.tocSide === tocSide ? s : { tocSide })),
  entitlement: { tier: 'free', offline_grace_active: false },
  adConfig: { enabled: false, delay_ms: 1500, consent_required: true, payload_ready: false },
  adDelayElapsed: false,
  lastError: null,
  shellErrors: [],
  wakeErrors: {},
  zenMode: false,
  alwaysOnTop: false,
  pinnedDocIds: [],
  pinnedUris: [],
  closedTabs: [],
  closedTabUris: [],
  trayHibernated: false,
  hibernatedDocIds: [],
  protectedDocIds: [],
  snapshotTriggerSeq: 0,

  setLocale: (locale) => set((s) => (s.locale === locale ? s : { locale })),
  setTheme: (theme) => {
    if (typeof document !== 'undefined') {
      document.documentElement.setAttribute('data-theme', theme);
    }
    set((s) =>
      s.theme === theme && s.themePreference === theme
        ? s
        : { theme, themePreference: theme },
    );
  },
  setThemePreference: (themePreference) => {
    const resolved = resolveThemePreference(themePreference);
    if (typeof document !== 'undefined') {
      document.documentElement.setAttribute('data-theme', resolved);
    }
    set((s) =>
      s.theme === resolved && s.themePreference === themePreference
        ? s
        : { theme: resolved, themePreference },
    );
  },
  syncSystemTheme: () =>
    set((s) => {
      if (s.themePreference !== 'system') return s;
      const resolved = resolveSystemTheme();
      if (typeof document !== 'undefined') {
        document.documentElement.setAttribute('data-theme', resolved);
      }
      return s.theme === resolved ? s : { theme: resolved };
    }),
  setDefaultFitMode: (defaultFitMode) =>
    set((s) => (s.defaultFitMode === defaultFitMode ? s : { defaultFitMode })),
  setPdfLosslessRender: (pdfLosslessRender) =>
    set((s) => (s.pdfLosslessRender === pdfLosslessRender ? s : { pdfLosslessRender })),
  setZenMode: (zenMode) => set((s) => (s.zenMode === zenMode ? s : { zenMode })),
  setAlwaysOnTop: (alwaysOnTop) =>
    set((s) => (s.alwaysOnTop === alwaysOnTop ? s : { alwaysOnTop })),
  setPinnedUris: (uris) =>
    set((s) => {
      // Snapshot restore: each URI occurrence pins the next still-unpinned
      // instance of that URI, so [uri] pins only the first of two instances
      // and [uri, uri] pins both. Occurrences without an instance are dropped.
      const pinnedDocIds: number[] = [];
      for (const uri of uris) {
        const instance = s.tabs.find(
          (tab) => tab.uri === uri && !pinnedDocIds.includes(tab.doc_id),
        );
        if (instance) pinnedDocIds.push(instance.doc_id);
      }
      const tabs = partitionPinnedTabs(s.tabs, pinnedDocIds);
      return {
        pinnedDocIds,
        pinnedUris: derivePinnedUris(tabs, pinnedDocIds),
        tabs,
        viewOrder: syncDocumentViewOrder(s, tabs),
      };
    }),
  togglePinTab: (docId) =>
    set((s) => {
      if (!s.tabs.some((tab) => tab.doc_id === docId)) return s;
      const pinnedDocIds = s.pinnedDocIds.includes(docId)
        ? s.pinnedDocIds.filter((id) => id !== docId)
        : [...s.pinnedDocIds, docId];
      const tabs = partitionPinnedTabs(s.tabs, pinnedDocIds);
      return {
        pinnedDocIds,
        pinnedUris: derivePinnedUris(tabs, pinnedDocIds),
        tabs,
        viewOrder: syncDocumentViewOrder(s, tabs),
      };
    }),
  pushClosedTab: (entry) =>
    set((s) => {
      if (!entry.uri) return s;
      const closedTabs = [...s.closedTabs, entry].slice(-MAX_CLOSED_TAB_HISTORY);
      return { closedTabs, closedTabUris: closedTabs.map((e) => e.uri) };
    }),
  popClosedTab: () => {
    let popped: ClosedTabEntry | null = null;
    set((s) => {
      if (s.closedTabs.length === 0) return s;
      const openUris = new Set(s.tabs.map((t) => t.uri));
      const next = [...s.closedTabs];
      while (next.length > 0) {
        const candidate = next.pop()!;
        // A duplicate instance reopens alongside the surviving instance;
        // a plain entry whose URI is already open again is stale.
        if (candidate.wasDuplicate || !openUris.has(candidate.uri)) {
          popped = candidate;
          break;
        }
      }
      return { closedTabs: next, closedTabUris: next.map((e) => e.uri) };
    });
    return popped;
  },
  clearClosedTabs: () =>
    set((s) =>
      s.closedTabs.length === 0 ? s : { closedTabs: [], closedTabUris: [] },
    ),
  setTrayHibernated: (trayHibernated) =>
    set((s) => (s.trayHibernated === trayHibernated ? s : { trayHibernated })),
  markDocHibernated: (docId) =>
    set((s) =>
      s.hibernatedDocIds.includes(docId)
        ? s
        : { hibernatedDocIds: [...s.hibernatedDocIds, docId] },
    ),
  clearDocHibernated: (docId) =>
    set((s) =>
      s.hibernatedDocIds.includes(docId)
        ? { hibernatedDocIds: s.hibernatedDocIds.filter((id) => id !== docId) }
        : s,
    ),
  markDocProtected: (docId) =>
    set((s) =>
      s.protectedDocIds.includes(docId) ? s : { protectedDocIds: [...s.protectedDocIds, docId] },
    ),
  requestSnapshot: () => set((s) => ({ snapshotTriggerSeq: s.snapshotTriggerSeq + 1 })),
  setShortcutOverrides: (shortcutOverrides) => set({ shortcutOverrides }),
  setRecentFiles: (recentFiles) => set({ recentFiles }),
  setFavorites: (favorites) => set((s) => ({
    favorites,
    unavailableFavoriteUris: s.unavailableFavoriteUris.filter((uri) =>
      favorites.some((f) => f.uri === uri),
    ),
  })),
  toggleFavorite: (input) => {
    let updated: HomeFavoriteEntry[] = [];
    set((s) => {
      updated = toggleHomeFavorite(s.favorites, input);
      const removed = !updated.some((f) => f.uri === input.uri);
      return {
        favorites: updated,
        unavailableFavoriteUris: removed
          ? s.unavailableFavoriteUris.filter((u) => u !== input.uri)
          : s.unavailableFavoriteUris,
      };
    });
    return updated;
  },
  toggleFavoritePinned: (uri) => {
    let updated: HomeFavoriteEntry[] = [];
    set((s) => {
      updated = toggleHomeFavoritePinned(s.favorites, uri);
      return { favorites: updated };
    });
    return updated;
  },
  removeFavorite: (uri) => {
    let updated: HomeFavoriteEntry[] = [];
    set((s) => {
      updated = removeHomeFavorite(s.favorites, uri);
      return {
        favorites: updated,
        unavailableFavoriteUris: s.unavailableFavoriteUris.filter((u) => u !== uri),
      };
    });
    return updated;
  },
  markFavoriteUnavailable: (uri, unavailable) =>
    set((s) => {
      const exists = s.unavailableFavoriteUris.includes(uri);
      if (unavailable && !exists && s.favorites.some((f) => f.uri === uri)) {
        return { unavailableFavoriteUris: [...s.unavailableFavoriteUris, uri] };
      }
      if (!unavailable && exists) {
        return { unavailableFavoriteUris: s.unavailableFavoriteUris.filter((u) => u !== uri) };
      }
      return s;
    }),
  setEntitlement: (entitlement) => set({ entitlement }),
  setAdConfig: (adConfig) => set({ adConfig }),
  setAdDelayElapsed: (adDelayElapsed) =>
    set((s) => (s.adDelayElapsed === adDelayElapsed ? s : { adDelayElapsed })),
  setLastError: (err) =>
    set((s) => {
      if (err === null) {
        return s.lastError === null && s.shellErrors.length === 0
          ? s
          : { lastError: null, shellErrors: [] };
      }
      const entry: ShellError = { ...err, id: nextShellErrorId++ };
      const rest = s.shellErrors.filter(
        (e) => !(e.code === entry.code && e.uri === entry.uri && e.retryKind === entry.retryKind),
      );
      const shellErrors = [...rest, entry].slice(-5);
      return { lastError: entry, shellErrors };
    }),
  dismissShellError: (id) =>
    set((s) => {
      if (!s.shellErrors.some((e) => e.id === id)) return s;
      const shellErrors = s.shellErrors.filter((e) => e.id !== id);
      return {
        shellErrors,
        lastError: shellErrors.length > 0 ? shellErrors[shellErrors.length - 1] : null,
      };
    }),
  clearShellErrorsForUri: (uri) =>
    set((s) => {
      if (!s.shellErrors.some((e) => e.uri === uri)) return s;
      const shellErrors = s.shellErrors.filter((e) => e.uri !== uri);
      return {
        shellErrors,
        lastError: shellErrors.length > 0 ? shellErrors[shellErrors.length - 1] : null,
      };
    }),
  clearShellErrorsForDocId: (docId) =>
    set((s) => {
      if (!s.shellErrors.some((e) => e.docId === docId)) return s;
      const shellErrors = s.shellErrors.filter((e) => e.docId !== docId);
      return {
        shellErrors,
        lastError: shellErrors.length > 0 ? shellErrors[shellErrors.length - 1] : null,
      };
    }),
  setWakeError: (docId, err) =>
    set((s) => {
      if (err === null) {
        if (!(docId in s.wakeErrors)) return s;
        const { [docId]: _cleared, ...rest } = s.wakeErrors;
        return { wakeErrors: rest };
      }
      return { wakeErrors: { ...s.wakeErrors, [docId]: err } };
    }),

  openTab: (doc, options) => {
    let inserted = false;
    set((state) => {
      const activate = options?.activate ?? true;
      const allowDuplicate = options?.allowDuplicate ?? false;
      // The same live session can never occupy two tabs.
      if (state.tabs.some((t) => t.doc_id === doc.doc_id)) return state;
      const existing = state.tabs.find((t) => t.uri === doc.uri);
      if (existing && !allowDuplicate) {
        if (!activate) return state;
        if (options?.openInSecondary && existing.doc_id !== state.activeDocId) {
          return { secondaryDocId: existing.doc_id, secondaryDirectoryViewId: null, focusedPane: 'secondary' as const };
        }
        if (state.secondaryDocId !== null) {
          if (existing.doc_id === state.activeDocId) return { focusedPane: 'primary', activeDirectoryViewId: null };
          if (existing.doc_id === state.secondaryDocId) return { focusedPane: 'secondary', activeDirectoryViewId: null };
          if (state.focusedPane === 'secondary') return { secondaryDocId: existing.doc_id, secondaryDirectoryViewId: null };
        }
        return state.activeDocId === existing.doc_id
          ? state
          : { activeDocId: existing.doc_id, activeViewId: state.viewBindings[existing.doc_id]?.viewId ?? null };
      }
      // Ephemeral memory snapshots exist exactly once; never duplicate them.
      if (existing && doc.uri.toLowerCase().startsWith('memory://')) return state;
      inserted = true;
      const binding: ViewBinding = {
        viewId: options?.viewId ?? allocateViewId(),
        docId: doc.doc_id,
        bindingGeneration: 1,
      };
      const nextBindings = { ...state.viewBindings, [doc.doc_id]: binding };
      const openSecondary =
        activate &&
        (state.activeDocId !== null || state.activeDirectoryViewId !== null) &&
        (options?.openInSecondary === true ||
          ((state.secondaryDocId !== null || state.secondaryDirectoryViewId !== null) && state.focusedPane === 'secondary'));
      const nextActive = activate && !openSecondary ? doc.doc_id : (state.activeDocId ?? doc.doc_id);
      // A plain open consumes closed-history entries for the URI; a duplicate
      // open leaves other instances' entries restorable.
      const closedTabs = allowDuplicate
        ? state.closedTabs
        : state.closedTabs.filter((e) => e.uri !== doc.uri);
      const source = !doc.preview && state.directoryTabs.some(t => t.viewId === options?.source?.viewId)
        ? options?.source : undefined;
      return {
        ...placeOpenedDocument(state, doc, source),
        docSources: source ? { ...state.docSources, [binding.viewId]: source } : state.docSources,
        activeDirectoryViewId: activate && !openSecondary ? null : state.activeDirectoryViewId,
        secondaryDocId: openSecondary ? doc.doc_id : state.secondaryDocId,
        secondaryDirectoryViewId: openSecondary ? null : state.secondaryDirectoryViewId,
        focusedPane: openSecondary ? ('secondary' as const) : state.focusedPane,
        activeDocId: nextActive,
        viewBindings: nextBindings,
        activeViewId: nextActive !== null ? (nextBindings[nextActive]?.viewId ?? null) : null,
        closedTabs,
        closedTabUris: closedTabs.map((e) => e.uri),
      };
    });
    // Background opens (activate:false) and previews never move the
    // previous-location order (EXP-05a).
    if ((options?.activate ?? true) && !doc.preview) recordForeground(get, set);
    return inserted;
  },

  appendDormantTabs: (dormantTabs, options) =>
    set((state) => {
      // Placeholders are instances (WS-04): a duplicate-URI placeholder is a
      // second instance beside the live one, so only the same placeholder id
      // is deduplicated. Callers decide how many instances of a URI to add.
      const existingIds = new Set(state.tabs.map((tb) => tb.doc_id));
      const additions = dormantTabs.filter((tb) => {
        if (existingIds.has(tb.doc_id)) return false;
        existingIds.add(tb.doc_id);
        return true;
      });
      const nextTabs = additions.length === 0 ? state.tabs : [...state.tabs, ...additions];
      const hasTab = (id: number | null | undefined): id is number =>
        id != null && nextTabs.some((tb) => tb.doc_id === id);
      const requestedActive = options?.activateDocId;
      const nextActive =
        requestedActive === null
          ? null
          : hasTab(requestedActive)
            ? requestedActive
            : hasTab(state.activeDocId)
              ? state.activeDocId
              : (nextTabs[0]?.doc_id ?? null);
      if (additions.length === 0) {
        return nextActive !== state.activeDocId ? { activeDocId: nextActive } : state;
      }
      const addedIds = additions.map((tb) => tb.doc_id);
      const nextHibernated = Array.from(new Set([...state.hibernatedDocIds, ...addedIds]));
      const nextBindings = { ...state.viewBindings };
      for (const tb of additions) {
        if (!nextBindings[tb.doc_id]) {
          nextBindings[tb.doc_id] = {
            viewId: allocateViewId(),
            docId: tb.doc_id,
            bindingGeneration: 1,
          };
        }
      }
      return {
        tabs: nextTabs,
        hibernatedDocIds: nextHibernated,
        activeDocId: nextActive,
        viewBindings: nextBindings,
        activeViewId: nextActive !== null ? (nextBindings[nextActive]?.viewId ?? null) : null,
        pinnedUris: derivePinnedUris(nextTabs, state.pinnedDocIds),
      };
    }),

  restoreSessionTabs: (orderedTabs, activeDocId, dormantIds) => {
    const discardedLiveDocIds = new Set<number>();
    set((state) => {
      const dormantSet = new Set(dormantIds);
      const unclaimedByUri = new Map<string, DocOpenResponse[]>();
      for (const tb of state.tabs) {
        const queue = unclaimedByUri.get(tb.uri);
        if (queue) queue.push(tb);
        else unclaimedByUri.set(tb.uri, [tb]);
      }
      const nextTabs: DocOpenResponse[] = [];
      const includedIds = new Set<number>();
      const acceptedDormantIds: number[] = [];
      const include = (tab: DocOpenResponse) => {
        nextTabs.push(tab);
        includedIds.add(tab.doc_id);
        const queue = unclaimedByUri.get(tab.uri);
        const idx = queue?.findIndex((tb) => tb.doc_id === tab.doc_id) ?? -1;
        if (queue && idx >= 0) queue.splice(idx, 1);
      };

      for (const restored of orderedTabs) {
        // The same instance listed twice is still one tab; WS-04 duplicates
        // are distinct doc_ids / placeholder ids and each gets its own tab.
        if (includedIds.has(restored.doc_id) || discardedLiveDocIds.has(restored.doc_id)) {
          continue;
        }
        const existing = state.tabs.find((tb) => tb.doc_id === restored.doc_id);
        if (existing) {
          include(existing);
          continue;
        }
        // An ordered entry first claims an unclaimed live instance of its
        // URI (the entry is then redundant); only occurrences beyond the
        // live count add a new instance.
        const claimed = unclaimedByUri.get(restored.uri)?.shift();
        if (claimed) {
          include(claimed);
          if (!dormantSet.has(restored.doc_id)) {
            discardedLiveDocIds.add(restored.doc_id);
          }
          continue;
        }
        include(restored);
        if (dormantSet.has(restored.doc_id)) {
          acceptedDormantIds.push(restored.doc_id);
        }
      }

      for (const existing of state.tabs) {
        if (!includedIds.has(existing.doc_id)) {
          include(existing);
        }
      }

      const nextTabIds = new Set(nextTabs.map((tb) => tb.doc_id));
      // A repeated snapshot entry may refer to the very session we retained.
      for (const id of nextTabIds) discardedLiveDocIds.delete(id);
      const nextHibernated = Array.from(
        new Set([...state.hibernatedDocIds, ...acceptedDormantIds]),
      ).filter((id) => nextTabIds.has(id));

      const hasTab = (id: number | null | undefined): id is number =>
        id != null && nextTabIds.has(id);
      const nextActive = hasTab(state.activeDocId)
        ? state.activeDocId
        : hasTab(activeDocId)
          ? activeDocId
          : (nextTabs[0]?.doc_id ?? null);
      const nextBindings: Record<number, ViewBinding> = {};
      for (const tb of nextTabs) {
        nextBindings[tb.doc_id] = state.viewBindings[tb.doc_id] ?? {
          viewId: allocateViewId(),
          docId: tb.doc_id,
          bindingGeneration: 1,
        };
      }

      const pinnedDocIds = state.pinnedDocIds.filter((id) => nextTabIds.has(id));
      return {
        tabs: nextTabs,
        hibernatedDocIds: nextHibernated,
        activeDocId: nextActive,
        viewBindings: nextBindings,
        activeViewId: nextActive !== null ? (nextBindings[nextActive]?.viewId ?? null) : null,
        pinnedDocIds,
        pinnedUris: derivePinnedUris(nextTabs, pinnedDocIds),
      };
    });
    return [...discardedLiveDocIds];
  },

  selectTab: (activeDocId) => {
    set((state) => {
      if (activeDocId === null) {
        return {
          activeDocId: null, activeViewId: null, activeDirectoryViewId: null,
          secondaryDocId: null, secondaryDirectoryViewId: null, focusedPane: 'primary',
        };
      }
      if (!state.tabs.some((tb) => tb.doc_id === activeDocId)) return state;
      if (activeDocId === state.secondaryDocId) return { focusedPane: 'secondary' };
      if (activeDocId === state.activeDocId && !state.activeDirectoryViewId) {
        return state.focusedPane === 'primary' ? state : { focusedPane: 'primary' };
      }
      if (state.focusedPane === 'secondary' && (state.secondaryDocId !== null || state.secondaryDirectoryViewId)) {
        return { secondaryDocId: activeDocId, secondaryDirectoryViewId: null };
      }
      return {
        activeDocId,
        activeDirectoryViewId: null,
        focusedPane: 'primary',
        activeViewId: state.viewBindings[activeDocId]?.viewId ?? null,
      };
    });
    recordForeground(get, set);
  },

  openDirectoryTab: (uri, options) => {
    const activate = options?.activate ?? true;
    let viewId = '';
    set((state) => {
      const existing = state.directoryTabs.find((tab) => tab.uri === uri);
      if (existing) {
        viewId = existing.viewId;
        // Background open never steals focus or moves previous location.
        return state;
      }
      viewId = `dir-${allocateViewId()}`;
      return {
        directoryTabs: [...state.directoryTabs, { viewId, uri }],
        viewOrder: [...normalizedViewOrder(state), { kind: 'directory' as const, viewId }],
      };
    });
    if (activate) get().selectDirectoryTab(viewId);
    return viewId;
  },

  togglePinDirectoryTab: (viewId) =>
    set((state) => {
      const target = state.directoryTabs.find((tab) => tab.viewId === viewId);
      if (!target) return state;
      const directoryTabs = state.directoryTabs.map((tab) =>
        tab.viewId === viewId ? { ...tab, pinned: !tab.pinned } : tab,
      );
      if (target.pinned) return { directoryTabs };
      // EXP-32: a pinned folder stays reachable at the start of the bar.
      const pinned = new Set(state.directoryTabs.filter((tab) => tab.pinned).map((tab) => tab.viewId));
      const viewOrder = normalizedViewOrder(state).filter(
        (ref) => !(ref.kind === 'directory' && ref.viewId === viewId),
      );
      let at = 0;
      while (at < viewOrder.length) {
        const ref = viewOrder[at];
        if (ref.kind !== 'directory' || !pinned.has(ref.viewId)) break;
        at += 1;
      }
      viewOrder.splice(at, 0, { kind: 'directory', viewId });
      return { directoryTabs, viewOrder };
    }),

  toggleLockDirectoryTab: (viewId) =>
    set((state) => ({
      directoryTabs: state.directoryTabs.map((tab) =>
        tab.viewId === viewId
          ? { ...tab, lockedRootUri: tab.lockedRootUri ? null : tab.uri }
          : tab,
      ),
    })),

  reopenClosedDirectoryTab: () => {
    const state = get();
    const last = state.closedDirectoryTabs[state.closedDirectoryTabs.length - 1];
    if (!last) return false;
    set({ closedDirectoryTabs: state.closedDirectoryTabs.slice(0, -1) });
    const viewId = get().openDirectoryTab(last.uri);
    if (last.lockedRootUri) {
      set((s) => ({
        directoryTabs: s.directoryTabs.map((tab) =>
          tab.viewId === viewId ? { ...tab, lockedRootUri: last.lockedRootUri } : tab,
        ),
      }));
    }
    return true;
  },

  reorderView: (ref, toIndex) =>
    set((state) => {
      const order = normalizedViewOrder(state);
      const from = order.findIndex((r) =>
        ref.kind === 'document'
          ? r.kind === 'document' && r.docId === ref.docId
          : r.kind === 'directory' && r.viewId === ref.viewId,
      );
      if (from < 0) return state;
      const to = Math.max(0, Math.min(order.length - 1, Math.trunc(toIndex)));
      if (from === to) return { viewOrder: order };
      const [moved] = order.splice(from, 1);
      order.splice(to, 0, moved);
      // Document tab order follows the bar for documents; directory
      // slots stay where the user dragged them.
      const docIds = order
        .filter((r): r is { kind: 'document'; docId: number } => r.kind === 'document')
        .map((r) => r.docId);
      const tabs = [...state.tabs].sort(
        (a, b) => docIds.indexOf(a.doc_id) - docIds.indexOf(b.doc_id),
      );
      return { viewOrder: order, tabs };
    }),

  setDocSource: (docId, source) =>
    set((state) => {
      const id = state.viewBindings[docId]?.viewId;
      if (!id || !state.directoryTabs.some(t => t.viewId === source.viewId)) return state;
      return { docSources: { ...state.docSources, [id]: source } };
    }),

  returnToSource: (docId) => {
    const state = get();
    const docUri = state.tabs.find(t => t.doc_id === docId)?.uri;
    const source = state.docSources[state.viewBindings[docId]?.viewId];
    if (!source || !docUri) return false;
    const tab = state.directoryTabs.find((t) => t.viewId === source.viewId);
    if (!tab) return false; // source closed: never fabricate history
    if (tab.uri !== source.uri) get().navigateDirectoryTab(tab.viewId, source.uri);
    get().selectDirectoryTab(tab.viewId);
    // The saved scene usually still has the file selected. Ask for it anyway: the
    // scene may be gone (history cleared, evicted), and the row must not be lost.
    const parent = parentOfFileUri(docUri);
    if (parent && sameDirectoryUri(parent, source.uri)) {
      get().locateLoadedFile(tab.viewId, fileDisplayName(docUri));
    }
    return true;
  },

  locateInExplorer: (docUri) => {
    const parent = parentOfFileUri(docUri);
    if (!parent) return false;
    const viewId = get().openDirectoryTab(parent);
    set((state) => ({
      locateRequest: {
        viewId,
        key: fileDisplayName(docUri),
        seq: (state.locateRequest?.seq ?? 0) + 1,
      },
    }));
    return true;
  },

  locateLoadedFile: (viewId, key) => {
    const state = get();
    if (!state.directoryTabs.some((tab) => tab.viewId === viewId)) return false;
    set((prev) => ({
      locateRequest: { viewId, key, seq: (prev.locateRequest?.seq ?? 0) + 1 },
    }));
    get().selectDirectoryTab(viewId);
    return true;
  },

  selectDirectoryTab: (viewId) => {
    set((state) => {
      if (!state.directoryTabs.some((tab) => tab.viewId === viewId)) return state;
      // EXP-12: the secondary directory focuses its own pane; with the
      // secondary pane focused, a directory choice targets that pane.
      if (viewId === state.secondaryDirectoryViewId) {
        return { focusedPane: 'secondary' as const };
      }
      if (viewId === state.activeDirectoryViewId) {
        return { focusedPane: 'primary' as const };
      }
      if (
        state.focusedPane === 'secondary' &&
        (state.secondaryDocId !== null || state.secondaryDirectoryViewId !== null)
      ) {
        return { secondaryDirectoryViewId: viewId, secondaryDocId: null };
      }
      return { activeDirectoryViewId: viewId, focusedPane: 'primary' as const };
    });
    recordForeground(get, set);
  },

  setSecondaryDirectory: (viewId) =>
    set((state) => {
      if (viewId === null) {
        return state.secondaryDirectoryViewId === null
          ? state
          : { secondaryDirectoryViewId: null, focusedPane: 'primary' as const };
      }
      if (
        viewId === state.activeDirectoryViewId ||
        !state.directoryTabs.some((tab) => tab.viewId === viewId)
      ) {
        return state;
      }
      return {
        secondaryDirectoryViewId: viewId,
        secondaryDocId: null,
        focusedPane: 'secondary' as const,
      };
    }),

  openDirectoryInPane: (uri, pane) => {
    const viewId = get().openDirectoryTab(uri, { activate: false });
    if (pane === 'secondary') {
      const state = get();
      if (state.activeDirectoryViewId === viewId) {
        // The toolbar targets the current directory. Move its existing view rather than
        // duplicating it or silently ignoring the right-pane choice.
        if (state.secondaryDirectoryViewId !== null || state.secondaryDocId !== null) {
          state.swapSplitPanes();
          state.focusPane('secondary');
        } else if (state.activeDocId !== null) {
          set({ activeDirectoryViewId: null, secondaryDirectoryViewId: viewId, focusedPane: 'secondary' });
        } else {
          const other = state.directoryTabs.find(tab => tab.viewId !== viewId);
          if (other) set({ activeDirectoryViewId: other.viewId, secondaryDirectoryViewId: viewId, focusedPane: 'secondary' });
          else {
            // Nothing else is open: show the folder twice, ready for one side to move on.
            const copy = `dir-${allocateViewId()}`;
            set({
              directoryTabs: [...state.directoryTabs, { viewId: copy, uri }],
              viewOrder: [...normalizedViewOrder(state), { kind: 'directory', viewId: copy }],
              secondaryDirectoryViewId: copy,
              focusedPane: 'secondary',
            });
            recordForeground(get, set);
            return copy;
          }
        }
      } else {
        get().setSecondaryDirectory(viewId);
      }
    } else {
      set((state) => ({
        activeDirectoryViewId: viewId,
        focusedPane: 'primary' as const,
        secondaryDirectoryViewId:
          state.secondaryDirectoryViewId === viewId
            ? null
            : state.secondaryDirectoryViewId,
      }));
      recordForeground(get, set);
    }
    return viewId;
  },

  showSideBySide: (left, right) => {
    const state = get();
    const at = (ref: ViewRef) => normalizedViewOrder(state).findIndex((view) =>
      view.kind === 'document'
        ? ref.kind === 'document' && view.docId === ref.docId
        : ref.kind === 'directory' && view.viewId === ref.viewId,
    );
    if (at(left) < 0 || at(right) < 0 || at(left) === at(right)) return false;
    set({
      ...(left.kind === 'document'
        ? {
            activeDocId: left.docId,
            activeViewId: state.viewBindings[left.docId]?.viewId ?? null,
            activeDirectoryViewId: null,
          }
        : { activeDirectoryViewId: left.viewId }),
      secondaryDocId: right.kind === 'document' ? right.docId : null,
      secondaryDirectoryViewId: right.kind === 'directory' ? right.viewId : null,
      focusedPane: 'primary',
    });
    recordForeground(get, set);
    return true;
  },

  closeDirectoryTab: (viewId) => {
    set((state) => {
      const closing = state.directoryTabs.find((tab) => tab.viewId === viewId);
      if (!closing || closing.pinned) return state;
      const directoryTabs = state.directoryTabs.filter((tab) => tab.viewId !== viewId);
      const viewOrder = normalizedViewOrder(state).filter(
        (ref) => !(ref.kind === 'directory' && ref.viewId === viewId),
      );
      let activeDirectoryViewId = state.activeDirectoryViewId;
      let secondaryDirectoryViewId = state.secondaryDirectoryViewId;
      let activeDocId = state.activeDocId;
      let activeViewId = state.activeViewId;
      let secondaryDocId = state.secondaryDocId;
      let focusedPane = state.focusedPane;
      if (secondaryDirectoryViewId === viewId) {
        secondaryDirectoryViewId = null;
        focusedPane = 'primary';
      }
      if (activeDirectoryViewId === viewId && secondaryDirectoryViewId) {
        // Promote the surviving secondary directory to primary.
        activeDirectoryViewId = secondaryDirectoryViewId;
        secondaryDirectoryViewId = null;
        focusedPane = 'primary';
      } else if (activeDirectoryViewId === viewId && secondaryDocId !== null) {
        // Directory + document split: promote the surviving secondary document.
        activeDocId = secondaryDocId;
        activeViewId = state.viewBindings[secondaryDocId]?.viewId ?? null;
        secondaryDocId = null;
        activeDirectoryViewId = null;
        focusedPane = 'primary';
      } else if (activeDirectoryViewId === viewId) {
        // Fall back to the most recent remaining view in open order.
        const last = viewOrder[viewOrder.length - 1];
        activeDirectoryViewId = last?.kind === 'directory' ? last.viewId : null;
        if (last?.kind === 'document' && activeDocId === null) {
          activeDocId = last.docId;
          activeViewId = state.viewBindings[activeDocId]?.viewId ?? null;
        }
      }
      const docSources = Object.fromEntries(
        Object.entries(state.docSources).filter(([, source]) => source.viewId !== viewId),
      );
      return {
        directoryTabs,
        viewOrder,
        activeDirectoryViewId,
        secondaryDirectoryViewId,
        activeDocId,
        activeViewId,
        secondaryDocId,
        focusedPane,
        docSources,
        closedDirectoryTabs: [
          ...state.closedDirectoryTabs,
          { uri: closing.uri, lockedRootUri: closing.lockedRootUri ?? null },
        ].slice(-20),
      };
    });
    pruneAndRecord(get, set);
  },

  goPreviousLocation: () => {
    const state = get();
    const target = previousTarget(state.previousLocation, (ref) =>
      locationIsValid(state, ref),
    );
    if (!target) {
      // Invalid/closed target: skip and drop it, never revive.
      const pruned = pruneLocations(state.previousLocation, (ref) =>
        locationIsValid(state, ref),
      );
      if (pruned !== state.previousLocation) set({ previousLocation: pruned });
      return false;
    }
    if (target.kind === 'directory') {
      get().selectDirectoryTab(target.viewId);
    } else {
      const binding = Object.values(state.viewBindings).find(
        (b) => b.viewId === target.viewId,
      );
      if (!binding) return false;
      get().selectTab(binding.docId);
    }
    return true;
  },

  navigateDirectoryTab: (viewId, uri) => {
    const tab = get().directoryTabs.find((t) => t.viewId === viewId);
    if (tab?.lockedRootUri && !uri.startsWith(tab.lockedRootUri)) {
      // Locked root: leaving it opens a new directory tab instead.
      get().openDirectoryTab(uri);
      return;
    }
    set((state) =>
      state.directoryTabs.some((tab) => tab.viewId === viewId && tab.uri !== uri)
        ? {
            directoryTabs: state.directoryTabs.map((tab) =>
              tab.viewId === viewId ? { ...tab, uri } : tab,
            ),
          }
        : state,
    );
  },

  toggleSplit: () =>
    set((state) => {
      if (state.secondaryDocId !== null || state.secondaryDirectoryViewId !== null) {
        return { secondaryDocId: null, secondaryDirectoryViewId: null, focusedPane: 'primary' };
      }
      if (state.activeDirectoryViewId !== null) {
        const docCandidate = state.tabs[0];
        if (docCandidate) {
          return {
            secondaryDocId: docCandidate.doc_id,
            secondaryDirectoryViewId: null,
            focusedPane: 'primary',
          };
        }
        const dirCandidate = state.directoryTabs.find(
          (d) => d.viewId !== state.activeDirectoryViewId,
        );
        if (dirCandidate) {
          return {
            secondaryDocId: null,
            secondaryDirectoryViewId: dirCandidate.viewId,
            focusedPane: 'primary',
          };
        }
        return state;
      }
      if (state.activeDocId === null) {
        return state;
      }
      const docCandidate = state.tabs.find((tb) => tb.doc_id !== state.activeDocId);
      if (docCandidate) {
        return {
          secondaryDocId: docCandidate.doc_id,
          secondaryDirectoryViewId: null,
          focusedPane: 'primary',
        };
      }
      const dirCandidate = state.directoryTabs[0];
      if (dirCandidate) {
        return {
          secondaryDocId: null,
          secondaryDirectoryViewId: dirCandidate.viewId,
          focusedPane: 'primary',
        };
      }
      return state;
    }),

  setSecondaryDoc: (docId) =>
    set((state) => {
      if (docId === null) {
        return state.secondaryDocId === null
          ? state
          : { secondaryDocId: null, focusedPane: 'primary' };
      }
      if (docId === state.activeDocId || !state.tabs.some((tb) => tb.doc_id === docId)) {
        return state;
      }
      return state.secondaryDocId === docId
        ? state
        : { secondaryDocId: docId, secondaryDirectoryViewId: null };
    }),

  focusPane: (pane) => {
    set((state) => {
      if (
        pane === 'secondary' &&
        state.secondaryDocId === null &&
        state.secondaryDirectoryViewId === null
      ) {
        return state;
      }
      return state.focusedPane === pane ? state : { focusedPane: pane };
    });
    recordForeground(get, set);
  },

  // Not a visit: the view about to open is recorded instead, so "previous location"
  // leads back to where the user came from.
  focusPaneBeside: (docId) =>
    set((state) => {
      if (state.secondaryDocId === null && state.secondaryDirectoryViewId === null) return state;
      const shownFirst = state.activeDocId === docId && state.activeDirectoryViewId === null;
      const pane = state.secondaryDocId === docId ? 'primary' : shownFirst ? 'secondary' : null;
      return pane === null || pane === state.focusedPane ? state : { focusedPane: pane };
    }),

  showDocBeside: (docId) => {
    set((state) => {
      if (!state.tabs.some((tab) => tab.doc_id === docId)) return state;
      if (state.secondaryDocId === docId) return { focusedPane: 'secondary' };
      if (state.activeDocId === docId && state.activeDirectoryViewId === null) {
        return { focusedPane: 'primary' };
      }
      const split = state.secondaryDocId !== null || state.secondaryDirectoryViewId !== null;
      const nothingShown = state.activeDocId === null && state.activeDirectoryViewId === null;
      if (nothingShown || (split && state.focusedPane === 'secondary')) {
        return {
          activeDocId: docId,
          activeViewId: state.viewBindings[docId]?.viewId ?? null,
          activeDirectoryViewId: null,
          focusedPane: 'primary',
        };
      }
      return { secondaryDocId: docId, secondaryDirectoryViewId: null, focusedPane: 'secondary' };
    });
    recordForeground(get, set);
  },

  swapSplitPanes: () =>
    set((state) => {
      // EXP-12 directory-involved swaps keep both tabs, exchange panes.
      if (state.activeDirectoryViewId !== null && state.secondaryDirectoryViewId !== null) {
        return {
          activeDirectoryViewId: state.secondaryDirectoryViewId,
          secondaryDirectoryViewId: state.activeDirectoryViewId,
          focusedPane: state.focusedPane === 'primary' ? 'secondary' : 'primary',
        };
      }
      if (state.activeDirectoryViewId !== null && state.secondaryDocId !== null) {
        return {
          activeDocId: state.secondaryDocId,
          activeViewId: state.viewBindings[state.secondaryDocId]?.viewId ?? null,
          activeDirectoryViewId: null,
          secondaryDocId: null,
          secondaryDirectoryViewId: state.activeDirectoryViewId,
          focusedPane: state.focusedPane === 'primary' ? 'secondary' : 'primary',
        };
      }
      if (state.secondaryDirectoryViewId !== null && state.activeDocId !== null) {
        return {
          activeDirectoryViewId: state.secondaryDirectoryViewId,
          secondaryDirectoryViewId: null,
          secondaryDocId: state.activeDocId,
          focusedPane: state.focusedPane === 'primary' ? 'secondary' : 'primary',
        };
      }
      if (state.activeDocId === null || state.secondaryDocId === null) return state;
      const nextPrimary = state.secondaryDocId;
      const nextSecondary = state.activeDocId;
      return {
        activeDocId: nextPrimary,
        secondaryDocId: nextSecondary,
        activeViewId: state.viewBindings[nextPrimary]?.viewId ?? null,
        focusedPane: state.focusedPane === 'primary' ? 'secondary' : 'primary',
      };
    }),

  setSplitRatio: (ratio) =>
    set((state) => {
      const clamped = Math.max(0.25, Math.min(0.75, ratio));
      if (!Number.isFinite(clamped) || state.splitRatio === clamped) return state;
      return { splitRatio: clamped };
    }),

  exitSplit: () =>
    set((state) =>
      state.secondaryDocId === null &&
      state.secondaryDirectoryViewId === null &&
      state.focusedPane === 'primary'
        ? state
        : { secondaryDocId: null, secondaryDirectoryViewId: null, focusedPane: 'primary' },
    ),

  replaceTab: (oldDocId, newDoc, options) => {
    let replaced = false;
    set((state) => {
      const idx = state.tabs.findIndex((t) => t.doc_id === oldDocId);
      if (idx < 0) return state;
      // Same-source reload stays allowed even when another instance of the
      // URI is open (WS-04); moving onto a different tab's URI is refused.
      const oldUri = state.tabs[idx].uri;
      if (
        !options?.allowDuplicate &&
        oldUri !== newDoc.uri &&
        state.tabs.some((t, i) => i !== idx && t.uri === newDoc.uri)
      ) {
        return state;
      }
      replaced = true;
      const nextTabs = state.tabs.map((t, i) => (i === idx ? newDoc : t));
      const pinnedDocIds = state.pinnedDocIds.map((id) =>
        id === oldDocId ? newDoc.doc_id : id,
      );
      const pinnedUris = derivePinnedUris(nextTabs, pinnedDocIds);
      const { [oldDocId]: _removed, ...restViewerStates } = state.viewerStates;
      const nextViewerStates = options?.viewerState
        ? { ...restViewerStates, [newDoc.doc_id]: options.viewerState }
        : restViewerStates;
      const { [oldDocId]: _removedPerf, ...restDocStartPerf } = state.docStartPerf;
      const { [oldDocId]: _removedIdRev, ...restIdentityRevisions } = state.identityRevisions;
      const { [oldDocId]: oldBinding, ...restBindings } = state.viewBindings;
      const rebound: ViewBinding = {
        viewId: oldBinding?.viewId ?? allocateViewId(),
        docId: newDoc.doc_id,
        bindingGeneration: (oldBinding?.bindingGeneration ?? 0) + 1,
      };
      const nextBindings = { ...restBindings, [newDoc.doc_id]: rebound };
      const nextActive = state.activeDocId === oldDocId ? newDoc.doc_id : state.activeDocId;
      const nextSecondary =
        state.secondaryDocId === oldDocId ? newDoc.doc_id : state.secondaryDocId;
      return {
        tabs: nextTabs,
        viewOrder: state.viewOrder.map(ref => ref.kind === 'document' && ref.docId === oldDocId
          ? { kind: 'document' as const, docId: newDoc.doc_id } : ref),
        activeDocId: nextActive,
        secondaryDocId: nextSecondary,
        viewBindings: nextBindings,
        activeViewId: nextActive !== null ? (nextBindings[nextActive]?.viewId ?? null) : null,
        pinnedDocIds,
        pinnedUris,
        viewerStates: nextViewerStates,
        docStartPerf: restDocStartPerf,
        identityRevisions: restIdentityRevisions,
        hibernatedDocIds: state.hibernatedDocIds.filter((id) => id !== oldDocId),
        protectedDocIds: state.protectedDocIds.filter((id) => id !== oldDocId),
        wakeErrors: Object.fromEntries(
          Object.entries(state.wakeErrors).filter(([id]) => Number(id) !== oldDocId),
        ),
      };
    });
    return replaced;
  },

  closeTab: (docId) => {
    set((state) => {
      const next = state.tabs.filter((t) => t.doc_id !== docId);
      const closedPrimary = state.activeDocId === docId;
      const closedSecondary = state.secondaryDocId === docId;
      let nextActive = state.activeDocId;
      let nextSecondary = state.secondaryDocId;
      let nextFocusedPane = state.focusedPane;
      if (closedSecondary && !closedPrimary) {
        nextSecondary = null;
        nextFocusedPane = 'primary';
      } else if (closedPrimary) {
        if (state.secondaryDocId !== null && next.some((t) => t.doc_id === state.secondaryDocId)) {
          // Promote surviving secondary pane to primary cleanly.
          nextActive = state.secondaryDocId;
          nextSecondary = null;
          nextFocusedPane = 'primary';
        } else {
          nextActive = next.length > 0 ? next[next.length - 1].doc_id : null;
          nextSecondary = null;
          nextFocusedPane = 'primary';
        }
      }
      const { [docId]: _removed, ...restViewerStates } = state.viewerStates;
      const { [docId]: _removedPerf, ...restDocStartPerf } = state.docStartPerf;
      const { [docId]: _removedIdRev, ...restIdentityRevisions } = state.identityRevisions;
      const { [docId]: closedBinding, ...restBindings } = state.viewBindings;
      const nextPinnedDocIds = state.pinnedDocIds.filter((id) => id !== docId);
      const source = state.docSources[closedBinding?.viewId];
      // EXP-32: closing the file in front returns to the folder it came from.
      const returnTo =
        source && closedPrimary && !state.activeDirectoryViewId &&
        state.secondaryDocId === null && state.secondaryDirectoryViewId === null &&
        state.directoryTabs.some((tab) => tab.viewId === source.viewId)
          ? source.viewId
          : null;
      const docSources = source
        ? Object.fromEntries(Object.entries(state.docSources).filter(([id]) => id !== closedBinding.viewId))
        : state.docSources;
      return {
        tabs: next,
        docSources,
        ...(returnTo ? { activeDirectoryViewId: returnTo } : {}),
        viewOrder: state.viewOrder.filter(
          (ref) => !(ref.kind === 'document' && ref.docId === docId),
        ),
        activeDocId: nextActive,
        ...(closedPrimary && state.secondaryDirectoryViewId !== null && !state.activeDirectoryViewId
          ? { activeDirectoryViewId: state.secondaryDirectoryViewId, secondaryDirectoryViewId: null }
          : {}),
        secondaryDocId: nextSecondary,
        focusedPane: nextFocusedPane,
        viewBindings: restBindings,
        activeViewId: nextActive !== null ? (restBindings[nextActive]?.viewId ?? null) : null,
        pinnedDocIds: nextPinnedDocIds,
        pinnedUris: derivePinnedUris(next, nextPinnedDocIds),
        viewerStates: restViewerStates,
        docStartPerf: restDocStartPerf,
        identityRevisions: restIdentityRevisions,
        hibernatedDocIds: state.hibernatedDocIds.filter((id) => id !== docId),
        protectedDocIds: state.protectedDocIds.filter((id) => id !== docId),
        wakeErrors: Object.fromEntries(
          Object.entries(state.wakeErrors).filter(([id]) => Number(id) !== docId),
        ),
      };
    });
    pruneAndRecord(get, set);
  },

  reorderTab: (fromDocId, toIndex) =>
    set((state) => {
      const fromIndex = state.tabs.findIndex((t) => t.doc_id === fromDocId);
      if (fromIndex < 0 || state.tabs.length <= 1) return state;
      const pinnedSet = new Set(state.pinnedDocIds);
      const pinnedCount = state.tabs.filter((t) => pinnedSet.has(t.doc_id)).length;
      const movingIsPinned = pinnedSet.has(state.tabs[fromIndex].doc_id);
      const minIdx = movingIsPinned ? 0 : pinnedCount;
      const maxIdx = movingIsPinned
        ? Math.max(0, pinnedCount - 1)
        : Math.max(minIdx, state.tabs.length - 1);
      const clampedTo = Math.max(minIdx, Math.min(maxIdx, Math.trunc(toIndex)));
      if (fromIndex === clampedTo) return state;
      const nextTabs = [...state.tabs];
      const [moved] = nextTabs.splice(fromIndex, 1);
      nextTabs.splice(clampedTo, 0, moved);
      // Keep the unified bar order's document sequence in sync (EXP-05).
      const viewOrder = syncDocumentViewOrder(state, nextTabs);
      return { tabs: nextTabs, viewOrder };
    }),

  setViewerState: (docId, viewState) =>
    set((state) => ({
      viewerStates: { ...state.viewerStates, [docId]: viewState },
    })),

  setDocStartPerf: (docId, startPerfMs) =>
    set((state) => ({
      docStartPerf: { ...state.docStartPerf, [docId]: startPerfMs },
    })),

  consumeDocStartPerf: (docId) => {
    let found: number | undefined;
    set((state) => {
      found = state.docStartPerf[docId];
      if (found === undefined) return state;
      const { [docId]: _consumed, ...rest } = state.docStartPerf;
      return { docStartPerf: rest };
    });
    return found;
  },

  updateTabOpenMs: (docId, openMs) =>
    set((state) =>
      state.tabs.some((tab) => tab.doc_id === docId && tab.open_ms !== openMs)
        ? {
            tabs: state.tabs.map((tab) =>
              tab.doc_id === docId ? { ...tab, open_ms: openMs } : tab,
            ),
          }
        : state,
    ),

  updateTabAnchor: (docId, anchor) =>
    set((state) => ({
      tabs: state.tabs.map((tab) => (tab.doc_id === docId ? { ...tab, last_anchor: anchor } : tab)),
    })),

  updateTabViewState: (docId, viewState, zoomScale) =>
    set((state) => ({
      tabs: state.tabs.map((tab) =>
        tab.doc_id === docId
          ? {
              ...tab,
              view_state: viewState,
              ...(zoomScale !== undefined ? { zoom_scale: zoomScale } : {}),
            }
          : tab,
      ),
    })),

  // A live doc_id has only one final identity. Events and snapshots may arrive in either order.
  confirmIdentity: ({ doc_id: docId, file_id, canonical_key }) =>
    set((state) => {
      const tab = state.tabs.find((t) => t.doc_id === docId);
      if (!tab || docId <= 0 || tab.identity_verified || state.hibernatedDocIds.includes(docId)) return state;
      return {
        tabs: state.tabs.map((t) =>
          t === tab ? { ...t, file_id, canonical_key, identity_verified: true } : t,
        ),
        identityRevisions: tab.file_id !== file_id
          ? {
              ...state.identityRevisions,
              [docId]: (state.identityRevisions[docId] ?? 0) + 1,
            }
          : state.identityRevisions,
      };
    }),

  applyResourceMutation: (evt) => {
    const impact = {
      updatedDocIds: [] as number[],
      deletedDocIds: [] as number[],
      updatedDirViewIds: [] as string[],
      deletedDirViewIds: [] as string[],
    };
    const state = get();
    if (evt.kind === 'deleted') {
      for (const tab of state.tabs) {
        if (tab.doc_id > 0 && !tab.preview && uriMatchesMutation(tab.uri, evt.uri, evt.is_dir)) {
          impact.deletedDocIds.push(tab.doc_id);
        }
      }
      if (impact.deletedDocIds.length) {
        const detached = new Set(impact.deletedDocIds);
        set({ tabs: state.tabs.map((tab) => detached.has(tab.doc_id)
          ? { ...tab, detachedSource: true } : tab) });
      }
      for (const dir of state.directoryTabs) {
        if (uriMatchesMutation(dir.uri, evt.uri, evt.is_dir)) {
          impact.deletedDirViewIds.push(dir.viewId);
        }
      }
      return impact;
    }
    if ((evt.kind !== 'renamed' && evt.kind !== 'moved') || !evt.target_uri) {
      return impact;
    }
    const targetUri = evt.target_uri;
    set((prev) => {
      let tabsChanged = false;
      const nextTabs = prev.tabs.map((tab) => {
        if (tab.detachedSource) return tab;
        const nextUri = relocateUriOnMutation(tab.uri, evt.uri, targetUri, evt.is_dir);
        if (!nextUri || nextUri === tab.uri) return tab;
        tabsChanged = true;
        impact.updatedDocIds.push(tab.doc_id);
        const oldName = fileDisplayName(tab.uri);
        const newName = fileDisplayName(nextUri);
        const dotIdx = newName.lastIndexOf('.');
        const nextExt = dotIdx >= 0 ? newName.slice(dotIdx + 1).toLowerCase() : '';
        const shouldUpdateTitle = !evt.is_dir || tab.metadata.title === oldName;
        return {
          ...tab,
          uri: nextUri,
          metadata: shouldUpdateTitle
            ? { ...tab.metadata, title: newName || tab.metadata.title, mime_or_ext: nextExt || tab.metadata.mime_or_ext }
            : tab.metadata,
        };
      });

      let dirTabsChanged = false;
      const nextDirectoryTabs = prev.directoryTabs.map((dir) => {
        const nextUri = evt.is_dir
          ? relocateUriOnMutation(dir.uri, evt.uri, targetUri, true)
          : null;
        const nextLocked = evt.is_dir && dir.lockedRootUri
          ? relocateUriOnMutation(dir.lockedRootUri, evt.uri, targetUri, true)
          : null;
        if (!nextUri && !nextLocked) return dir;
        dirTabsChanged = true;
        impact.updatedDirViewIds.push(dir.viewId);
        return {
          ...dir,
          ...(nextUri ? { uri: nextUri } : {}),
          ...(nextLocked ? { lockedRootUri: nextLocked } : {}),
        };
      });

      let docSourcesChanged = false;
      const nextDocSources: Record<string, DocSource> = {};
      for (const [viewId, src] of Object.entries(prev.docSources)) {
        const nextUri = evt.is_dir
          ? relocateUriOnMutation(src.uri, evt.uri, targetUri, true)
          : null;
        if (nextUri && nextUri !== src.uri) {
          docSourcesChanged = true;
          nextDocSources[viewId] = { ...src, uri: nextUri };
        } else {
          nextDocSources[viewId] = src;
        }
      }

      let closedChanged = false;
      const nextClosedTabs = prev.closedTabs.map((entry) => {
        const nextUri = relocateUriOnMutation(entry.uri, evt.uri, targetUri, evt.is_dir);
        if (!nextUri || nextUri === entry.uri) return entry;
        closedChanged = true;
        return { ...entry, uri: nextUri };
      });

      let closedDirsChanged = false;
      const nextClosedDirectoryTabs = prev.closedDirectoryTabs.map((entry) => {
        const nextUri = evt.is_dir
          ? relocateUriOnMutation(entry.uri, evt.uri, targetUri, true)
          : null;
        const nextLocked = evt.is_dir && entry.lockedRootUri
          ? relocateUriOnMutation(entry.lockedRootUri, evt.uri, targetUri, true)
          : null;
        if (!nextUri && !nextLocked) return entry;
        closedDirsChanged = true;
        return {
          ...entry,
          ...(nextUri ? { uri: nextUri } : {}),
          ...(nextLocked ? { lockedRootUri: nextLocked } : {}),
        };
      });

      let recentChanged = false;
      const nextRecentFiles = prev.recentFiles.map((item) => {
        const nextUri = relocateUriOnMutation(item.local_uri, evt.uri, targetUri, evt.is_dir);
        if (!nextUri || nextUri === item.local_uri) return item;
        recentChanged = true;
        const oldName = fileDisplayName(item.local_uri);
        const newName = fileDisplayName(nextUri);
        const dotIdx = newName.lastIndexOf('.');
        const nextExt = dotIdx >= 0 ? newName.slice(dotIdx + 1).toLowerCase() : '';
        const shouldUpdateName = !evt.is_dir || item.display_name === oldName;
        return {
          ...item,
          local_uri: nextUri,
          display_name: shouldUpdateName ? (newName || item.display_name) : item.display_name,
          mime_or_ext: shouldUpdateName ? (nextExt || item.mime_or_ext) : item.mime_or_ext,
        };
      });

      if (
        !tabsChanged &&
        !dirTabsChanged &&
        !docSourcesChanged &&
        !closedChanged &&
        !closedDirsChanged &&
        !recentChanged
      ) {
        return prev;
      }

      return {
        ...(tabsChanged
          ? { tabs: nextTabs, pinnedUris: derivePinnedUris(nextTabs, prev.pinnedDocIds) }
          : {}),
        ...(dirTabsChanged ? { directoryTabs: nextDirectoryTabs } : {}),
        ...(docSourcesChanged ? { docSources: nextDocSources } : {}),
        ...(closedChanged
          ? { closedTabs: nextClosedTabs, closedTabUris: nextClosedTabs.map((e) => e.uri) }
          : {}),
        ...(closedDirsChanged ? { closedDirectoryTabs: nextClosedDirectoryTabs } : {}),
        ...(recentChanged ? { recentFiles: nextRecentFiles } : {}),
      };
    });
    return impact;
  },
}));

export function getViewerState<T>(docId: number): T | undefined {
  return useAppStore.getState().viewerStates[docId] as T | undefined;
}
