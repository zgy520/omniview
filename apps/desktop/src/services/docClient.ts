import { invoke } from '@tauri-apps/api/core';
import { CORE_COMMANDS, type DocOpenArgs, type DocSaveReadingStateArgs, type ReadingOrder } from '../generated/core';
import type { DocApplyBookmarkIntentArgs, HistoryApplyArgs, HistoryState, OpenHistory, WorkspaceSaveArgs } from '../generated/core';
import type {
  AnchorCoordinate,
  DocBookmarkItem,
  DocOpenResponse,
  RecentFileSummary,
} from '../types/core';
import { encodeEphemeralPayload } from '../utils/clipboardPreview';
import { notifyBlockedSourceFromError } from './externalChangeRegistry';
import { isTauriRuntime } from './transport';
import { invokeCoreCommand } from './coreContractClient';

/** Match the existing JSON transport, including omitted properties, null array entries and toJSON.
 * UI state is a loose object; serialize its envelope before treating it as a wire JSON value. */
function readingStatePayload(viewState: Record<string, unknown> | null): Pick<DocSaveReadingStateArgs, 'viewState'> {
  return JSON.parse(JSON.stringify({ viewState }));
}

export const docClient = {
  async historyGet(): Promise<HistoryState> {
    if (!isTauriRuntime()) return {
      recent_epoch: 1, restore_epoch: 1, workspace_seq: 0,
      record_recent_files: true, restore_session: true,
    };
    return invokeCoreCommand(CORE_COMMANDS.historyGet);
  },

  async historyApply(args: HistoryApplyArgs): Promise<HistoryState> {
    return invokeCoreCommand(CORE_COMMANDS.historyApply, args);
  },

  async workspaceSave(args: WorkspaceSaveArgs): Promise<boolean> {
    if (!isTauriRuntime()) return false;
    return invokeCoreCommand(CORE_COMMANDS.workspaceSave, args);
  },

  async docOpen(uri: string, history?: OpenHistory): Promise<DocOpenResponse> {
    if (!isTauriRuntime()) {
      throw new Error('UNSUPPORTED_URI_SCHEME');
    }
    // The workspace supplies its captured ticket. Standalone clients have no workspace cache.
    const args: DocOpenArgs = { uri, history: history ?? { recentEpoch: (await docClient.historyGet()).recent_epoch } };
    const response = await invokeCoreCommand(CORE_COMMANDS.docOpen, args);
    const state = response.view_state;
    return {
      ...response,
      view_state: state !== null && typeof state === 'object' && !Array.isArray(state) ? state : null,
    };
  },

  async docOpenEphemeral(
    name: string,
    bytes: Uint8Array,
    isImage: boolean,
  ): Promise<DocOpenResponse> {
    if (!isTauriRuntime()) {
      throw new Error('UNSUPPORTED_URI_SCHEME');
    }
    const frame = encodeEphemeralPayload(name, bytes, isImage);
    const response = await invoke<DocOpenResponse>('doc_open_ephemeral', frame);
    const state = response.view_state;
    return {
      ...response,
      view_state:
        state !== null && typeof state === 'object' && !Array.isArray(state) ? state : null,
    };
  },

  async docGetIdentity(docId: number) {
    if (!isTauriRuntime()) return null;
    return invokeCoreCommand(CORE_COMMANDS.docGetIdentity, { docId });
  },

  async docGetResourceStatus(docId: number, requestId: number) {
    if (!isTauriRuntime()) return null;
    return invokeCoreCommand(CORE_COMMANDS.docGetResourceStatus, { docId, requestId });
  },

  async docSetActive(
    docId: number | null,
    visibleDocIds?: number[],
    previewDocIds?: number[],
  ): Promise<void> {
    if (!isTauriRuntime()) return;
    await invokeCoreCommand(CORE_COMMANDS.docSetActive, {
      docId,
      ...(visibleDocIds ? { visibleDocIds } : {}),
      ...(previewDocIds ? { previewDocIds } : {}),
    });
  },

  async docClose(docId: number): Promise<void> {
    if (!isTauriRuntime()) return;
    await invokeCoreCommand(CORE_COMMANDS.docClose, { docId });
  },

  /**
   * Dynamic plugin-extension document action outlet. Built-in viewers must use
   * `invokeDocumentAction` from `contractClient.ts` instead of calling this directly.
   */
  async docInvoke<T = unknown>(
    docId: number,
    action: string,
    payload: unknown = null,
    requestId = 0,
  ): Promise<T> {
    try {
      return await invoke<T>(CORE_COMMANDS.docInvoke, {
        docId,
        action,
        payload,
        requestId,
      });
    } catch (err) {
      notifyBlockedSourceFromError(docId, err);
      throw err;
    }
  },

  /**
   * Dynamic plugin-extension provider action outlet. Built-in providers must use
   * `invokeProviderAction` from `contractClient.ts` instead of calling this directly.
   */
  async providerInvoke<T = unknown>(
    viewerKind: string,
    action: string,
    payload: unknown = null,
    requestId = 0,
  ): Promise<T> {
    return invoke<T>(CORE_COMMANDS.providerInvoke, {
      viewerKind,
      action,
      payload,
      requestId,
    });
  },

  /**
   * Desktop domain outlet (`fs`, `notes`, and registered extensions). Editor
   * commands use editorClient so document text never enters this JSON route.
   */
  async domainInvoke<T = unknown>(
    domain: string,
    action: string,
    payload: unknown = null,
    requestId = 0,
  ): Promise<T> {
    return invoke<T>(CORE_COMMANDS.domainInvoke, {
      domain,
      action,
      payload,
      requestId,
    });
  },

  async docBeginReadingEpoch(): Promise<number> {
    if (!isTauriRuntime()) return 1;
    return invokeCoreCommand(CORE_COMMANDS.docBeginReadingEpoch);
  },

  async docSaveReadingState(
    docId: number,
    anchor: AnchorCoordinate | null,
    zoomScale: number,
    viewState: Record<string, unknown> | null,
    order: ReadingOrder,
  ): Promise<void> {
    if (!isTauriRuntime()) return;
    await invokeCoreCommand(CORE_COMMANDS.docSaveReadingState, {
      docId,
      order,
      anchor,
      zoomScale,
      ...(viewState !== undefined ? readingStatePayload(viewState) : {}),
    });
  },

  async docListRecent(limit = 12): Promise<RecentFileSummary[]> {
    if (!isTauriRuntime()) return [];
    return invokeCoreCommand(CORE_COMMANDS.docListRecent, { limit });
  },

  async docRemoveRecent(uri: string): Promise<void> {
    if (!isTauriRuntime()) return;
    await invokeCoreCommand(CORE_COMMANDS.docRemoveRecent, { uri });
  },

  async docClearRecent(): Promise<void> {
    if (!isTauriRuntime()) return;
    await invokeCoreCommand(CORE_COMMANDS.docClearRecent);
  },

  async docListBookmarks(docId: number): Promise<DocBookmarkItem[]> {
    if (!isTauriRuntime()) return [];
    return invokeCoreCommand(CORE_COMMANDS.docListBookmarks, { docId });
  },

  docApplyBookmarkIntent(args: DocApplyBookmarkIntentArgs) {
    return invokeCoreCommand(CORE_COMMANDS.docApplyBookmarkIntent, args);
  },

  async docUpsertBookmark(
    docId: number,
    bookmarkId: string | null,
    title: string,
    anchor: AnchorCoordinate,
  ): Promise<DocBookmarkItem> {
    if (!isTauriRuntime()) {
      const lineHint = anchor.kind === 'text_byte_range' ? (anchor.line_hint ?? 0) : 0;
      return {
        id: bookmarkId ?? `local-${lineHint}`,
        title,
        anchor,
        preview: null,
        stale: false,
        needs_review: false,
        created_at: Math.floor(Date.now() / 1000),
      };
    }
    return invokeCoreCommand(CORE_COMMANDS.docUpsertBookmark, {
      docId,
      bookmarkId,
      title,
      anchor,
    });
  },

  async docDeleteBookmark(docId: number, bookmarkId: string): Promise<boolean> {
    if (!isTauriRuntime()) return true;
    return invokeCoreCommand(CORE_COMMANDS.docDeleteBookmark, { docId, bookmarkId });
  },

  async docClearBookmarks(docId: number): Promise<number> {
    if (!isTauriRuntime()) return 0;
    return invokeCoreCommand(CORE_COMMANDS.docClearBookmarks, { docId });
  },

  async requestCancel(requestId: number): Promise<void> {
    if (!isTauriRuntime()) return;
    await invokeCoreCommand(CORE_COMMANDS.requestCancel, { requestId });
  },
};
