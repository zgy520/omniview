import {
  useCallback,
  useEffect,
  useState,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from 'react';
import { useTranslation } from 'react-i18next';
import { engineClient } from '../../services/engineClient';
import type {
  PdfDocumentAnnotationItem,
  PdfDocumentInfo,
  PdfSidebarMode,
} from '../../types/pdf';

export const PDFIUM_PLUGIN_ID = 'omniview.viewer.pdfium';

export interface UsePdfDocumentActionsParams {
  docId: number;
  isDocReady: boolean;
  setInfo: Dispatch<SetStateAction<PdfDocumentInfo | null>>;
  setCurrentPage: Dispatch<SetStateAction<number>>;
  currentPageRef: MutableRefObject<number>;
  sidebar: PdfSidebarMode;
  loadInfo: () => Promise<void>;
  nextReqId: () => number;
  showToast: (msg: string) => void;
  onOpenUri?: (uri: string) => void;
}

export function usePdfDocumentActions({
  docId,
  isDocReady,
  setInfo,
  setCurrentPage,
  currentPageRef,
  sidebar,
  loadInfo,
  nextReqId,
  showToast,
  onOpenUri,
}: UsePdfDocumentActionsParams) {
  const { t } = useTranslation('common');

  const [docAnnotations, setDocAnnotations] = useState<PdfDocumentAnnotationItem[]>([]);
  const [annotationsLoaded, setAnnotationsLoaded] = useState<boolean>(false);
  const [annotationsLoading, setAnnotationsLoading] = useState<boolean>(false);
  const [printing, setPrinting] = useState<boolean>(false);

  // On-demand plugin install UI state
  const [installing, setInstalling] = useState<boolean>(false);
  const [receivedBytes, setReceivedBytes] = useState<number>(0);
  const [installError, setInstallError] = useState<string | null>(null);

  // Password-protected PDF unlock state (session-only, never persisted)
  const [unlocking, setUnlocking] = useState<boolean>(false);
  const [passwordError, setPasswordError] = useState<string | null>(null);

  // Reset cached document-wide annotations when switching doc
  useEffect(() => {
    setDocAnnotations([]);
    setAnnotationsLoaded(false);
    setAnnotationsLoading(false);
  }, [docId]);

  // Lazy-load document-wide read-only annotations when user opens the Annotations sidebar tab
  useEffect(() => {
    if (!isDocReady || sidebar !== 'annotations' || annotationsLoaded) return;
    let cancelled = false;
    const reqId = nextReqId();
    setAnnotationsLoading(true);
    void engineClient
      .pdfListAllAnnotations(docId, reqId)
      .then((list) => {
        if (!cancelled) {
          setDocAnnotations(list);
          setAnnotationsLoaded(true);
        }
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setAnnotationsLoading(false);
      });
    return () => {
      cancelled = true;
      void engineClient.requestCancel(reqId);
    };
  }, [isDocReady, sidebar, annotationsLoaded, docId, nextReqId]);

  const handlePluginProgressEvent = useCallback((bytes: number) => {
    setReceivedBytes(bytes);
  }, []);

  const handlePrintPdf = useCallback(async () => {
    if (!isDocReady || printing) return;
    setPrinting(true);
    try {
      const res = await engineClient.pdfPrintDocument(docId, currentPageRef.current);
      if (res.restricted) {
        showToast(t('pdf_viewer.print_restricted'));
      } else if (res.printed) {
        showToast(t('pdf_viewer.toast_printed', { count: res.pages_printed }));
      }
    } catch {
      showToast(t('pdf_viewer.print_failed'));
    } finally {
      setPrinting(false);
    }
  }, [isDocReady, printing, docId, currentPageRef, showToast, t]);

  const handleOpenAttachment = useCallback(
    async (index: number) => {
      try {
        const uri = await engineClient.pdfOpenAttachment(docId, index);
        if (uri && onOpenUri) {
          onOpenUri(uri);
        }
      } catch {
        showToast(t('pdf_viewer.attachment_error'));
      }
    },
    [docId, onOpenUri, showToast, t],
  );

  const handleSaveAttachment = useCallback(
    async (index: number) => {
      try {
        const saved = await engineClient.pdfSaveAttachment(docId, index);
        if (saved) {
          showToast(t('pdf_viewer.toast_attachment_saved'));
        }
      } catch {
        showToast(t('pdf_viewer.attachment_error'));
      }
    },
    [docId, showToast, t],
  );

  const handleInstallOnline = useCallback(async () => {
    setInstalling(true);
    setInstallError(null);
    setReceivedBytes(0);
    try {
      const st = await engineClient.pluginInstall(PDFIUM_PLUGIN_ID, null);
      if (st.installed) {
        await loadInfo();
      } else {
        setInstallError(t('plugin.install_failed'));
      }
    } catch {
      setInstallError(t('plugin.install_failed'));
    } finally {
      setInstalling(false);
    }
  }, [loadInfo, t]);

  const handleImportLocal = useCallback(async () => {
    const uri = await engineClient.pickFileUri();
    if (!uri) return;
    setInstalling(true);
    setInstallError(null);
    try {
      const st = await engineClient.pluginInstall(PDFIUM_PLUGIN_ID, uri);
      if (st.installed) {
        await loadInfo();
      } else {
        setInstallError(t('plugin.install_failed'));
      }
    } catch {
      setInstallError(t('plugin.install_failed'));
    } finally {
      setInstalling(false);
    }
  }, [loadInfo, t]);

  const handleUnlockPdf = useCallback(
    async (password: string) => {
      setUnlocking(true);
      setPasswordError(null);
      try {
        const unlocked = await engineClient.pdfUnlock(docId, password);
        setInfo(unlocked);
        if (unlocked.page_count > 0) {
          setCurrentPage((p) => Math.min(p, unlocked.page_count - 1));
        }
      } catch {
        setPasswordError(t('pdf_viewer.password_incorrect'));
      } finally {
        setUnlocking(false);
      }
    },
    [docId, setInfo, setCurrentPage, t],
  );

  return {
    docAnnotations,
    annotationsLoading,
    printing,
    installing,
    receivedBytes,
    installError,
    unlocking,
    passwordError,
    setPasswordError,
    handlePluginProgressEvent,
    handlePrintPdf,
    handleOpenAttachment,
    handleSaveAttachment,
    handleInstallOnline,
    handleImportLocal,
    handleUnlockPdf,
  };
}
