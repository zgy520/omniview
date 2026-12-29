import { invoke, type InvokeArgs } from '@tauri-apps/api/core';
import type { CoreCommandMap, EditorFrameCommand } from '../generated/core';

/** Low-level typed transport; no dependency on docClient or viewer action clients. */
export function invokeCoreCommand<K extends Exclude<keyof CoreCommandMap, EditorFrameCommand>>(
  command: K,
  ...rest: CoreCommandMap[K]['request'] extends undefined
    ? [args?: undefined]
    : [args: CoreCommandMap[K]['request']]
): Promise<CoreCommandMap[K]['response']> {
  return rest.length === 0
    ? invoke<CoreCommandMap[K]['response']>(command)
    : invoke<CoreCommandMap[K]['response']>(command, rest[0] as InvokeArgs | undefined);
}
