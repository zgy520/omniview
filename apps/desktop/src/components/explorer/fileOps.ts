/**
 * Pure file-operation helpers for Explorer (P2-02 / ADR-023).
 * Rust remains authoritative for all validation and filesystem mutations;
 * these helpers provide immediate UI feedback and template defaults.
 */

export interface FileTemplate {
  id: 'blank' | 'markdown' | 'json' | 'yaml';
  labelKey: string;
  defaultName: string;
  initialText: string;
}

export const FILE_TEMPLATES: readonly FileTemplate[] = [
  { id: 'blank', labelKey: 'explorer.template_blank', defaultName: 'untitled.txt', initialText: '' },
  { id: 'markdown', labelKey: 'explorer.template_markdown', defaultName: 'note.md', initialText: '# \n' },
  { id: 'json', labelKey: 'explorer.template_json', defaultName: 'config.json', initialText: '{\n  \n}\n' },
  { id: 'yaml', labelKey: 'explorer.template_yaml', defaultName: 'config.yaml', initialText: '# \n' },
];

const LIGHTWEIGHT_EDITABLE_EXTS = new Set([
  'txt', 'log', 'md', 'markdown',
  'json', 'jsonl', 'ndjson', 'yaml', 'yml', 'toml', 'ini', 'cfg', 'conf', 'xml', 'env',
  'csv', 'tsv',
  'rs', 'ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'py', 'go',
  'c', 'h', 'cpp', 'hpp', 'cc', 'java', 'kt', 'cs', 'rb', 'php',
  'sh', 'bash', 'ps1', 'sql',
  'html', 'htm', 'css', 'scss', 'less', 'vue', 'svelte',
]);

const LIGHTWEIGHT_EDITABLE_BASENAMES = new Set([
  'dockerfile', 'makefile', 'gitignore', 'gitattributes', 'editorconfig', 'env',
]);

/**
 * Whether a file name or extension is eligible for Phase 2 lightweight editing.
 * Explicitly excludes Office documents, PDF, EPUB, images, and binary executables.
 */
export function isLightweightEditableExt(extOrName: string): boolean {
  const trimmed = extOrName.trim().toLowerCase();
  if (!trimmed) return false;
  if (LIGHTWEIGHT_EDITABLE_EXTS.has(trimmed)) return true;
  if (trimmed.startsWith('.') && LIGHTWEIGHT_EDITABLE_BASENAMES.has(trimmed.slice(1))) return true;
  if (LIGHTWEIGHT_EDITABLE_BASENAMES.has(trimmed)) return true;
  const dot = trimmed.lastIndexOf('.');
  if (dot >= 0 && dot < trimmed.length - 1) {
    return LIGHTWEIGHT_EDITABLE_EXTS.has(trimmed.slice(dot + 1));
  }
  return false;
}

/**
 * Selection range `[start, end]` covering the file stem while keeping the
 * extension intact. Leading-dot dotfiles (e.g. `.gitignore`) and directories
 * select the full name.
 */
export function stemSelectionRange(name: string, isDir: boolean): [number, number] {
  if (isDir) return [0, name.length];
  const dot = name.lastIndexOf('.');
  if (dot <= 0) return [0, name.length];
  return [0, dot];
}

function fileExtensionOf(name: string): string {
  const dot = name.lastIndexOf('.');
  if (dot <= 0 || dot === name.length - 1) return '';
  return name.slice(dot + 1).toLowerCase();
}

export function didExtensionChange(oldName: string, newName: string, isDir: boolean): boolean {
  if (isDir) return false;
  return fileExtensionOf(oldName) !== fileExtensionOf(newName.trim());
}

const RESERVED_WINDOWS_NAMES = new Set([
  'CON', 'PRN', 'AUX', 'NUL',
  'COM1', 'COM2', 'COM3', 'COM4', 'COM5', 'COM6', 'COM7', 'COM8', 'COM9',
  'LPT1', 'LPT2', 'LPT3', 'LPT4', 'LPT5', 'LPT6', 'LPT7', 'LPT8', 'LPT9',
]);

/** Fast client-side pre-check matching `omniview_core::validate_entry_name`. */
export function validateClientEntryName(name: string): 'empty' | 'invalid' | null {
  if (name.length === 0) return 'empty';
  if (name === '.' || name === '..' || name.endsWith(' ') || name.endsWith('.')) return 'invalid';
  for (let i = 0; i < name.length; i += 1) {
    const code = name.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return 'invalid';
    const ch = name[i];
    if ('/\\:*?"<>|'.includes(ch)) return 'invalid';
  }
  const stem = (name.split('.')[0] ?? '').toUpperCase();
  if (RESERVED_WINDOWS_NAMES.has(stem)) return 'invalid';
  return null;
}

/** Maps structured `AppError` payloads from `fs_*` commands to localized keys. */
export function formatFileOpErrorKey(err: unknown): { key: string; params?: Record<string, string> } {
  if (typeof err === 'object' && err !== null) {
    const rec = err as { code?: unknown; params?: Record<string, unknown> };
    const reason = typeof rec.params?.reason === 'string' ? rec.params.reason : '';
    const name = typeof rec.params?.name === 'string'
      ? rec.params.name
      : typeof rec.params?.uri === 'string'
        ? rec.params.uri
        : undefined;
    const withName = name ? { name } : undefined;
    if (reason === 'already_exists') return { key: 'explorer.fs_err_exists', params: withName };
    if (reason === 'invalid_name') return { key: 'explorer.fs_err_invalid_name', params: withName };
    if (reason === 'sharing_violation') return { key: 'explorer.fs_err_in_use', params: withName };
    if (reason === 'write_conflict') return { key: 'explorer.fs_err_conflict', params: withName };
    if (reason === 'cycle_detected') return { key: 'explorer.fs_err_cycle', params: withName };
    if (rec.code === 'PERMISSION_DENIED') return { key: 'explorer.fs_err_permission', params: withName };
    if (rec.code === 'FILE_NOT_FOUND') return { key: 'explorer.fs_err_not_found', params: withName };
  }
  return { key: 'explorer.fs_err_generic' };
}
