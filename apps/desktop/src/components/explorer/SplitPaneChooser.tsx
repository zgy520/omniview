import { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { useModalFocusTrap } from '../../utils/focusTrap';
import { DISMISS_PRIORITY, registerDismissible } from '../../utils/shortcut';

type Pane = 'primary' | 'secondary';

export interface SplitPaneChooserProps {
  /** What each pane shows now; empty when the pane is free. */
  titles: Record<Pane, string>;
  onChoose: (pane: Pane) => void;
  onClose: () => void;
}

/** EXP-12: asks which pane a folder should open in. Mounted only while open. */
export function SplitPaneChooser({ titles, onChoose, onClose }: SplitPaneChooserProps) {
  const { t } = useTranslation('common');
  const dialogRef = useRef<HTMLDivElement | null>(null);
  useModalFocusTrap(true, dialogRef);

  useEffect(() => registerDismissible(DISMISS_PRIORITY.MODAL, () => {
    onClose();
    return true;
  }), [onClose]);

  return (
    <div
      ref={dialogRef}
      data-testid="explorer-split-chooser"
      role="dialog"
      aria-modal="true"
      aria-label={t('explorer.split_choose_pane')}
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/40 p-4 pt-16"
      onClick={onClose}
    >
      <div
        className="ov-popover flex w-full max-w-sm flex-col gap-1 rounded-xl p-2 text-[13px]"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="px-2 py-1 font-medium">{t('explorer.split_choose_pane')}</div>
        {(['primary', 'secondary'] as const).map((pane) => (
          <button
            key={pane}
            type="button"
            data-testid={`explorer-split-target-${pane}`}
            onClick={() => onChoose(pane)}
            className="flex min-w-0 items-center justify-between gap-2 rounded-md px-3 py-1.5 text-start hover:bg-[var(--ov-popover-hover)]"
          >
            <span className="min-w-0 truncate">
              {t(pane === 'primary' ? 'explorer.split_pane_primary' : 'explorer.split_pane_secondary')}
              {titles[pane] ? ` · ${titles[pane]}` : ''}
            </span>
            {titles[pane] && (
              <span className="shrink-0 text-[11px] text-[var(--ov-muted)]">
                {t('explorer.split_replace_keep_tab')}
              </span>
            )}
          </button>
        ))}
        <button
          type="button"
          onClick={onClose}
          className="rounded-md px-3 py-1.5 text-start text-[var(--ov-muted)] hover:bg-[var(--ov-popover-hover)]"
        >
          {t('explorer.split_cancel')}
        </button>
      </div>
    </div>
  );
}
