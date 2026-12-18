import type { HistoryChange, HistoryState, JsonValue } from '../generated/core';
import { engineClient } from './engineClient';

/** One coordinator per workbench. Only policy changes are serialized, not document I/O. */
export function createWorkspaceHistory() {
  let tail: Promise<HistoryState> | undefined;
  let seq = 0;

  function capture(): Promise<HistoryState> {
    if (!tail) {
      const read = engineClient.historyGet().then(state => {
        seq = Math.max(seq, state.workspace_seq);
        return state;
      });
      tail = read;
      void read.catch(() => { if (tail === read) tail = undefined; });
    }
    return tail;
  }

  function apply(change: HistoryChange) {
    const before = capture();
    const result = before.then(async previous => {
      try {
        const state = await engineClient.historyApply({
          expectedRecentEpoch: previous.recent_epoch,
          expectedRestoreEpoch: previous.restore_epoch,
          change,
        });
        return { state, recovered: false, committed: true };
      } catch {
        // An IPC failure can be a lost acknowledgement. Never replay a destructive operation.
        const state = await engineClient.historyGet();
        seq = Math.max(seq, state.workspace_seq);
        const committed = state.recent_epoch === previous.recent_epoch + Number(change.kind !== 'set_restore') &&
          state.restore_epoch === previous.restore_epoch + Number(change.kind !== 'set_recording') &&
          (change.kind !== 'set_recording' || state.record_recent_files === change.enabled) &&
          (change.kind !== 'set_restore' || state.restore_session === change.enabled);
        return { state, recovered: true, committed };
      }
    });
    const after = result.then(({ state }) => state);
    tail = after;
    void after.catch(() => { if (tail === after) tail = undefined; });
    return result;
  }

  async function save(snapshot: JsonValue) {
    // Captures the policy barrier before waiting. Promise subscribers run in issue order.
    const state = await capture();
    if (!state.restore_session) return false;
    return engineClient.workspaceSave({ restoreEpoch: state.restore_epoch, seq: ++seq, snapshot });
  }

  return { capture, apply, save, isCurrent: (policy: Promise<HistoryState>) => policy === tail };
}
