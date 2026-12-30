import { useRef, type Ref, type RefObject } from 'react';
import { IconCheck, IconChevronDown } from './Icons';
import { handleMenuKeyDown, useMenuFocus } from '../utils/focusTrap';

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
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  useMenuFocus(open, menuRef, triggerRef);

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
          ref={triggerRef}
          type="button"
          data-testid={triggerTestId}
          aria-label={zoomPresetsLabel}
          aria-haspopup="menu"
          aria-expanded={open}
          onClick={onToggle}
          className="ov-seg-item ov-num min-w-14 justify-center gap-0.5 font-mono text-[11px]"
        >
          <span ref={zoomLabelRef}>{zoomLabel}</span>
          <IconChevronDown size={10} className="shrink-0 text-[var(--ov-fg)] opacity-70" />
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
          ref={menuRef}
          data-testid={menuTestId}
          role="menu"
          aria-label={zoomPresetsLabel}
          onKeyDown={(e) => handleMenuKeyDown(menuRef.current, e)}
          className={`ov-popover absolute ${menuAlign === 'start' ? 'start-0' : 'end-0'} top-full z-40 mt-1 flex ${menuWidthClass} flex-col gap-0.5 rounded-lg p-1 text-xs`}
        >
          {fitOptions.map((opt) => {
            const isRadio = opt.active !== undefined;
            return (
              <button
                key={opt.id}
                type="button"
                role={isRadio ? 'menuitemradio' : 'menuitem'}
                aria-checked={isRadio ? Boolean(opt.active) : undefined}
                data-testid={opt.testId}
                onClick={() => {
                  opt.onSelect();
                  onClose();
                }}
                className={`ov-menu-item justify-between ${opt.active ? 'ov-menu-item-active' : ''}`}
              >
                <span className="flex items-center gap-1.5">
                  <span>{opt.label}</span>
                  {opt.active && <IconCheck size={12} className="shrink-0" />}
                </span>
                {opt.shortcut && <kbd className="ov-kbd">{opt.shortcut}</kbd>}
              </button>
            );
          })}
          {fitOptions.length > 0 && presets.length > 0 && (
            <div className="ov-menu-separator" />
          )}
          {presets.length > 0 && (
            <div className="grid grid-cols-3 gap-0.5 p-0.5">
              {presets.map((preset) => (
                <button
                  key={preset.key}
                  type="button"
                  role="menuitemradio"
                  aria-checked={Boolean(preset.active)}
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
