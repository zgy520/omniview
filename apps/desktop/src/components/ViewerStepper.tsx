import { IconChevronLeft, IconChevronRight } from './Icons';

export interface ViewerStepperProps {
  prevLabel: string;
  nextLabel: string;
  label: string;
  labelTitle?: string;
  canPrev: boolean;
  canNext: boolean;
  onPrev: () => void;
  onNext: () => void;
  onLabelClick?: () => void;
  prevTestId?: string;
  nextTestId?: string;
  labelTestId?: string;
}

/**
 * Shared compact bottom-status-bar stepper (`‹ X / Y ›`) with optional clickable jump label.
 * Pure props, zero store subscriptions.
 */
export function ViewerStepper({
  prevLabel,
  nextLabel,
  label,
  labelTitle,
  canPrev,
  canNext,
  onPrev,
  onNext,
  onLabelClick,
  prevTestId,
  nextTestId,
  labelTestId,
}: ViewerStepperProps) {
  return (
    <div className="flex min-w-0 items-center gap-0.5">
      <button
        type="button"
        data-testid={prevTestId}
        title={prevLabel}
        aria-label={prevLabel}
        disabled={!canPrev}
        onClick={onPrev}
        className="rounded p-0.5 text-[var(--ov-muted)] transition-colors hover:bg-[var(--ov-surface-hover)] hover:text-[var(--ov-fg)] disabled:opacity-35"
      >
        <IconChevronLeft size={12} />
      </button>
      {onLabelClick ? (
        <button
          type="button"
          data-testid={labelTestId}
          title={labelTitle}
          onClick={onLabelClick}
          className="ov-num min-w-0 max-w-56 truncate rounded px-1.5 py-0.5 font-mono text-[11px] transition-colors hover:bg-[var(--ov-surface-hover)]"
        >
          {label}
        </button>
      ) : (
        <span
          data-testid={labelTestId}
          title={labelTitle}
          className={labelTitle
            ? 'min-w-0 max-w-56 truncate px-1 text-[11px]'
            : 'ov-num px-1 font-mono text-[11px]'}
        >
          {label}
        </span>
      )}
      <button
        type="button"
        data-testid={nextTestId}
        title={nextLabel}
        aria-label={nextLabel}
        disabled={!canNext}
        onClick={onNext}
        className="rounded p-0.5 text-[var(--ov-muted)] transition-colors hover:bg-[var(--ov-surface-hover)] hover:text-[var(--ov-fg)] disabled:opacity-35"
      >
        <IconChevronRight size={12} />
      </button>
    </div>
  );
}
