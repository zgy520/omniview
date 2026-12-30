import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { engineClient } from '../services/engineClient';
import { useModalFocusTrap } from '../utils/focusTrap';
import { isHeldForQuit, releaseQuitHold, subscribeQuitHold } from '../utils/quitHold';

// A quit nobody objects to ends sooner than this, without flashing a message.
const SHOW_AFTER_MS = 250;

/** Blocks input in a window that agreed to quit while the other windows still decide. */
export function QuitHoldOverlay() {
  const { t } = useTranslation('common');
  const held = useSyncExternalStore(subscribeQuitHold, isHeldForQuit);
  const [shown, setShown] = useState(false);
  const dialogRef = useRef<HTMLDivElement>(null);
  useModalFocusTrap(held, dialogRef);

  useEffect(() => {
    if (!held) return;
    const timer = window.setTimeout(() => setShown(true), SHOW_AFTER_MS);
    return () => {
      window.clearTimeout(timer);
      setShown(false);
    };
  }, [held]);

  if (!held) return null;
  return createPortal(
    <div
      className={`fixed inset-0 z-[100] flex items-center justify-center p-4 ${shown ? 'bg-black/35' : ''}`}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label={t('app_shell.quit_waiting')}
        tabIndex={-1}
        data-testid="quit-hold"
        className={`ov-popover flex min-w-0 max-w-md flex-col gap-3 rounded-xl p-4 text-xs text-[var(--ov-fg)] shadow-xl wrap-anywhere ${shown ? '' : 'opacity-0'}`}
      >
        {t('app_shell.quit_waiting')}
        <button
          type="button"
          data-testid="quit-hold-cancel"
          className="ov-btn-ghost min-w-0 self-end px-3 py-1.5"
          onClick={() => {
            void engineClient.windowReportQuitReady(false).catch(() => {});
            releaseQuitHold();
          }}
        >
          {t('app_shell.quit_waiting_cancel')}
        </button>
      </div>
    </div>,
    document.body,
  );
}
