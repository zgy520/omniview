import { useCallback, useEffect, useRef, useState } from 'react';
import type { ResourceAvailability, ResourceStatus } from '../generated/core';
import { docClient } from '../services/docClient';
import {
  getExternalChangeOwner,
  subscribeSourceChangedBlocked,
  type ExternalChangeOwner,
} from '../services/externalChangeRegistry';
import { nextEngineRequestId } from '../services/transport';
import type { DocOpenResponse } from '../types/core';

export type ExternalChangeNoticeKind =
  | 'modified'
  | 'replaced'
  | 'missing'
  | 'access_denied'
  | 'temporarily_unavailable'
  | 'blocked';

export interface ExternalChangeNotice {
  docId: number;
  uri: string;
  contentGeneration: number;
  kind: ExternalChangeNoticeKind;
  availability: ResourceAvailability;
  readAccess: ResourceAvailability;
  sizeBytes: number | null;
  modifiedAt: number | null;
  blockedRead: boolean;
  signature: string;
  reloadFailed: boolean;
}

export function classifyExternalChange(
  status: ResourceStatus,
  blockedRead: boolean,
  owner: ExternalChangeOwner | null,
): ExternalChangeNoticeKind | null {
  if (status.availability === 'missing') return 'missing';
  if (status.availability === 'access_denied' || status.read_access === 'access_denied') {
    return 'access_denied';
  }
  if (
    status.availability === 'temporarily_unavailable' ||
    status.read_access === 'temporarily_unavailable'
  ) {
    return 'temporarily_unavailable';
  }
  if (status.change === 'replaced') return 'replaced';
  if (status.change === 'modified') {
    // Let active Tail / Markdown auto-refresh take ownership of ordinary edits
    // so the same change is not handled twice. Blocked reads still surface here.
    if (!blockedRead && (owner === 'tail' || owner === 'markdown_refresh')) {
      return null;
    }
    return 'modified';
  }
  if (blockedRead) return 'blocked';
  return null;
}

function buildSignature(
  kind: ExternalChangeNoticeKind,
  status: ResourceStatus,
  blockedRead: boolean,
): string {
  return [
    kind,
    status.content_generation,
    status.availability,
    status.read_access,
    status.size_bytes ?? 'null',
    status.modified_at ?? 'null',
    status.change,
    blockedRead ? 'blocked' : 'probe',
  ].join('|');
}

interface UseExternalChangeMonitorParams {
  activeDocId: number | null;
  activeTab: DocOpenResponse | null;
  tabs: DocOpenResponse[];
  trayHibernated: boolean;
  hibernatedDocIds: number[];
  onReloadTab: (docId: number) => Promise<boolean>;
}

interface InFlightProbe {
  docId: number;
  requestId: number;
  blockedRead: boolean;
}

/**
 * Monitors external changes for the active open document on window focus,
 * visibility return, tab switch, and read-blocked `source_changed` errors.
 *
 * - Coalesces overlapping triggers per `(doc_id, content_generation)`.
 * - Cancels in-flight probes on tab switch / close / unmount and drops stale replies.
 * - Ignoring a notice stores only its UI signature (never alters the engine baseline).
 * - A failed reload keeps the notice visible and does not advance or clear the baseline.
 */
export function useExternalChangeMonitor({
  activeDocId,
  activeTab,
  tabs,
  trayHibernated,
  hibernatedDocIds,
  onReloadTab,
}: UseExternalChangeMonitorParams) {
  const [notices, setNotices] = useState<Record<number, ExternalChangeNotice>>({});
  const [reloadingDocIds, setReloadingDocIds] = useState<Record<number, boolean>>({});

  const activeDocIdRef = useRef<number | null>(activeDocId);
  activeDocIdRef.current = activeDocId;
  const activeTabRef = useRef<DocOpenResponse | null>(activeTab);
  activeTabRef.current = activeTab;
  const trayHibernatedRef = useRef(trayHibernated);
  trayHibernatedRef.current = trayHibernated;
  const hibernatedRef = useRef(hibernatedDocIds);
  hibernatedRef.current = hibernatedDocIds;

  const inFlightRef = useRef<InFlightProbe | null>(null);
  const latestReqByDocRef = useRef<Map<number, number>>(new Map());
  const ignoredRef = useRef<Map<string, string>>(new Map());
  const pendingBlockedRef = useRef<Set<number>>(new Set());
  const mountedRef = useRef(true);

  const cancelInFlight = useCallback(() => {
    const current = inFlightRef.current;
    if (!current) return;
    inFlightRef.current = null;
    latestReqByDocRef.current.delete(current.docId);
    void docClient.requestCancel(current.requestId).catch(() => {});
  }, []);

  const checkDoc = useCallback(
    (docId: number, options?: { blockedRead?: boolean }) => {
      if (!mountedRef.current) return;
      if (trayHibernatedRef.current) return;
      if (hibernatedRef.current.includes(docId)) return;
      const tab = activeTabRef.current;
      if (!tab || tab.doc_id !== docId || activeDocIdRef.current !== docId) {
        if (options?.blockedRead) {
          pendingBlockedRef.current.add(docId);
        }
        return;
      }

      const blockedRead = Boolean(options?.blockedRead) || pendingBlockedRef.current.has(docId);
      const existing = inFlightRef.current;
      if (existing && existing.docId === docId) {
        // Coalesce into the active probe; upgrade blocked flag if read-blocked arrived.
        if (blockedRead) {
          existing.blockedRead = true;
          pendingBlockedRef.current.add(docId);
        }
        return;
      }

      if (existing) {
        cancelInFlight();
      }

      const requestId = nextEngineRequestId();
      const probe: InFlightProbe = { docId, requestId, blockedRead };
      inFlightRef.current = probe;
      latestReqByDocRef.current.set(docId, requestId);

      void docClient
        .docGetResourceStatus(docId, requestId)
        .then((status) => {
          if (!mountedRef.current) return;
          if (latestReqByDocRef.current.get(docId) !== requestId) return;
          if (inFlightRef.current?.requestId === requestId) {
            inFlightRef.current = null;
          }
          if (!status || status.doc_id !== docId) return;
          if (activeDocIdRef.current !== docId) return;

          const effectiveBlocked = probe.blockedRead || pendingBlockedRef.current.has(docId);
          pendingBlockedRef.current.delete(docId);
          const owner = getExternalChangeOwner(docId);
          const kind = classifyExternalChange(status, effectiveBlocked, owner);
          const ignoreKey = `${docId}:${status.content_generation}`;

          if (!kind) {
            // Clear stale notice only when the file is back to an unobstructed state.
            if (status.change === 'no_change_observed') {
              setNotices((prev) => {
                if (!(docId in prev)) return prev;
                const next = { ...prev };
                delete next[docId];
                return next;
              });
            }
            return;
          }

          const signature = buildSignature(kind, status, effectiveBlocked);
          if (ignoredRef.current.get(ignoreKey) === signature) {
            return;
          }

          const uri = activeTabRef.current?.doc_id === docId ? activeTabRef.current.uri : tab.uri;
          setNotices((prev) => {
            const existingNotice = prev[docId];
            if (
              existingNotice &&
              existingNotice.signature === signature &&
              existingNotice.contentGeneration === status.content_generation
            ) {
              return prev;
            }
            return {
              ...prev,
              [docId]: {
                docId,
                uri,
                contentGeneration: status.content_generation,
                kind,
                availability: status.availability,
                readAccess: status.read_access,
                sizeBytes: status.size_bytes,
                modifiedAt: status.modified_at,
                blockedRead: effectiveBlocked,
                signature,
                reloadFailed: false,
              },
            };
          });
        })
        .catch(() => {
          if (inFlightRef.current?.requestId === requestId) {
            inFlightRef.current = null;
          }
          // Probe failure never alters baseline or fabricates a missing/modified alert.
        });
    },
    [cancelInFlight],
  );

  // Prune state for closed tabs.
  useEffect(() => {
    const openIds = new Set(tabs.map((tb) => tb.doc_id));
    setNotices((prev) => {
      let changed = false;
      const next: Record<number, ExternalChangeNotice> = {};
      for (const [idStr, notice] of Object.entries(prev)) {
        const id = Number(idStr);
        if (openIds.has(id)) {
          next[id] = notice;
        } else {
          changed = true;
        }
      }
      return changed ? next : prev;
    });
    for (const key of Array.from(ignoredRef.current.keys())) {
      const docId = Number(key.split(':')[0]);
      if (!openIds.has(docId)) {
        ignoredRef.current.delete(key);
      }
    }
    for (const docId of Array.from(pendingBlockedRef.current)) {
      if (!openIds.has(docId)) {
        pendingBlockedRef.current.delete(docId);
      }
    }
    if (inFlightRef.current && !openIds.has(inFlightRef.current.docId)) {
      cancelInFlight();
    }
  }, [tabs, cancelInFlight]);

  // Trigger check on active tab switch (cancel previous tab's in-flight probe).
  const isActiveHibernated = activeDocId !== null && hibernatedDocIds.includes(activeDocId);
  useEffect(() => {
    if (inFlightRef.current && inFlightRef.current.docId !== activeDocId) {
      cancelInFlight();
    }
    if (activeDocId !== null && !trayHibernated && !isActiveHibernated) {
      checkDoc(activeDocId);
    }
  }, [activeDocId, trayHibernated, isActiveHibernated, checkDoc, cancelInFlight]);

  // Trigger check on window focus / document visible.
  useEffect(() => {
    const handleFocusOrVisible = () => {
      if (document.visibilityState !== 'visible') return;
      if (trayHibernatedRef.current) return;
      const currentDocId = activeDocIdRef.current;
      if (currentDocId !== null && !hibernatedRef.current.includes(currentDocId)) {
        checkDoc(currentDocId);
      }
    };
    window.addEventListener('focus', handleFocusOrVisible);
    document.addEventListener('visibilitychange', handleFocusOrVisible);
    return () => {
      window.removeEventListener('focus', handleFocusOrVisible);
      document.removeEventListener('visibilitychange', handleFocusOrVisible);
    };
  }, [checkDoc]);

  // Trigger check immediately when any read/action hits `source_changed`.
  useEffect(() => {
    return subscribeSourceChangedBlocked((docId) => {
      if (docId === activeDocIdRef.current) {
        checkDoc(docId, { blockedRead: true });
      } else {
        pendingBlockedRef.current.add(docId);
      }
    });
  }, [checkDoc]);

  // Cancel active probe on unmount.
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      cancelInFlight();
    };
  }, [cancelInFlight]);

  const ignoreNotice = useCallback((docId: number) => {
    setNotices((prev) => {
      const target = prev[docId];
      if (!target) return prev;
      // Only suppress this exact observation signature in UI memory; engine baseline is untouched.
      ignoredRef.current.set(`${docId}:${target.contentGeneration}`, target.signature);
      const next = { ...prev };
      delete next[docId];
      return next;
    });
  }, []);

  const reloadFromNotice = useCallback(
    async (docId: number) => {
      if (reloadingDocIds[docId]) return false;
      setReloadingDocIds((prev) => ({ ...prev, [docId]: true }));
      try {
        const succeeded = await onReloadTab(docId);
        if (!mountedRef.current) return succeeded;
        if (succeeded) {
          // Baseline advanced on the new session; drop notice and ignores for the superseded docId.
          pendingBlockedRef.current.delete(docId);
          for (const key of Array.from(ignoredRef.current.keys())) {
            if (key.startsWith(`${docId}:`)) {
              ignoredRef.current.delete(key);
            }
          }
          setNotices((prev) => {
            if (!(docId in prev)) return prev;
            const next = { ...prev };
            delete next[docId];
            return next;
          });
        } else {
          // Reload failed: keep the notice visible and do NOT advance or ignore the baseline.
          setNotices((prev) => {
            const existing = prev[docId];
            if (!existing) return prev;
            return {
              ...prev,
              [docId]: { ...existing, reloadFailed: true },
            };
          });
        }
        return succeeded;
      } finally {
        if (mountedRef.current) {
          setReloadingDocIds((prev) => {
            if (!(docId in prev)) return prev;
            const next = { ...prev };
            delete next[docId];
            return next;
          });
        }
      }
    },
    [onReloadTab, reloadingDocIds],
  );

  const activeNotice = activeDocId !== null ? notices[activeDocId] ?? null : null;
  const isActiveReloading = activeDocId !== null ? Boolean(reloadingDocIds[activeDocId]) : false;

  return {
    activeNotice,
    isActiveReloading,
    ignoreNotice,
    reloadFromNotice,
  };
}
