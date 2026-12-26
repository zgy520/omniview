import type { MutableRefObject } from 'react';
import type { HistoryState } from '../../generated/core';
import { engineClient } from '../../services/engineClient';
import { notifySourceChangedBlocked } from '../../services/externalChangeRegistry';
import {
  notifyExternalNotesAppend,
  publishNotesPageChanged,
  publishNotesTreeChanged,
  tryDispatchCanvasOsDrop,
} from '../../services/notesBridge';
import { publishFileOpProgress, publishResourceMutated } from '../../services/resourceMutationBus';
import { useAppStore } from '../../store/appStore';
import { sameShellTabs } from '../../store/useAppStoreEq';
import { defaultWindowHandoffGuard } from '../../utils/windowHandoff';

const EXTERNAL_URI_BATCH_MS = 20;

export interface BootstrapListenersContext {
  isCancelled: () => boolean;
  unlisteners: Array<() => void>;
  windowId: string;
  history: { capture: () => Promise<HistoryState> };
  openManyRef: MutableRefObject<
    (
      uris: string[],
      batchHistory?: Promise<HistoryState>,
      source?: 'startup' | 'interactive',
    ) => Promise<boolean>
  >;
  explorerPreviewRef: MutableRefObject<(uri: string) => Promise<void>>;
  handleWindowCloseRef: MutableRefObject<() => Promise<void>>;
  handleAppQuitRef: MutableRefObject<(fromNativeEvent?: boolean) => Promise<void>>;
  reloadTabRef?: MutableRefObject<(docId: number) => Promise<boolean>>;
  editingSessionsRef?: MutableRefObject<Record<number, unknown>>;
  setDraggingOver: (dragging: boolean) => void;
}

export async function registerBootstrapListeners(ctx: BootstrapListenersContext): Promise<void> {
  let externalUriBatch: string[] = [];
  let externalPolicy: Promise<HistoryState> | undefined;
  let externalUriTimer: number | null = null;

  const flushExternalUriBatch = () => {
    if (externalUriTimer !== null) {
      window.clearTimeout(externalUriTimer);
      externalUriTimer = null;
    }
    const batch = externalUriBatch;
    const policy = externalPolicy;
    externalPolicy = undefined;
    externalUriBatch = [];
    if (ctx.isCancelled() || batch.length === 0) return;
    void ctx.openManyRef.current(batch, policy);
  };

  ctx.unlisteners.push(() => {
    if (externalUriTimer !== null) {
      window.clearTimeout(externalUriTimer);
      externalUriTimer = null;
    }
    externalUriBatch = [];
  });

  const register = async (pending: Promise<() => void>) => {
    try {
      const unlisten = await pending;
      if (ctx.isCancelled()) unlisten();
      else ctx.unlisteners.push(unlisten);
    } catch {
      // Non-fatal: continue startup if a listener cannot be registered.
    }
  };

  await Promise.all([
    register(
      engineClient.onEngineEvent((evt) => {
        if (ctx.isCancelled()) return;
        if (evt.event === 'hash_computed') {
          useAppStore.getState().confirmIdentity(evt);
        } else if (evt.event === 'resource_mutated') {
          const impact = useAppStore.getState().applyResourceMutation(evt);
          for (const docId of impact.deletedDocIds) {
            notifySourceChangedBlocked(docId, 'missing');
          }
          publishResourceMutated(evt);
        } else if (evt.event === 'file_op_progress') {
          publishFileOpProgress(evt);
        } else if (evt.event === 'document_content_saved') {
          const targetUri = evt.uri;
          const lower = targetUri.toLowerCase();
          const state = useAppStore.getState();
          const matching = state.tabs.filter(
            (tb) =>
              tb.doc_id > 0 &&
              !ctx.editingSessionsRef?.current[tb.doc_id] &&
              !state.hibernatedDocIds.includes(tb.doc_id) &&
              (tb.uri === targetUri ||
                (targetUri.startsWith('file:') && tb.uri.toLowerCase() === lower)),
          );
          for (const tb of matching) {
            void ctx.reloadTabRef?.current(tb.doc_id);
          }
        } else if (evt.event === 'notes_page_changed') {
          publishNotesPageChanged(evt.page_id, evt.source_view_id ?? undefined);
          if (!evt.source_view_id) {
            notifyExternalNotesAppend();
          }
        } else if (evt.event === 'notes_tree_changed') {
          publishNotesTreeChanged(evt.reason);
        }
      }),
    ),
    register(
      engineClient.onOpenExternalUri((uri) => {
        if (ctx.isCancelled() || !uri) return;
        const policy = ctx.history.capture();
        if (externalPolicy && externalPolicy !== policy) flushExternalUriBatch();
        externalPolicy = policy;
        externalUriBatch.push(uri);
        if (externalUriTimer === null) {
          externalUriTimer = window.setTimeout(flushExternalUriBatch, EXTERNAL_URI_BATCH_MS);
        }
      }),
    ),
    register(
      engineClient.onOsFileDrop((payload) => {
        if (ctx.isCancelled() || !payload?.uris?.length) return;
        if (tryDispatchCanvasOsDrop(payload.uris, payload.x, payload.y)) {
          return;
        }
        const policy = ctx.history.capture();
        void ctx.openManyRef.current(payload.uris, policy);
      }),
    ),
    register(
      engineClient.onExplorerPreviewUri((uri) => {
        if (ctx.isCancelled() || !uri) return;
        void ctx.explorerPreviewRef.current(uri);
      }),
    ),
    register(
      engineClient.onDragState((dragging) => {
        if (!ctx.isCancelled()) ctx.setDraggingOver(dragging);
      }),
    ),
    register(
      engineClient.onCloseRequested(() => {
        void ctx.handleWindowCloseRef.current();
      }),
    ),
    register(
      engineClient.onQuitRequested(() => {
        void ctx.handleAppQuitRef.current(true);
      }),
    ),
    register(
      engineClient.onHandoffCommitted((handoff) => {
        if (ctx.isCancelled() || handoff.source_window_id !== ctx.windowId) return;
        if (
          !defaultWindowHandoffGuard.acceptRemoteHandoff(
            handoff.tab_key,
            handoff.target_window_id,
            handoff.epoch,
          )
        ) {
          return;
        }
        // Ownership transferred to the target window; drop local tab without closing doc_id.
        useAppStore.getState().closeTab(handoff.doc_id);
      }),
    ),
  ]);
}

/**
 * Subscribe before taking snapshots: an early event is recoverable, a later one
 * wins over a pending query. Only accepted live bindings need a lookup.
 */
export function subscribeIdentityBindings(ctx: Pick<BootstrapListenersContext, 'isCancelled' | 'unlisteners'>): void {
  function checkBindings(
    state: ReturnType<typeof useAppStore.getState>,
    previous?: typeof state,
  ) {
    if (
      previous &&
      previous.hibernatedDocIds === state.hibernatedDocIds &&
      sameShellTabs(previous.tabs, state.tabs)
    ) {
      return;
    }
    const existing = new Set(previous?.tabs.map((tab) => tab.doc_id));
    for (const id of previous?.hibernatedDocIds ?? []) existing.delete(id);
    const dormant = new Set(state.hibernatedDocIds);
    for (const { doc_id, identity_verified } of state.tabs) {
      if (doc_id <= 0 || identity_verified || existing.has(doc_id) || dormant.has(doc_id)) {
        continue;
      }
      void engineClient
        .docGetIdentity(doc_id)
        .then((identity) => {
          if (!ctx.isCancelled() && identity?.doc_id === doc_id) {
            useAppStore.getState().confirmIdentity(identity);
          }
        })
        .catch(() => {}); // HashComputed can still finish the confirmation.
    }
  }
  ctx.unlisteners.push(useAppStore.subscribe(checkBindings));
  checkBindings(useAppStore.getState());
}
