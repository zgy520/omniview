const utf8 = new TextEncoder();

// Derive byte columns from the original line, never from normalized whole-document
// newlines or pretty-printed content. Reject lossy/unknown encodings.
export function columns(text: string, encoding: string, size: number, first: boolean) {
  if (text.includes('\uFFFD')) return null;
  const enc = encoding.toLowerCase();
  const wide = enc === 'utf-16le' || enc === 'utf-16be';
  if (!wide && enc !== 'utf-8' && !/^[\x00-\x7f]*$/.test(text)) return null;
  const encoded = wide ? null : utf8.encode(text);
  const bom = size - (encoded?.length ?? text.length * 2);
  if (bom !== 0 && !(first && bom === (wide ? 2 : 3))) return null;
  return {
    byte(column: number) { return bom + (wide ? column * 2 : utf8.encode(text.slice(0, column)).length); },
    column(delta: number) {
      const length = delta - bom;
      if (length < 0 || delta >= size) return null;
      if (!encoded) return length % 2 === 0 ? length / 2 : null;
      if ((encoded[length] & 0xc0) === 0x80) return null;
      return new TextDecoder('utf-8', {ignoreBOM:true}).decode(encoded.subarray(0, length)).length;
    },
  };
}

/** Map the source line itself. Newlines in a CodeMirror buffer have already become LF. */
export function lineByteRange(
  row: { text: string; line_number: number; byte_offset: number; total_line_bytes: number;
    clipped_start?: boolean; truncated?: boolean; line_bytes_exact?: boolean },
  encoding: string, from: number, to: number,
) {
  if (row.clipped_start || row.truncated || row.line_bytes_exact === false ||
      from < 0 || to < from || to > row.text.length) return null;
  const map = columns(row.text, encoding, row.total_line_bytes, row.line_number === 0);
  if (!map) return null;
  return { start_byte: row.byte_offset + map.byte(from), end_byte: row.byte_offset + map.byte(to) };
}

export function excerptWindow(line: number, total: number) {
  const middle = Math.min(line, Math.max(0, total - 1));
  return { first: Math.max(0, middle - 2000), last: Math.min(total - 1, middle + 2000) };
}

/**
 * Looks for a quoted passage in the lines around where it was quoted. `certain` means the
 * returned line holds it: either still the old one, or the only other place it occurs.
 */
export function locateExcerpt(
  rows: readonly {
    line_number: number; text: string; truncated?: boolean; clipped_start?: boolean; line_bytes_exact?: boolean;
  }[], line: number, excerpt: string,
): { line: number; certain: boolean } {
  const wanted = excerpt.replace(/\r\n?/g, '\n').replace(/^\n+|\n+$/g, '');
  const stay = { line, certain: false };
  if (!wanted.trim() || rows.length === 0) return stay;
  // Joining partial lines can invent a newline or hide another occurrence.
  if (rows.some((row, i) => row.truncated || row.clipped_start || row.line_bytes_exact === false ||
    row.line_number !== rows[0].line_number + i)) return stay;
  const text = rows.map((row) => row.text).join('\n');
  let hit: number | null = null;
  let several = false;
  let row = 0;
  let rowEnd = rows[0].text.length;
  for (let at = text.indexOf(wanted); at >= 0; at = text.indexOf(wanted, at + 1)) {
    while (at > rowEnd) rowEnd += 1 + rows[++row].text.length;
    const found = rows[row].line_number;
    if (found === line) return { line, certain: true };
    several ||= hit !== null;
    hit = found;
  }
  return hit === null || several ? stay : { line: hit, certain: true };
}

export function editorLineStart(prefix: string, encoding: string, ending: string, bom: number) {
  let extra = 0;
  if (ending === 'crlf') {
    for (let i = prefix.indexOf('\n'); i >= 0; i = prefix.indexOf('\n', i + 1)) extra++;
  }
  return bom + (encoding.startsWith('utf16')
    ? (prefix.length + extra) * 2
    : utf8.encode(prefix).length + extra);
}

export function offsetFromByte(text: string, encoding: string, byte: number): number | null {
  if (byte < 0) return null;
  if (encoding.startsWith('utf16')) return byte % 2 || byte > text.length * 2 ? null : byte / 2;
  if (!encoding.startsWith('utf8')) return null;
  const encoded = utf8.encode(text);
  if (byte > encoded.length || (encoded[byte] & 0xc0) === 0x80) return null;
  return new TextDecoder('utf-8', { ignoreBOM: true }).decode(encoded.subarray(0, byte)).length;
}
