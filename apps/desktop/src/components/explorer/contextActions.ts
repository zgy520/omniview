/**
 * Context-action skeleton (EXP-14, design §4.4): an extensible action
 * list where read-only actions ship now and later file operations
 * (create/rename/move/delete) mount on the same skeleton without
 * redoing the menu layer. This phase implements no file writing, no
 * tags and no placeholder identity.
 */

export type ExplorerContextActionId =
  | 'open'
  | 'open_default'
  | 'reveal'
  | 'copy_name'
  | 'copy_path'
  | 'properties'
  | 'collect';

/** Actions of the folder itself, offered on the empty area of the list (EXP-36). */
export type ExplorerFolderActionId = 'refresh' | 'paste_path' | 'reveal' | 'copy_path';

export const EXPLORER_FOLDER_ACTIONS: { id: ExplorerFolderActionId; labelKey: string }[] = [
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
}): ExplorerContextAction[] {
  const single = input.selectedCount === 1;
  const any = input.selectedCount > 0;
  return [
    { id: 'open', labelKey: 'explorer.action_open', enabled: single },
    ...(input.isFile
      ? [{ id: 'open_default' as const, labelKey: 'app_shell.open_with_default_app', enabled: single }]
      : []),
    { id: 'reveal', labelKey: input.isFile ? 'menu.reveal_folder_short' : 'explorer.reveal_in_system', enabled: single },
    { id: 'copy_name', labelKey: input.isFile && single ? 'menu.copy_name' : 'explorer.copy_name', enabled: any },
    // Copy system path goes through the host boundary (single target);
    // the bare path never enters frontend state.
    { id: 'copy_path', labelKey: input.isFile ? 'menu.copy_path_short' : 'explorer.copy_system_path', enabled: single },
    { id: 'properties', labelKey: 'explorer.properties', enabled: single },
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
