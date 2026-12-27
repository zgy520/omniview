import { MAX_CANVAS_PAYLOAD_BYTES, MAX_TABLE_COLS, MAX_TABLE_ROWS, rectangular } from './blockSchemas';

/** Spreadsheet TSV uses doubled quotes inside quoted cells and a final record separator. */
export function parseCells(text: string): string[][] | null {
  if (text.length > MAX_CANVAS_PAYLOAD_BYTES) return null;
  const input = text.replace(/\r\n?/g, '\n');
  const rows: string[][] = [];
  let row: string[] = [];
  let i = 0;
  while (i <= input.length) {
    if (rows.length >= MAX_TABLE_ROWS || row.length >= MAX_TABLE_COLS) return null;
    let value = '';
    if (input[i] === '"') {
      i++;
      for (;;) {
        const end = input.indexOf('"', i);
        if (end < 0) return null;
        value += input.slice(i, end);
        i = end + 1;
        if (input[i] !== '"') break;
        value += '"';
        i++;
      }
      if (i < input.length && input[i] !== '\t' && input[i] !== '\n') return null;
    } else {
      const start = i;
      while (i < input.length && input[i] !== '\t' && input[i] !== '\n') i++;
      value = input.slice(start, i);
    }
    row.push(value);
    const delimiter = input[i++];
    if (delimiter === '\t') continue;
    rows.push(row);
    if (i >= input.length) break;
    row = [];
  }
  return rows;
}

/** Reject the entire range before rectangular() can drop any cells. */
export function pasteCells(
  rows: readonly string[][],
  at: { row: number; col: number },
  cells: readonly string[][],
): string[][] | null {
  if (at.row + cells.length > MAX_TABLE_ROWS ||
      cells.some(line => at.col + line.length > MAX_TABLE_COLS)) return null;
  const next = rows.map(row => [...row]);
  while (next.length < at.row + cells.length) next.push([]);
  cells.forEach((line, i) => {
    const target = next[at.row + i]!;
    line.forEach((value, j) => {
      target[at.col + j] = value;
    });
  });
  return rectangular(next);
}

export function cellsToText(rows: readonly string[][]): string {
  return rows.map(row => row.map(cell =>
    /["\r\n\t]/.test(cell) ? '"' + cell.replace(/"/g, '""') + '"' : cell,
  ).join('\t')).join('\n');
}
