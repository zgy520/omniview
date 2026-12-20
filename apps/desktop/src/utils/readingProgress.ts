import { useMemo } from 'react';
import { engineClient } from '../services/engineClient';
import type { AnchorCoordinate } from '../types/core';
import { isClosedDocumentError } from './closedDocumentError';

// One allocator per workspace, never per document: two different URIs may later merge.
let sequence = 0;
let epoch: Promise<number> | undefined;

function currentEpoch(): Promise<number> {
  return epoch ??= engineClient.docBeginReadingEpoch().catch((err) => {
    epoch = undefined;
    throw err;
  });
}

export type ReadingProgress = ReturnType<typeof createReadingProgress>;

type Snapshot = {
  anchor: AnchorCoordinate | null;
  zoom: number;
  state: Record<string, unknown>;
};

// Reload can carry a previously committed reading intent, but never creates one.
const orders = new WeakMap<object, { actionSeq: number; snapshot: Snapshot }>();

/**
 * A reading-state save that lands after its document has been closed is a non-fatal
 * "late write": the binding is gone, so there is nothing to update. Absorb that case so
 * closing a tab never surfaces an unhandled promise rejection; real write failures still
 * reject and keep the retry path in `save()`.
 */
export async function carryReadingProgress(docId: number, state: object): Promise<void> {
  const saved = orders.get(state);
  if (!saved) return;
  const { snapshot, actionSeq } = saved;
  const writeEpoch = await currentEpoch();
  try {
    await engineClient.docSaveReadingState(docId, snapshot.anchor, snapshot.zoom, snapshot.state, {
      writeEpoch, actionSeq,
    });
  } catch (error) {
    if (isClosedDocumentError(error, docId)) return;
    throw error;
  }
}

/** A renderer owns only its binding. A pending navigation isn't a successful action. */
export function createReadingProgress(docId: number) {
  let accepted = 0;
  let frozen: Snapshot | undefined;
  let pending: Promise<void> | undefined;

  function reserve(): number {
    if (sequence === Number.MAX_SAFE_INTEGER) throw new RangeError('reading_order_exhausted');
    return ++sequence;
  }

  function accept(action = reserve()): boolean {
    if (action <= accepted) return false;
    accepted = action;
    frozen = undefined;
    pending = undefined;
    return true;
  }

  // Pin the action before asynchronous anchor resolution. Timer/close/unmount may
  // all flush the same action: send one immutable snapshot, including on retry.
  function save(action: number, snapshot: Snapshot): Promise<void> {
    if (!action || action !== accepted) return Promise.resolve();
    // Viewer state contains arrays (filters, navigation history). Do not retain
    // mutable references while waiting for the epoch or retrying a failed write.
    frozen ??= structuredClone(snapshot);
    orders.set(snapshot.state, { actionSeq: action, snapshot: frozen });
    if (!pending) {
      pending = carryReadingProgress(docId, snapshot.state).catch((error) => {
        if (accepted === action) pending = undefined;
        throw error;
      });
    }
    return pending;
  }

  return { reserve, accept, save, current: () => accepted };
}

export function useReadingProgress(docId: number) {
  return useMemo(() => createReadingProgress(docId), [docId]);
}
