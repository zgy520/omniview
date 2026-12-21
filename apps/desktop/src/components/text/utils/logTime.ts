export const LOG_WINDOWS = [
  { key: 'newest' },
  { key: 'last_error', level: 'error' },
  { key: 'last_warn', level: 'warn' },
  ...[1000, 10000, 100000].map((lines) => ({ key: 'recent_lines', lines })),
  ...[5, 15, 60].map((minutes) => ({ key: 'recent_minutes', minutes })),
] satisfies LogWindow[];

export type LogWindow = { key: string; level?: string; lines?: number; minutes?: number };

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
