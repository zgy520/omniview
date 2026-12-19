import type { EpubActionMap } from '../generated/epub';
import type { ImageActionMap, ImageProviderActionMap } from '../generated/image';
import type { OfficeActionMap } from '../generated/office';
import type { PdfActionMap } from '../generated/pdf';
import type { TextActionMap } from '../generated/text';
import { invoke, type InvokeArgs } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import type { DesktopPdfCommandMap } from '../generated/desktop/pdf';
import type {
  DesktopSnapshotBinaryCommandMap,
  DesktopSnapshotCommandMap,
  SnapshotEventPayloadMap,
} from '../generated/desktop/snapshot';
import type { DesktopEventPayloadMap, DesktopSystemCommandMap } from '../generated/desktop/system';
import type { DesktopTextCommandMap } from '../generated/desktop/text';
import type { TextInsightsActionMap } from '../generated/insights';
import { docClient } from './docClient';
import { getLocalWindowId } from '../utils/windowHandoff';
import { DESKTOP_EVENTS } from '../generated/desktop/system';

type DesktopCommandMap = DesktopTextCommandMap &
  DesktopPdfCommandMap &
  DesktopSystemCommandMap &
  DesktopSnapshotCommandMap;
type DesktopEventMap = DesktopEventPayloadMap & SnapshotEventPayloadMap;
type DocumentActionMap = TextActionMap &
  TextInsightsActionMap &
  PdfActionMap &
  ImageActionMap &
  OfficeActionMap &
  EpubActionMap;
type ProviderActionMap = {
  image: ImageProviderActionMap;
};

/** Native shell commands have their own Rust-owned contract and keep flat IPC arguments. */
export function invokeDesktopCommand<K extends keyof DesktopCommandMap>(
  command: K,
  ...rest: DesktopCommandMap[K]['request'] extends undefined
    ? [args?: undefined]
    : [args: DesktopCommandMap[K]['request']]
): Promise<DesktopCommandMap[K]['response']> {
  return rest.length === 0
    ? invoke<DesktopCommandMap[K]['response']>(command)
    : invoke<DesktopCommandMap[K]['response']>(command, rest[0] as InvokeArgs | undefined);
}

/** Raw binary transport for snapshot frames, bitmaps and PNG bytes (no JSON Base64). */
export function invokeDesktopBinaryCommand<K extends keyof DesktopSnapshotBinaryCommandMap>(
  command: K,
  ...rest: DesktopSnapshotBinaryCommandMap[K]['request'] extends undefined
    ? [args?: undefined]
    : [args: DesktopSnapshotBinaryCommandMap[K]['request']]
): Promise<DesktopSnapshotBinaryCommandMap[K]['response']> {
  return rest.length === 0
    ? invoke<DesktopSnapshotBinaryCommandMap[K]['response']>(command)
    : invoke<DesktopSnapshotBinaryCommandMap[K]['response']>(
        command,
        rest[0] as InvokeArgs | number[] | ArrayBuffer | Uint8Array | undefined,
      );
}

/** Typed subscription to desktop shell events emitted by Rust. */
export function listenDesktopEvent<K extends keyof DesktopEventMap>(
  event: K,
  handler: (payload: DesktopEventMap[K]) => void,
): Promise<UnlistenFn> {
  // Tauri's default Any listener also receives events addressed to other labels.
  const scoped = Object.values<string>(DESKTOP_EVENTS).includes(event);
  return listen<DesktopEventMap[K]>(event, (e) => {
    handler(e.payload);
  }, scoped ? { target: getLocalWindowId() } : undefined);
}

/** Actions migrated to the Rust-owned contract. The action selects both payload and result. */
export function invokeDocumentAction<K extends keyof DocumentActionMap>(
  docId: number,
  action: K,
  payload: DocumentActionMap[K]['request'],
  requestId = 0,
): Promise<DocumentActionMap[K]['response']> {
  return docClient.docInvoke<DocumentActionMap[K]['response']>(docId, action, payload, requestId);
}

/** Built-in provider actions migrated to the Rust-owned contract. */
export function invokeProviderAction<
  V extends keyof ProviderActionMap,
  K extends keyof ProviderActionMap[V] & string,
>(
  viewerKind: V,
  action: K,
  payload: ProviderActionMap[V][K] extends { request: infer Req } ? Req : never,
  requestId = 0,
): Promise<ProviderActionMap[V][K] extends { response: infer Res } ? Res : never> {
  type Res = ProviderActionMap[V][K] extends { response: infer R } ? R : never;
  return docClient.providerInvoke<Res>(viewerKind, action, payload, requestId);
}
