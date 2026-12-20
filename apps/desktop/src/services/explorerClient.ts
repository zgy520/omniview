import {
  CORE_COMMANDS,
  type ExplorerLocations,
  type ExplorerLookupResult,
  type ExplorerSnapshotMeta,
  type ExplorerSnapshotWindow,
} from '../generated/core';
import { invokeCoreCommand } from './coreContractClient';
import { isTauriRuntime, nextEngineRequestId } from './transport';

/**
 * Resource explorer client (EXP-01). Directory snapshots live in the engine;
 * the frontend only ever holds canonical URIs and windowed items, never bare
 * OS paths. Outside Tauri (browser dev/tests) every call resolves to an
 * empty/complete result so the view renders its empty state.
 */
export const explorerClient = {
  async locations(): Promise<ExplorerLocations> {
    if (!isTauriRuntime()) return { locations: [], volumes: [] };
    return invokeCoreCommand(CORE_COMMANDS.explorerLocations);
  },

  async snapshotOpen(args: {
    uri: string;
    viewId: string;
    generation: number;
    locale?: string;
  }): Promise<{ meta: ExplorerSnapshotMeta; requestId: number }> {
    const requestId = nextEngineRequestId();
    if (!isTauriRuntime()) {
      return {
        requestId,
        meta: {
          snapshot_id: 0,
          uri: args.uri,
          status: 'complete',
          total_known: 0,
          examined: 0,
          skipped: 0,
          can_continue: false,
          bytes_estimate: 0,
        },
      };
    }
    const meta = await invokeCoreCommand(CORE_COMMANDS.explorerSnapshotOpen, {
      uri: args.uri,
      viewId: args.viewId,
      generation: args.generation,
      requestId,
      locale: args.locale ?? null,
    });
    return { meta, requestId };
  },

  async snapshotWindow(snapshotId: number, offset: number, limit: number): Promise<ExplorerSnapshotWindow> {
    if (!isTauriRuntime()) {
      return { snapshot_id: snapshotId, offset, total_known: 0, status: 'complete', items: [] };
    }
    return invokeCoreCommand(CORE_COMMANDS.explorerSnapshotWindow, { snapshotId, offset, limit });
  },

  async snapshotClose(snapshotId: number): Promise<void> {
    if (!isTauriRuntime() || snapshotId === 0) return;
    await invokeCoreCommand(CORE_COMMANDS.explorerSnapshotClose, { snapshotId });
  },

  async snapshotContinue(snapshotId: number): Promise<ExplorerSnapshotMeta | null> {
    if (!isTauriRuntime()) return null;
    return invokeCoreCommand(CORE_COMMANDS.explorerSnapshotContinue, {
      snapshotId,
      requestId: nextEngineRequestId(),
    });
  },

  async lookup(uri: string, name: string): Promise<ExplorerLookupResult> {
    if (!isTauriRuntime()) return { found: false, item: null };
    return invokeCoreCommand(CORE_COMMANDS.explorerLookup, { uri, name });
  },

  async cancel(requestId: number): Promise<void> {
    if (!isTauriRuntime()) return;
    await invokeCoreCommand(CORE_COMMANDS.requestCancel, { requestId });
  },
};
