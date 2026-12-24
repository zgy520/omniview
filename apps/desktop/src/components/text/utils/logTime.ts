export const LOG_WINDOWS = [
  { key: 'newest' },
  { key: 'last_error', level: 'error' },
  { key: 'last_warn', level: 'warn' },
  ...[1000, 10000, 100000].map((lines) => ({ key: 'recent_lines', lines })),
  ...[5, 15, 60].map((minutes) => ({ key: 'recent_minutes', minutes })),
] satisfies LogWindow[];

export type LogWindowScope = 'current' | 'file';
export type LogWindow = {
  key: string;
  level?: string;
  lines?: number;
  minutes?: number;
  matches?: number;
  durationMs?: number;
  startMs?: number;
  endMs?: number;
  scope?: LogWindowScope;
};

export function logWindowLabel(window: LogWindow) {
  const key = window.key;
  return {
    key: `text_viewer.${key}`,
    params: {
      count: window.lines ?? window.minutes ?? window.matches ??
        (window.durationMs === undefined ? undefined :
          key === 'recent_hours' ? window.durationMs / 3_600_000 :
          key === 'recent_minutes' ? window.durationMs / 60_000 : window.durationMs / 1000),
      start: window.startMs === undefined ? undefined : formatWindowTimestamp(window.startMs, true),
      end: window.endMs === undefined ? undefined : formatWindowTimestamp(window.endMs, true),
    },
  };
}

// Engine timestamps without an offset are interpreted as UTC (or a clock
// time for undated records). Preserve milliseconds and label this convention.
export const LOG_CLOCK_DAY_MS = 86_400_000;
export function formatClockTimestamp(ms: number): string {
  return new Date(((ms % LOG_CLOCK_DAY_MS) + LOG_CLOCK_DAY_MS) % LOG_CLOCK_DAY_MS).toISOString().slice(11, 23);
}

// The protocol still uses a signed start coordinate for windows that cross
// midnight. The end is a clock reading and must not be rendered as 1969.
export function isClockRecentRange(range: readonly [number, number], partial?: boolean): boolean {
  return partial === true && range[1] >= 0 && range[1] < LOG_CLOCK_DAY_MS;
}

export function formatWindowTimestamp(ms: number, absolute = false): string {
  if (!Number.isFinite(ms)) return '';
  if (!absolute && ms >= 0 && ms < LOG_CLOCK_DAY_MS) return formatClockTimestamp(ms);
  try { return new Date(ms).toISOString().replace('T', ' ').replace('Z', ' UTC'); }
  catch { return String(ms); }
}

export function parseWindowTimestamp(raw: string): number | null {
  const value = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?$/.exec(raw);
  if (!value) return null;
  const [, y, m, d, hh, mm, ss = '0', fraction = ''] = value;
  const ms = Number(fraction.padEnd(3, '0'));
  const date = new Date(0);
  date.setUTCFullYear(+y, +m - 1, +d);
  date.setUTCHours(+hh, +mm, +ss, ms);
  return date.getUTCFullYear() === +y && date.getUTCMonth() === +m - 1 &&
    date.getUTCDate() === +d && date.getUTCHours() === +hh &&
    date.getUTCMinutes() === +mm && date.getUTCSeconds() === +ss ? date.getTime() : null;
}

export const OPEN_LOG_END_KEY = 'omniview.log.openEnd';

const ISO_DT_RE =
  /(\d{4})[-/](\d{2})[-/](\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:[.,](\d{1,9}))?(Z|[+-]\d{2}:?\d{2})?/;
const TIME_ONLY_RE = /\b(\d{2}):(\d{2}):(\d{2})(?:[.,](\d{1,6}))?\b/;

export function extractJsTimestampMs(line: string): number | null {
  const head = line.length > 180 ? line.slice(0, 180) : line;
  const iso = ISO_DT_RE.exec(head);
  if (iso) {
    const [, y, m, d, hh, mm, ss, frac = '', tz = ''] = iso;
    const msPart = frac ? Number(frac.padEnd(3, '0').slice(0, 3)) : 0;
    const utcMs = Date.UTC(
      Number(y),
      Number(m) - 1,
      Number(d),
      Number(hh),
      Number(mm),
      Number(ss),
      msPart,
    );
    if (!tz || tz.toUpperCase() === 'Z') {
      return utcMs;
    }
    const sign = tz.startsWith('-') ? -1 : 1;
    const clean = tz.slice(1).replace(':', '');
    if (clean.length === 4) {
      const oh = Number(clean.slice(0, 2));
      const om = Number(clean.slice(2, 4));
      return utcMs - sign * (oh * 3600 + om * 60) * 1000;
    }
    return utcMs;
  }

  const timeOnly = TIME_ONLY_RE.exec(head);
  if (timeOnly) {
    const [, hh, mm, ss, frac = ''] = timeOnly;
    const msPart = frac ? Number(frac.padEnd(3, '0').slice(0, 3)) : 0;
    return (Number(hh) * 3600 + Number(mm) * 60 + Number(ss)) * 1000 + msPart;
  }

  return null;
}

export function formatTimeDelta(deltaMs: number): string {
  const sign = deltaMs < 0 ? '-' : '+';
  const abs = Math.abs(deltaMs);
  if (abs < 1000) {
    return `${sign}${Math.round(abs)} ms`;
  }
  if (abs < 60_000) {
    return `${sign}${(abs / 1000).toFixed(2)} s`;
  }
  const mins = Math.floor(abs / 60_000);
  const secs = ((abs % 60_000) / 1000).toFixed(1);
  return `${sign}${mins}m ${secs}s`;
}
