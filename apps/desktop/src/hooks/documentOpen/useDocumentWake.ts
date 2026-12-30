import { useCallback, useEffect, useRef, useState } from 'react';
import type { HistoryState } from '../../generated/core';
import { transferRemoteImageConsent } from '../../components/text/utils/remoteImages';
import { engineClient } from '../../services/engineClient';
import { clearEpubSpineCache } from '../../services/epubClient';
import { useAppStore, type ShellErrorInput } from '../../store/appStore';
import type { AppErrorPayload } from '../../types/engine';
import { normalizeAppError } from '../../utils/appError';
import { markDocOpenReady } from './docOpenReady';

export interface UseDocumentWakeOptions {
  trayHibernated: boolean;
  primaryDocId: number | null;
  secondaryDocId: number | null;
  hibernatedDocIds: number[];
  wakeErrors: Record<number, AppErrorPayload>;
  history: { capture: () => Promise<HistoryState> };
  replaceTab: ReturnType<typeof useAppStore.getState>['replaceTab'];
  setTrayHibernated: ReturnType<typeof useAppStore.getState>['setTrayHibernated'];
  setWakeError: ReturnType<typeof useAppStore.getState>['setWakeError'];
  clearShellErrorsForUri: ReturnType<typeof useAppStore.getState>['clearShellErrorsForUri'];
  setLastError: (err: ShellErrorInput | null) => void;
}

export function useDocumentWake({
  trayHibernated,
  primaryDocId,
  secondaryDocId,
  hibernatedDocIds,
  wakeErrors,
  history,
  replaceTab,
  setTrayHibernated,
  setWakeError,
  clearShellErrorsForUri,
  setLastError,
}: UseDocumentWakeOptions) {
  const [wakingDocIds, setWakingDocIds] = useState<number[]>([]);
  const wakingDocIdsRef = useRef<Set<number>>(new Set());

  const wakeTabIfHibernated = useCallback(
    async (docId: number, policy = history.capture()) => {
      const state = useAppStore.getState();
      if (!state.hibernatedDocIds.includes(docId) || wakingDocIdsRef.current.has(docId)) {
        return;
      }
      const target = state.tabs.find((tb) => tb.doc_id === docId);
      if (!target) return;
      wakingDocIdsRef.current.add(docId);
      setWakingDocIds((ids) => [...ids, docId]);
      try {
        const startPerf = performance.now();
        const reopened = await engineClient.docOpen(target.uri, {
          recentEpoch: (await policy).recent_epoch,
        });
        if (useAppStore.getState().trayHibernated) {
          void engineClient.docClose(reopened.doc_id).catch(() => {});
          return;
        }
        const replaced = replaceTab(docId, reopened, { allowDuplicate: true });
        if (!replaced) {
          void engineClient.docClose(reopened.doc_id).catch(() => {});
          return;
        }
        clearEpubSpineCache(docId);
        markDocOpenReady(reopened, startPerf);
        transferRemoteImageConsent(docId, reopened.doc_id);
        setWakeError(docId, null);
        clearShellErrorsForUri(target.uri);
        clearShellErrorsForUri(reopened.uri);
      } catch (err) {
        if (!useAppStore.getState().tabs.some((tb) => tb.doc_id === docId)) {
          return;
        }
        // Keep the placeholder: dropping the tab would silently lose the
        // session entry. It stays marked with the error and can be retried,
        // revealed in the folder, opened externally, or removed.
        const normalized = normalizeAppError(err);
        setWakeError(docId, normalized);
        setLastError({ ...normalized, uri: target.uri, docId, retryKind: 'wake' });
      } finally {
        wakingDocIdsRef.current.delete(docId);
        setWakingDocIds((ids) => ids.filter((id) => id !== docId));
      }
    },
    [replaceTab, setLastError, setWakeError, clearShellErrorsForUri, history],
  );

  const wakeFromTray = useCallback(() => {
    if (!useAppStore.getState().trayHibernated) return;
    setTrayHibernated(false);
  }, [setTrayHibernated]);

  useEffect(() => {
    const onFocus = () => wakeFromTray();
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        wakeFromTray();
      }
    };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [wakeFromTray]);

  useEffect(() => {
    if (trayHibernated) return;
    for (const id of [primaryDocId, secondaryDocId]) {
      if (id !== null && hibernatedDocIds.includes(id) && !wakeErrors[id]) {
        void wakeTabIfHibernated(id);
      }
    }
  }, [trayHibernated, primaryDocId, secondaryDocId, hibernatedDocIds, wakeErrors, wakeTabIfHibernated]);

  return {
    wakingDocIds,
    wakingDocIdsRef,
    setWakingDocIds,
    wakeTabIfHibernated,
  };
}
