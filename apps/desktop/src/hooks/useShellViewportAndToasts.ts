import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { engineClient } from '../services/engineClient';
import { subscribeNotesToast } from '../services/notesBridge';
import { useAppStore } from '../store/appStore';
import {
  getViewportFitController,
  invokeViewportFitAction,
  subscribeViewportFitRegistry,
  subscribeZoomFeedback,
  type ViewportFitAction,
} from '../utils/viewportFitRegistry';
import {
  printCapability,
  subscribePrintCapability,
} from '../viewers/printCapability';

export interface UseShellViewportAndToastsOptions {
  focusedDocId: number | null;
  snapshotTriggerSeq: number;
  closeAllMenusAndPalette: () => void;
  setViewMenuOpen: (open: boolean) => void;
  t: (key: string) => string;
}

export function useShellViewportAndToasts({
  focusedDocId,
  snapshotTriggerSeq,
  closeAllMenusAndPalette,
  setViewMenuOpen,
  t,
}: UseShellViewportAndToastsOptions) {
  const [fitRegistryVersion, setFitRegistryVersion] = useState<number>(0);
  const [shellToast, setShellToast] = useState<string | null>(null);
  const shellToastTimerRef = useRef<number | null>(null);
  const [zoomToast, setZoomToast] = useState<string | null>(null);
  const zoomToastTimerRef = useRef<number | null>(null);
  const lastSnapshotTriggerSeqRef = useRef<number>(snapshotTriggerSeq);

  const showShellToast = useCallback((message: string) => {
    setShellToast(message);
    if (shellToastTimerRef.current !== null) {
      window.clearTimeout(shellToastTimerRef.current);
    }
    shellToastTimerRef.current = window.setTimeout(() => {
      setShellToast(null);
      shellToastTimerRef.current = null;
    }, 2200);
  }, []);
  const showShellToastRef = useRef<(message: string) => void>(showShellToast);
  showShellToastRef.current = showShellToast;

  useEffect(() => {
    return () => {
      if (shellToastTimerRef.current !== null) window.clearTimeout(shellToastTimerRef.current);
    };
  }, []);

  useEffect(() => {
    return subscribeNotesToast((payload) => {
      // ExcerptNotice names the page and offers to go there.
      if (payload.excerpt) return;
      showShellToastRef.current(t(payload.messageKey));
    });
  }, [t]);

  // Viewers register fit actions for the Command Palette and menu placement. Track capability changes only
  // so the shell never re-renders on live zoom or viewport changes.
  const focusedDocIdRef = useRef(focusedDocId);
  focusedDocIdRef.current = focusedDocId;
  const fitSignatureRef = useRef('');
  useEffect(() => {
    let cancelled = false;
    let scheduled = false;
    const check = () => {
      scheduled = false;
      if (cancelled) return;
      const docId = focusedDocIdRef.current;
      const ctrl = getViewportFitController(docId);
      const viewId =
        docId !== null
          ? (useAppStore.getState().viewBindings[docId]?.viewId ?? `document:${docId}`)
          : null;
      const printCap = printCapability(viewId);
      const signature = [
        ctrl?.fitWidth,
        ctrl?.fitPage,
        ctrl?.actualSize,
        ctrl?.documentActionsInMenu,
        ctrl?.zoomIn,
        ctrl?.zoomOut,
        ctrl?.resetZoom,
        ctrl?.openProperties,
        printCap,
        printCap?.isPrinting?.(),
      ]
        .map(Boolean)
        .join('|');
      if (signature === fitSignatureRef.current) return;
      fitSignatureRef.current = signature;
      setFitRegistryVersion((v) => v + 1);
    };
    const schedule = () => {
      if (scheduled) return;
      scheduled = true;
      queueMicrotask(check);
    };
    check();
    const unsubscribeFit = subscribeViewportFitRegistry(schedule);
    const unsubscribePrint = subscribePrintCapability(schedule);
    return () => {
      cancelled = true;
      unsubscribeFit();
      unsubscribePrint();
    };
  }, [focusedDocId]);

  useEffect(() => {
    const unsubscribe = subscribeZoomFeedback((label) => {
      setZoomToast(label);
      if (zoomToastTimerRef.current !== null) {
        window.clearTimeout(zoomToastTimerRef.current);
      }
      zoomToastTimerRef.current = window.setTimeout(() => {
        setZoomToast(null);
        zoomToastTimerRef.current = null;
      }, 1100);
    });
    return () => {
      unsubscribe();
      if (zoomToastTimerRef.current !== null) {
        window.clearTimeout(zoomToastTimerRef.current);
        zoomToastTimerRef.current = null;
      }
    };
  }, []);

  const handleViewportFitAction = useCallback(
    (action: ViewportFitAction) => {
      invokeViewportFitAction(focusedDocId, action);
      setViewMenuOpen(false);
    },
    [focusedDocId, setViewMenuOpen],
  );

  const activeFitCtrl = useMemo(() => {
    void fitRegistryVersion;
    return getViewportFitController(focusedDocId);
  }, [focusedDocId, fitRegistryVersion]);

  const triggerWindowSnapshot = useCallback(async () => {
    closeAllMenusAndPalette();
    // Allow any open shell or viewer popover to unmount and repaint before capture
    await new Promise<void>((resolve) => window.setTimeout(resolve, 32));
    try {
      // The desktop shell freezes the screen and runs the capture UI in its own overlay
      // window, so OmniView itself and every other app can be captured alike.
      const launched = await engineClient.triggerSystemSnapshot();
      if (!launched) {
        showShellToast(t('snapshot.capture_failed'));
      }
    } catch {
      showShellToast(t('snapshot.capture_failed'));
    }
  }, [closeAllMenusAndPalette, showShellToast, t]);

  const triggerSnapshotRef = useRef<() => Promise<void>>(triggerWindowSnapshot);
  triggerSnapshotRef.current = triggerWindowSnapshot;

  useEffect(() => {
    if (snapshotTriggerSeq !== lastSnapshotTriggerSeqRef.current) {
      lastSnapshotTriggerSeqRef.current = snapshotTriggerSeq;
      void triggerSnapshotRef.current();
    }
  }, [snapshotTriggerSeq]);

  return {
    activeFitCtrl,
    handleViewportFitAction,
    shellToast,
    showShellToast,
    showShellToastRef,
    zoomToast,
    triggerWindowSnapshot,
    triggerSnapshotRef,
  };
}
