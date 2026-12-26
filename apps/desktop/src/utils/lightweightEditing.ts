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
