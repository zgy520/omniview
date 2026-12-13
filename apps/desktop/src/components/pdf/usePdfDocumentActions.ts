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
import { useAppStore } from '../../store/appStore';
import type { DocBookmarkItem } from '../../types/core';
import type {
  PdfDocumentAnnotationItem,
  PdfDocumentInfo,
  PdfSidebarMode,
} from '../../types/pdf';

export const PDFIUM_PLUGIN_ID = 'omniview.viewer.pdfium';

export interface UsePdfDocumentActionsParams {
  docId: number;
  isDocReady: boolean;
  info: PdfDocumentInfo | null;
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
  info,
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

  const [bookmarks, setBookmarks] = useState<DocBookmarkItem[]>([]);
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

  const identityRevision = useAppStore((s) => s.identityRevisions[docId] ?? 0);

  // Load persisted SQLite bookmarks for this PDF; reload when background
  // hashing merges/splits this document's identity.
  useEffect(() => {
    let cancelled = false;
    void engineClient
      .docListBookmarks(docId)
      .then((items) => {
        if (!cancelled) setBookmarks(items);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [docId, identityRevision]);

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

  const addBookmarkForPage = useCallback(
    async (pageIndex: number, customTitle?: string) => {
      const pMetric = info?.pages[pageIndex];
      const pageNumLabel = pMetric?.label?.trim() || String(pageIndex + 1);
      const title =
        customTitle?.trim() ||
        t('pdf_viewer.bookmark_default_title', { page: pageNumLabel });
      const saved = await engineClient.docUpsertBookmark(docId, null, title, {
        kind: 'pdf_page_rect',
        page_index: pageIndex,
        x: 0,
        y: 0,
        w: 1,
        h: 1,
      });
      setBookmarks((prev) => {
        const filtered = prev.filter((b) => b.id !== saved.id);
        return [...filtered, saved];
      });
      showToast(t('pdf_viewer.toast_bookmark_added'));
    },
    [info?.pages, docId, t, showToast],
  );

  const handleDeleteBookmark = useCallback(
    async (bookmarkId: string) => {
      await engineClient.docDeleteBookmark(docId, bookmarkId);
      setBookmarks((prev) => prev.filter((b) => b.id !== bookmarkId));
    },
    [docId],
  );

  const handleClearBookmarks = useCallback(async () => {
    await engineClient.docClearBookmarks(docId);
    setBookmarks([]);
  }, [docId]);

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
    bookmarks,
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
    addBookmarkForPage,
    handleDeleteBookmark,
    handleClearBookmarks,
    handlePrintPdf,
    handleOpenAttachment,
    handleSaveAttachment,
    handleInstallOnline,
    handleImportLocal,
    handleUnlockPdf,
  };
}
