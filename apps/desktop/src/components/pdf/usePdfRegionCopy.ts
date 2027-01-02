import { useCallback, useEffect, useRef, useState } from 'react';
import type { TFunction } from 'i18next';
import {
  PDF_REGION_MAX_DIM,
  PDF_REGION_MAX_PIXELS,
  canCopyPdfDocument,
  computeRegionCopyPlan,
  parsePngIhdrDimensions,
  type PdfRotation,
} from './pdfGeometry';
import { buildPdfPageAssetUrl, engineClient, nextEngineRequestId } from '../../services/engineClient';
import { notifyBlockedSourceFromResponse } from '../../services/externalChangeRegistry';
import type { PdfDocumentInfo, PdfRenderCrop } from '../../types/engine';
import { DISMISS_PRIORITY, registerDismissible } from '../../utils/shortcut';

export interface UsePdfRegionCopyOptions {
  docId: number;
  info: PdfDocumentInfo | null;
  detailsReady: boolean;
  rotation: PdfRotation;
  showToast: (msg: string) => void;
  t: TFunction;
}

/** Manages PDF rectangular region raster copy mode, cancellation, and clipboard writes. */
export function usePdfRegionCopy({
  docId,
  info,
  detailsReady,
  rotation,
  showToast,
  t,
}: UsePdfRegionCopyOptions) {
  const [regionCopyMode, setRegionCopyMode] = useState(false);
  const [regionCopyPending, setRegionCopyPending] = useState(false);
  const regionCopyGenRef = useRef(0);
  const regionCopyReqRef = useRef<number | null>(null);
  const regionCopyPendingRef = useRef(false);

  const cancelRegionCopy = useCallback(() => {
    regionCopyGenRef.current += 1;
    const reqId = regionCopyReqRef.current;
    regionCopyReqRef.current = null;
    regionCopyPendingRef.current = false;
    setRegionCopyPending(false);
    if (reqId !== null) {
      void engineClient.requestCancel(reqId).catch(() => {});
    }
  }, []);

  useEffect(() => {
    cancelRegionCopy();
    setRegionCopyMode(false);
  }, [docId, cancelRegionCopy]);

  // Rotating mid-copy invalidates the selection's meaning; cancel it.
  useEffect(() => {
    if (regionCopyPendingRef.current) cancelRegionCopy();
  }, [rotation, cancelRegionCopy]);

  // Esc / toggling the tool off while a copy is in flight cancels it.
  // (Completion clears pending before leaving the mode, so it is unaffected.)
  useEffect(() => {
    if (!regionCopyMode && regionCopyPendingRef.current) cancelRegionCopy();
  }, [regionCopyMode, cancelRegionCopy]);

  useEffect(
    () => () => {
      regionCopyGenRef.current += 1;
      const reqId = regionCopyReqRef.current;
      regionCopyReqRef.current = null;
      if (reqId !== null) {
        void engineClient.requestCancel(reqId).catch(() => {});
      }
    },
    [],
  );

  useEffect(() => {
    if (!regionCopyMode) return undefined;
    return registerDismissible(DISMISS_PRIORITY.MODE, () => {
      setRegionCopyMode(false);
      return true;
    });
  }, [regionCopyMode]);

  const clipboardImageWriteAvailable = useCallback(
    () =>
      typeof ClipboardItem !== 'undefined' &&
      typeof navigator !== 'undefined' &&
      Boolean(navigator.clipboard) &&
      typeof navigator.clipboard.write === 'function',
    [],
  );

  const handleToggleRegionCopy = useCallback(() => {
    if (regionCopyMode) {
      setRegionCopyMode(false);
      return;
    }
    if (regionCopyPendingRef.current) return;
    if (!detailsReady || !info) {
      showToast(t('pdf_viewer.region_copy_failed'));
      return;
    }
    if (!canCopyPdfDocument(info.metadata)) {
      showToast(t('pdf_viewer.region_copy_denied'));
      return;
    }
    if (!clipboardImageWriteAvailable()) {
      showToast(t('pdf_viewer.region_copy_failed'));
      return;
    }
    setRegionCopyMode(true);
  }, [regionCopyMode, detailsReady, info, showToast, t, clipboardImageWriteAvailable]);

  const handleRegionSelected = useCallback(
    async (pageIndex: number, crop: PdfRenderCrop) => {
      if (regionCopyPendingRef.current) return;
      if (!info || !detailsReady) {
        showToast(t('pdf_viewer.region_copy_failed'));
        return;
      }
      if (!canCopyPdfDocument(info.metadata)) {
        setRegionCopyMode(false);
        showToast(t('pdf_viewer.region_copy_denied'));
        return;
      }
      const metric = info.pages[pageIndex];
      const plan = metric ? computeRegionCopyPlan(metric, rotation, crop) : null;
      if (!plan || !plan.ok) {
        showToast(
          t(
            plan?.reason === 'over_budget'
              ? 'pdf_viewer.region_copy_over_budget'
              : 'pdf_viewer.region_copy_invalid',
          ),
        );
        return;
      }
      if (!clipboardImageWriteAvailable()) {
        showToast(t('pdf_viewer.region_copy_failed'));
        return;
      }
      const gen = regionCopyGenRef.current + 1;
      regionCopyGenRef.current = gen;
      const reqId = nextEngineRequestId();
      regionCopyReqRef.current = reqId;
      regionCopyPendingRef.current = true;
      setRegionCopyPending(true);
      const isCurrent = () => regionCopyGenRef.current === gen;
      const finish = () => {
        if (!isCurrent()) return;
        regionCopyReqRef.current = null;
        regionCopyPendingRef.current = false;
        setRegionCopyPending(false);
        setRegionCopyMode(false);
      };
      const url = buildPdfPageAssetUrl(docId, pageIndex, plan.scale, reqId, {
        rotation,
        crop,
        lossless: true,
        purpose: 'region-copy',
      });
      try {
        const res = await fetch(url, { cache: 'no-store' });
        if (!isCurrent()) return;
        if (!res.ok) {
          const reason = res.headers?.get?.('x-omniview-error-reason');
          finish();
          if (res.status === 403 || reason === 'pdf_copy_restricted') {
            showToast(t('pdf_viewer.region_copy_denied'));
          } else if (res.status === 413 || reason === 'pdf_region_over_budget') {
            showToast(t('pdf_viewer.region_copy_over_budget'));
          } else {
            notifyBlockedSourceFromResponse(docId, res);
            showToast(t('pdf_viewer.region_copy_failed'));
          }
          return;
        }
        const blob = await res.blob();
        if (!isCurrent()) return;
        const bytes = new Uint8Array(
          typeof blob.arrayBuffer === 'function'
            ? await blob.arrayBuffer()
            : await new Promise<ArrayBuffer>((resolve, reject) => {
                const reader = new FileReader();
                reader.onload = () => resolve(reader.result as ArrayBuffer);
                reader.onerror = () => reject(reader.error);
                reader.readAsArrayBuffer(blob);
              }),
        );
        if (!isCurrent()) return;
        const dims = parsePngIhdrDimensions(bytes);
        if (
          blob.type !== 'image/png' ||
          !dims ||
          dims.width > PDF_REGION_MAX_DIM ||
          dims.height > PDF_REGION_MAX_DIM ||
          dims.width * dims.height > PDF_REGION_MAX_PIXELS
        ) {
          finish();
          showToast(t('pdf_viewer.region_copy_failed'));
          return;
        }
        await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
        if (!isCurrent()) return;
        finish();
        showToast(
          t('pdf_viewer.region_copy_done', { width: dims.width, height: dims.height }),
        );
      } catch {
        if (!isCurrent()) return;
        finish();
        showToast(t('pdf_viewer.region_copy_failed'));
      }
    },
    [info, detailsReady, rotation, showToast, t, docId, clipboardImageWriteAvailable],
  );

  return {
    regionCopyMode,
    setRegionCopyMode,
    regionCopyPending,
    handleToggleRegionCopy,
    handleRegionSelected,
  };
}
