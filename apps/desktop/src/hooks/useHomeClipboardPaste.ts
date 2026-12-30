import { useEffect, useState, type MutableRefObject } from 'react';
import { engineClient } from '../services/engineClient';
import { focusedView, useAppStore } from '../store/appStore';
import type { DocOpenResponse } from '../types/engine';
import {
  detectTextPreviewFilename,
  encodeClipboardText,
  imageFilenameForMime,
  isEditablePasteTarget,
  MAX_EPHEMERAL_IMAGE_BYTES,
} from '../utils/clipboardPreview';

export type PasteNotice = 'too_large' | 'unsupported' | 'failed' | null;

export interface UseHomeClipboardPasteOptions {
  modalBlockingRef: MutableRefObject<boolean>;
  openTab: (
    doc: DocOpenResponse,
    options?: { activate?: boolean },
  ) => boolean;
  markDocOpenReady: (doc: DocOpenResponse, startPerf: number) => void;
}

/**
 * Home Ctrl+V temporary read-only preview (OPEN-02 / ADR-013).
 * Never intercepts inputs, textareas, contenteditable elements, or open dialogs.
 */
export function useHomeClipboardPaste({
  modalBlockingRef,
  openTab,
  markDocOpenReady,
}: UseHomeClipboardPasteOptions) {
  const [pasteNotice, setPasteNotice] = useState<PasteNotice>(null);

  useEffect(() => {
    const onPaste = (event: ClipboardEvent) => {
      if (focusedView(useAppStore.getState()) !== null) return;
      if (modalBlockingRef.current || isEditablePasteTarget(event.target)) return;
      const cd = event.clipboardData;
      if (!cd) return;

      const items = Array.from(cd.items ?? []);
      const imageItem = items.find((item) => item.kind === 'file' && item.type.startsWith('image/'));
      if (imageItem) {
        const fileName = imageFilenameForMime(imageItem.type);
        const file = imageItem.getAsFile();
        event.preventDefault();
        if (!fileName || !file || file.size === 0) {
          setPasteNotice('unsupported');
          return;
        }
        if (file.size > MAX_EPHEMERAL_IMAGE_BYTES) {
          setPasteNotice('too_large');
          return;
        }
        setPasteNotice(null);
        const startPerf = performance.now();
        void file
          .arrayBuffer()
          .then((buf) => engineClient.docOpenEphemeral(fileName, new Uint8Array(buf), true))
          .then((opened) => {
            if (openTab(opened, { activate: true })) {
              markDocOpenReady(opened, startPerf);
            } else {
              void engineClient.docClose(opened.doc_id).catch(() => {});
            }
          })
          .catch(() => setPasteNotice('failed'));
        return;
      }

      const plainText = cd.getData('text/plain');
      if (plainText) {
        event.preventDefault();
        const bytes = encodeClipboardText(plainText);
        if (!bytes) {
          setPasteNotice('too_large');
          return;
        }
        const fileName = detectTextPreviewFilename(plainText);
        setPasteNotice(null);
        const startPerf = performance.now();
        void engineClient
          .docOpenEphemeral(fileName, bytes, false)
          .then((opened) => {
            if (openTab(opened, { activate: true })) {
              markDocOpenReady(opened, startPerf);
            } else {
              void engineClient.docClose(opened.doc_id).catch(() => {});
            }
          })
          .catch(() => setPasteNotice('failed'));
        return;
      }

      event.preventDefault();
      setPasteNotice('unsupported');
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, [modalBlockingRef, openTab, markDocOpenReady]);

  return { pasteNotice, setPasteNotice };
}
