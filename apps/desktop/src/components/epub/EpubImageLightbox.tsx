import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { trapModalFocusKeyDown } from '../../utils/focusTrap';
import { DISMISS_PRIORITY, registerDismissible } from '../../utils/shortcut';
import { EpubFrame } from './EpubFrame';

import { IconClose } from '../Icons';

export type EpubLightboxMedia =
  | { kind: 'img'; src: string; alt: string }
  | { kind: 'svg'; html: string; alt: string };

interface EpubImageLightboxProps {
  /** Book the figure belongs to (an SVG figure's frame may load that book's resources only). */
  docId: number;
  media: EpubLightboxMedia;
  onClose: () => void;
}

export function EpubImageLightbox({ docId, media, onClose }: EpubImageLightboxProps) {
  const { t } = useTranslation('common');
  const [zoomed, setZoomed] = useState(false);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    const prevFocused = document.activeElement as HTMLElement | null;
    closeBtnRef.current?.focus({ preventScroll: true });
    const unregisterDismiss = registerDismissible(DISMISS_PRIORITY.MODAL, () => {
      onClose();
      return true;
    });
    return () => {
      unregisterDismiss();
      prevFocused?.focus?.({ preventScroll: true });
    };
  }, [onClose]);

  return (
    <div
      ref={dialogRef}
      data-testid="epub-image-lightbox"
      role="dialog"
      aria-modal="true"
      aria-label={media.alt || t('epub_viewer.lightbox_close')}
      onClick={onClose}
      onKeyDown={(e) => trapModalFocusKeyDown(dialogRef.current, e)}
      className="fixed inset-0 z-50 flex flex-col items-center justify-center bg-black/80 p-6"
    >
      <button
        ref={closeBtnRef}
        type="button"
        data-testid="epub-lightbox-close-btn"
        aria-label={t('epub_viewer.lightbox_close')}
        onClick={(e) => {
          e.stopPropagation();
          onClose();
        }}
        className="absolute end-4 top-4 rounded-md bg-black/60 px-2.5 py-1 text-xs text-white hover:bg-black/80"
      >
        <IconClose size={14} />
      </button>
      <div
        onClick={(e) => {
          e.stopPropagation();
          setZoomed((z) => !z);
        }}
        className={`flex items-center-safe justify-center-safe overflow-auto rounded-lg ${
          zoomed ? 'max-h-[90vh] max-w-[95vw] cursor-zoom-out' : 'max-h-[85vh] max-w-[92vw] cursor-zoom-in'
        }`}
      >
        {media.kind === 'img' ? (
          <img
            src={media.src}
            alt={media.alt}
            className={
              zoomed
                ? 'max-w-none rounded-lg shadow-2xl'
                : 'max-h-[85vh] max-w-[92vw] rounded-lg object-contain shadow-2xl'
            }
          />
        ) : (
          // A figure drawn by the book stays in a book frame: its own document, the book's
          // resource policy, no scripts (ADR-006).
          <EpubFrame
            docId={docId}
            variant="media"
            title={media.alt || t('epub_viewer.book_frame')}
            testId="epub-lightbox-frame"
            className={`block rounded-lg shadow-2xl ${
              zoomed ? 'h-[90vh] w-[95vw]' : 'h-[min(85vh,45rem)] w-[min(92vw,60rem)]'
            }`}
          >
            <div className="ov-epub-media" dangerouslySetInnerHTML={{ __html: media.html }} />
          </EpubFrame>
        )}
      </div>
      {media.alt && (
        <span className="mt-2 rounded bg-black/60 px-3 py-1 text-xs text-white/90">
          {media.alt}
        </span>
      )}
    </div>
  );
}
