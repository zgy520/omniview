import { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { useModalFocusTrap } from '../utils/focusTrap';
import { DISMISS_PRIORITY, registerDismissible } from '../utils/shortcut';
import { IconBrand } from './Icons';

export interface AboutModalProps {
  open: boolean;
  onClose: () => void;
  tier: string;
}

export function AboutModal({ open, onClose, tier }: AboutModalProps) {
  const { t } = useTranslation('common');
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  useModalFocusTrap(open, dialogRef, closeBtnRef);

  useEffect(() => {
    if (!open) return;
    return registerDismissible(DISMISS_PRIORITY.MODAL, () => {
      onClose();
      return true;
    });
  }, [open, onClose]);

  if (!open) return null;

  const version = typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : '0.0.0';

  return (
    <div
      data-testid="about-modal-backdrop"
      onClick={onClose}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4 backdrop-blur-xs"
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="about-modal-title"
        tabIndex={-1}
        data-testid="about-modal"
        onClick={(e) => e.stopPropagation()}
        className="ov-popover flex w-full max-w-sm flex-col gap-4 rounded-xl p-5 text-xs"
      >
        <div className="flex items-start justify-between gap-3">
          <div className="flex min-w-0 items-center gap-2.5">
            <IconBrand size={28} className="shrink-0" />
            <div className="min-w-0">
              <h2
                id="about-modal-title"
                className="truncate text-base font-semibold text-[var(--ov-fg)]"
              >
                {t('app.name')}
              </h2>
              <div className="font-mono text-[11px] text-[var(--ov-muted)]">
                {t('about.version', { version })}
              </div>
            </div>
          </div>
          <button
            ref={closeBtnRef}
            type="button"
            data-testid="about-modal-close-btn"
            onClick={onClose}
            className="shrink-0 rounded border border-[var(--ov-border)] px-2.5 py-1 text-xs hover:bg-[var(--ov-popover-hover)]"
          >
            {t('entitlement.close')}
          </button>
        </div>

        <p className="leading-relaxed text-[var(--ov-muted)]">{t('app.tagline')}</p>

        <div className="flex items-center justify-between rounded border border-[var(--ov-border-subtle)] bg-[var(--ov-surface)] px-3 py-2">
          <span className="text-[var(--ov-muted)]">{t('about.edition_label')}</span>
          <span className="font-medium text-[var(--ov-fg)]">
            {t('status.tier_label', { tier: t(`entitlement.tiers.${tier}`) })}
          </span>
        </div>
      </div>
    </div>
  );
}
