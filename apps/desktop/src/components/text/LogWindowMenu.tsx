import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { registerDismissible, DISMISS_PRIORITY } from '../../utils/shortcut';
import {
  LOG_WINDOWS, logWindowLabel, parseWindowTimestamp,
  type LogWindow, type LogWindowScope,
} from './utils/logTime';

import { IconClose } from '../Icons';

const PIN_KEY = 'omniview.log.recentRanges';
const MAX_PINS = 6;
type RangeKind = 'lines' | 'matches' | 'duration' | 'interval';
type DurationUnit = 'seconds' | 'minutes' | 'hours';

function validNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function readPins(): LogWindow[] {
  try {
    const values: unknown = JSON.parse(localStorage.getItem(PIN_KEY) ?? '[]');
    if (!Array.isArray(values)) return [];
    return values.slice(0, MAX_PINS).flatMap<LogWindow>((item: LogWindow | null) => {
      if (!item || typeof item !== 'object') return [];
      if (item.key === 'recent_lines' && validNumber(item.lines)) return [{ key: item.key, lines: item.lines }];
      if (item.key === 'recent_matches' && validNumber(item.matches)) return [{ key: item.key, matches: item.matches }];
      if (['recent_seconds', 'recent_minutes', 'recent_hours'].includes(item.key) && validNumber(item.durationMs))
        return [{ key: item.key, durationMs: item.durationMs }];
      if (item.key === 'recent_interval' && Number.isSafeInteger(item.startMs) && Number.isSafeInteger(item.endMs) &&
          item.startMs! <= item.endMs!) return [{ key: item.key, startMs: item.startMs, endMs: item.endMs }];
      return [];
    });
  } catch { return []; }
}

export function LogWindowMenu({ filtered, onApply }: {
  filtered: boolean;
  onApply: (scope: LogWindow) => void;
}) {
  const { t } = useTranslation('common');
  const [open, setOpen] = useState(false);
  const [pins, setPins] = useState<LogWindow[]>(readPins);
  const [scope, setScope] = useState<LogWindowScope>(filtered ? 'current' : 'file');
  const [kind, setKind] = useState<RangeKind>('lines');
  const [quantity, setQuantity] = useState('500');
  const [unit, setUnit] = useState<DurationUnit>('minutes');
  const [start, setStart] = useState('');
  const [end, setEnd] = useState('');
  const trigger = useRef<HTMLButtonElement>(null);
  const form = useRef<HTMLFormElement>(null);

  const close = () => { setOpen(false); trigger.current?.focus(); };
  useEffect(() => {
    if (!open) return;
    form.current?.querySelector<HTMLElement>('select, input, button')?.focus();
    return registerDismissible(DISMISS_PRIORITY.MODAL, () => {
      setOpen(false);
      trigger.current?.focus();
      return true;
    });
  }, [open]);

  const n = Number(quantity);
  let custom: LogWindow | null = null;
  if (kind === 'interval') {
    const startMs = parseWindowTimestamp(start);
    const endMs = parseWindowTimestamp(end);
    if (startMs !== null && endMs !== null && startMs <= endMs) custom = { key: 'recent_interval', startMs, endMs };
  } else if (validNumber(n)) {
    if (kind === 'lines') custom = { key: 'recent_lines', lines: n };
    if (kind === 'matches') custom = { key: 'recent_matches', matches: n };
    if (kind === 'duration') {
      const factor = unit === 'hours' ? 3_600_000 : unit === 'minutes' ? 60_000 : 1000;
      if (validNumber(n * factor)) custom = { key: `recent_${unit}`, durationMs: n * factor };
    }
  }
  const updatePins = (next: LogWindow[]) => {
    setPins(next);
    try { localStorage.setItem(PIN_KEY, JSON.stringify(next)); } catch { /* session only */ }
  };
  const apply = (rule: LogWindow) => {
    onApply({ ...rule, scope });
    close();
  };
  const label = (rule: LogWindow) => {
    const l = logWindowLabel(rule);
    return t(l.key, l.params);
  };

  return <>
    <button ref={trigger} type="button" data-testid="log-window-custom-toggle"
      aria-haspopup="dialog" aria-expanded={open} className="ov-btn-ghost shrink-0"
      onClick={() => { setScope(filtered ? 'current' : 'file'); setPins(readPins()); setOpen(true); }}>
      {t('text_viewer.recent_window')}
    </button>
    {open && createPortal(
      <div className="fixed inset-0 z-[80] flex items-center justify-center bg-black/30 px-2"
        onMouseDown={(event) => { if (event.target === event.currentTarget) close(); }}>
        <form ref={form} role="dialog" aria-modal="true" aria-label={t('text_viewer.recent_custom')}
          className="ov-popover flex min-w-0 max-h-[90vh] w-[26rem] max-w-full flex-col gap-3 overflow-auto rounded-lg p-3 text-xs"
          onSubmit={(event) => { event.preventDefault(); if (custom) apply(custom); }}
          onKeyDown={(event) => {
            if (event.key !== 'Tab') return;
            const elements = [...(form.current?.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), select:not(:disabled)') ?? [])];
            if (!elements.length) return;
            if (event.shiftKey && document.activeElement === elements[0]) { event.preventDefault(); elements.at(-1)?.focus(); }
            else if (!event.shiftKey && document.activeElement === elements.at(-1)) { event.preventDefault(); elements[0].focus(); }
          }}>
          <h3 className="font-semibold">{t('text_viewer.recent_custom')}</h3>
          {filtered ? <label className="flex min-w-0 flex-col gap-1">
            {t('text_viewer.recent_scope')}
            <select className="ov-input w-full min-w-0" data-testid="log-window-scope"
              value={scope} onChange={(event) => setScope(event.target.value as LogWindowScope)}>
              <option value="current">{t('text_viewer.recent_scope_current')}</option>
              <option value="file">{t('text_viewer.recent_scope_file')}</option>
            </select>
          </label> : <div>{t('text_viewer.recent_scope_file')}</div>}
          <label className="flex min-w-0 flex-col gap-1">
            {t('text_viewer.recent_presets')}
            <select value="" className="ov-input w-full min-w-0" data-testid="log-window-custom-preset"
              onChange={event => { const preset = LOG_WINDOWS[Number(event.target.value)]; if (preset) apply(preset); }}>
              <option value="" disabled>{t('text_viewer.recent_presets')}</option>
              {LOG_WINDOWS.map((rule, index) => <option key={index} value={index}>{label(rule)}</option>)}
            </select>
          </label>
          {pins.length > 0 && <div className="flex min-w-0 flex-col gap-1" data-testid="log-window-pins">
            <span>{t('text_viewer.recent_pins')}</span>
            {pins.map((rule, index) => <div key={index} className="flex min-w-0 gap-1">
              <button type="button" className="ov-btn-ghost min-w-0 flex-1 truncate text-start" title={label(rule)}
                onClick={() => apply(rule)}>{label(rule)}</button>
              <button type="button" className="ov-btn-ghost shrink-0" aria-label={t('text_viewer.recent_unpin')}
                onClick={() => updatePins(pins.filter((_, i) => i !== index))}><IconClose size={11} /></button>
            </div>)}
          </div>}
          <label className="flex min-w-0 flex-col gap-1">
            {t('text_viewer.recent_kind')}
            <select value={kind} className="ov-input w-full min-w-0" data-testid="log-window-kind"
              onChange={event => setKind(event.target.value as RangeKind)}>
              <option value="lines">{t('text_viewer.recent_kind_lines')}</option>
              <option value="matches">{t('text_viewer.recent_kind_matches')}</option>
              <option value="duration">{t('text_viewer.recent_kind_duration')}</option>
              <option value="interval">{t('text_viewer.recent_kind_interval')}</option>
            </select>
          </label>
          {kind === 'interval' ? <>
            <label className="flex min-w-0 flex-col gap-1">
              {t('text_viewer.recent_start_utc')}
              <input type="datetime-local" step="0.001" value={start} data-testid="log-window-start"
                className="ov-input min-w-0 w-full" onChange={event => setStart(event.target.value)} />
            </label>
            <label className="flex min-w-0 flex-col gap-1">
              {t('text_viewer.recent_end_utc')}
              <input type="datetime-local" step="0.001" value={end} data-testid="log-window-end"
                className="ov-input min-w-0 w-full" onChange={event => setEnd(event.target.value)} />
            </label>
          </> : <label className="flex min-w-0 flex-col gap-1">
            {t('text_viewer.recent_quantity')}
            <input type="number" min={1} step={1} value={quantity} data-testid="log-window-quantity"
              className="ov-input min-w-0 w-full" onChange={event => setQuantity(event.target.value)} />
          </label>}
          {kind === 'duration' && <label className="flex min-w-0 flex-col gap-1">
            {t('text_viewer.recent_unit')}
            <select className="ov-input min-w-0 w-full" value={unit} data-testid="log-window-unit"
              onChange={event => setUnit(event.target.value as DurationUnit)}>
              <option value="seconds">{t('text_viewer.recent_unit_seconds')}</option>
              <option value="minutes">{t('text_viewer.recent_unit_minutes')}</option>
              <option value="hours">{t('text_viewer.recent_unit_hours')}</option>
            </select>
          </label>}
          <p className="text-[var(--ov-muted)]">{t(kind === 'matches' ? 'text_viewer.recent_matches_hint' : kind === 'duration'
            ? 'text_viewer.recent_relative_hint' : 'text_viewer.recent_scope_hint')}</p>
          {!custom && <p role="status" className="text-[var(--ov-log-error)]">{t('text_viewer.recent_invalid')}</p>}
          <div className="flex flex-wrap justify-end gap-2">
            <button type="button" disabled={!custom || pins.length >= MAX_PINS || pins.some(p => JSON.stringify(p) === JSON.stringify(custom))}
              className="ov-btn-ghost" data-testid="log-window-pin" onClick={() => custom && updatePins([...pins, custom])}>
              {t('text_viewer.recent_pin')}
            </button>
            <button type="button" className="ov-btn-ghost" onClick={close}>{t('text_viewer.recent_cancel')}</button>
            <button type="submit" disabled={!custom} className="ov-btn-ghost" data-testid="log-window-apply">{t('text_viewer.recent_apply')}</button>
          </div>
        </form>
      </div>, document.body,
    )}
  </>;
}
