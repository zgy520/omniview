import { useLayoutEffect, useRef, useState } from 'react';
import {
  registerFindCapability,
  type FindCapability,
} from '../../viewers/findCapability';
import { FindSession, type FindSnapshot } from './findSession';

export interface UseDocumentFindOptions {
  /** Workspace document ID; changing it resets the active find session. */
  docId: number;
  /** Stable view ID used to register `FindCapability` for unified shell routing. */
  viewId?: string | null;
  /** Capability handlers to expose when mounted; omit/null to skip registration. */
  capability?: FindCapability | null;
}

/**
 * Binds a lifecycle-aware `FindSession` to a mounted document view and
 * optionally registers its `FindCapability` on `viewId`.
 */
export function useDocumentFind<THit>({
  docId,
  viewId,
  capability,
}: UseDocumentFindOptions): {
  session: FindSession<THit>;
  snapshot: FindSnapshot<THit>;
} {
  const sessionRef = useRef<FindSession<THit> | null>(null);
  if (!sessionRef.current) {
    sessionRef.current = new FindSession<THit>();
  }
  const [snapshot, setSnapshot] = useState<FindSnapshot<THit>>(() =>
    sessionRef.current!.getSnapshot(),
  );
  const latestCapRef = useRef(capability);
  latestCapRef.current = capability;
  const docInitializedRef = useRef(docId);

  useLayoutEffect(() => {
    const session = new FindSession<THit>();
    sessionRef.current = session;
    setSnapshot(session.getSnapshot());
    const unsubscribe = session.subscribe(setSnapshot);
    docInitializedRef.current = docId;
    return () => {
      unsubscribe();
      session.dispose();
    };
  }, [docId]);

  const hasCapability = Boolean(capability);
  const hasStep = Boolean(capability?.step);
  const hasIsOpen = Boolean(capability?.isOpen);

  useLayoutEffect(() => {
    if (!viewId || !hasCapability) return;
    const registered: FindCapability = {
      open: () => latestCapRef.current?.open(),
      toggle: () => latestCapRef.current?.toggle(),
      close: () => latestCapRef.current?.close(),
      ...(hasStep ? { step: (delta: -1 | 1) => latestCapRef.current?.step?.(delta) } : {}),
      ...(hasIsOpen ? { isOpen: () => latestCapRef.current?.isOpen?.() ?? false } : {}),
    };
    return registerFindCapability(viewId, registered);
  }, [viewId, hasCapability, hasStep, hasIsOpen]);

  return {
    session: sessionRef.current,
    snapshot,
  };
}
