/**
 * Directory selection model (EXP-03, finalized shape per design §4.4):
 * a set of position keys (logical parent + raw child name, here the name
 * within one directory snapshot) plus an anchor key and a hard budget.
 * The generic set+anchor+budget shape is what later file operations and
 * clipboard intent build on; no placeholder fields are added now.
 * Budget overflow is explicit — selection is never silently truncated,
 * because a truncated set must not drive a later batch operation.
 */

/** Mirrors EXPLORER_SELECTION_MAX_ITEMS in the engine. */
export const SELECTION_MAX_ITEMS = 10_000;
/** Mirrors EXPLORER_SELECTION_MAX_KEY_BYTES in the engine. */
export const SELECTION_MAX_KEY_BYTES = 2 * 1024 * 1024;

export interface SelectionModel {
  keys: ReadonlySet<string>;
  anchorKey: string | null;
  keyBytes: number;
  /** Independent of the row LRU. Keep only known sizes, never complete rows or URIs. */
  sizes?: ReadonlyMap<string, { size_bytes: number }>;
}

export type SelectionSizes = Map<string, { size_bytes: number }>;

/** Add fresh observations without retaining any of the source window objects. */
export function withObservedSizes(
  selection: SelectionModel,
  items: readonly { name: string; size_bytes: number | null }[],
): SelectionModel {
  if (!selection.keys.size) return selection;
  let sizes: SelectionSizes | undefined;
  for (const item of items) {
    if (!selection.keys.has(item.name)) continue;
    if ((selection.sizes?.get(item.name)?.size_bytes ?? null) === item.size_bytes) continue;
    sizes ??= new Map(selection.sizes);
    if (item.size_bytes === null) sizes.delete(item.name);
    else sizes.set(item.name, { size_bytes: item.size_bytes });
  }
  return sizes ? { ...selection, sizes } : selection;
}

export const emptySelection: SelectionModel = {
  keys: new Set(),
  anchorKey: null,
  keyBytes: 0,
};

export type SelectionResult =
  | { ok: true; selection: SelectionModel }
  | { ok: false; reason: 'budget'; selection: SelectionModel };

const encoder = new TextEncoder();

function keyBytesOf(keys: Iterable<string>): number {
  let total = 0;
  for (const key of keys) total += encoder.encode(key).length;
  return total;
}

function withinBudget(keys: ReadonlySet<string>): { ok: boolean; keyBytes: number } {
  if (keys.size > SELECTION_MAX_ITEMS) return { ok: false, keyBytes: 0 };
  const keyBytes = keyBytesOf(keys);
  return { ok: keyBytes <= SELECTION_MAX_KEY_BYTES, keyBytes };
}

function commit(
  previous: SelectionModel,
  keys: Set<string>,
  anchorKey: string | null,
): SelectionResult {
  const { ok, keyBytes } = withinBudget(keys);
  if (!ok) return { ok: false, reason: 'budget', selection: previous };
  const selection: SelectionModel = { keys, anchorKey, keyBytes };
  if (previous.sizes?.size) {
    const sizes: SelectionSizes = new Map();
    for (const key of keys) {
      const known = previous.sizes.get(key);
      if (known) sizes.set(key, known);
    }
    selection.sizes = sizes;
  }
  return { ok: true, selection };
}

/** Plain click / arrow move: selection becomes exactly this key. */
export function selectSingle(previous: SelectionModel, key: string): SelectionResult {
  return commit(previous, new Set([key]), key);
}

/** Ctrl/Cmd+click: toggle one key; the anchor follows the toggled key. */
export function toggleKey(previous: SelectionModel, key: string): SelectionResult {
  const keys = new Set(previous.keys);
  if (keys.has(key)) keys.delete(key);
  else keys.add(key);
  return commit(previous, keys, key);
}

/**
 * Shift+click / Shift+arrow: selection becomes the inclusive range of
 * position keys between anchor and focus (keys supplied in view order by
 * the caller, fetched from the engine in bounded windows). The anchor
 * does not move. Without an anchor this degrades to a single select.
 */
export function selectRange(
  previous: SelectionModel,
  rangeKeys: readonly string[],
  focusKey: string,
): SelectionResult {
  if (previous.anchorKey === null || rangeKeys.length === 0) {
    return selectSingle(previous, focusKey);
  }
  return commit(previous, new Set(rangeKeys), previous.anchorKey);
}

/** Ctrl+A over the current view; keys fetched bounded by the caller. */
export function selectAll(
  previous: SelectionModel,
  viewKeys: readonly string[],
  focusKey: string | null,
): SelectionResult {
  return commit(previous, new Set(viewKeys), focusKey ?? previous.anchorKey);
}

export function clearSelection(): SelectionModel {
  return emptySelection;
}

/**
 * Reorder/filter reconciliation: keys that no longer exist in the view
 * are dropped, the rest keep their identity — a re-sort can never turn
 * the selection into different files. `exists` is only consulted for
 * keys the caller could check; unknown keys are kept (the engine locate
 * result decides), so pass a predicate only with complete knowledge.
 */
export function reconcileSelection(
  previous: SelectionModel,
  exists: (key: string) => boolean,
): SelectionModel {
  const keys = new Set([...previous.keys].filter(exists));
  if (keys.size === previous.keys.size) return previous;
  const anchor = previous.anchorKey !== null && keys.has(previous.anchorKey) ? previous.anchorKey : null;
  return commit(previous, keys, anchor).selection;
}
