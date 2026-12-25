/**
 * Previous-location round trip (EXP-05a, design §3.1): one command swaps
 * between the two most recent valid locations in this window, addressed
 * by stable view identity (document view binding / directory viewId),
 * never by row or tab index. Preview reselection, background opens and
 * failed/cancelled opens never call `noteActivation`, so they cannot
 * disturb the order. A closed or invalid target is skipped and dropped,
 * never revived.
 */

export interface LocationRef {
  kind: 'document' | 'directory' | 'editor_draft' | 'canvas_page';
  /** Stable view identity: document binding viewId, directory viewId, draft viewId, or canvas page viewId. */
  viewId: string;
}

export interface PreviousLocationState {
  current: LocationRef | null;
  previous: LocationRef | null;
}

export const emptyPreviousLocation: PreviousLocationState = {
  current: null,
  previous: null,
};

export function sameLocation(a: LocationRef | null, b: LocationRef | null): boolean {
  return a !== null && b !== null && a.kind === b.kind && a.viewId === b.viewId;
}

/** Records a foreground activation; re-activating the current is a no-op. */
export function noteActivation(
  state: PreviousLocationState,
  ref: LocationRef,
): PreviousLocationState {
  if (sameLocation(state.current, ref)) return state;
  return { current: ref, previous: state.current };
}

/**
 * Drops references that no longer resolve (closed tab, removed view).
 * If the current location vanished, the previous becomes current so the
 * next round trip still has a sane anchor; the caller records the actual
 * fallback activation separately when one happens.
 */
export function pruneLocations(
  state: PreviousLocationState,
  isValid: (ref: LocationRef) => boolean,
): PreviousLocationState {
  const previous =
    state.previous !== null && isValid(state.previous) ? state.previous : null;
  if (state.current !== null && !isValid(state.current)) {
    return { current: previous, previous: null };
  }
  if (previous === state.previous) return state;
  return { current: state.current, previous };
}

/**
 * The target of `explorer.previous_location`, or null when there is no
 * valid other location. Invalid targets are the caller's to prune.
 */
export function previousTarget(
  state: PreviousLocationState,
  isValid: (ref: LocationRef) => boolean,
): LocationRef | null {
  const target = state.previous;
  if (target === null || sameLocation(target, state.current)) return null;
  return isValid(target) ? target : null;
}
