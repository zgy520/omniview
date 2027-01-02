import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { engineClient } from '../services/engineClient';
import { subscribeNotesToast } from '../services/notesBridge';
import { useAppStore } from '../store/appStore';
import {
  printCapability,
  subscribePrintCapability,
} from '../viewers/printCapability';
import {
  propertiesCapability,
  subscribePropertiesCapability,
} from '../viewers/propertiesCapability';
import {
  invokeZoomFitAction,
  subscribeZoomFeedback,
  subscribeZoomFitCapability,
  zoomFitCapability,
  type ViewportFitAction,
} from '../viewers/zoomFitCapability';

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

  const focusedViewId = useAppStore((s) =>
    focusedDocId !== null
      ? (s.viewBindings[focusedDocId]?.viewId ?? `document:${focusedDocId}`)
      : null,
  );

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
  const focusedViewIdRef = useRef(focusedViewId);
  focusedViewIdRef.current = focusedViewId;
  const fitSignatureRef = useRef('');
  useEffect(() => {
    let cancelled = false;
    let scheduled = false;
    const check = () => {
      scheduled = false;
      if (cancelled) return;
      const docId = focusedDocIdRef.current;
      const viewId = focusedViewIdRef.current;
      const propsCap = propertiesCapability(viewId);
      const zoomFit = zoomFitCapability(viewId);
      const printCap = printCapability(viewId);
      const signature = [
        docId ?? '',
        viewId ?? '',
        Boolean(zoomFit?.fitWidth),
        Boolean(zoomFit?.fitPage),
        Boolean(zoomFit?.actualSize),
        Boolean(zoomFit?.documentActionsInMenu),
        Boolean(zoomFit?.zoomIn),
        Boolean(zoomFit?.zoomOut),
        Boolean(zoomFit?.resetZoom),
        Boolean(propsCap?.openProperties),
        propsCap?.propertiesLabelKey ?? '',
        Boolean(printCap),
        Boolean(printCap?.isPrinting?.()),
      ].join('|');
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
    const unsubscribeProps = subscribePropertiesCapability(schedule);
    const unsubscribeZoomFit = subscribeZoomFitCapability(schedule);
    const unsubscribePrint = subscribePrintCapability(schedule);
    return () => {
      cancelled = true;
      unsubscribeProps();
      unsubscribeZoomFit();
      unsubscribePrint();
    };
  }, [focusedDocId, focusedViewId]);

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
      invokeZoomFitAction(focusedViewId, action);
      setViewMenuOpen(false);
    },
    [focusedViewId, setViewMenuOpen],
  );

  const activePropertiesCap = useMemo(() => {
    void fitRegistryVersion;
    return propertiesCapability(focusedViewId) ?? null;
  }, [focusedViewId, fitRegistryVersion]);

  const activeZoomFitCap = useMemo(() => {
    void fitRegistryVersion;
    return zoomFitCapability(focusedViewId);
  }, [focusedViewId, fitRegistryVersion]);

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
    activePropertiesCap,
    activeZoomFitCap,
    handleViewportFitAction,
    shellToast,
    showShellToast,
    showShellToastRef,
    zoomToast,
    triggerWindowSnapshot,
    triggerSnapshotRef,
  };
}
