import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { HEX_COLOR_RE, TEXT_COLOR_KEYS, type TextColorKey } from './blockSchemas';

export const NAMED_COLOR_CSS: Record<TextColorKey, string> = {
  default: 'var(--ov-fg)',
  red: 'var(--ov-tc-red)',
  orange: 'var(--ov-tc-orange)',
  amber: 'var(--ov-tc-amber)',
  green: 'var(--ov-tc-green)',
  blue: 'var(--ov-tc-blue)',
  purple: 'var(--ov-tc-purple)',
  gray: 'var(--ov-tc-gray)',
};

const NAMED_FALLBACK_HEX: Record<TextColorKey, string> = {
  default: '#2563eb',
  red: '#dc2626',
  orange: '#ea580c',
  amber: '#b45309',
  green: '#15803d',
  blue: '#2563eb',
  purple: '#7c3aed',
  gray: '#64748b',
};

export function resolveTextColorCss(value?: string): string {
  if (!value || value === 'default') return 'var(--ov-fg)';
  if (HEX_COLOR_RE.test(value)) return value.toLowerCase();
  return NAMED_COLOR_CSS[value as TextColorKey] ?? 'var(--ov-fg)';
}

function clamp(n: number, min: number, max: number): number {
  if (!Number.isFinite(n)) return min;
  return Math.max(min, Math.min(max, n));
}

function toHexByte(n: number): string {
  return clamp(Math.round(n * 255), 0, 255).toString(16).padStart(2, '0');
}

/** Converts HSV (`h`: 0..360, `s`: 0..1, `v`: 0..1) to lowercase `#rrggbb`. */
export function hsvToHex(h: number, s: number, v: number): string {
  const hue = ((h % 360) + 360) % 360;
  const sat = clamp(s, 0, 1);
  const val = clamp(v, 0, 1);
  const c = val * sat;
  const x = c * (1 - Math.abs(((hue / 60) % 2) - 1));
  const m = val - c;
  let r = 0;
  let g = 0;
  let b = 0;
  if (hue < 60) {
    r = c;
    g = x;
  } else if (hue < 120) {
    r = x;
    g = c;
  } else if (hue < 180) {
    g = c;
    b = x;
  } else if (hue < 240) {
    g = x;
    b = c;
  } else if (hue < 300) {
    r = x;
    b = c;
  } else {
    r = c;
    b = x;
  }
  return `#${toHexByte(r + m)}${toHexByte(g + m)}${toHexByte(b + m)}`;
}

/** Converts `#rrggbb` to HSV (`h`: 0..360, `s`: 0..1, `v`: 0..1). */
export function hexToHsv(hex: string): { h: number; s: number; v: number } {
  const cleaned = HEX_COLOR_RE.test(hex) ? hex.slice(1) : '2563eb';
  const r = parseInt(cleaned.slice(0, 2), 16) / 255;
  const g = parseInt(cleaned.slice(2, 4), 16) / 255;
  const b = parseInt(cleaned.slice(4, 6), 16) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const delta = max - min;
  let h = 0;
  if (delta > 0) {
    if (max === r) h = 60 * (((g - b) / delta + 6) % 6);
    else if (max === g) h = 60 * ((b - r) / delta + 2);
    else h = 60 * ((r - g) / delta + 4);
  }
  const s = max === 0 ? 0 : delta / max;
  return { h, s, v: max };
}

function initialHexForValue(value?: string): string {
  if (value && HEX_COLOR_RE.test(value)) return value.toLowerCase();
  if (value && value in NAMED_FALLBACK_HEX) return NAMED_FALLBACK_HEX[value as TextColorKey];
  return '#2563eb';
}

export interface ColorSpectrumPickerProps {
  value?: string;
  background?: boolean;
  onChange: (color: string, commit: boolean) => void;
  onCancelPreview?: () => void;
  onClose?: () => void;
}

/**
 * Zero-dependency, zero-blur custom color picker for the infinite canvas editor.
 * Keeps `contentEditable` focus & selection intact during pointer drags.
 */
export function ColorSpectrumPicker({
  value,
  background = false,
  onChange,
  onCancelPreview,
  onClose,
}: ColorSpectrumPickerProps) {
  const { t } = useTranslation('common');
  const label = t(background ? 'notes.color_custom' : 'notes.fmt_text_color');
  const [draft, setDraft] = useState<string | null>(null);
  const [hsv, setHsv] = useState(() => hexToHsv(initialHexForValue(value)));
  const hsvRef = useRef(hsv);
  hsvRef.current = hsv;
  const svPadRef = useRef<HTMLDivElement | null>(null);
  const hueRef = useRef<HTMLDivElement | null>(null);
  const svDragRef = useRef(false);
  const hueDragRef = useRef(false);

  // Sync spectrum thumb when selection moves to a different colored span while not dragging.
  useEffect(() => {
    if (svDragRef.current || hueDragRef.current) return;
    if (value && HEX_COLOR_RE.test(value)) {
      // Achromatic colors have no hue; retain the user's slider position until
      // they raise saturation/brightness instead of jumping back to red.
      const current = hsvRef.current;
      if (value.toLowerCase() === hsvToHex(current.h, current.s, current.v)) return;
      const next = hexToHsv(value);
      hsvRef.current = next;
      setHsv(next);
    } else if (value && value in NAMED_FALLBACK_HEX && value !== 'default') {
      const next = hexToHsv(NAMED_FALLBACK_HEX[value as TextColorKey]);
      hsvRef.current = next;
      setHsv(next);
    }
  }, [value]);

  const currentHex = hsvToHex(hsv.h, hsv.s, hsv.v);
  const pureHueHex = hsvToHex(hsv.h, 1, 1);
  const cancelDrag = () => {
    if (!svDragRef.current && !hueDragRef.current) return;
    svDragRef.current = hueDragRef.current = false;
    setHsv(hexToHsv(initialHexForValue(value)));
    onCancelPreview?.();
  };

  const updateSvFromPointer = (clientX: number, clientY: number, commit: boolean) => {
    const rect = svPadRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0 || rect.height <= 0) return;
    const s = clamp((clientX - rect.left) / rect.width, 0, 1);
    const v = clamp(1 - (clientY - rect.top) / rect.height, 0, 1);
    const next = { h: hsvRef.current.h, s, v };
    hsvRef.current = next;
    setHsv(next);
    onChange(hsvToHex(next.h, next.s, next.v), commit);
  };

  const updateHueFromPointer = (clientX: number, commit: boolean) => {
    const rect = hueRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0) return;
    const h = clamp((clientX - rect.left) / rect.width, 0, 1) * 360;
    const next = { h, s: hsvRef.current.s, v: hsvRef.current.v };
    hsvRef.current = next;
    setHsv(next);
    onChange(hsvToHex(next.h, next.s, next.v), commit);
  };

  return (
    <div
      onMouseDown={(ev) => {
        ev.preventDefault();
        ev.stopPropagation();
      }}
      className="flex w-full min-w-0 flex-col gap-2.5 p-2.5"
    >
      {/* 8 theme-adaptive preset swatches */}
      {!background && (
        <div className="flex items-center justify-between gap-1">
          {TEXT_COLOR_KEYS.map((colorKey) => {
            const active = (value ?? 'default') === colorKey;
            return (
              <button
                key={colorKey}
                type="button"
                role="menuitemradio"
                aria-checked={active}
                aria-label={t(`notes.text_color_${colorKey}`)}
                title={t(`notes.text_color_${colorKey}`)}
                data-testid={`richtext-text-color-${colorKey}`}
                onClick={() => {
                  onChange(colorKey, true);
                  onClose?.();
                }}
                className={`h-5 w-5 shrink-0 rounded-full border transition-transform hover:scale-110 ${
                  active
                    ? 'border-[var(--ov-fg)] ring-2 ring-[var(--ov-fg)]/35'
                    : 'border-[var(--ov-border)]'
                }`}
                style={{ backgroundColor: NAMED_COLOR_CSS[colorKey] }}
              />
            );
          })}
        </div>
      )}

      {/* 2D Saturation / Value spectrum pad */}
      <div
        ref={svPadRef}
        role="application"
        aria-label={label}
        data-testid="richtext-color-sv-pad"
        onPointerDown={(ev) => {
          ev.preventDefault();
          setDraft(null);
          svDragRef.current = true;
          ev.currentTarget.setPointerCapture?.(ev.pointerId);
          updateSvFromPointer(ev.clientX, ev.clientY, false);
        }}
        onPointerMove={(ev) => {
          if (!svDragRef.current) return;
          updateSvFromPointer(ev.clientX, ev.clientY, false);
        }}
        onPointerUp={(ev) => {
          if (!svDragRef.current) return;
          svDragRef.current = false;
          updateSvFromPointer(ev.clientX, ev.clientY, true);
        }}
        onPointerCancel={cancelDrag}
        onLostPointerCapture={cancelDrag}
        style={{
          backgroundColor: pureHueHex,
          backgroundImage:
            'linear-gradient(to top, #000000, transparent), linear-gradient(to right, #ffffff, transparent)',
        }}
        className="relative h-24 w-full touch-none cursor-crosshair select-none overflow-hidden rounded-lg border border-[var(--ov-border)]"
      >
        <span
          aria-hidden="true"
          style={{
            left: `${hsv.s * 100}%`,
            top: `${(1 - hsv.v) * 100}%`,
            backgroundColor: currentHex,
          }}
          className="pointer-events-none absolute h-3.5 w-3.5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-white shadow"
        />
      </div>

      {/* Rainbow Hue slider */}
      <div
        ref={hueRef}
        role="slider"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={360}
        aria-valuenow={Math.round(hsv.h)}
        data-testid="richtext-color-hue-slider"
        onPointerDown={(ev) => {
          ev.preventDefault();
          setDraft(null);
          hueDragRef.current = true;
          ev.currentTarget.setPointerCapture?.(ev.pointerId);
          updateHueFromPointer(ev.clientX, false);
        }}
        onPointerMove={(ev) => {
          if (!hueDragRef.current) return;
          updateHueFromPointer(ev.clientX, false);
        }}
        onPointerUp={(ev) => {
          if (!hueDragRef.current) return;
          hueDragRef.current = false;
          updateHueFromPointer(ev.clientX, true);
        }}
        onPointerCancel={cancelDrag}
        onLostPointerCapture={cancelDrag}
        style={{
          background:
            'linear-gradient(to right, #ff0000 0%, #ffff00 17%, #00ff00 33%, #00ffff 50%, #0000ff 67%, #ff00ff 83%, #ff0000 100%)',
        }}
        className="relative h-3 w-full touch-none cursor-ew-resize select-none rounded-full border border-[var(--ov-border)]"
      >
        <span
          aria-hidden="true"
          style={{
            left: `${(hsv.h / 360) * 100}%`,
            backgroundColor: pureHueHex,
          }}
          className="pointer-events-none absolute top-1/2 h-4 w-4 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-white shadow"
        />
      </div>

      {/* Preview hex readout & reset action */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <span
            aria-hidden="true"
            style={{ backgroundColor: currentHex }}
            className="h-4 w-4 shrink-0 rounded border border-[var(--ov-border)]"
          />
          {background ? (
            <input
              type="text"
              dir="ltr"
              spellCheck={false}
              autoComplete="off"
              aria-label={t('notes.color_hex')}
              title={t('notes.color_hex')}
              data-testid="richtext-bg-hex"
              aria-invalid={draft !== null && !HEX_COLOR_RE.test(draft)}
              value={draft ?? currentHex.toUpperCase()}
              onMouseDown={ev => ev.stopPropagation()}
              onFocus={ev => ev.currentTarget.select()}
              onChange={ev => {
                const raw = ev.currentTarget.value.trim();
                setDraft(raw);
                if (HEX_COLOR_RE.test(raw)) {
                  setHsv(hexToHsv(raw));
                  onChange(raw.toLowerCase(), true);
                }
              }}
              onBlur={() => setDraft(null)}
              onKeyDown={ev => {
                ev.stopPropagation();
                if (ev.key === 'Enter' && !ev.nativeEvent.isComposing) {
                  ev.preventDefault();
                  if (draft !== null && !HEX_COLOR_RE.test(draft)) return;
                  if (draft === null) onChange(currentHex, true);
                  onClose?.();
                }
              }}
              onPaste={ev => ev.stopPropagation()}
              className="w-[9ch] min-w-0 rounded border border-[var(--ov-border)] bg-[var(--ov-surface)] px-1 py-0.5 font-mono text-xs aria-invalid:border-[var(--ov-danger)]"
            />
          ) : (
            <span
              data-testid="richtext-color-hex-value"
              className="ov-num font-mono text-[11px] font-medium text-[var(--ov-fg)]"
            >
              {currentHex.toUpperCase()}
            </span>
          )}
        </div>
        <button
          type="button"
          onClick={() => {
            onChange('default', true);
            onClose?.();
          }}
          className="ov-btn-ghost min-h-6 min-w-0 max-w-full wrap-anywhere px-2 text-[11px] text-[var(--ov-muted)] hover:text-[var(--ov-fg)]"
        >
          {t(background ? 'notes.color_default' : 'notes.text_color_default')}
        </button>
      </div>
    </div>
  );
}
