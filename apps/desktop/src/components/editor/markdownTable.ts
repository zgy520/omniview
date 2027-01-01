/**
 * Edits single lines of a GFM table in place. Whatever the edit does not touch keeps its
 * source: column alignment, padding, indentation, and cells beyond the last heading.
 */

export interface TableCell {
  /** Between the pipes, padding included. */
  rawFrom: number;
  rawTo: number;
  /** Without the padding. */
  from: number;
  to: number;
  text: string;
}

export interface LineChange {
  from: number;
  to: number;
  insert: string;
}

/** Whether the line ends with a pipe that closes its last cell. */
function isClosed(line: string): boolean {
  const end = line.trimEnd();
  return end.endsWith('|') && !end.endsWith('\\|');
}

export function tableCells(line: string): TableCell[] {
  let start = line.length - line.trimStart().length;
  let end = line.trimEnd().length;
  if (line[start] === '|') start += 1;
  if (end > start && isClosed(line)) end -= 1;

  const cells: TableCell[] = [];
  const push = (rawFrom: number, rawTo: number) => {
    const raw = line.slice(rawFrom, rawTo);
    const text = raw.trim();
    const from = text ? rawFrom + raw.indexOf(text) : rawTo;
    cells.push({ rawFrom, rawTo, from, to: from + text.length, text: text.replace(/\\\|/g, '|') });
  };
  let cellStart = start;
  for (let i = start; i < end; i += 1) {
    if (line[i] === '\\' && line[i + 1] === '|') {
      i += 1;
    } else if (line[i] === '|') {
      push(cellStart, i);
      cellStart = i + 1;
    }
  }
  push(cellStart, end);
  return cells;
}

/** The change that gives column `col` this value, or `null` when it already has it. */
export function rewriteCell(line: string, col: number, value: string): LineChange | null {
  const next = value.trim().replace(/\s*[\r\n]+\s*/g, ' ').replace(/\|/g, '\\|');
  const cells = tableCells(line);
  const cell = cells[col];

  if (!cell) {
    if (!next) return null;
    const end = line.trimEnd().length;
    const added = `${'  |'.repeat(col - cells.length)} ${next} |`;
    return { from: end, to: end, insert: isClosed(line) ? added : ` |${added}` };
  }
  if (next === line.slice(cell.from, cell.to)) return null;

  if (cell.from === cell.to) {
    return cell.rawTo - cell.rawFrom >= 2
      ? { from: cell.rawFrom + 1, to: cell.rawFrom + 1, insert: next }
      : { from: cell.rawFrom, to: cell.rawTo, insert: ` ${next} ` };
  }
  let insert = next;
  if (!next) {
    // Without outer pipes an emptied first or last cell would vanish and shift the others.
    if (col === 0 && line.trimStart()[0] !== '|') insert = '| ';
    else if (col === cells.length - 1 && !isClosed(line)) insert = '|';
  } else if (next.endsWith('\\') && line[cell.to] === '|') {
    insert = `${next} `;
  }
  return { from: cell.from, to: cell.to, insert };
}

/** Adds a cell to a line that has exactly `cols`; shorter and longer rows stay valid as they are. */
export function appendCell(line: string, cols: number, text: string): LineChange | null {
  if (tableCells(line).length !== cols) return null;
  const end = line.trimEnd().length;
  return { from: end, to: end, insert: `${isClosed(line) ? '' : ' |'} ${text} |` };
}

/** Removes column `col` (never the first) together with the pipe before it. */
export function removeCell(line: string, col: number): LineChange | null {
  const cell = tableCells(line)[col];
  return cell && col > 0 ? { from: cell.rawFrom - 1, to: cell.rawTo, insert: '' } : null;
}
