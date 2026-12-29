const LIGHTWEIGHT_EDITABLE_EXTS = new Set([
  'txt', 'log', 'md', 'markdown', 'mdx',
  'json', 'jsonc', 'jsonl', 'ndjson', 'yaml', 'yml', 'toml', 'ini', 'cfg', 'conf', 'properties',
  'xml', 'plist', 'csproj', 'env',
  'csv', 'tsv',
  'rs', 'ts', 'tsx', 'mts', 'cts', 'js', 'jsx', 'mjs', 'cjs', 'py', 'pyw', 'pyi', 'go',
  'c', 'h', 'cpp', 'hpp', 'cc', 'java', 'kt', 'cs', 'rb', 'php',
  'sh', 'bash', 'ps1', 'sql',
  'html', 'htm', 'xhtml', 'css', 'scss', 'less', 'vue', 'svelte',
]);

const LIGHTWEIGHT_EDITABLE_BASENAMES = new Set([
  'dockerfile', 'makefile', 'gitignore', 'gitattributes', 'editorconfig', 'env', 'cargo.lock',
]);

/**
 * Whether a file name or extension is eligible for Phase 2 lightweight editing.
 * Explicitly excludes Office documents, PDF, EPUB, images, and binary executables.
 */
export function isLightweightEditableExt(extOrName: string): boolean {
  const trimmed = extOrName.trim().toLowerCase();
  if (!trimmed) return false;
  const base = trimmed.split(/[/\\]/).pop() ?? trimmed;
  if (LIGHTWEIGHT_EDITABLE_EXTS.has(base)) return true;
  if (base.startsWith('.env.')) return true;
  if (base.startsWith('.') && LIGHTWEIGHT_EDITABLE_BASENAMES.has(base.slice(1))) return true;
  if (LIGHTWEIGHT_EDITABLE_BASENAMES.has(base)) return true;
  const dot = base.lastIndexOf('.');
  if (dot >= 0 && dot < base.length - 1) {
    return LIGHTWEIGHT_EDITABLE_EXTS.has(base.slice(dot + 1));
  }
  return false;
}
