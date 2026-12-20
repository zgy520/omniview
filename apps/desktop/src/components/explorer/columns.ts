import { parentDirectoryUri } from './directoryUri';

/**
 * Multi-column (Miller) browsing model (EXP-11): parent → current →
 * selected child directory / file preview. The chain is the ancestor
 * directories of the branch tip; changing an ancestor replaces the
 * branch, and the caller revokes in-flight requests for the old branch
 * (generation check) so stale columns never land.
 */

export const COLUMN_WIDTH_PX = 220;

/** Ancestor chain ending at `branchUri` (root first). */
export function columnChain(branchUri: string): string[] {
  const chain: string[] = [];
  let current: string | null = branchUri;
  while (current) {
    chain.unshift(current);
    current = parentDirectoryUri(current);
  }
  return chain;
}

/**
 * Only as many columns as fit are shown; a narrow window keeps the
 * current (deepest) column, dropping ancestors from the left.
 */
export function visibleColumns(
  chain: readonly string[],
  containerWidthPx: number,
  columnWidthPx: number = COLUMN_WIDTH_PX,
): string[] {
  if (chain.length === 0) return [];
  const capacity = Math.max(1, Math.floor(containerWidthPx / columnWidthPx));
  return chain.slice(-capacity);
}

/** Child URI inside a directory column (logical position, encoded). */
export function columnChildUri(dirUri: string, name: string, isDirectory: boolean): string {
  return `${dirUri}${encodeURIComponent(name)}${isDirectory ? '/' : ''}`;
}

/**
 * Branch tip after selecting `name` in column `columnUri`: a directory
 * extends/replaces the branch at that column; a file truncates the
 * branch back to its own column (preview shows beside it).
 */
export function branchAfterSelect(
  columnUri: string,
  name: string,
  isDirectory: boolean,
): string {
  return isDirectory ? columnChildUri(columnUri, name, true) : columnUri;
}
