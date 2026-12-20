/**
 * EXP-15 compare routing: exactly two selected text files enter the
 * existing text diff, two images enter the existing image compare
 * (split + compare bar), other readable pairs open side by side.
 * Opening never overwrites the existing reading scene: already-open
 * instances are reused and other tabs keep their positions.
 */

export type CompareClass = 'text' | 'image' | 'other';

const TEXT_EXTS = new Set([
  'txt', 'md', 'markdown', 'log', 'csv', 'tsv', 'json', 'xml', 'yaml', 'yml',
  'toml', 'ini', 'rs', 'ts', 'tsx', 'js', 'jsx', 'py', 'java', 'c', 'h',
  'cpp', 'go', 'sh', 'html', 'css',
]);
const IMAGE_EXTS = new Set([
  'png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'ico', 'tif', 'tiff', 'svg', 'avif',
]);

export function compareClassOf(name: string): CompareClass {
  const ext = name.split('.').pop()?.toLowerCase() ?? '';
  if (TEXT_EXTS.has(ext)) return 'text';
  if (IMAGE_EXTS.has(ext)) return 'image';
  return 'other';
}

export type CompareMode = 'text_diff' | 'image_compare' | 'side_by_side' | null;

export function compareModeFor(names: readonly string[]): CompareMode {
  if (names.length !== 2) return null;
  const [a, b] = names.map(compareClassOf);
  if (a === 'text' && b === 'text') return 'text_diff';
  if (a === 'image' && b === 'image') return 'image_compare';
  return 'side_by_side';
}

export interface CompareTarget {
  uri: string;
  name: string;
}

/** One-shot text-diff request consumed by the left document's viewer. */
let pendingDiff: { leftUri: string; rightUri: string; rightTitle: string } | null = null;
const diffListeners = new Set<() => void>();

export function requestTextDiff(leftUri: string, rightUri: string, rightTitle: string): void {
  pendingDiff = { leftUri, rightUri, rightTitle };
  for (const listener of diffListeners) listener();
}

export function takeTextDiff(
  leftUri: string,
): { rightUri: string; rightTitle: string } | null {
  if (!pendingDiff || pendingDiff.leftUri !== leftUri) return null;
  const { rightUri, rightTitle } = pendingDiff;
  pendingDiff = null;
  return { rightUri, rightTitle };
}

export function subscribeTextDiff(listener: () => void): () => void {
  diffListeners.add(listener);
  return () => diffListeners.delete(listener);
}
