const MAX_CACHE_ENTRIES = 16;

const numberFormatCache = new Map<string, Intl.NumberFormat>();
const dateFormatCache = new Map<string, Intl.DateTimeFormat>();

function getOrEvict<T>(cache: Map<string, T>, key: string, create: () => T): T {
  const cached = cache.get(key);
  if (cached) {
    // Refresh insertion order for lightweight LRU eviction.
    cache.delete(key);
    cache.set(key, cached);
    return cached;
  }
  const value = create();
  if (cache.size >= MAX_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, value);
  return value;
}

function getUnitFormatter(locale: string, unit: 'byte' | 'kilobyte' | 'megabyte' | 'gigabyte'): Intl.NumberFormat {
  const key = `${locale}\0${unit}`;
  return getOrEvict(
    numberFormatCache,
    key,
    () =>
      new Intl.NumberFormat(locale, {
        style: 'unit',
        unit,
        maximumFractionDigits: 1,
      }),
  );
}

function getDateFormatter(locale: string): Intl.DateTimeFormat {
  return getOrEvict(
    dateFormatCache,
    locale,
    () =>
      new Intl.DateTimeFormat(locale, {
        dateStyle: 'medium',
        timeStyle: 'short',
      }),
  );
}

export function formatSize(bytes: number | null, locale: string): string {
  if (bytes === null) return '';
  if (bytes < 1024) return getUnitFormatter(locale, 'byte').format(bytes);
  if (bytes < 1024 ** 2) return getUnitFormatter(locale, 'kilobyte').format(bytes / 1024);
  if (bytes < 1024 ** 3) return getUnitFormatter(locale, 'megabyte').format(bytes / 1024 ** 2);
  return getUnitFormatter(locale, 'gigabyte').format(bytes / 1024 ** 3);
}

/** Local time of day for an epoch in milliseconds. */
export function formatClock(epochMs: number, locale: string): string {
  return getOrEvict(
    dateFormatCache, `${locale}\0clock`, () => new Intl.DateTimeFormat(locale, { timeStyle: 'medium' }),
  ).format(new Date(epochMs));
}

/** Formats Unix timestamp in **seconds** (matching `VfsEntry.modified_at`). */
export function formatModified(epochSecs: number | null, locale: string): string {
  if (epochSecs === null) return '';
  return getDateFormatter(locale).format(new Date(epochSecs * 1000));
}
