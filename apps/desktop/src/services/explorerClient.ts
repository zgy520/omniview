import {
  CORE_COMMANDS,
  type ExplorerLocateResult,
  type ExplorerLocations,
  type ExplorerLookupResult,
  type ExplorerSnapshotMeta,
  type ExplorerSnapshotWindow,
  type ExplorerFilterKind,
  type ExplorerSortKey,
  type ExplorerSearchStartResult,
  type ExplorerSearchStepResult,
  type FsCompressZipResult,
  type FsDeleteResult,
  type FsEntryResult,
  type FsExtractZipResult,
  type FsTransferConflictPolicy,
  type FsTransferMode,
  type FsTransferResult,
} from '../generated/core';
import { engineFilterQuery } from '../components/explorer/filterSyntax';
import { getLocalWindowId } from '../utils/windowHandoff';
import { invokeCoreCommand } from './coreContractClient';
import { isTauriRuntime, nextEngineRequestId } from './transport';

// Shared by the panes of this WebView. Only sidebar presentation is cached;
// snapshotRevalidate supplies the current volume generation for every revisit.
let sidebarLocations: ExplorerLocations | undefined;
let pendingLocations: Promise<ExplorerLocations> | undefined;

/**
 * Resource explorer client (EXP-01). Directory snapshots live in the engine;
 * the frontend only ever holds canonical URIs and windowed items, never bare
 * OS paths. Outside Tauri (browser dev/tests) every call resolves to an
 * empty/complete result so the view renders its empty state.
 */
export const explorerClient = {
  async locations(refresh = false): Promise<ExplorerLocations> {
    if (!isTauriRuntime()) return { locations: [], volumes: [], volume_generation: 0 };
    if (pendingLocations) return pendingLocations;
    if (!refresh && sidebarLocations) return sidebarLocations;
    pendingLocations = invokeCoreCommand(CORE_COMMANDS.explorerLocations)
      .then(result => (sidebarLocations = result))
      .finally(() => { pendingLocations = undefined; });
    return pendingLocations;
  },

  async snapshotOpen(args: {
    uri: string;
    viewId: string;
    generation: number;
    requestId?: number;
    locale?: string;
    foldersOnly?: boolean;
    maxExamined?: number;
    sortKey?: ExplorerSortKey;
    sortDesc?: boolean;
    filterQuery?: string;
    filterKind?: ExplorerFilterKind;
    showHidden?: boolean;
  }): Promise<{ meta: ExplorerSnapshotMeta; requestId: number }> {
    const requestId = args.requestId ?? nextEngineRequestId();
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
          view_total: 0,
          sort_state: 'stable',
          sort_key: 'name',
          sort_desc: false,
        },
      };
    }
    const meta = await invokeCoreCommand(CORE_COMMANDS.explorerSnapshotOpen, {
      uri: args.uri,
      viewId: `${getLocalWindowId()}\n${args.viewId}`,
      generation: args.generation,
      requestId,
      locale: args.locale ?? null,
      ...(args.maxExamined !== undefined ? { maxExamined: args.maxExamined } : {}),
      ...(args.foldersOnly !== undefined ? { foldersOnly: args.foldersOnly } : {}),
      ...(args.sortKey !== undefined ? { sortKey: args.sortKey } : {}),
      ...(args.sortDesc !== undefined ? { sortDesc: args.sortDesc } : {}),
      ...(args.filterQuery !== undefined ? { filterQuery: engineFilterQuery(args.filterQuery) } : {}),
      ...(args.filterKind !== undefined ? { filterKind: args.filterKind } : {}),
      ...(args.showHidden !== undefined ? { showHidden: args.showHidden } : {}),
    });
    return { meta, requestId };
  },

  async snapshotWindow(
    snapshotId: number,
    offset: number,
    limit: number,
    options?: { sortKey?: ExplorerSortKey; sortDesc?: boolean; applySort?: boolean; filterQuery?: string; filterKind?: ExplorerFilterKind; showHidden?: boolean },
  ): Promise<ExplorerSnapshotWindow> {
    if (!isTauriRuntime()) {
      return {
        snapshot_id: snapshotId, offset, total_known: 0, view_total: 0,
        status: 'complete', sort_state: 'stable', items: [],
      };
    }
    return invokeCoreCommand(CORE_COMMANDS.explorerSnapshotWindow, {
      snapshotId,
      offset,
      limit,
      ...(options?.sortKey !== undefined ? { sortKey: options.sortKey } : {}),
      ...(options?.sortDesc !== undefined ? { sortDesc: options.sortDesc } : {}),
      ...(options?.applySort !== undefined ? { applySort: options.applySort } : {}),
      ...(options?.filterQuery !== undefined ? { filterQuery: engineFilterQuery(options.filterQuery) } : {}),
      ...(options?.filterKind !== undefined ? { filterKind: options.filterKind } : {}),
      ...(options?.showHidden !== undefined ? { showHidden: options.showHidden } : {}),
    });
  },

  /** Lazily resolve one item's identity URI by position key (EXP-03). */
  async snapshotResolve(snapshotId: number, name: string): Promise<ExplorerLookupResult> {
    if (!isTauriRuntime()) return { found: false, item: null };
    return invokeCoreCommand(CORE_COMMANDS.explorerSnapshotResolve, { snapshotId, name });
  },

  /** A prefix reads the published order with name as the optional cycle anchor. */
  async snapshotLocate(
    snapshotId: number,
    name: string,
    options?: { prefix?: string; sortKey?: ExplorerSortKey; sortDesc?: boolean; filterQuery?: string; filterKind?: ExplorerFilterKind; showHidden?: boolean },
  ): Promise<ExplorerLocateResult> {
    if (!isTauriRuntime()) return { index: null, view_total: 0, sort_state: 'stable' };
    return invokeCoreCommand(CORE_COMMANDS.explorerSnapshotLocate, {
      snapshotId,
      name,
      ...(options?.prefix !== undefined ? { prefix: options.prefix } : {}),
      ...(options?.sortKey !== undefined ? { sortKey: options.sortKey } : {}),
      ...(options?.sortDesc !== undefined ? { sortDesc: options.sortDesc } : {}),
      ...(options?.filterQuery !== undefined ? { filterQuery: engineFilterQuery(options.filterQuery) } : {}),
      ...(options?.filterKind !== undefined ? { filterKind: options.filterKind } : {}),
      ...(options?.showHidden !== undefined ? { showHidden: options.showHidden } : {}),
    });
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

  /** EXP-06a authorization revalidation of a cached snapshot. */
  async snapshotRevalidate(snapshotId: number): Promise<{ valid: boolean; volume_generation: number; changed: boolean }> {
    if (!isTauriRuntime()) return { valid: false, volume_generation: 0, changed: false };
    return invokeCoreCommand(CORE_COMMANDS.explorerSnapshotRevalidate, { snapshotId });
  },

  async lookup(uri: string, name: string): Promise<ExplorerLookupResult> {
    if (!isTauriRuntime()) return { found: false, item: null };
    return invokeCoreCommand(CORE_COMMANDS.explorerLookup, { uri, name });
  },

  async cancel(requestId: number): Promise<void> {
    if (!isTauriRuntime()) return;
    await invokeCoreCommand(CORE_COMMANDS.requestCancel, { requestId });
  },
  async searchStart(rootUri: string, query: string, filterKind: ExplorerFilterKind = 'all', showHidden = true): Promise<ExplorerSearchStartResult> {
    if (!isTauriRuntime()) return { search_id: 0, root_uri: rootUri };
    return invokeCoreCommand(CORE_COMMANDS.explorerSearchStart, {
      rootUri, query: engineFilterQuery(query), filterKind, showHidden,
    });
  },

  async searchStep(searchId: number): Promise<ExplorerSearchStepResult> {
    if (!isTauriRuntime() || searchId === 0) {
      return {
        search_id: searchId, hits: [], dirs_scanned: 0, examined: 0,
        matched: 0, skipped: 0, done: true, complete: true, cancelled: false,
      };
    }
    return invokeCoreCommand(CORE_COMMANDS.explorerSearchStep, { searchId });
  },

  async searchCancel(searchId: number): Promise<void> {
    if (!isTauriRuntime() || searchId === 0) return;
    await invokeCoreCommand(CORE_COMMANDS.explorerSearchCancel, { searchId });
  },

  async createFile(parentUri: string, name: string, initialText?: string): Promise<FsEntryResult> {
    return invokeCoreCommand(CORE_COMMANDS.fsCreateFile, {
      parentUri,
      name,
      initialText: initialText ?? null,
    });
  },

  async createDir(parentUri: string, name: string): Promise<FsEntryResult> {
    return invokeCoreCommand(CORE_COMMANDS.fsCreateDir, { parentUri, name });
  },

  async rename(uri: string, newName: string): Promise<FsEntryResult> {
    return invokeCoreCommand(CORE_COMMANDS.fsRename, { uri, newName });
  },

  async deleteEntries(uris: string[], permanent: boolean, requestId?: number): Promise<FsDeleteResult> {
    return invokeCoreCommand(CORE_COMMANDS.fsDelete, {
      uris,
      permanent,
      requestId: requestId ?? nextEngineRequestId(),
    });
  },

  async transferEntries(args: {
    uris: string[];
    destDirUri: string;
    mode: FsTransferMode;
    policy: FsTransferConflictPolicy;
    requestId?: number;
  }): Promise<FsTransferResult> {
    return invokeCoreCommand(CORE_COMMANDS.fsTransfer, {
      uris: args.uris,
      destDirUri: args.destDirUri,
      mode: args.mode,
      policy: args.policy,
      requestId: args.requestId ?? nextEngineRequestId(),
    });
  },

  async compressZip(args: {
    uris: string[];
    destZipUri: string;
    requestId?: number;
  }): Promise<FsCompressZipResult> {
    return invokeCoreCommand(CORE_COMMANDS.fsCompressZip, {
      uris: args.uris,
      destZipUri: args.destZipUri,
      requestId: args.requestId ?? nextEngineRequestId(),
    });
  },

  async extractZip(args: {
    zipUri: string;
    destDirUri: string;
    requestId?: number;
  }): Promise<FsExtractZipResult> {
    return invokeCoreCommand(CORE_COMMANDS.fsExtractZip, {
      zipUri: args.zipUri,
      destDirUri: args.destDirUri,
      requestId: args.requestId ?? nextEngineRequestId(),
    });
  },
};
