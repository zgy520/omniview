import {
  useCallback,
  useEffect,
  useRef,
  type Dispatch,
  type SetStateAction,
} from 'react';
import type { TFunction } from 'i18next';
import { engineClient, nextEngineRequestId } from '../../services/engineClient';
import { pdfClient } from '../../services/pdfClient';
import { isTauriRuntime } from '../../services/transport';
import { useAppStore } from '../../store/appStore';
import type { PdfDocumentInfo } from '../../types/pdf';

export interface UsePdfDocumentLoaderOptions {
  docId: number;
  setInfo: Dispatch<SetStateAction<PdfDocumentInfo | null>>;
  setDetailsReady: Dispatch<SetStateAction<boolean>>;
  setLoadError: Dispatch<SetStateAction<string | null>>;
  setCurrentPage: Dispatch<SetStateAction<number>>;
  t: TFunction;
}

export function usePdfDocumentLoader({
  docId,
  setInfo,
  setDetailsReady,
  setLoadError,
  setCurrentPage,
  t,
}: UsePdfDocumentLoaderOptions) {
  const detailsReqIdRef = useRef<number | null>(null);
  const loadSeqRef = useRef(0);

  const cancelPendingDetails = useCallback(() => {
    const activeReqId = detailsReqIdRef.current;
    if (activeReqId !== null) {
      detailsReqIdRef.current = null;
      void engineClient.requestCancel(activeReqId).catch(() => {});
    }
  }, []);

  const applyLoadedInfo = useCallback(
    (res: PdfDocumentInfo) => {
      setInfo(res);
      if (res.metadata?.encrypted && !res.password_required) {
        useAppStore.getState().markDocProtected(docId);
      }
      if (res.plugin_installed && !res.password_required && res.page_count > 0) {
        setCurrentPage((p) => Math.min(p, res.page_count - 1));
      }
    },
    [docId, setCurrentPage, setInfo],
  );

  const loadInfo = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    cancelPendingDetails();
    setDetailsReady(false);
    setLoadError(null);
    const useProgressive =
      isTauriRuntime() ||
      engineClient.pdfGetInitialInfo !== pdfClient.pdfGetInitialInfo ||
      engineClient.pdfGetInfo === pdfClient.pdfGetInfo;
    try {
      if (!useProgressive) {
        const res = await engineClient.pdfGetInfo(docId);
        if (loadSeqRef.current !== seq) return;
        applyLoadedInfo(res);
        setDetailsReady(true);
        return;
      }

      const init = await engineClient.pdfGetInitialInfo(docId);
      if (loadSeqRef.current !== seq) return;
      const placeholderPages = [...init.initial_pages];
      for (let i = placeholderPages.length; i < init.page_count; i += 1) {
        placeholderPages.push({
          page_index: i,
          width_pt: 612,
          height_pt: 792,
          label: String(i + 1),
        });
      }
      applyLoadedInfo({
        plugin_installed: init.plugin_installed,
        password_required: init.password_required,
        page_count: init.page_count,
        title: init.title,
        pages: placeholderPages,
        outline: [],
        metadata: {
          title: null,
          author: null,
          subject: null,
          keywords: null,
          creator: null,
          producer: null,
          creation_date: null,
          mod_date: null,
          pdf_version: null,
          permissions: 0,
          encrypted: init.encrypted,
        },
        attachments: [],
      });

      if (!init.plugin_installed || init.password_required) {
        return;
      }

      const detailsReqId = nextEngineRequestId();
      detailsReqIdRef.current = detailsReqId;
      try {
        const details = await engineClient.pdfGetDocumentDetails(docId, detailsReqId);
        if (loadSeqRef.current !== seq) return;
        if (detailsReqIdRef.current === detailsReqId) {
          detailsReqIdRef.current = null;
        }
        if (details.metadata?.encrypted) {
          useAppStore.getState().markDocProtected(docId);
        }
        setDetailsReady(true);
        setInfo((prev) =>
          prev
            ? {
                ...prev,
                page_count: details.page_count,
                pages: details.pages,
                outline: details.outline,
                metadata: details.metadata,
                attachments: details.attachments,
              }
            : null,
        );
      } catch {
        if (detailsReqIdRef.current === detailsReqId) {
          detailsReqIdRef.current = null;
        }
      }
    } catch {
      if (loadSeqRef.current === seq) {
        setLoadError(t('pdf_viewer.load_failed'));
      }
    }
  }, [
    docId,
    t,
    applyLoadedInfo,
    cancelPendingDetails,
    setDetailsReady,
    setLoadError,
    setInfo,
  ]);

  useEffect(() => {
    void loadInfo();
    return () => {
      loadSeqRef.current += 1;
      cancelPendingDetails();
    };
  }, [loadInfo, cancelPendingDetails]);

  return { loadInfo };
}
