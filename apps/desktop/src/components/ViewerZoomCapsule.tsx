import type { Ref, RefObject } from 'react';

export interface ZoomFitOption {
  id: string;
  label: string;
  active?: boolean;
  shortcut?: string;
  testId?: string;
  onSelect: () => void;
}

export interface ZoomPresetOption {
  key: string | number;
  label: string;
  active?: boolean;
  testId?: string;
  onSelect: () => void;
}

export interface ViewerZoomCapsuleProps {
  wrapRef?: RefObject<HTMLDivElement | null>;
  open: boolean;
  onToggle: () => void;
  onClose: () => void;
  zoomLabel: string;
  zoomLabelRef?: Ref<HTMLSpanElement>;
  zoomInLabel: string;
  zoomOutLabel: string;
  zoomPresetsLabel: string;
  zoomInTitle?: string;
  zoomOutTitle?: string;
  onZoomIn: () => void;
  onZoomOut: () => void;
  fitOptions: ZoomFitOption[];
  presets: ZoomPresetOption[];
  triggerTestId?: string;
  zoomInTestId?: string;
  zoomOutTestId?: string;
  menuTestId?: string;
  menuWidthClass?: string;
  menuAlign?: 'start' | 'end';
}

/**
 * Pure-props segmented zoom capsule (`- | N% ▾ | +`) + fit/preset popover.
 * Keeps zero store subscriptions to preserve ShellSlots / ActiveViewerHost isolation.
 */
export function ViewerZoomCapsule({
  wrapRef,
  open,
  onToggle,
  onClose,
  zoomLabel,
  zoomLabelRef,
  zoomInLabel,
  zoomOutLabel,
  zoomPresetsLabel,
  zoomInTitle,
  zoomOutTitle,
  onZoomIn,
  onZoomOut,
  fitOptions,
  presets,
  triggerTestId,
  zoomInTestId,
  zoomOutTestId,
  menuTestId,
  menuWidthClass = 'w-48',
  menuAlign = 'end',
}: ViewerZoomCapsuleProps) {
  return (
    <div ref={wrapRef} className="relative shrink-0">
      <div className="ov-segmented">
        <button
          type="button"
          data-testid={zoomOutTestId}
          aria-label={zoomOutLabel}
          title={zoomOutTitle ?? zoomOutLabel}
          onClick={onZoomOut}
          className="ov-seg-item"
        >
          -
        </button>
        <button
          type="button"
          data-testid={triggerTestId}
          aria-label={zoomPresetsLabel}
          aria-haspopup="menu"
          aria-expanded={open}
          onClick={onToggle}
          className="ov-seg-item ov-num min-w-14 justify-center gap-0.5 font-mono text-[11px]"
        >
          <span ref={zoomLabelRef}>{zoomLabel}</span>
          <span aria-hidden="true" className="text-[9px] text-[var(--ov-fg)] opacity-70">
            ▾
          </span>
        </button>
        <button
          type="button"
          data-testid={zoomInTestId}
          aria-label={zoomInLabel}
          title={zoomInTitle ?? zoomInLabel}
          onClick={onZoomIn}
          className="ov-seg-item"
        >
          +
        </button>
      </div>
      {open && (
        <div
          data-testid={menuTestId}
          role="menu"
          className={`ov-popover absolute ${menuAlign === 'start' ? 'start-0' : 'end-0'} top-full z-40 mt-1 flex ${menuWidthClass} flex-col gap-0.5 rounded-lg p-1 text-xs`}
        >
          {fitOptions.map((opt) => (
            <button
              key={opt.id}
              type="button"
              role="menuitem"
              data-testid={opt.testId}
              onClick={() => {
                opt.onSelect();
                onClose();
              }}
              className={`flex items-center justify-between rounded px-2 py-1.5 text-start hover:bg-[var(--ov-surface-hover)] ${
                opt.active ? 'font-medium text-[var(--ov-fg)]' : 'text-[var(--ov-muted)]'
              }`}
            >
              <span className="flex items-center gap-1.5">
                <span>{opt.label}</span>
                {opt.active && <span aria-hidden="true">✓</span>}
              </span>
              {opt.shortcut && <kbd className="ov-kbd">{opt.shortcut}</kbd>}
            </button>
          ))}
          {fitOptions.length > 0 && presets.length > 0 && (
            <div className="my-0.5 h-px bg-[var(--ov-border-subtle)]" />
          )}
          {presets.length > 0 && (
            <div className="grid grid-cols-3 gap-0.5 p-0.5">
              {presets.map((preset) => (
                <button
                  key={preset.key}
                  type="button"
                  role="menuitem"
                  data-testid={preset.testId}
                  onClick={() => {
                    preset.onSelect();
                    onClose();
                  }}
                  className={`ov-num rounded px-1.5 py-1 text-center font-mono text-[11px] transition-colors ${
                    preset.active
                      ? 'bg-[var(--ov-surface)] font-semibold text-[var(--ov-fg)]'
                      : 'text-[var(--ov-muted)] hover:bg-[var(--ov-surface-hover)] hover:text-[var(--ov-fg)]'
                  }`}
                >
                  {preset.label}
                </button>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
