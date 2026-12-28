/**
 * Advanced filter conditions (EXP-07), mirroring the engine grammar in
 * `explorer.rs::condition_matches`. The engine is authoritative for
 * matching; this parser only drives the removable condition chips and
 * the invalid-condition correction UI. An invalid condition is treated
 * by the engine as a literal name token — never silently dropped.
 */

export interface FilterCondition {
  raw: string;
  key: 'type' | 'size' | 'ext' | 'hidden' | 'modified';
  value: string;
}

export interface ParsedFilter {
  conditions: FilterCondition[];
  /** Tokens that look like conditions but are invalid. */
  invalid: string[];
  /** Plain name tokens. */
  terms: string[];
}

const TYPE_VALUES = new Set([
  'folder', 'folders', 'directory', 'document', 'documents', 'doc',
  'image', 'images', 'picture', 'pictures', 'pdf', 'office',
]);

export function filterTokens(query: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let inQuotes = false;
  for (const ch of query) {
    if (ch === '"') { inQuotes = !inQuotes; current += ch; }
    else if (/\s/.test(ch) && !inQuotes) {
      if (current) tokens.push(current);
      current = '';
    } else current += ch;
  }
  if (current) tokens.push(current);
  return tokens;
}

function validSize(value: string): boolean {
  return /^(>=|<=|>|<|=)?\s*\d+(\.\d+)?\s*(b|kb|mb|gb)?$/i.test(value.trim());
}

/** Build each local boundary independently: when midnight is skipped the day
 * starts at 01:00, but that hour must not carry over to the following day. */
function localDay(value: string): { start: number; end: number } | null {
  const match = /(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return null;
  const [year, month, day] = [Number(match[1]), Number(match[2]) - 1, Number(match[3])];
  // setFullYear, unlike the constructor, does not read years 0-99 as 19xx.
  const midnight = (d: number) => {
    const date = new Date(2000, 0, 1);
    date.setFullYear(year, month, d);
    return date;
  };
  const start = midnight(day);
  if (start.getMonth() !== month || start.getDate() !== day) return null;
  return { start: start.getTime() / 1000, end: midnight(day + 1).getTime() / 1000 };
}

export function parseFilterQuery(query: string): ParsedFilter {
  const conditions: FilterCondition[] = [];
  const invalid: string[] = [];
  const terms: string[] = [];
  for (const token of filterTokens(query)) {
    if (token.includes('"')) {
      terms.push(token.replaceAll('"', ''));
      continue;
    }
    const colon = token.indexOf(':');
    if (colon <= 0) {
      terms.push(token);
      continue;
    }
    const key = token.slice(0, colon).toLowerCase();
    const value = token.slice(colon + 1);
    const lower = value.trim().toLowerCase();
    const valid =
      (key === 'type' && TYPE_VALUES.has(lower)) ||
      (key === 'size' && validSize(value)) ||
      (key === 'ext' && /^[a-z0-9]+$/i.test(lower)) ||
      (key === 'hidden' && ['yes', 'true', 'only', 'no', 'false'].includes(lower)) ||
      ((key === 'modified' || key === 'date') &&
        /^(>=|<=|>|<|=)?\d{4}-\d{2}-\d{2}$/.test(lower) && localDay(lower) !== null);
    if (valid) {
      conditions.push({
        raw: token,
        key: (key === 'date' ? 'modified' : key) as FilterCondition['key'],
        value,
      });
    } else if (['type', 'size', 'ext', 'hidden', 'modified', 'date'].includes(key)) {
      invalid.push(token);
    } else {
      terms.push(token);
    }
  }
  return { conditions, invalid, terms };
}

/** Dates in the list are local, so a typed day means a local day. The engine has
 *  no time zone: it receives that day's start and end instead (EXP-33). A day the
 *  calendar does not have is passed on as typed, which the engine looks up by name. */
export function engineFilterQuery(query: string): string {
  if (!/(modified|date):/i.test(query)) return query;
  return filterTokens(query).map((token) => {
    const match = /^(?:modified|date):(>=|<=|>|<|=)?(\d{4}-\d{2}-\d{2})$/i.exec(token);
    const day = match && localDay(match[2]);
    if (!match || !day) return token;
    return `modified:${match[1] ?? ''}@${day.start},${day.end}`;
  }).join(' ');
}

/** Removes one raw token from the query (chip removal). */
export function removeFilterToken(query: string, raw: string): string {
  const tokens = filterTokens(query);
  const index = tokens.indexOf(raw);
  if (index >= 0) tokens.splice(index, 1);
  return tokens.join(' ');
}

/** Keeps a token as an explicit literal search (quoted). */
export function literalizeFilterToken(query: string, raw: string): string {
  return filterTokens(query)
    .map((t) => (t === raw ? `"${t}"` : t))
    .join(' ');
}

const CORRECTIONS: Record<string, string> = {
  'type:img': 'type:image',
  'type:pic': 'type:image',
  'type:photo': 'type:image',
  'type:doc': 'type:document',
  'type:dir': 'type:folder',
  'type:file': 'type:document',
};

/** A corrected replacement for an invalid condition, when one is known. */
export function correctionFor(raw: string): string | null {
  const lower = raw.toLowerCase();
  if (CORRECTIONS[lower]) return CORRECTIONS[lower];
  const sizeMatch = /^size:(\d+(?:\.\d+)?)(k|m|g)$/i.exec(raw);
  if (sizeMatch) return `size:>${sizeMatch[1]}${sizeMatch[2].toLowerCase()}b`;
  const typeMatch = /^type:(\w+)$/i.exec(raw);
  if (typeMatch) {
    const value = typeMatch[1].toLowerCase();
    const near = [...TYPE_VALUES].find(
      (v) => v.startsWith(value) || value.startsWith(v),
    );
    if (near) return `type:${near}`;
  }
  return null;
}

export function replaceFilterToken(query: string, raw: string, next: string): string {
  return filterTokens(query)
    .map((t) => (t === raw ? next : t))
    .join(' ');
}
