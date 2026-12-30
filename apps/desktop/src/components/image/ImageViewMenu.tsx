import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { handleMenuKeyDown, useMenuFocus } from '../../utils/focusTrap';
import { DISMISS_PRIORITY, registerDismissible } from '../../utils/shortcut';
import {
  IconEyedropper,
  IconFlipH,
  IconFlipV,
  IconImageTune,
  IconPixelGrid,
  IconCheck,
} from '../Icons';
import type {
  ImageCheckerMode,
  ImageStageBackdrop,
  ImageWheelAction,
} from '../../types/image';

interface ImageViewMenuProps {
  stageBg: ImageStageBackdrop;
  checkerMode: ImageCheckerMode;
  wheelAction: ImageWheelAction;
  hasAlpha: boolean;
  flipH: boolean;
  flipV: boolean;
  pixelated: boolean;
  eyedropperActive: boolean;
  onChangeStageBg: (bg: ImageStageBackdrop) => void;
  onChangeCheckerMode: (mode: ImageCheckerMode) => void;
  onChangeWheelAction: (action: ImageWheelAction) => void;
  onToggleFlipH: () => void;
  onToggleFlipV: () => void;
  onTogglePixelated: () => void;
  onToggleEyedropper: () => void;
}

const BACKDROP_OPTIONS: {
  id: ImageStageBackdrop;
  labelKey: string;
  swatchBg: string;
}[] = [
  { id: 'auto', labelKey: 'image_viewer.backdrop_auto', swatchBg: 'var(--ov-img-stage-bg)' },
  { id: 'neutral', labelKey: 'image_viewer.backdrop_neutral', swatchBg: '#52555c' },
  { id: 'light', labelKey: 'image_viewer.backdrop_light', swatchBg: '#f3f4f6' },
  { id: 'dark', labelKey: 'image_viewer.backdrop_dark', swatchBg: '#1c1e23' },
  { id: 'black', labelKey: 'image_viewer.backdrop_black', swatchBg: '#090a0c' },
];

const CHECKER_OPTIONS: { id: ImageCheckerMode; labelKey: string }[] = [
  { id: 'auto', labelKey: 'image_viewer.checker_auto' },
  { id: 'on', labelKey: 'image_viewer.checker_on' },
  { id: 'off', labelKey: 'image_viewer.checker_off' },
];

const WHEEL_OPTIONS: { id: ImageWheelAction; labelKey: string }[] = [
  { id: 'zoom', labelKey: 'image_viewer.wheel_zoom' },
  { id: 'navigate', labelKey: 'image_viewer.wheel_navigate' },
];

export function ImageViewMenu({
  stageBg,
  checkerMode,
  wheelAction,
  hasAlpha,
  flipH,
  flipV,
  pixelated,
  eyedropperActive,
  onChangeStageBg,
  onChangeCheckerMode,
  onChangeWheelAction,
  onToggleFlipH,
  onToggleFlipV,
  onTogglePixelated,
  onToggleEyedropper,
}: ImageViewMenuProps) {
  const { t } = useTranslation('common');
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  useMenuFocus(open, menuRef, triggerRef);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: globalThis.PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    window.addEventListener('pointerdown', onPointerDown);
    const unregisterDismiss = registerDismissible(DISMISS_PRIORITY.POPOVER, () => {
      setOpen(false);
      return true;
    });
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      unregisterDismiss();
    };
  }, [open]);

  const activeOpt = BACKDROP_OPTIONS.find((o) => o.id === stageBg) ?? BACKDROP_OPTIONS[0];
  const hasActiveAdjustment =
    flipH || flipV || pixelated || eyedropperActive || checkerMode !== 'auto' || stageBg !== 'auto';

  return (
    <div ref={rootRef} className="relative inline-flex shrink-0 items-center">
      <button
        ref={triggerRef}
        type="button"
        data-testid="image-view-menu-btn"
        aria-expanded={open}
        aria-haspopup="menu"
        aria-label={t('image_viewer.view_menu')}
        onClick={() => setOpen((v) => !v)}
        className={`ov-btn-ghost ov-md-tool px-2 ${open || hasActiveAdjustment ? 'ov-btn-ghost-active' : ''}`}
      >
        <IconImageTune size={14} />
        <span
          className="inline-block h-2 w-2 shrink-0 rounded-full border border-[var(--ov-border)]"
          style={{ background: activeOpt.swatchBg }}
          aria-hidden="true"
        />
      </button>

      {open && (
        <div
          ref={menuRef}
          role="menu"
          aria-label={t('image_viewer.view_menu')}
          onKeyDown={(e) => handleMenuKeyDown(menuRef.current, e)}
          data-testid="image-view-menu"
          className="ov-popover absolute end-0 top-full z-40 mt-1.5 w-56 rounded-lg p-2.5 text-xs text-[var(--ov-popover-fg)]"
        >
          {/* Canvas Backdrop: 5 compact swatches in one row */}
          <div className="mb-1.5 flex items-center justify-between text-[11px] font-medium text-[var(--ov-muted)]">
            <span>{t('image_viewer.backdrop_heading')}</span>
            <span className="text-[10px] text-[var(--ov-fg)]">{t(activeOpt.labelKey)}</span>
          </div>
          <div className="flex items-center justify-between gap-1.5 rounded-md bg-[var(--ov-surface)] p-1.5">
            {BACKDROP_OPTIONS.map((opt) => {
              const selected = stageBg === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  role="menuitemradio"
                  aria-checked={selected}
                  aria-label={t(opt.labelKey)}
                  title={t(opt.labelKey)}
                  data-testid={`image-backdrop-${opt.id}`}
                  onClick={() => onChangeStageBg(opt.id)}
                  style={{ background: opt.swatchBg }}
                  className={`h-6 w-6 shrink-0 rounded-full border transition-transform hover:scale-105 ${
                    selected
                      ? 'border-[var(--ov-fg)] ring-2 ring-[var(--ov-fg)]/35'
                      : 'border-[var(--ov-border)]'
                  }`}
                />
              );
            })}
          </div>

          <div className="ov-menu-separator my-2.5" />

          {/* Transparency Grid */}
          <div className="mb-1.5 flex items-center justify-between text-[11px] font-medium text-[var(--ov-muted)]">
            <span>{t('image_viewer.checker_heading')}</span>
            {hasAlpha && (
              <span className="rounded bg-[var(--ov-accent-soft)] px-1 py-0.5 text-[10px] text-[var(--ov-fg)]">
                {t('image_viewer.alpha_badge')}
              </span>
            )}
          </div>
          <div className="grid grid-cols-3 gap-1">
            {CHECKER_OPTIONS.map((opt) => {
              const selected = checkerMode === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  role="menuitemradio"
                  aria-checked={selected}
                  data-testid={`image-checker-${opt.id}`}
                  onClick={() => onChangeCheckerMode(opt.id)}
                  className={`rounded-md border px-1.5 py-1 text-center text-[11px] transition-colors ${
                    selected
                      ? 'border-[var(--ov-fg)] bg-[var(--ov-accent-soft)] font-medium'
                      : 'border-[var(--ov-border-subtle)] hover:bg-[var(--ov-popover-hover)]'
                  }`}
                >
                  {t(opt.labelKey)}
                </button>
              );
            })}
          </div>

          <div className="ov-menu-separator my-2.5" />

          {/* View Adjustments: Flip H / Flip V / Crisp Pixels */}
          <div className="flex flex-col gap-0.5">
            <button
              type="button"
              role="menuitemcheckbox"
              aria-checked={flipH}
              data-testid="image-flip-h-btn"
              onClick={onToggleFlipH}
              className={`ov-menu-item justify-between ${flipH ? 'ov-menu-item-active' : ''}`}
            >
              <span className="flex items-center gap-2">
                <IconFlipH />
                <span>{t('image_viewer.flip_h')}</span>
              </span>
              <span className="flex items-center gap-1.5">
                {flipH && <IconCheck size={12} className="shrink-0" />}
                <kbd className="ov-kbd">H</kbd>
              </span>
            </button>
            <button
              type="button"
              role="menuitemcheckbox"
              aria-checked={flipV}
              data-testid="image-flip-v-btn"
              onClick={onToggleFlipV}
              className={`ov-menu-item justify-between ${flipV ? 'ov-menu-item-active' : ''}`}
            >
              <span className="flex items-center gap-2">
                <IconFlipV />
                <span>{t('image_viewer.flip_v')}</span>
              </span>
              <span className="flex items-center gap-1.5">
                {flipV && <IconCheck size={12} className="shrink-0" />}
                <kbd className="ov-kbd">V</kbd>
              </span>
            </button>
            <button
              type="button"
              role="menuitemcheckbox"
              aria-checked={pixelated}
              data-testid="image-pixelated-btn"
              onClick={onTogglePixelated}
              className={`ov-menu-item justify-between ${pixelated ? 'ov-menu-item-active' : ''}`}
            >
              <span className="flex items-center gap-2">
                <IconPixelGrid />
                <span>{t('image_viewer.pixelated')}</span>
              </span>
              <span className="flex items-center gap-1.5">
                {pixelated && <IconCheck size={12} className="shrink-0" />}
                <kbd className="ov-kbd">P</kbd>
              </span>
            </button>
            <button
              type="button"
              role="menuitemcheckbox"
              aria-checked={eyedropperActive}
              data-testid="image-eyedropper-btn"
              onClick={onToggleEyedropper}
              className={`ov-menu-item justify-between ${eyedropperActive ? 'ov-menu-item-active' : ''}`}
            >
              <span className="flex items-center gap-2">
                <IconEyedropper />
                <span>{t('image_viewer.eyedropper')}</span>
              </span>
              <span className="flex items-center gap-1.5">
                {eyedropperActive && <IconCheck size={12} className="shrink-0" />}
                <kbd className="ov-kbd">E</kbd>
              </span>
            </button>
          </div>

          <div className="ov-menu-separator my-2.5" />

          {/* Mouse Wheel Behavior: Zoom vs Step Siblings */}
          <div className="mb-1.5 flex items-center justify-between text-[11px] font-medium text-[var(--ov-muted)]">
            <span>{t('image_viewer.wheel_heading')}</span>
          </div>
          <div className="grid grid-cols-2 gap-1">
            {WHEEL_OPTIONS.map((opt) => {
              const selected = wheelAction === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  role="menuitemradio"
                  aria-checked={selected}
                  data-testid={`image-wheel-${opt.id}`}
                  onClick={() => onChangeWheelAction(opt.id)}
                  className={`rounded-md border px-1.5 py-1 text-center text-[11px] transition-colors ${
                    selected
                      ? 'border-[var(--ov-fg)] bg-[var(--ov-accent-soft)] font-medium'
                      : 'border-[var(--ov-border-subtle)] hover:bg-[var(--ov-popover-hover)]'
                  }`}
                >
                  {t(opt.labelKey)}
                </button>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
