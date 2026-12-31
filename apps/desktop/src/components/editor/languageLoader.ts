import { defaultHighlightStyle, HighlightStyle } from '@codemirror/language';
import type { Extension } from '@codemirror/state';
import type { EditorConfigKind } from '../../generated/core';

export type EditorLanguageId =
  | 'plain'
  | 'markdown'
  | 'json'
  | 'yaml'
  | 'xml'
  | 'toml'
  | 'ini'
  | 'javascript'
  | 'typescript'
  | 'html'
  | 'css'
  | 'rust'
  | 'python'
  | 'sql';

const EXT_TO_LANGUAGE: Record<string, EditorLanguageId> = {
  md: 'markdown',
  markdown: 'markdown',
  mdx: 'markdown',
  json: 'json',
  jsonc: 'json',
  jsonl: 'json',
  yaml: 'yaml',
  yml: 'yaml',
  xml: 'xml',
  svg: 'xml',
  plist: 'xml',
  csproj: 'xml',
  toml: 'toml',
  ini: 'ini',
  cfg: 'ini',
  conf: 'ini',
  env: 'ini',
  properties: 'ini',
  js: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  jsx: 'javascript',
  ts: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  tsx: 'typescript',
  html: 'html',
  htm: 'html',
  xhtml: 'html',
  css: 'css',
  scss: 'css',
  less: 'css',
  rs: 'rust',
  py: 'python',
  pyw: 'python',
  pyi: 'python',
  sql: 'sql',
};

export const ALL_EDITOR_LANGUAGES: readonly EditorLanguageId[] = [
  'plain',
  'markdown',
  'json',
  'yaml',
  'xml',
  'toml',
  'ini',
  'javascript',
  'typescript',
  'html',
  'css',
  'rust',
  'python',
  'sql',
];

const LANGUAGE_LABELS: Record<EditorLanguageId, string> = {
  plain: '',
  markdown: 'Markdown',
  json: 'JSON',
  yaml: 'YAML',
  xml: 'XML',
  toml: 'TOML',
  ini: 'INI',
  javascript: 'JavaScript',
  typescript: 'TypeScript',
  html: 'HTML',
  css: 'CSS',
  rust: 'Rust',
  python: 'Python',
  sql: 'SQL',
};

// Editor titles are decoded file names. A literal '#' or '?' is part of the name.
function editorBaseName(fileName: string): string {
  return (fileName.split(/[/\\]/).pop() ?? fileName).toLowerCase();
}

export function extractFileExtension(fileName: string): string {
  const base = editorBaseName(fileName);
  const dot = base.lastIndexOf('.');
  if (dot <= 0 || dot === base.length - 1) {
    return base;
  }
  return base.slice(dot + 1);
}

export function resolveEditorLanguage(fileName: string): EditorLanguageId {
  const base = editorBaseName(fileName);
  if (base === 'cargo.lock') return 'toml';
  if (base === '.env' || base.startsWith('.env.')) return 'ini';
  const ext = extractFileExtension(base);
  return EXT_TO_LANGUAGE[ext] ?? 'plain';
}

export function resolveLanguageLabel(lang: EditorLanguageId, plainLabel: string): string {
  return lang === 'plain' ? plainLabel : LANGUAGE_LABELS[lang];
}

export function resolveConfigKindForLanguage(
  lang: EditorLanguageId,
  fileName: string,
  manualOverride = false,
): EditorConfigKind | null {
  if (!manualOverride) {
    const ext = extractFileExtension(fileName);
    if (ext === 'jsonl' || ext === 'ndjson' || ext === 'jsonc') {
      return null;
    }
  }
  if (lang === 'json' || lang === 'yaml' || lang === 'xml' || lang === 'toml' || lang === 'ini') {
    return lang;
  }
  return null;
}

export function resolveConfigKind(fileName: string): EditorConfigKind | null {
  return resolveConfigKindForLanguage(resolveEditorLanguage(fileName), fileName, false);
}

/**
 * Remaps `@codemirror/language`'s built-in `defaultHighlightStyle` specs onto
 * OmniView theme CSS variables (`--ov-syn-*`) without adding `@lezer/highlight`
 * as a direct package dependency.
 */
const DEFAULT_COLOR_TO_TOKEN_VAR: Record<string, string> = {
  '#404740': 'var(--ov-muted)',
  '#708': 'var(--ov-syn-keyword)',
  '#219': 'var(--ov-syn-number)',
  '#164': 'var(--ov-syn-string)',
  '#a11': 'var(--ov-syn-string)',
  '#e40': 'var(--ov-syn-attr)',
  '#00f': 'var(--ov-syn-type)',
  '#30a': 'var(--ov-fg)',
  '#085': 'var(--ov-syn-type)',
  '#167': 'var(--ov-syn-type)',
  '#256': 'var(--ov-syn-attr)',
  '#00c': 'var(--ov-syn-attr)',
  '#940': 'var(--ov-syn-comment)',
  '#f00': 'var(--ov-danger)',
};

export const omniHighlightStyle = HighlightStyle.define(
  defaultHighlightStyle.specs.map((spec) => {
    const rawColor = typeof spec.color === 'string' ? spec.color.toLowerCase() : null;
    const mapped = rawColor ? DEFAULT_COLOR_TO_TOKEN_VAR[rawColor] : undefined;
    // Strip default underline from bold heading specs so Markdown headings are not underlined like links.
    const nextSpec = { ...spec };
    if (mapped) nextSpec.color = mapped;
    if (nextSpec.fontWeight === 'bold' && nextSpec.textDecoration === 'underline') {
      delete nextSpec.textDecoration;
    }
    return nextSpec;
  }),
);

/**
 * Lazily loads only the CodeMirror 6 grammar chunk needed for the active buffer.
 * Each branch is a separate static dynamic `import()` so Rollup emits an isolated
 * `cm-lang-*` chunk and never leaks grammars into `vendor-codemirror` or `App`.
 */
export async function loadLanguageExtension(lang: EditorLanguageId): Promise<Extension | null> {
  switch (lang) {
    case 'markdown': {
      const mod = await import('@codemirror/lang-markdown');
      return mod.markdown();
    }
    case 'json': {
      const mod = await import('@codemirror/lang-json');
      return mod.json();
    }
    case 'yaml': {
      const mod = await import('@codemirror/lang-yaml');
      return mod.yaml();
    }
    case 'xml': {
      const mod = await import('@codemirror/lang-xml');
      return mod.xml();
    }
    case 'javascript': {
      const mod = await import('@codemirror/lang-javascript');
      return mod.javascript({ jsx: true });
    }
    case 'typescript': {
      const mod = await import('@codemirror/lang-javascript');
      return mod.javascript({ typescript: true, jsx: true });
    }
    case 'html': {
      const mod = await import('@codemirror/lang-html');
      return mod.html();
    }
    case 'css': {
      const mod = await import('@codemirror/lang-css');
      return mod.css();
    }
    case 'rust': {
      const mod = await import('@codemirror/lang-rust');
      return mod.rust();
    }
    case 'python': {
      const mod = await import('@codemirror/lang-python');
      return mod.python();
    }
    case 'sql': {
      const mod = await import('@codemirror/lang-sql');
      return mod.sql();
    }
    case 'toml':
    case 'ini':
    case 'plain':
    default:
      return null;
  }
}
