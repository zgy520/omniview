/**
 * Per-directory-tab navigation history (EXP-04, design §3.1). Ownership
 * is whole: this module alone decides when the forward branch is cut.
 *
 * Rules:
 * - A new navigation truncates the forward branch ONLY after it
 *   succeeds (`commitPending`); starting it (`beginNavigation`) and
 *   failing/cancelling it (`failPending`) never touch history.
 * - Back/forward move the index only after the target loads; a failed
 *   back/forward leaves the index (and both branches) intact.
 * - Superseding a pending navigation (slow disk, user navigates again)
 *   replaces the pending target; the superseded one never commits.
 * Entries are canonical directory URIs only — never bare OS paths.
 */

export type PendingKind = 'new' | 'back' | 'forward';

export interface PendingNavigation {
  uri: string;
  kind: PendingKind;
  /** Index the pending navigation will land on once committed. */
  targetIndex: number;
}

export interface NavHistory {
  entries: string[];
  index: number;
  pending: PendingNavigation | null;
}

export const NAV_HISTORY_MAX = 100;

export function createNavHistory(initialUri: string): NavHistory {
  return { entries: [initialUri], index: 0, pending: null };
}

export function currentUri(history: NavHistory): string {
  return history.entries[history.index];
}

export function canGoBack(history: NavHistory): boolean {
  return history.index > 0;
}

export function canGoForward(history: NavHistory): boolean {
  return history.index < history.entries.length - 1;
}

/**
 * Starts a navigation to `uri`. Returns the history with the pending
 * target recorded, or null when it is a no-op (already there with no
 * pending navigation). History entries/index are untouched until commit.
 */
export function beginNavigation(history: NavHistory, uri: string): NavHistory | null {
  if (uri === currentUri(history) && history.pending === null) return null;
  if (history.pending?.uri === uri && history.pending.kind === 'new') return history;
  return {
    ...history,
    pending: { uri, kind: 'new', targetIndex: history.index + 1 },
  };
}

export function beginBack(history: NavHistory): NavHistory | null {
  if (!canGoBack(history)) return null;
  const targetIndex = history.index - 1;
  return {
    ...history,
    pending: { uri: history.entries[targetIndex], kind: 'back', targetIndex },
  };
}

export function beginForward(history: NavHistory): NavHistory | null {
  if (!canGoForward(history)) return null;
  const targetIndex = history.index + 1;
  return {
    ...history,
    pending: { uri: history.entries[targetIndex], kind: 'forward', targetIndex },
  };
}

/**
 * The pending navigation loaded successfully. Only now does a 'new'
 * navigation truncate the forward branch; back/forward just move.
 * A commit for a URI that is not the pending target is ignored
 * (stale load finishing after a newer navigation superseded it).
 */
export function commitPending(history: NavHistory, uri: string): NavHistory {
  const pending = history.pending;
  if (!pending || pending.uri !== uri) {
    // Initial load or external activation of the current entry.
    return history.pending === null ? history : { ...history, pending: null };
  }
  if (pending.kind === 'new') {
    const entries = [...history.entries.slice(0, history.index + 1), uri];
    const trimmed =
      entries.length > NAV_HISTORY_MAX
        ? entries.slice(entries.length - NAV_HISTORY_MAX)
        : entries;
    return { entries: trimmed, index: trimmed.length - 1, pending: null };
  }
  return { ...history, index: pending.targetIndex, pending: null };
}

/**
 * The pending navigation failed or was cancelled: history — including
 * the forward branch — is preserved exactly; only pending clears.
 */
export function failPending(history: NavHistory, uri: string): NavHistory {
  if (!history.pending || history.pending.uri !== uri) return history;
  return { ...history, pending: null };
}

/** Cancels any pending navigation without touching entries/index. */
export function cancelPending(history: NavHistory): NavHistory {
  return history.pending === null ? history : { ...history, pending: null };
}
