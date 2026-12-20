import { useCallback, useEffect, useRef, useState } from 'react';
import type { ResourceAvailability, ResourceStatus } from '../generated/core';
import { docClient } from '../services/docClient';
import {
  getExternalChangeOwners,
  publishResourceStatus,
  subscribeResourceStatus,
  subscribeSourceChangedBlocked,
  type BlockedSourceReason,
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
  | 'blocked'
  | 'indeterminate';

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

type OwnerInput =
  | ExternalChangeOwner
  | ReadonlySet<ExternalChangeOwner>
  | readonly ExternalChangeOwner[]
  | null;

function hasOwner(owner: OwnerInput): boolean {
  if (!owner) return false;
  if (typeof owner === 'string') return true;
  return 'size' in owner ? owner.size > 0 : owner.length > 0;
}

export function classifyExternalChange(
  status: ResourceStatus,
  blockedRead: boolean,
  owner: OwnerInput,
  blockedReason: BlockedSourceReason | null = null,
): ExternalChangeNoticeKind | null {
  if (status.availability === 'missing' || status.read_access === 'missing') {
    return 'missing';
  }
  if (status.availability === 'access_denied' || status.read_access === 'access_denied') {
    return 'access_denied';
  }
  if (
    status.availability === 'temporarily_unavailable' ||
    status.read_access === 'temporarily_unavailable'
  ) {
    return 'temporarily_unavailable';
  }
  // Tail/Markdown adopt ordinary edits and rotations in-place and advance
  // the engine baseline; a second banner would double-take the same change.
  // A blocked read still surfaces because adoption did not complete.
  if (
    !blockedRead &&
    hasOwner(owner) &&
    (status.change === 'modified' || status.change === 'replaced')
  ) {
    return null;
  }
  if (status.change === 'replaced') return 'replaced';
  if (status.change === 'modified') return 'modified';
  if (blockedRead) {
    // An image decode failure has no structured source reason. Do not
    // attribute it to a changed file when the probe sees no such change.
    if (
      (status.change === 'no_change_observed' || status.change === 'metadata_changed') &&
      blockedReason !== 'source_changed'
    ) {
      return null;
    }
    return 'blocked';
  }
  const unsupportedSnapshot =
    status.availability === 'unsupported' &&
    !status.capabilities.live_stat &&
    !status.capabilities.immutable_snapshot;
  if (
    !unsupportedSnapshot &&
    (status.change === 'indeterminate' ||
      status.availability === 'unknown' ||
      status.read_access === 'unknown')
  ) {
    return 'indeterminate';
  }
  return null;
}

function buildSignature(kind: ExternalChangeNoticeKind, status: ResourceStatus): string {
  return [
    kind,
    status.content_generation,
    status.availability,
    status.read_access,
    status.size_bytes ?? 'null',
    status.modified_at ?? 'null',
    status.created_at ?? 'null',
    status.change,
  ].join('|');
}

interface UseExternalChangeMonitorParams {
  activeDocId: number | null;
  activeTab: DocOpenResponse | null;
  tabs: DocOpenResponse[];
  /** Visible split-pane tabs; defaults to the focused tab only. */
  visibleTabs?: DocOpenResponse[];
  trayHibernated: boolean;
  hibernatedDocIds: number[];
  onReloadTab: (docId: number) => Promise<boolean>;
}

interface InFlightProbe {
  docId: number;
  requestId: number;
  blockedReason: BlockedSourceReason | null;
  hasBlocked: boolean;
  startedAt: number;
  dirty: boolean;
}

const PROBE_COOLDOWN_MS = 400;

interface CheckOptions {
  blockedRead?: boolean;
  blockedReason?: BlockedSourceReason | null;
  force?: boolean;
}

/**
 * Monitors external changes for visible documents on window focus,
 * visibility return, tab/pane switch, properties re-check, and blocked reads.
 *
 * - Coalesces overlapping triggers; a trigger during a probe marks it dirty
 *   and schedules one re-check so a change during the probe is not lost.
 * - Blocked intent is retained across probe failure/cancellation/hibernation
 *   until a probe successfully consumes it.
 * - Ignoring stores only the observation signature; the engine baseline is
 *   never altered. A failed reload keeps the notice and old baseline.
 */
export function useExternalChangeMonitor({
  activeDocId,
  activeTab,
  tabs,
  visibleTabs,
  trayHibernated,
  hibernatedDocIds,
  onReloadTab,
}: UseExternalChangeMonitorParams) {
  const [notices, setNotices] = useState<Record<number, ExternalChangeNotice>>({});
  const [reloadingDocIds, setReloadingDocIds] = useState<Record<number, boolean>>({});

  // Preview sessions never get external-change banners (EXP-08a).
  const visible = (visibleTabs ?? (activeTab ? [activeTab] : [])).filter(
    (tab) => !tab.preview,
  );
  const activeDocIdRef = useRef<number | null>(activeDocId);
  activeDocIdRef.current = activeDocId;
  const visibleTabsRef = useRef<DocOpenResponse[]>(visible);
  visibleTabsRef.current = visible;
  const trayHibernatedRef = useRef(trayHibernated);
  trayHibernatedRef.current = trayHibernated;
  const hibernatedRef = useRef(hibernatedDocIds);
  hibernatedRef.current = hibernatedDocIds;

  const inFlightRef = useRef<Map<number, InFlightProbe>>(new Map());
  const latestReqByDocRef = useRef<Map<number, number>>(new Map());
  const ignoredRef = useRef<Map<string, string>>(new Map());
  const pendingBlockedRef = useRef<Map<number, BlockedSourceReason | null>>(new Map());
  const lastProbeStartedRef = useRef<Map<number, number>>(new Map());
  const cooldownTimersRef = useRef<Map<number, number>>(new Map());
  const reloadingRef = useRef<Set<number>>(new Set());
  const mountedRef = useRef(true);
  const checkDocRef = useRef<(docId: number, options?: CheckOptions) => void>(() => {});

  const cancelProbe = useCallback((docId: number) => {
    const current = inFlightRef.current.get(docId);
    if (!current) return;
    inFlightRef.current.delete(docId);
    latestReqByDocRef.current.delete(docId);
    void docClient.requestCancel(current.requestId).catch(() => {});
  }, []);

  const applyStatus = useCallback(
    (status: ResourceStatus, blockedReason: BlockedSourceReason | null, hasBlocked: boolean) => {
      const docId = status.doc_id;
      const tab = visibleTabsRef.current.find((tb) => tb.doc_id === docId);
      if (!tab) return;
      if (status.change === 'no_change_observed' || status.change === 'metadata_changed') {
        for (const key of [...ignoredRef.current.keys()]) {
          if (key.startsWith(`${docId}:`)) ignoredRef.current.delete(key);
        }
      }
      const kind = classifyExternalChange(
        status,
        hasBlocked,
        getExternalChangeOwners(docId),
        blockedReason,
      );
      if (!kind) {
        setNotices((prev) => {
          if (!(docId in prev)) return prev;
          const next = { ...prev };
          delete next[docId];
          return next;
        });
        return;
      }
      const signature = buildSignature(kind, status);
      if (ignoredRef.current.get(`${docId}:${status.content_generation}`) === signature) {
        return;
      }
      setNotices((prev) => {
        const existing = prev[docId];
        if (
          existing &&
          existing.signature === signature &&
          existing.contentGeneration === status.content_generation
        ) {
          return prev;
        }
        return {
          ...prev,
          [docId]: {
            docId,
            uri: tab.uri,
            contentGeneration: status.content_generation,
            kind,
            availability: status.availability,
            readAccess: status.read_access,
            sizeBytes: status.size_bytes,
            modifiedAt: status.modified_at,
            blockedRead: hasBlocked,
            signature,
            reloadFailed: false,
          },
        };
      });
    },
    [],
  );

  const checkDoc = useCallback(
    (docId: number, options?: CheckOptions) => {
      if (!mountedRef.current) return;
      const hasBlocked =
        Boolean(options?.blockedRead) || pendingBlockedRef.current.has(docId);
      const blockedReason =
        options?.blockedReason ?? pendingBlockedRef.current.get(docId) ?? null;
      if (options?.blockedRead) {
        pendingBlockedRef.current.set(docId, blockedReason);
      }
      if (trayHibernatedRef.current || hibernatedRef.current.includes(docId)) return;
      const tab = visibleTabsRef.current.find((tb) => tb.doc_id === docId);
      if (!tab) return;

      const existing = inFlightRef.current.get(docId);
      if (existing) {
        if (hasBlocked) {
          existing.hasBlocked = true;
          existing.blockedReason = blockedReason;
          pendingBlockedRef.current.set(docId, blockedReason);
        }
        // A fresh trigger well after the probe started may observe a newer
        // file state than the in-flight probe; re-check once it lands.
        if (Date.now() - existing.startedAt >= PROBE_COOLDOWN_MS) {
          existing.dirty = true;
        }
        return;
      }

      const now = Date.now();
      const lastStarted = lastProbeStartedRef.current.get(docId) ?? 0;
      if (!options?.force && !hasBlocked && now - lastStarted < PROBE_COOLDOWN_MS) {
        if (!cooldownTimersRef.current.has(docId)) {
          const timer = window.setTimeout(() => {
            cooldownTimersRef.current.delete(docId);
            checkDocRef.current(docId, { force: true });
          }, PROBE_COOLDOWN_MS - (now - lastStarted));
          cooldownTimersRef.current.set(docId, timer);
        }
        return;
      }

      lastProbeStartedRef.current.set(docId, now);
      const requestId = nextEngineRequestId();
      const probe: InFlightProbe = {
        docId,
        requestId,
        blockedReason,
        hasBlocked,
        startedAt: now,
        dirty: false,
      };
      inFlightRef.current.set(docId, probe);
      latestReqByDocRef.current.set(docId, requestId);

      void docClient
        .docGetResourceStatus(docId, requestId)
        .then((status) => {
          if (!mountedRef.current) return;
          if (latestReqByDocRef.current.get(docId) !== requestId) return;
          if (inFlightRef.current.get(docId)?.requestId === requestId) {
            inFlightRef.current.delete(docId);
          }
          if (!status || status.doc_id !== docId) return;
          if (!visibleTabsRef.current.some((tb) => tb.doc_id === docId)) return;
          const effectiveReason =
            probe.blockedReason ?? pendingBlockedRef.current.get(docId) ?? null;
          const effectiveBlocked = probe.hasBlocked || pendingBlockedRef.current.has(docId);
          pendingBlockedRef.current.delete(docId);
          applyStatus(status, effectiveReason, effectiveBlocked);
          publishResourceStatus(status, 'monitor');
          if (probe.dirty) {
            checkDocRef.current(docId, { force: true });
          }
        })
        .catch(() => {
          if (inFlightRef.current.get(docId)?.requestId === requestId) {
            inFlightRef.current.delete(docId);
          }
          // Probe failure retains blocked intent and never fabricates a
          // missing/modified alert or alters the baseline.
          if (probe.hasBlocked && latestReqByDocRef.current.get(docId) === requestId) {
            pendingBlockedRef.current.set(docId, probe.blockedReason);
          }
        });
    },
    [applyStatus],
  );
  checkDocRef.current = checkDoc;

  // Prune state for closed tabs; cancel probes for docs no longer visible.
  useEffect(() => {
    const openIds = new Set(tabs.map((tb) => tb.doc_id));
    setNotices((prev) => {
      let changed = false;
      const next: Record<number, ExternalChangeNotice> = {};
      for (const [idStr, notice] of Object.entries(prev)) {
        const id = Number(idStr);
        if (openIds.has(id)) next[id] = notice;
        else changed = true;
      }
      return changed ? next : prev;
    });
    for (const key of Array.from(ignoredRef.current.keys())) {
      if (!openIds.has(Number(key.split(':')[0]))) ignoredRef.current.delete(key);
    }
    for (const docId of Array.from(pendingBlockedRef.current.keys())) {
      if (!openIds.has(docId)) pendingBlockedRef.current.delete(docId);
    }
    for (const docId of lastProbeStartedRef.current.keys()) {
      if (openIds.has(docId)) continue;
      lastProbeStartedRef.current.delete(docId);
      latestReqByDocRef.current.delete(docId);
      window.clearTimeout(cooldownTimersRef.current.get(docId));
      cooldownTimersRef.current.delete(docId);
    }
    const visibleIds = new Set(visible.map((tb) => tb.doc_id));
    for (const docId of Array.from(inFlightRef.current.keys())) {
      if (!visibleIds.has(docId)) cancelProbe(docId);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tabs, visible.map((tb) => tb.doc_id).join(','), cancelProbe]);

  // Trigger on focused tab/pane switch and when a doc becomes visible.
  const visibleKey = visible.map((tb) => tb.doc_id).join(',');
  useEffect(() => {
    if (trayHibernated) return;
    for (const tab of visibleTabsRef.current) {
      if (!hibernatedDocIds.includes(tab.doc_id)) checkDoc(tab.doc_id);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeDocId, visibleKey, trayHibernated, hibernatedDocIds.join(','), checkDoc]);

  // Trigger on window focus / document visible for every visible pane.
  useEffect(() => {
    const handleFocusOrVisible = () => {
      if (document.visibilityState !== 'visible') return;
      if (trayHibernatedRef.current) return;
      for (const tab of visibleTabsRef.current) {
        if (!hibernatedRef.current.includes(tab.doc_id)) checkDoc(tab.doc_id);
      }
    };
    window.addEventListener('focus', handleFocusOrVisible);
    document.addEventListener('visibilitychange', handleFocusOrVisible);
    return () => {
      window.removeEventListener('focus', handleFocusOrVisible);
      document.removeEventListener('visibilitychange', handleFocusOrVisible);
    };
  }, [checkDoc]);

  // Blocked reads retain intent even for background/hibernated docs.
  useEffect(() => {
    return subscribeSourceChangedBlocked((docId, reason) => {
      pendingBlockedRef.current.set(docId, reason);
      checkDoc(docId, { blockedRead: true, blockedReason: reason });
    });
  }, [checkDoc]);

  // Properties re-check publishes its observation so banner and panel agree.
  useEffect(() => {
    return subscribeResourceStatus((status, origin) => {
      if (origin === 'monitor') return;
      if (!visibleTabsRef.current.some((tb) => tb.doc_id === status.doc_id)) return;
      // A fresher properties observation supersedes any in-flight probe.
      cancelProbe(status.doc_id);
      const hasBlocked = pendingBlockedRef.current.has(status.doc_id);
      const reason = pendingBlockedRef.current.get(status.doc_id) ?? null;
      pendingBlockedRef.current.delete(status.doc_id);
      applyStatus(status, reason, hasBlocked);
    });
  }, [applyStatus, cancelProbe]);

  useEffect(() => {
    mountedRef.current = true;
    const timers = cooldownTimersRef.current;
    return () => {
      mountedRef.current = false;
      for (const timer of timers.values()) window.clearTimeout(timer);
      timers.clear();
      for (const docId of Array.from(inFlightRef.current.keys())) cancelProbe(docId);
    };
  }, [cancelProbe]);

  const ignoreNotice = useCallback((docId: number) => {
    setNotices((prev) => {
      const target = prev[docId];
      if (!target) return prev;
      ignoredRef.current.set(`${docId}:${target.contentGeneration}`, target.signature);
      const next = { ...prev };
      delete next[docId];
      return next;
    });
  }, []);

  const reloadFromNotice = useCallback(
    async (docId: number) => {
      if (reloadingRef.current.has(docId)) return false;
      reloadingRef.current.add(docId);
      setReloadingDocIds((prev) => ({ ...prev, [docId]: true }));
      const startSignature = notices[docId]?.signature;
      try {
        const succeeded = await onReloadTab(docId);
        if (!mountedRef.current) return succeeded;
        if (succeeded) {
          pendingBlockedRef.current.delete(docId);
          for (const key of Array.from(ignoredRef.current.keys())) {
            if (key.startsWith(`${docId}:`)) ignoredRef.current.delete(key);
          }
          setNotices((prev) => {
            const existing = prev[docId];
            // A newer observation arrived during reload: keep it and let the
            // re-check below classify it against the new baseline.
            if (!existing || existing.signature !== startSignature) return prev;
            const next = { ...prev };
            delete next[docId];
            return next;
          });
          // Catch a change that landed during reload (same docId reuse or a
          // replacement session): probe the now-visible document once.
          window.setTimeout(() => {
            const current = activeDocIdRef.current;
            if (current !== null) checkDocRef.current(current, { force: true });
            for (const tab of visibleTabsRef.current) {
              if (tab.doc_id !== current) checkDocRef.current(tab.doc_id, { force: true });
            }
          }, 0);
        } else {
          setNotices((prev) => {
            const existing = prev[docId];
            if (!existing || existing.signature !== startSignature) return prev;
            return { ...prev, [docId]: { ...existing, reloadFailed: true } };
          });
        }
        return succeeded;
      } finally {
        reloadingRef.current.delete(docId);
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
    [notices, onReloadTab],
  );

  const activeNotice = activeDocId !== null ? notices[activeDocId] ?? null : null;
  const isActiveReloading = activeDocId !== null ? Boolean(reloadingDocIds[activeDocId]) : false;

  return {
    activeNotice,
    notices,
    reloadingDocIds,
    isActiveReloading,
    ignoreNotice,
    reloadFromNotice,
    checkDoc,
  };
}
