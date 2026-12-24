export type LogStructureFormat = 'json' | 'logfmt' | 'plain';

export interface ParsedLogField {
  key: string;
  path: string;
  keys?: string[];
  value: string;
  valueType: 'string' | 'number' | 'boolean' | 'null' | 'object';
}

export interface TraceSelection {
  key: string;
  value: string;
  sourceLine: number;
}

export function isTraceField(field: ParsedLogField): boolean {
  if (!/^(?:trace|(?:trace|request|span|correlation)[_.-]?id)$/i.test(field.key)) return false;
  if (field.valueType !== 'string' && field.valueType !== 'number') return false;
  if (field.keys && field.valueType === 'number' && !Number.isSafeInteger(Number(field.value))) return false;
  return Boolean(field.value.trim()) && field.value.length <= 1024 &&
    new TextEncoder().encode(field.value).length <= 1024;
}

export interface ParsedLogLine {
  format: LogStructureFormat;
  fields: ParsedLogField[];
  raw: string;
  /** Non-field spans from a mixed logfmt line, not filterable fields. */
  unparsed?: string;
}

/**
 * Read just the direct value lexemes of an already-validated JSON object.
 * JSON.parse rounds large numbers (and numbers inside arrays); retaining the
 * original spelling avoids handing off a silently changed identifier/value.
 * Scan nested values without recursing, then only descend into the bounded
 * depth/field count that the inspector already presents.
 */
function jsonObjectLexemes(source: string): Map<string, string> {
  const values = new Map<string, string>();
  let i = 1;
  const skipSpace = () => { while (i < source.length && /\s/.test(source[i])) i++; };
  const skipString = () => {
    i++;
    while (i < source.length) {
      const c = source[i++];
      if (c === '\\') i++;
      else if (c === '"') return;
    }
  };
  const skipValue = () => {
    if (source[i] === '"') { skipString(); return; }
    if (source[i] !== '{' && source[i] !== '[') {
      while (i < source.length && !/[\s,}\]]/.test(source[i])) i++;
      return;
    }
    let depth = 0;
    while (i < source.length) {
      const c = source[i];
      if (c === '"') { skipString(); continue; }
      i++;
      if (c === '{' || c === '[') depth++;
      else if (c === '}' || c === ']') {
        if (--depth === 0) return;
      }
    }
  };
  while (i < source.length) {
    skipSpace();
    if (source[i] !== '"') break;
    const keyStart = i;
    skipString();
    const key = JSON.parse(source.slice(keyStart, i)) as string;
    skipSpace();
    i++; // colon
    skipSpace();
    const start = i;
    skipValue();
    values.set(key, source.slice(start, i)); // duplicate keys follow JSON.parse's last-value semantics
    skipSpace();
    if (source[i] !== ',') break;
    i++;
  }
  return values;
}

function flattenJsonFields(
  value: Record<string, unknown>,
  source: string,
  prefix: string[],
  out: ParsedLogField[],
  depth = 0,
): void {
  if (depth > 4 || out.length >= 120) return;
  const lexemes = jsonObjectLexemes(source);
  for (const [k, v] of Object.entries(value)) {
    if (out.length >= 120) break;
    const keys = [...prefix, k];
    const path = keys.join('.');
    const raw = lexemes.get(k);
    if (v === null) {
      out.push({ key: k, path, keys, value: 'null', valueType: 'null' });
    } else if (typeof v === 'string') {
      out.push({ key: k, path, keys, value: v, valueType: 'string' });
    } else if (typeof v === 'number') {
      // Validated source always has the corresponding lexeme. Never round
      // numbers through Number.toString for evidence copying.
      if (raw !== undefined) out.push({ key: k, path, keys, value: raw, valueType: 'number' });
    } else if (typeof v === 'boolean') {
      out.push({ key: k, path, keys, value: String(v), valueType: 'boolean' });
    } else if (Array.isArray(v)) {
      if (raw !== undefined) out.push({ key: k, path, keys, value: raw, valueType: 'object' });
    } else if (typeof v === 'object' && raw !== undefined) {
      flattenJsonFields(v as Record<string, unknown>, raw, keys, out, depth + 1);
    }
  }
}

function tryParseJsonObject(raw: string): { value: Record<string, unknown>; source: string } | null {
  const trimmed = raw.trim();
  const braceStart = trimmed.indexOf('{');
  const braceEnd = trimmed.lastIndexOf('}');
  if (braceStart === -1 || braceEnd <= braceStart) return null;
  // Prefer the whole JSON object and otherwise accept the existing prefixed
  // JSON log convention; only scan lexemes after JSON.parse validates it.
  const candidate = braceStart === 0 && braceEnd === trimmed.length - 1
    ? trimmed
    : braceStart > 0 && braceEnd > braceStart + 2
      ? trimmed.slice(braceStart, braceEnd + 1)
      : null;
  if (candidate === null) return null;
  try {
    const parsed: unknown = JSON.parse(candidate);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return { value: parsed as Record<string, unknown>, source: candidate };
    }
  } catch { /* not a valid JSON object */ }
  return null;
}

const LOGFMT_PAIR_RE = /([A-Za-z_][A-Za-z0-9_.-]*)=(?:"((?:\\.|[^"\\])*)"|([^\s]+))/g;

function inferPrimitiveType(val: string): ParsedLogField['valueType'] {
  if (val === 'null' || val === 'nil') return 'null';
  if (val === 'true' || val === 'false') return 'boolean';
  if (/^-?\d+(?:\.\d+)?$/.test(val)) return 'number';
  return 'string';
}

export function parseStructuredLogLine(line: string): ParsedLogLine {
  const jsonObj = tryParseJsonObject(line);
  if (jsonObj) {
    const fields: ParsedLogField[] = [];
    flattenJsonFields(jsonObj.value, jsonObj.source, [], fields);
    if (fields.length > 0) {
      return { format: 'json', fields, raw: line };
    }
  }

  const logfmtFields: ParsedLogField[] = [];
  LOGFMT_PAIR_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  const nonFields: string[] = [];
  let lastFieldEnd = 0;
  while ((match = LOGFMT_PAIR_RE.exec(line)) !== null && logfmtFields.length < 120) {
    nonFields.push(line.slice(lastFieldEnd, match.index));
    lastFieldEnd = match.index + match[0].length;
    const key = match[1];
    const quotedVal = match[2];
    const bareVal = match[3];
    let rawVal = bareVal;
    if (quotedVal !== undefined) {
      try {
        rawVal = JSON.parse(`"${quotedVal}"`) as string;
      } catch {
        rawVal = quotedVal;
      }
    }
    logfmtFields.push({
      key,
      path: key,
      value: rawVal,
      valueType: quotedVal !== undefined ? 'string' : inferPrimitiveType(rawVal),
    });
  }
  if (logfmtFields.length >= 2 || logfmtFields.some(isTraceField)) {
    nonFields.push(line.slice(lastFieldEnd));
    return { format: 'logfmt', fields: logfmtFields, raw: line,
      unparsed: nonFields.map((part) => part.trim()).filter(Boolean).join(' ') };
  }

  const tsMatch = /^(\[?\d{4}[-/]\d{2}[-/]\d{2}[T ]\d{2}:\d{2}:\d{2}[^\s\]]*\]?)/.exec(line);
  const plainFields: ParsedLogField[] = [];
  let rest = line;
  if (tsMatch) {
    plainFields.push({
      key: 'timestamp',
      path: 'timestamp',
      value: tsMatch[1],
      valueType: 'string',
    });
    rest = line.slice(tsMatch[1].length).trimStart();
  }
  const lvlMatch = /^(FATAL|CRITICAL|CRIT|PANIC|ERROR|ERR|WARN|WARNING|INFO|NOTICE|DEBUG|TRACE)\b/i.exec(
    rest,
  );
  if (lvlMatch) {
    plainFields.push({
      key: 'level',
      path: 'level',
      value: lvlMatch[1],
      valueType: 'string',
    });
    rest = rest.slice(lvlMatch[1].length).trimStart();
  }
  plainFields.push({
    key: 'message',
    path: 'message',
    value: rest || line,
    valueType: 'string',
  });
  return { format: 'plain', fields: plainFields, raw: line };
}

export function buildFieldFilterToken(
  format: LogStructureFormat,
  field: ParsedLogField,
): string {
  if (format === 'json') {
    let json = field.valueType === 'string' ? JSON.stringify(field.value) : field.value;
    for (const key of [...(field.keys ?? [field.key])].reverse()) {
      json = `{${JSON.stringify(key)}:${json}}`;
    }
    return json.slice(1, -1);
  }
  if (format === 'logfmt') {
    if (!field.value || /[\s"\\]/.test(field.value)) {
      return `${field.key}=${JSON.stringify(field.value)}`;
    }
    return `${field.key}=${field.value}`;
  }
  return field.value;
}
