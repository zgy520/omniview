import type { MutableRefObject } from 'react';
import type { EditorSessionSnapshot, HistoryState } from '../../generated/core';
import { transferRemoteImageConsent } from '../../components/text/utils/remoteImages';
import { editorClient } from '../../services/editorClient';
import { engineClient } from '../../services/engineClient';
import { clearEpubSpineCache } from '../../services/epubClient';
import {
  useAppStore,
  type ClosedTabEntry,
  type DocSource,
  type ShellErrorInput,
} from '../../store/appStore';
import type { AppErrorPayload, DocOpenResponse } from '../../types/engine';
import {
  appErrorI18nKey,
  normalizeAppError,
  sanitizeErrorParamsForDisplay,
} from '../../utils/appError';
import { isEphemeralUri } from '../../utils/clipboardPreview';
import { confirmCloseViewsDetailed, hasDirtyViews } from '../../utils/dirtyGuardRegistry';
import { isPreviewTab } from '../../utils/explorerPreview';
import { carryReadingProgress } from '../../utils/readingProgress';
import { formatResourceUriLocation } from '../../utils/resourceUri';
import { flushViewerState } from '../../utils/viewerFlush';
import { resolveViewCapabilities } from '../../viewers/viewRegistry';
import { markDocOpenReady } from './docOpenReady';

export interface DocTabMutationsContext {
  reloadingDocIdsRef: MutableRefObject<Set<number>>;
  replaceTabSeqRef: MutableRefObject<Map<number, number>>;
  editingSessionsRef?: MutableRefObject<Record<number, EditorSessionSnapshot & { initialDirty?: boolean }>>;
  onReloadedEditSession?: (docId: number, oldDraftId: string, fresh: EditorSessionSnapshot) => void;
  history: { capture: () => Promise<HistoryState> };
  suppressLateEdit: (policy: Promise<HistoryState>) => void;
  refreshRecentFiles: () => Promise<void>;
  wakeTabIfHibernated: (docId: number, policy?: Promise<HistoryState>) => Promise<void>;
  showShellToast: (message: string) => void;
  closeContextMenu: () => void;
  t: (key: string, params?: Record<string, unknown>) => string;
  openTab: ReturnType<typeof useAppStore.getState>['openTab'];
  replaceTab: ReturnType<typeof useAppStore.getState>['replaceTab'];
  selectTab: ReturnType<typeof useAppStore.getState>['selectTab'];
  swapSplitPanes: ReturnType<typeof useAppStore.getState>['swapSplitPanes'];
  exitSplit: ReturnType<typeof useAppStore.getState>['exitSplit'];
  setTrayHibernated: ReturnType<typeof useAppStore.getState>['setTrayHibernated'];
  clearShellErrorsForUri: ReturnType<typeof useAppStore.getState>['clearShellErrorsForUri'];
  setLastError: (err: ShellErrorInput | null) => void;
}

export async function reloadTabDocument(
  ctx: DocTabMutationsContext,
  docId: number,
): Promise<boolean> {
  ctx.closeContextMenu();
  const target = useAppStore.getState().tabs.find((tb) => tb.doc_id === docId);
  if (
    !target ||
    !resolveViewCapabilities(target).hasDiskFile ||
    isEphemeralUri(target.uri) ||
    ctx.reloadingDocIdsRef.current.has(docId)
  ) {
    return false;
  }
  const activeEdit = ctx.editingSessionsRef?.current[docId];
  if (activeEdit) {
    const viewId = useAppStore.getState().viewBindings[docId]?.viewId;
    let restoreDiscarded = () => {};
    if (viewId && hasDirtyViews([viewId])) {
      const decision = await confirmCloseViewsDetailed([viewId], 'tab');
      if (!decision.proceed) return false;
      restoreDiscarded = decision.restore;
    }
    ctx.reloadingDocIdsRef.current.add(docId);
    try {
      const fresh = await editorClient.openFile({
        uri: activeEdit.uri ?? target.uri,
        preferredEncoding: activeEdit.encoding,
        initialLine: activeEdit.initial_line ?? null,
      });
      ctx.onReloadedEditSession?.(docId, activeEdit.draft_id, fresh);
      ctx.clearShellErrorsForUri(target.uri);
      return true;
    } catch (err) {
      restoreDiscarded();
      ctx.setLastError({ ...normalizeAppError(err), uri: target.uri, docId, retryKind: 'reload' });
      return false;
    } finally {
      ctx.reloadingDocIdsRef.current.delete(docId);
    }
  }
  if (useAppStore.getState().hibernatedDocIds.includes(docId)) {
    await ctx.wakeTabIfHibernated(docId);
    return false;
  }
  ctx.reloadingDocIdsRef.current.add(docId);
  try {
    const { recent_epoch } = await ctx.history.capture();
    await flushViewerState(docId);
    const stateAfterFlush = useAppStore.getState();
    const flushedTab = stateAfterFlush.tabs.find((tb) => tb.doc_id === docId);
    if (!flushedTab) {
      return false;
    }
    const flushedViewerState =
      stateAfterFlush.viewerStates[docId] ??
      (flushedTab.view_state && typeof flushedTab.view_state === 'object'
        ? flushedTab.view_state
        : null);
    const flushedAnchor = flushedTab.last_anchor ?? null;
    const flushedZoom = flushedTab.zoom_scale;

    const startPerf = performance.now();
    const reopenedRaw = await engineClient.docOpen(flushedTab.uri, {
      recentEpoch: recent_epoch,
      ...(isPreviewTab(flushedTab) ? { preview: true } : {}),
    });
    const reopened = isPreviewTab(flushedTab)
      ? { ...reopenedRaw, preview: true }
      : reopenedRaw;
    // When the file was edited on disk (new file_id) or recent history is disabled,
    // `docOpen` returns an empty reading state. Carry over the flushed position and
    // view settings for an explicit in-tab reload whenever the viewer kind matches.
    const sameViewerKind = reopened.viewer_kind === flushedTab.viewer_kind;
    const shouldCarryOver =
      sameViewerKind && (flushedViewerState !== null || flushedAnchor !== null);
    const carriedTab: DocOpenResponse = shouldCarryOver
      ? {
          ...reopened,
          last_anchor: flushedAnchor ?? reopened.last_anchor,
          zoom_scale:
            typeof flushedZoom === 'number' && Number.isFinite(flushedZoom) && flushedZoom > 0
              ? flushedZoom
              : reopened.zoom_scale,
          view_state: flushedViewerState ?? reopened.view_state,
        }
      : reopened;
    // If the tab transitioned into lightweight edit mode while this read-only
    // reload was in flight, keep the active editor session intact instead of
    // replacing its doc_id out from under `editingSessions`.
    if (ctx.editingSessionsRef?.current[docId]) {
      void engineClient.docClose(reopened.doc_id).catch(() => {});
      return true;
    }
    const replaced = ctx.replaceTab(
      docId,
      carriedTab,
      sameViewerKind && flushedViewerState
        ? { viewerState: flushedViewerState, allowDuplicate: true }
        : { allowDuplicate: true },
    );
    if (!replaced) {
      void engineClient.docClose(reopened.doc_id).catch(() => {});
      return false;
    }
    clearEpubSpineCache(docId);
    markDocOpenReady(reopened, startPerf);
    // Still the same opening of the file: choices made for it carry over.
    transferRemoteImageConsent(docId, reopened.doc_id);
    ctx.clearShellErrorsForUri(flushedTab.uri);
    ctx.clearShellErrorsForUri(reopened.uri);
    if (
      !isPreviewTab(flushedTab) &&
      shouldCarryOver &&
      flushedViewerState &&
      reopened.file_id !== flushedTab.file_id
    ) {
      void carryReadingProgress(reopened.doc_id, flushedViewerState).catch(() => {});
    }
    // Closing the superseded session is best-effort: the tab already shows
    // the fresh document either way.
    await engineClient.docClose(docId).catch(() => {});
    if (!isPreviewTab(flushedTab)) await ctx.refreshRecentFiles();
    return true;
  } catch (err) {
    if (!useAppStore.getState().tabs.some((tb) => tb.doc_id === docId)) {
      return false;
    }
    ctx.setLastError({ ...normalizeAppError(err), uri: target.uri, docId, retryKind: 'reload' });
    return false;
  } finally {
    ctx.reloadingDocIdsRef.current.delete(docId);
  }
}

/**
 * WS-04 same-file dual open: a fresh engine session (independent doc_id and
 * viewId) for a URI that may already be open. The new instance starts from
 * the carried view state but evolves independently afterwards.
 */
export async function openDuplicateDocumentInstance(
  ctx: DocTabMutationsContext,
  uri: string,
  options: {
    inSplit?: boolean;
    source?: DocSource;
    allowDuplicate?: boolean;
    carry?: Pick<ClosedTabEntry, 'viewState' | 'anchor' | 'zoomScale'> | null;
  } = {},
): Promise<boolean> {
  if (isEphemeralUri(uri)) return false;
  if (useAppStore.getState().trayHibernated) {
    ctx.setTrayHibernated(false);
  }
  try {
    const startPerf = performance.now();
    const { recent_epoch } = await ctx.history.capture();
    const openedRaw = await engineClient.docOpen(uri, { recentEpoch: recent_epoch });
    const carry = options.carry ?? null;
    const carriedViewState = carry?.viewState
      ? (JSON.parse(JSON.stringify(carry.viewState)) as Record<string, unknown>)
      : null;
    const opened: DocOpenResponse = carry
      ? {
          ...openedRaw,
          last_anchor: carry.anchor ?? openedRaw.last_anchor,
          zoom_scale:
            Number.isFinite(carry.zoomScale) && carry.zoomScale > 0
              ? carry.zoomScale
              : openedRaw.zoom_scale,
          view_state: carriedViewState ?? openedRaw.view_state,
        }
      : openedRaw;
    const inserted = ctx.openTab(opened, {
      activate: true,
      allowDuplicate: options.allowDuplicate ?? true,
      openInSecondary: options.inSplit === true,
      source: options.source,
    });
    if (!inserted) {
      void engineClient.docClose(opened.doc_id).catch(() => {});
      return false;
    }
    if (carriedViewState) {
      useAppStore.getState().setViewerState(opened.doc_id, carriedViewState);
    }
    ctx.clearShellErrorsForUri(uri);
    ctx.clearShellErrorsForUri(opened.uri);
    markDocOpenReady(opened, startPerf);
    await ctx.refreshRecentFiles();
    return true;
  } catch (err) {
    ctx.setLastError({ ...normalizeAppError(err), uri, retryKind: 'open' });
    return false;
  }
}

export async function duplicateDocumentTab(
  ctx: DocTabMutationsContext,
  docId: number,
  inSplit = false,
): Promise<boolean> {
  const state = useAppStore.getState();
  const target = state.tabs.find((tb) => tb.doc_id === docId);
  if (!target || isEphemeralUri(target.uri) || isPreviewTab(target)) return false;
  if (inSplit) {
    // The source instance becomes the primary pane; the copy opens beside it.
    if (state.secondaryDocId === docId) {
      ctx.swapSplitPanes();
    } else if (state.activeDocId !== docId) {
      ctx.exitSplit();
      ctx.selectTab(docId);
    }
  }
  if (!useAppStore.getState().hibernatedDocIds.includes(docId)) {
    await flushViewerState(docId);
  }
  const current = useAppStore.getState();
  const flushed = current.tabs.find((tb) => tb.doc_id === docId);
  if (!flushed) return false;
  return openDuplicateDocumentInstance(ctx, flushed.uri, {
    inSplit,
    source: current.docSources[current.viewBindings[docId]?.viewId],
    carry: {
      viewState: current.viewerStates[docId] ?? flushed.view_state,
      anchor: flushed.last_anchor,
      zoomScale: flushed.zoom_scale,
    },
  });
}

export async function replaceDocumentTabUri(
  ctx: DocTabMutationsContext,
  oldDocId: number,
  primaryUri: string,
  fallbackUris: string[] = [],
): Promise<void> {
  const candidates = [primaryUri, ...fallbackUris];
  const replaceHistory = ctx.history.capture();
  const seq = (ctx.replaceTabSeqRef.current.get(oldDocId) ?? 0) + 1;
  ctx.replaceTabSeqRef.current.set(oldDocId, seq);
  let skippedErr: AppErrorPayload | null = null;
  let skippedUri: string | null = null;

  try {
    for (const nextUri of candidates) {
      if (
        ctx.replaceTabSeqRef.current.get(oldDocId) !== seq ||
        !useAppStore.getState().tabs.some((tb) => tb.doc_id === oldDocId)
      ) {
        return;
      }
      const existing = useAppStore.getState().tabs.find((tb) => tb.uri === nextUri);
      if (existing) {
        ctx.clearShellErrorsForUri(nextUri);
        if (existing.doc_id !== oldDocId) {
          ctx.selectTab(existing.doc_id);
        }
        return;
      }
      try {
        const startPerf = performance.now();
        const opened = await engineClient.docOpen(nextUri, {
          recentEpoch: (await replaceHistory).recent_epoch,
        });
        const curState = useAppStore.getState();
        const stillPresent = curState.tabs.some((tb) => tb.doc_id === oldDocId);
        if (ctx.replaceTabSeqRef.current.get(oldDocId) !== seq || !stillPresent) {
          void engineClient.docClose(opened.doc_id).catch(() => {});
          return;
        }
        const collision = curState.tabs.find(
          (tb) => tb.doc_id !== oldDocId && tb.uri === opened.uri,
        );
        if (collision) {
          if (curState.hibernatedDocIds.includes(collision.doc_id)) {
            const replacedCollision = ctx.replaceTab(collision.doc_id, opened);
            if (replacedCollision) {
              clearEpubSpineCache(collision.doc_id);
              markDocOpenReady(opened, startPerf);
              if (curState.activeDocId === oldDocId) ctx.selectTab(opened.doc_id);
            } else {
              void engineClient.docClose(opened.doc_id).catch(() => {});
            }
          } else {
            void engineClient.docClose(opened.doc_id).catch(() => {});
            if (curState.activeDocId === oldDocId) ctx.selectTab(collision.doc_id);
          }
          return;
        }
        const replaced = ctx.replaceTab(oldDocId, opened);
        if (!replaced) {
          void engineClient.docClose(opened.doc_id).catch(() => {});
          return;
        }
        ctx.suppressLateEdit(replaceHistory);
        clearEpubSpineCache(oldDocId);
        markDocOpenReady(opened, startPerf);
        ctx.clearShellErrorsForUri(nextUri);
        ctx.clearShellErrorsForUri(opened.uri);
        if (skippedUri) ctx.clearShellErrorsForUri(skippedUri);
        if (skippedErr && skippedUri) {
          const skippedName = formatResourceUriLocation(skippedUri).fileName;
          ctx.showShellToast(
            `${skippedName}: ${ctx.t(
              appErrorI18nKey(skippedErr),
              sanitizeErrorParamsForDisplay(skippedErr.params),
            )}`,
          );
        }
        void (async () => {
          await flushViewerState(oldDocId);
          await engineClient.docClose(oldDocId).catch(() => {});
          await ctx.refreshRecentFiles();
        })().catch(() => {});
        return;
      } catch (err) {
        skippedUri = nextUri;
        skippedErr = normalizeAppError(err);
      }
    }

    if (
      skippedErr &&
      skippedUri &&
      ctx.replaceTabSeqRef.current.get(oldDocId) === seq &&
      useAppStore.getState().tabs.some((tb) => tb.doc_id === oldDocId)
    ) {
      ctx.setLastError({ ...skippedErr, uri: skippedUri, docId: oldDocId, retryKind: 'open' });
    }
  } finally {
    if (ctx.replaceTabSeqRef.current.get(oldDocId) === seq) {
      ctx.replaceTabSeqRef.current.delete(oldDocId);
    }
  }
}
