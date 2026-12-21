import { useEffect, useRef, useState, type ComponentType } from 'react';
import { useTranslation } from 'react-i18next';
import { useModalFocusTrap } from '../utils/focusTrap';
import { DISMISS_PRIORITY, registerDismissible } from '../utils/shortcut';

interface DialogState {
  open: boolean;
  onClose: () => void;
}

/** Keep imports local to their pane. A slow import must never suspend the shell or its sibling. */
export function deferPanel<P extends object>(
  load: () => Promise<ComponentType<P>>,
  dialog?: (props: P) => DialogState,
) {
  let ready: ComponentType<P> | undefined;
  let pending: Promise<ComponentType<P>> | undefined;

  return function DeferredPanel(props: P) {
    const modal = dialog?.(props);
    const requested = modal?.open ?? true;
    const [Panel, setPanel] = useState(() => ready);
    const [failed, setFailed] = useState(false);
    useEffect(() => {
      if (!requested) {
        if (failed) setFailed(false);
        return;
      }
      if (Panel || failed) return;
      let active = true;
      pending ??= load().then(
        (component) => { ready = component; return component; },
        (error) => { pending = undefined; throw error; },
      );
      void pending.then(
        (component) => { if (active) setPanel(() => component); },
        () => { if (active) setFailed(true); },
      );
      return () => { active = false; };
    }, [requested, Panel, failed]);

    // Once opened, keep the same dialog instance and its form state across close/reopen.
    if (Panel) return <Panel {...props} />;
    if (!requested) return null;
    return <PanelFallback onClose={modal?.onClose} retry={failed ? () => setFailed(false) : undefined} />;
  };
}

export function deferDialog<P extends DialogState>(load: () => Promise<ComponentType<P>>) {
  return deferPanel(load, (props) => props);
}

function PanelFallback({ onClose, retry }: { onClose?: () => void; retry?: () => void }) {
  const { t } = useTranslation('common');
  const ref = useRef<HTMLDivElement>(null);
  useModalFocusTrap(Boolean(onClose && retry), ref);
  useEffect(() => {
    if (!onClose) return;
    return registerDismissible(DISMISS_PRIORITY.MODAL, () => {
      onClose();
      return true;
    });
  }, [onClose]);

  // Avoid flashing a second overlay before the actual dialog opens.
  if (onClose && !retry) return null;
  const message = retry ? t('errors.INTERNAL_ERROR', { detail: 'UI_MODULE' }) : t('explorer.loading');
  return (
    <div className={onClose
      ? 'fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4'
      : 'flex min-h-0 min-w-0 flex-1 flex-col items-center justify-center'}>
      <div ref={ref} role={onClose ? 'alertdialog' : 'status'} aria-label={message}
        aria-modal={onClose ? true : undefined} tabIndex={-1}
        className="ov-popover flex min-w-0 max-w-full flex-wrap items-center gap-3 p-4 text-xs wrap-anywhere">
        {message}
        {retry && <button type="button" onClick={retry}>{t('explorer.retry')}</button>}
        {onClose && <button type="button" onClick={onClose}>{t('entitlement.close')}</button>}
      </div>
    </div>
  );
}
