import type { MutableRefObject } from 'react';
import type { HistoryState } from '../../generated/core';
import { engineClient } from '../../services/engineClient';
import {
  allocateDormantDocId,
  createDormantTabPlaceholder,
  useAppStore,
} from '../../store/appStore';
import type { DocOpenResponse } from '../../types/engine';
import { isEphemeralUri } from '../../utils/clipboardPreview';
import { attemptSessionCandidates } from '../../utils/startup';
import { allocateSyntheticDocId, getViewDescriptorForUri } from '../../viewers/viewRegistry';
import { markDocOpenReady } from '../documentOpen/docOpenReady';

export interface RestoreWorkspaceSessionContext {
  policy: HistoryState;
  savedSession: unknown;
  launchOpened: boolean;
  restoreExpired: () => boolean;
  closedBeforeHydrationUrisRef: MutableRefObject<Set<string>>;
  t: (key: string) => string;
  openTab: ReturnType<typeof useAppStore.getState>['openTab'];
  appendDormantTabs: ReturnType<typeof useAppStore.getState>['appendDormantTabs'];
  restoreSessionTabs: ReturnType<typeof useAppStore.getState>['restoreSessionTabs'];
  setPinnedUris: (uris: string[]) => void;
}

/**
 * Session restore, bounded: a vanished or stalled file cannot hold the
 * shell hostage; whatever does not open in time stays a dormant tab.
 */
export async function restoreWorkspaceSession(
  ctx: RestoreWorkspaceSessionContext,
): Promise<void> {
  const sessionObj =
    ctx.savedSession && typeof ctx.savedSession === 'object' && !Array.isArray(ctx.savedSession)
      ? (ctx.savedSession as Record<string, unknown>)
      : null;
  const rawOpenUris =
    sessionObj && Array.isArray(sessionObj.open_uris) ? sessionObj.open_uris : [];
  const rawPinnedUris =
    sessionObj && Array.isArray(sessionObj.pinned_uris)
      ? sessionObj.pinned_uris.filter(
          (u): u is string => typeof u === 'string' && u.length > 0,
        )
      : [];
  const activeSessionUri =
    sessionObj && typeof sessionObj.active_uri === 'string' ? sessionObj.active_uri : null;

  // WS-04: a repeated URI is a separate instance, so keep every
  // occurrence. All of them come back: the list is saved again below, so
  // leaving some out would lose them. Tabs not in front stay dormant.
  // Ephemeral memory resources exist exactly once and never duplicate.
  const restoreUris: string[] = [];
  const restoreSyntheticEntries: Array<{
    uri: string;
    descriptor: NonNullable<ReturnType<typeof getViewDescriptorForUri>>;
  }> = [];
  const seenSyntheticUris = new Set<string>();
  for (const raw of rawOpenUris) {
    if (typeof raw !== 'string' || raw.length === 0) continue;
    const desc = getViewDescriptorForUri(raw);
    if (desc && !desc.capabilities.hasDiskFile) {
      if (
        desc.capabilities.persistInSession &&
        desc.createRestoredTab &&
        !seenSyntheticUris.has(raw)
      ) {
        seenSyntheticUris.add(raw);
        restoreSyntheticEntries.push({ uri: raw, descriptor: desc });
      }
      continue;
    }
    if (isEphemeralUri(raw) && restoreUris.includes(raw)) continue;
    restoreUris.push(raw);
  }

  for (const { uri: synUri, descriptor } of restoreSyntheticEntries) {
    if (ctx.closedBeforeHydrationUrisRef.current.has(synUri)) continue;
    const synDocId = allocateSyntheticDocId();
    ctx.openTab(descriptor.createRestoredTab!({ uri: synUri, docId: synDocId, t: ctx.t }), {
      activate: !ctx.launchOpened && activeSessionUri === synUri,
      allowDuplicate: true,
    });
    if (rawPinnedUris.includes(synUri)) {
      useAppStore.getState().togglePinTab(synDocId);
    }
  }

  const canonicalByUri = new Map<string, string>();
  if (restoreUris.length > 0) {
    // An already-open instance (e.g. the launch file) covers exactly
    // one snapshot occurrence; further occurrences are still missing
    // and must restore as additional instances.
    const uncovered = new Map<string, number>();
    for (const tb of useAppStore.getState().tabs) {
      uncovered.set(tb.uri, (uncovered.get(tb.uri) ?? 0) + 1);
    }
    const missingUris: string[] = [];
    for (const uri of restoreUris) {
      if (ctx.closedBeforeHydrationUrisRef.current.has(uri)) continue;
      const covered = uncovered.get(uri) ?? 0;
      if (covered > 0) uncovered.set(uri, covered - 1);
      else missingUris.push(uri);
    }

    if (ctx.launchOpened || missingUris.length === 0) {
      const dormantTabs = missingUris.map((uri) =>
        createDormantTabPlaceholder(uri, allocateDormantDocId()),
      );
      if (dormantTabs.length > 0) ctx.appendDormantTabs(dormantTabs);
    } else {
      const candidates: string[] = [];
      if (activeSessionUri && missingUris.includes(activeSessionUri)) {
        candidates.push(activeSessionUri);
      }
      for (const uri of missingUris) {
        if (!candidates.includes(uri)) candidates.push(uri);
      }
      const result = await attemptSessionCandidates(
        candidates,
        async (uri) => {
          const startPerf = performance.now();
          const opened = await engineClient.docOpen(uri, {
            recentEpoch: ctx.policy.recent_epoch,
            restoreEpoch: ctx.policy.restore_epoch,
          });
          if (!ctx.restoreExpired()) markDocOpenReady(opened, startPerf);
          return opened;
        },
        {
          isCancelled: ctx.restoreExpired,
          onLateOpened: (_uri, opened) => {
            // Abandoned for exceeding its slice; close the orphan
            // unless the user has since woken that tab for real.
            if (!useAppStore.getState().tabs.some((tb) => tb.doc_id === opened.doc_id)) {
              void engineClient.docClose(opened.doc_id).catch(() => {});
            }
          },
        },
      );
      if (ctx.restoreExpired()) {
        if (
          result.opened &&
          !useAppStore.getState().tabs.some((tb) => tb.doc_id === result.opened!.doc_id)
        ) {
          void engineClient.docClose(result.opened.doc_id).catch(() => {});
        }
      } else {
        let effectiveOpened = result.opened;
        if (
          effectiveOpened &&
          (ctx.closedBeforeHydrationUrisRef.current.has(effectiveOpened.uri) ||
            (result.openedUri && ctx.closedBeforeHydrationUrisRef.current.has(result.openedUri)))
        ) {
          void engineClient.docClose(effectiveOpened.doc_id).catch(() => {});
          effectiveOpened = null;
        }
        // Instance-aware placement (WS-04): each snapshot occurrence
        // claims one already-live instance of its URI, the eagerly
        // opened candidate fills the first uncovered occurrence of its
        // URI, and every remaining occurrence becomes its own dormant
        // instance that wakes independently beside its siblings.
        const liveQueues = new Map<string, DocOpenResponse[]>();
        for (const tb of useAppStore.getState().tabs) {
          const queue = liveQueues.get(tb.uri);
          if (queue) queue.push(tb);
          else liveQueues.set(tb.uri, [tb]);
        }
        const orderedTabs: DocOpenResponse[] = [];
        const dormantIds: number[] = [];
        let placedOpened = false;
        let openedConsumed = false;
        for (const uri of restoreUris) {
          if (result.failedUris.has(uri) || ctx.closedBeforeHydrationUrisRef.current.has(uri)) {
            continue;
          }
          const liveForUri = liveQueues.get(uri)?.shift();
          if (liveForUri) {
            canonicalByUri.set(uri, liveForUri.uri);
            orderedTabs.push(liveForUri);
            continue;
          }
          if (effectiveOpened && !openedConsumed && uri === result.openedUri) {
            openedConsumed = true;
            const liveByCanonical = liveQueues.get(effectiveOpened.uri)?.shift();
            if (liveByCanonical) {
              canonicalByUri.set(uri, liveByCanonical.uri);
              orderedTabs.push(liveByCanonical);
              if (effectiveOpened.doc_id !== liveByCanonical.doc_id) {
                void engineClient.docClose(effectiveOpened.doc_id).catch(() => {});
              }
            } else {
              canonicalByUri.set(uri, effectiveOpened.uri);
              orderedTabs.push(effectiveOpened);
              placedOpened = true;
            }
            continue;
          }
          const dormantId = allocateDormantDocId();
          dormantIds.push(dormantId);
          orderedTabs.push(createDormantTabPlaceholder(canonicalByUri.get(uri) ?? uri, dormantId));
        }
        if (effectiveOpened && !openedConsumed) {
          // Every occurrence was already covered live (e.g. the user
          // opened the file while the candidate was in flight): the
          // candidate session is surplus and must not leak.
          if (!orderedTabs.some((tb) => tb.doc_id === effectiveOpened.doc_id)) {
            void engineClient.docClose(effectiveOpened.doc_id).catch(() => {});
          }
        }
        if (orderedTabs.length > 0) {
          // active_uri names the first matching instance, not a later
          // duplicate that happened to be the eagerly opened one.
          const activeCanonical = activeSessionUri
            ? canonicalByUri.get(activeSessionUri)
            : undefined;
          const activeTab =
            orderedTabs.find((tb) => tb.uri === activeSessionUri || tb.uri === activeCanonical) ??
            (placedOpened && effectiveOpened ? effectiveOpened : orderedTabs[0]);
          const discardedIds = ctx.restoreSessionTabs(orderedTabs, activeTab.doc_id, dormantIds);
          for (const id of discardedIds) {
            void engineClient.docClose(id).catch(() => {});
          }
        }
      }
    }
  }

  // Apply the saved pins after both launch and restored tabs exist. Never pin a missing file.
  if (!ctx.restoreExpired() && rawPinnedUris.length > 0) {
    const state = useAppStore.getState();
    const savedPins = rawPinnedUris
      .filter((uri) => restoreUris.includes(uri))
      .map((uri) => canonicalByUri.get(uri) ?? uri);
    const mergedCount = new Map<string, number>();
    for (const uri of savedPins) {
      mergedCount.set(uri, (mergedCount.get(uri) ?? 0) + 1);
    }
    // Preserve pins already present before hydration without double-counting
    // duplicate instances of the same URI.
    const existingCount = new Map<string, number>();
    for (const uri of state.pinnedUris) {
      existingCount.set(uri, (existingCount.get(uri) ?? 0) + 1);
    }
    const finalPins: string[] = [];
    const uris = new Set([...existingCount.keys(), ...mergedCount.keys()]);
    for (const uri of uris) {
      const count = Math.max(existingCount.get(uri) ?? 0, mergedCount.get(uri) ?? 0);
      for (let i = 0; i < count; i += 1) finalPins.push(uri);
    }
    ctx.setPinnedUris(finalPins);
  }
}
