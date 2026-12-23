import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import type { ExplorerItem } from '../../generated/core';
import type { DocOpenResponse } from '../../types/core';
import { docClient } from '../../services/docClient';
import { explorerClient } from '../../services/explorerClient';
import { reportViewPreviewDoc } from '../../viewers/ViewerHostModeContext';
import { cancelWaitingPreview, requestPreviewOpen } from './previewLimiter';

type Status = 'idle' | 'loading' | 'ready' | 'error' | 'placeholder' | 'large';

/** Owns the pane's isolated document and pending opens. The view supplies
 * selection/pinning policy and owns the snapshot, never the other way round. */
export function useExplorerPreview(viewId: string, snapshot: RefObject<number>,
  authorization: RefObject<{ recentEpoch: number }>, hidden: RefObject<boolean>) {
  const [previewItem, setPreviewItem] = useState<ExplorerItem | null>(null);
  const [previewDoc, setPreviewDoc] = useState<DocOpenResponse | null>(null);
  const [previewStatus, setPreviewStatus] = useState<Status>('idle');
  const [previewMs, setPreviewMs] = useState<number | null>(null);
  const previewDocRef = useRef<DocOpenResponse | null>(null);
  const previewGenRef = useRef(0);
  const previewTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingGridItem = useRef<ExplorerItem | null>(null);
  useEffect(() => {
    reportViewPreviewDoc(viewId, previewDoc?.doc_id ?? null);
    return () => reportViewPreviewDoc(viewId, null);
  }, [viewId, previewDoc]);

  const closePreviewDoc = useCallback(() => {
    const doc = previewDocRef.current;
    previewDocRef.current = null;
    if (doc) void docClient.docClose(doc.doc_id).catch(() => {});
    setPreviewDoc(null);
  }, []);
  const cancelPreviewRequest = useCallback(() => {
    previewGenRef.current++;
    cancelWaitingPreview(viewId, previewGenRef);
    pendingGridItem.current = null;
    if (previewTimerRef.current !== null) clearTimeout(previewTimerRef.current);
    previewTimerRef.current = null;
  }, [viewId]);
  const openPreview = useCallback(async (item: ExplorerItem, force = false, quiet = false) => {
    cancelPreviewRequest();
    const generation = previewGenRef.current;
    const snapshotId = snapshot.current;
    setPreviewItem(item);
    const blocked: Status | null = hidden.current || item.kind === 'directory' || item.kind === 'volume' ? 'idle'
      : item.attrs.cloud_placeholder || item.attrs.offline || item.attrs.unknown ? 'placeholder'
      : !force && item.size_bytes !== null && item.size_bytes > 256 * 1024 * 1024 ? 'large' : null;
    if (blocked) {
      closePreviewDoc();
      setPreviewStatus(blocked);
      return;
    }
    // A quiet reload keeps the current body until the new one is ready.
    if (!quiet || !previewDocRef.current) setPreviewStatus('loading');
    const start = performance.now();
    const outcome = await requestPreviewOpen(viewId, async () => {
      if (generation !== previewGenRef.current) return null;
      let target = item.uri;
      if (!target && snapshotId) {
        const resolved = (await explorerClient.snapshotResolve(snapshotId, item.name)).item;
        if (generation !== previewGenRef.current || !resolved || resolved.attrs.unknown ||
            resolved.attrs.cloud_placeholder || resolved.attrs.offline) return null;
        target = resolved.uri;
      }
      return target ? docClient.docOpen(target, { preview: true, recentEpoch: authorization.current.recentEpoch || 1 }) : null;
    }, previewGenRef);
    if (outcome.status === 'superseded') {
      if (generation === previewGenRef.current) setPreviewStatus(previewDocRef.current ? 'ready' : 'idle');
      return;
    }
    if (generation !== previewGenRef.current) {
      if (outcome.status === 'opened' && outcome.value) void docClient.docClose(outcome.value.doc_id).catch(() => {});
      return;
    }
    if (outcome.status === 'failed' || !outcome.value) {
      closePreviewDoc();
      setPreviewStatus('error');
      return;
    }
    const prior = previewDocRef.current;
    const doc = { ...outcome.value, preview: true };
    previewDocRef.current = doc;
    setPreviewDoc(doc);
    setPreviewStatus('ready');
    setPreviewMs(performance.now() - start);
    if (prior && prior.doc_id !== doc.doc_id) void docClient.docClose(prior.doc_id).catch(() => {});
  }, [authorization, snapshot, hidden, cancelPreviewRequest, closePreviewDoc, viewId]);
  return { previewItem, setPreviewItem, previewDoc, previewStatus, setPreviewStatus, previewMs,
    previewDocRef, previewGenRef, previewTimerRef, pendingGridItem, closePreviewDoc, cancelPreviewRequest, openPreview };
}
