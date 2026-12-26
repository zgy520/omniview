import type { Dispatch, MutableRefObject, SetStateAction } from 'react';
import type { HistoryState } from '../../generated/core';
import { partitionDirectoryUris } from '../../components/explorer/directoryUri';
import { engineClient } from '../../services/engineClient';
import {
  allocateDormantDocId,
  createDormantTabPlaceholder,
  focusedView,
  useAppStore,
  type DocSource,
  type ShellErrorInput,
} from '../../store/appStore';
import type { DocOpenResponse } from '../../types/engine';
import { normalizeAppError } from '../../utils/appError';
import { runBoundedConcurrency } from '../../utils/startup';
import { markDocOpenReady } from './docOpenReady';

const BATCH_OPEN_CONCURRENCY = 4;

export interface DocBatchOpenContext {
  mountedRef: MutableRefObject<boolean>;
  wakingDocIdsRef: MutableRefObject<Set<number>>;
  setWakingDocIds: Dispatch<SetStateAction<number[]>>;
  suppressLateEdit: (policy: Promise<HistoryState>) => void;
  refreshRecentFiles: () => Promise<void>;
  openUriInternal: (
    uri: string,
    options?: { fragment?: string | null; activate?: boolean; preview?: boolean; source?: DocSource },
    policy?: Promise<HistoryState>,
  ) => Promise<boolean>;
  openDirectoryTab: ReturnType<typeof useAppStore.getState>['openDirectoryTab'];
  setTrayHibernated: ReturnType<typeof useAppStore.getState>['setTrayHibernated'];
  appendDormantTabs: ReturnType<typeof useAppStore.getState>['appendDormantTabs'];
  selectTab: ReturnType<typeof useAppStore.getState>['selectTab'];
  closeTab: ReturnType<typeof useAppStore.getState>['closeTab'];
  replaceTab: ReturnType<typeof useAppStore.getState>['replaceTab'];
  clearShellErrorsForUri: ReturnType<typeof useAppStore.getState>['clearShellErrorsForUri'];
  setWakeError: ReturnType<typeof useAppStore.getState>['setWakeError'];
  setLastError: (err: ShellErrorInput | null) => void;
}

/**
 * Opens several files: inserts ordered placeholders immediately so tabs
 * appear in requested order, opens up to `BATCH_OPEN_CONCURRENCY` files in
 * parallel, promotes each tab as soon as it finishes without waiting for
 * slower files, and refreshes the recent list once at the end.
 */
export async function openManyDocuments(
  ctx: DocBatchOpenContext,
  uris: string[],
  batchHistory: Promise<HistoryState>,
  source: 'startup' | 'interactive' = 'interactive',
): Promise<boolean> {
  // Three-entry routing (CLI / drag-drop / picker): directories open as
  // directory tabs, documents keep the existing batch path.
  const partitioned = partitionDirectoryUris(uris);
  for (const dirUri of partitioned.directories) ctx.openDirectoryTab(dirUri);
  const unique = [...new Set(partitioned.documents.filter((uri) => uri.length > 0))];
  if (unique.length === 0) return partitioned.directories.length > 0;
  if (unique.length === 1) {
    const opened = await ctx.openUriInternal(unique[0], { activate: true }, batchHistory);
    if (opened && ctx.mountedRef.current && source === 'interactive') {
      await ctx.refreshRecentFiles();
    }
    return opened;
  }

  if (useAppStore.getState().trayHibernated) {
    ctx.setTrayHibernated(false);
  }

  const initialState = useAppStore.getState();
  const newPlaceholders: DocOpenResponse[] = [];
  const tasks: Array<{ uri: string; placeholderId: number; isNewPlaceholder: boolean }> = [];
  let firstTargetId: number | null = null;
  let firstIsAlreadyLive = false;
  let anyOpened = false;

  for (const uri of unique) {
    const existing = initialState.tabs.find((tb) => tb.uri === uri);
    if (existing) {
      if (firstTargetId === null) firstTargetId = existing.doc_id;
      if (initialState.hibernatedDocIds.includes(existing.doc_id)) {
        tasks.push({ uri, placeholderId: existing.doc_id, isNewPlaceholder: false });
      } else {
        if (firstTargetId === existing.doc_id) firstIsAlreadyLive = true;
        anyOpened = true;
      }
    } else {
      const placeholderId = allocateDormantDocId();
      newPlaceholders.push(createDormantTabPlaceholder(uri, placeholderId));
      tasks.push({ uri, placeholderId, isNewPlaceholder: true });
      if (firstTargetId === null) firstTargetId = placeholderId;
    }
  }

  let preMarkedFirstId: number | null = null;
  if (
    firstTargetId !== null &&
    !firstIsAlreadyLive &&
    !ctx.wakingDocIdsRef.current.has(firstTargetId)
  ) {
    ctx.wakingDocIdsRef.current.add(firstTargetId);
    preMarkedFirstId = firstTargetId;
  }

  if (newPlaceholders.length > 0) {
    ctx.appendDormantTabs(
      newPlaceholders,
      firstTargetId !== null ? { activateDocId: firstTargetId } : undefined,
    );
    if (firstIsAlreadyLive && firstTargetId !== null) ctx.selectTab(firstTargetId);
  } else if (firstTargetId !== null) {
    ctx.selectTab(firstTargetId);
  }

  ctx.suppressLateEdit(batchHistory);
  let batchPendingActiveId: number | null = !firstIsAlreadyLive ? firstTargetId : null;

  try {
    await runBoundedConcurrency(tasks, BATCH_OPEN_CONCURRENCY, async (task) => {
      if (!ctx.mountedRef.current) return;
      const stillInTabs = useAppStore
        .getState()
        .tabs.some((tb) => tb.doc_id === task.placeholderId);
      if (!stillInTabs) {
        if (preMarkedFirstId === task.placeholderId) {
          ctx.wakingDocIdsRef.current.delete(task.placeholderId);
          preMarkedFirstId = null;
        }
        return;
      }
      if (
        ctx.wakingDocIdsRef.current.has(task.placeholderId) &&
        task.placeholderId !== preMarkedFirstId
      ) {
        return;
      }

      if (preMarkedFirstId === task.placeholderId) {
        preMarkedFirstId = null;
      }
      ctx.wakingDocIdsRef.current.add(task.placeholderId);
      ctx.setWakingDocIds((ids) =>
        ids.includes(task.placeholderId) ? ids : [...ids, task.placeholderId],
      );

      try {
        const startPerf = performance.now();
        const opened = await engineClient.docOpen(task.uri, {
          recentEpoch: (await batchHistory).recent_epoch,
        });
        if (!ctx.mountedRef.current || useAppStore.getState().trayHibernated) {
          void engineClient.docClose(opened.doc_id).catch(() => {});
          return;
        }

        ctx.clearShellErrorsForUri(task.uri);
        ctx.clearShellErrorsForUri(opened.uri);

        const curState = useAppStore.getState();
        if (!curState.tabs.some((tb) => tb.doc_id === task.placeholderId)) {
          void engineClient.docClose(opened.doc_id).catch(() => {});
          return;
        }

        const duplicate = curState.tabs.find(
          (tb) => tb.doc_id !== task.placeholderId && tb.uri === opened.uri,
        );
        if (duplicate) {
          void engineClient.docClose(opened.doc_id).catch(() => {});
          if (task.isNewPlaceholder) {
            ctx.closeTab(task.placeholderId);
          }
          if (
            batchPendingActiveId !== null &&
            curState.activeDocId === batchPendingActiveId &&
            batchPendingActiveId === task.placeholderId
          ) {
            ctx.selectTab(duplicate.doc_id);
            batchPendingActiveId = null;
          }
          anyOpened = true;
          return;
        }

        const wasPendingAnchor =
          batchPendingActiveId !== null && curState.activeDocId === batchPendingActiveId;
        const replaced = ctx.replaceTab(task.placeholderId, opened);
        if (!replaced) {
          void engineClient.docClose(opened.doc_id).catch(() => {});
          return;
        }

        markDocOpenReady(opened, startPerf);
        anyOpened = true;

        if (task.placeholderId === batchPendingActiveId) {
          // Replacing the first placeholder keeps its view but does not record
          // navigation. Only commit a successful open that is still in front.
          const front = focusedView(useAppStore.getState());
          if (front?.kind === 'document' && front.docId === opened.doc_id) {
            ctx.selectTab(opened.doc_id);
          }
          batchPendingActiveId = null;
        } else if (wasPendingAnchor) {
          ctx.selectTab(opened.doc_id);
          batchPendingActiveId = null;
        }
      } catch (err) {
        if (!ctx.mountedRef.current) return;
        ctx.setLastError({ ...normalizeAppError(err), uri: task.uri, retryKind: 'open' as const });
        const curState = useAppStore.getState();
        if (task.isNewPlaceholder && curState.tabs.some((tb) => tb.doc_id === task.placeholderId)) {
          const wasPendingActive = batchPendingActiveId === task.placeholderId;
          const wasActive = curState.activeDocId === task.placeholderId;
          ctx.closeTab(task.placeholderId);
          if (wasPendingActive || wasActive) {
            const afterState = useAppStore.getState();
            const liveTab = afterState.tabs.find(
              (tb) => !afterState.hibernatedDocIds.includes(tb.doc_id),
            );
            if (liveTab) {
              ctx.selectTab(liveTab.doc_id);
              batchPendingActiveId = null;
            } else {
              const nextTask = tasks.find((tk) =>
                afterState.tabs.some((tb) => tb.doc_id === tk.placeholderId),
              );
              if (nextTask) {
                ctx.selectTab(nextTask.placeholderId);
                if (wasPendingActive) batchPendingActiveId = nextTask.placeholderId;
              } else {
                batchPendingActiveId = null;
              }
            }
          }
        } else if (!task.isNewPlaceholder) {
          ctx.setWakeError(task.placeholderId, normalizeAppError(err));
        }
      } finally {
        ctx.suppressLateEdit(batchHistory);
        ctx.wakingDocIdsRef.current.delete(task.placeholderId);
        ctx.setWakingDocIds((ids) => ids.filter((id) => id !== task.placeholderId));
      }
    });
  } finally {
    if (preMarkedFirstId !== null) {
      ctx.wakingDocIdsRef.current.delete(preMarkedFirstId);
    }
  }

  if (anyOpened && ctx.mountedRef.current && source === 'interactive') {
    await ctx.refreshRecentFiles();
  }
  return anyOpened;
}
