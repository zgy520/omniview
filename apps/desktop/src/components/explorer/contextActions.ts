/**
 * Context-action skeleton (EXP-14, design §4.4; P2-02 write actions):
 * extensible action list hosting read-only and file-management actions on
 * the same menu layer. The reserved `edit` slot activates in P2-04.
 */

import { isLightweightEditableExt } from './fileOps';

export type ExplorerContextActionId =
  | 'open'
  | 'edit'
  | 'open_default'
  | 'cut'
  | 'copy'
  | 'paste_into'
  | 'rename'
  | 'batch_rename'
  | 'compress_zip'
  | 'extract_here'
  | 'extract_to_folder'
  | 'delete_trash'
  | 'delete_permanent'
  | 'reveal'
  | 'copy_name'
  | 'copy_path'
  | 'properties'
  | 'add_to_canvas'
  | 'collect';

/** Actions of the folder itself, offered on the empty area of the list (EXP-36 / P2-02 / P2-03). */
export type ExplorerFolderActionId =
  | 'new_folder'
  | 'new_file'
  | 'paste'
  | 'refresh'
  | 'paste_path'
  | 'reveal'
  | 'copy_path';

export const EXPLORER_FOLDER_ACTIONS: { id: ExplorerFolderActionId; labelKey: string; writeOnly?: boolean }[] = [
  { id: 'new_folder', labelKey: 'explorer.new_folder', writeOnly: true },
  { id: 'new_file', labelKey: 'explorer.new_file', writeOnly: true },
  { id: 'paste', labelKey: 'explorer.paste', writeOnly: true },
  { id: 'refresh', labelKey: 'explorer.refresh' },
  { id: 'paste_path', labelKey: 'explorer.paste_path' },
  { id: 'reveal', labelKey: 'explorer.reveal_in_system' },
  { id: 'copy_path', labelKey: 'explorer.copy_system_path' },
];

export interface ExplorerContextAction {
  id: ExplorerContextActionId;
  labelKey: string;
  enabled: boolean;
}

export function buildExplorerContextActions(input: {
  selectedCount: number;
  isFile?: boolean;
  isDir?: boolean;
  name?: string;
  writable?: boolean;
  editEnabled?: boolean;
  hasClipboard?: boolean;
}): ExplorerContextAction[] {
  const single = input.selectedCount === 1;
  const any = input.selectedCount > 0;
  const writable = input.writable !== false;
  const canEdit = Boolean(input.editEnabled && input.isFile && isLightweightEditableExt(input.name ?? ''));
  const isZip = Boolean(single && input.isFile && (input.name ?? '').toLowerCase().endsWith('.zip'));
  const multi = input.selectedCount >= 2;
  return [
    { id: 'open', labelKey: 'explorer.action_open', enabled: single },
    ...(canEdit
      ? [{ id: 'edit' as const, labelKey: 'explorer.action_edit', enabled: single }]
      : []),
    ...(input.isFile
      ? [{ id: 'open_default' as const, labelKey: 'app_shell.open_with_default_app', enabled: single }]
      : []),
    { id: 'reveal', labelKey: input.isFile ? 'menu.reveal_folder_short' : 'explorer.reveal_in_system', enabled: single },
    { id: 'copy_name', labelKey: input.isFile && single ? 'menu.copy_name' : 'explorer.copy_name', enabled: any },
    // Copy system path goes through the host boundary (single target);
    // the bare path never enters frontend state.
    { id: 'copy_path', labelKey: input.isFile ? 'menu.copy_path_short' : 'explorer.copy_system_path', enabled: single },
    ...(writable
      ? [
          { id: 'cut' as const, labelKey: 'explorer.cut', enabled: any },
          { id: 'copy' as const, labelKey: 'explorer.copy', enabled: any },
          ...(input.isDir
            ? [{ id: 'paste_into' as const, labelKey: 'explorer.paste_into', enabled: single && Boolean(input.hasClipboard) }]
            : []),
          { id: 'rename' as const, labelKey: 'explorer.rename', enabled: single },
          ...(multi
            ? [{ id: 'batch_rename' as const, labelKey: 'explorer.ctx_batch_rename', enabled: true }]
            : []),
          { id: 'compress_zip' as const, labelKey: 'explorer.ctx_compress_zip', enabled: any },
          ...(isZip
            ? [
                { id: 'extract_here' as const, labelKey: 'explorer.ctx_extract_here', enabled: true },
                { id: 'extract_to_folder' as const, labelKey: 'explorer.ctx_extract_to_folder', enabled: true },
              ]
            : []),
          { id: 'delete_trash' as const, labelKey: 'explorer.delete_trash', enabled: any },
          { id: 'delete_permanent' as const, labelKey: 'explorer.delete_permanent', enabled: any },
        ]
      : []),
    { id: 'properties', labelKey: 'explorer.properties', enabled: single },
    // The canvas takes files. A selection with folders in it adds its files and reports the rest.
    ...(input.isFile || (input.isDir && multi)
      ? [{ id: 'add_to_canvas' as const, labelKey: 'explorer.add_to_canvas', enabled: any }]
      : []),
    { id: 'collect', labelKey: 'explorer.collect_add', enabled: any },
  ];
}

export interface SelectionSummary {
  count: number;
  /** Sum of sizes that are known; unknown sizes are never counted as 0. */
  knownBytes: number;
  /** Selected items whose size is unknown or not loaded. */
  missingCount: number;
}

export function summarizeSelection(
  selectedKeys: ReadonlySet<string>,
  knownItems: ReadonlyMap<string, { size_bytes: number | null }>,
): SelectionSummary {
  let knownBytes = 0;
  let missingCount = 0;
  for (const key of selectedKeys) {
    const item = knownItems.get(key);
    if (!item || item.size_bytes === null) missingCount += 1;
    else knownBytes += item.size_bytes;
  }
  return { count: selectedKeys.size, knownBytes, missingCount };
}
