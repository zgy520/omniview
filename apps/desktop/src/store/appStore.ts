import { create } from 'zustand';
import type {
  AdSlotConfig,
  AnchorCoordinate,
  AppErrorPayload,
  DocOpenResponse,
  EntitlementStatus,
  RecentFileSummary,
} from '../types/core';

export type ThemeId = 'light' | 'paper' | 'sepia' | 'dark';
export type DefaultViewportFitMode = 'auto' | 'fit_width' | 'fit_page' | 'actual_size';
export type TocSide = 'left' | 'right';

export interface AppState {
  tabs: DocOpenResponse[];
  activeDocId: number | null;
  viewerStates: Record<number, Record<string, unknown>>;
  docStartPerf: Record<number, number>;
  recentFiles: RecentFileSummary[];
  theme: ThemeId;
  locale: string;
  defaultFitMode: DefaultViewportFitMode;
  pdfLosslessRender: boolean;
  tocSide: TocSide;
  setTocSide: (side: TocSide) => void;
  entitlement: EntitlementStatus;
  adConfig: AdSlotConfig;
  adDelayElapsed: boolean;
  lastError: AppErrorPayload | null;
  zenMode: boolean;
  trayHibernated: boolean;
  hibernatedDocIds: number[];
  protectedDocIds: number[];
  snapshotTriggerSeq: number;
  setLocale: (locale: string) => void;
  setTheme: (theme: ThemeId) => void;
  setDefaultFitMode: (mode: DefaultViewportFitMode) => void;
  setPdfLosslessRender: (lossless: boolean) => void;
  setZenMode: (enabled: boolean) => void;
  setTrayHibernated: (hibernated: boolean) => void;
  markDocHibernated: (docId: number) => void;
  clearDocHibernated: (docId: number) => void;
  markDocProtected: (docId: number) => void;
  requestSnapshot: () => void;
  setRecentFiles: (items: RecentFileSummary[]) => void;
  setEntitlement: (status: EntitlementStatus) => void;
  setAdConfig: (cfg: AdSlotConfig) => void;
  setAdDelayElapsed: (ready: boolean) => void;
  setLastError: (err: AppErrorPayload | null) => void;
  openTab: (doc: DocOpenResponse, options?: { activate?: boolean }) => void;
  replaceTab: (oldDocId: number, newDoc: DocOpenResponse) => void;
  selectTab: (docId: number | null) => void;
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
  updateCanonicalHash: (fileId: string, canonicalKey: string) => void;
}

export const useAppStore = create<AppState>((set) => ({
  tabs: [],
  activeDocId: null,
  viewerStates: {},
  docStartPerf: {},
  recentFiles: [],
  theme: 'light',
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
  zenMode: false,
  trayHibernated: false,
  hibernatedDocIds: [],
  protectedDocIds: [],
  snapshotTriggerSeq: 0,

  setLocale: (locale) => set((s) => (s.locale === locale ? s : { locale })),
  setTheme: (theme) => {
    if (typeof document !== 'undefined') {
      document.documentElement.setAttribute('data-theme', theme);
    }
    set((s) => (s.theme === theme ? s : { theme }));
  },
  setDefaultFitMode: (defaultFitMode) =>
    set((s) => (s.defaultFitMode === defaultFitMode ? s : { defaultFitMode })),
  setPdfLosslessRender: (pdfLosslessRender) =>
    set((s) => (s.pdfLosslessRender === pdfLosslessRender ? s : { pdfLosslessRender })),
  setZenMode: (zenMode) => set((s) => (s.zenMode === zenMode ? s : { zenMode })),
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
  setRecentFiles: (recentFiles) => set({ recentFiles }),
  setEntitlement: (entitlement) => set({ entitlement }),
  setAdConfig: (adConfig) => set({ adConfig }),
  setAdDelayElapsed: (adDelayElapsed) =>
    set((s) => (s.adDelayElapsed === adDelayElapsed ? s : { adDelayElapsed })),
  setLastError: (lastError) =>
    set((s) => (s.lastError === null && lastError === null ? s : { lastError })),

  openTab: (doc, options) =>
    set((state) => {
      const activate = options?.activate ?? true;
      const existing = state.tabs.find((t) => t.uri === doc.uri);
      if (existing) {
        if (!activate) return state;
        return state.activeDocId === existing.doc_id && state.lastError === null
          ? state
          : { activeDocId: existing.doc_id, lastError: null };
      }
      return {
        tabs: [...state.tabs, doc],
        activeDocId: activate ? doc.doc_id : (state.activeDocId ?? doc.doc_id),
        lastError: null,
      };
    }),

  selectTab: (activeDocId) =>
    set((state) =>
      state.activeDocId === activeDocId && state.lastError === null
        ? state
        : { activeDocId, lastError: null },
    ),

  replaceTab: (oldDocId, newDoc) =>
    set((state) => {
      const idx = state.tabs.findIndex((t) => t.doc_id === oldDocId);
      const nextTabs =
        idx >= 0 ? state.tabs.map((t, i) => (i === idx ? newDoc : t)) : [...state.tabs, newDoc];
      const { [oldDocId]: _removed, ...restViewerStates } = state.viewerStates;
      const { [oldDocId]: _removedPerf, ...restDocStartPerf } = state.docStartPerf;
      const nextActive =
        state.activeDocId === oldDocId || state.activeDocId === null
          ? newDoc.doc_id
          : state.activeDocId;
      return {
        tabs: nextTabs,
        activeDocId: nextActive,
        viewerStates: restViewerStates,
        docStartPerf: restDocStartPerf,
        hibernatedDocIds: state.hibernatedDocIds.filter((id) => id !== oldDocId),
        protectedDocIds: state.protectedDocIds.filter((id) => id !== oldDocId),
        lastError: null,
      };
    }),

  closeTab: (docId) =>
    set((state) => {
      const next = state.tabs.filter((t) => t.doc_id !== docId);
      const nextActive =
        state.activeDocId === docId
          ? next.length > 0
            ? next[next.length - 1].doc_id
            : null
          : state.activeDocId;
      const { [docId]: _removed, ...restViewerStates } = state.viewerStates;
      const { [docId]: _removedPerf, ...restDocStartPerf } = state.docStartPerf;
      return {
        tabs: next,
        activeDocId: nextActive,
        viewerStates: restViewerStates,
        docStartPerf: restDocStartPerf,
        hibernatedDocIds: state.hibernatedDocIds.filter((id) => id !== docId),
        protectedDocIds: state.protectedDocIds.filter((id) => id !== docId),
      };
    }),

  reorderTab: (fromDocId, toIndex) =>
    set((state) => {
      const fromIndex = state.tabs.findIndex((t) => t.doc_id === fromDocId);
      if (fromIndex < 0 || state.tabs.length <= 1) return state;
      const clampedTo = Math.max(0, Math.min(state.tabs.length - 1, Math.trunc(toIndex)));
      if (fromIndex === clampedTo) return state;
      const nextTabs = [...state.tabs];
      const [moved] = nextTabs.splice(fromIndex, 1);
      nextTabs.splice(clampedTo, 0, moved);
      return { tabs: nextTabs };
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

  updateCanonicalHash: (fileId, canonicalKey) =>
    set((state) =>
      state.tabs.some((tab) => tab.file_id === fileId && tab.canonical_key !== canonicalKey)
        ? {
            tabs: state.tabs.map((tab) =>
              tab.file_id === fileId ? { ...tab, canonical_key: canonicalKey } : tab,
            ),
          }
        : state,
    ),
}));

export function getViewerState<T>(docId: number): T | undefined {
  return useAppStore.getState().viewerStates[docId] as T | undefined;
}
