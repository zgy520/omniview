import type {
  LogLevelCounts,
  TextDocumentInfo,
  TextFilterSummary,
  TextMinimapResponse,
} from '../../../types/engine';

export type TextDocumentProfile = 'log' | 'markdown' | 'csv' | 'code' | 'plain';

export const LOG_LEVEL_KEYS = ['error', 'warn', 'info', 'debug'] as const;
export type LogLevelKey = (typeof LOG_LEVEL_KEYS)[number];

export interface TextAdaptiveCapabilities {
  profile: TextDocumentProfile;
  isExplicitLogExt: boolean;
  isLogProfile: boolean;
  visibleLevels: LogLevelKey[];
  showLevelFacets: boolean;
  showTail: boolean;
  showKeepStacks: boolean;
  showFoldStacks: boolean;
  showTimeline: boolean;
  showLogRowTinting: boolean;
  showLogMinimap: boolean;
  showLogPresets: boolean;
  showLogModeToggleInTools: boolean;
}

const EXPLICIT_LOG_EXTENSIONS = new Set([
  'log',
  'out',
  'err',
  'jsonl',
  'ndjson',
  'syslog',
  'trace',
]);

const MARKDOWN_EXTENSIONS = new Set(['md', 'markdown']);
const CSV_EXTENSIONS = new Set(['csv', 'tsv']);

const CODE_AND_CONFIG_EXTENSIONS = new Set([
  'rs',
  'ts',
  'tsx',
  'js',
  'jsx',
  'mjs',
  'cjs',
  'py',
  'pyw',
  'go',
  'java',
  'kt',
  'kts',
  'c',
  'h',
  'cpp',
  'cc',
  'cxx',
  'hpp',
  'hh',
  'cs',
  'rb',
  'php',
  'swift',
  'scala',
  'lua',
  'r',
  'sh',
  'bash',
  'zsh',
  'fish',
  'ps1',
  'psm1',
  'bat',
  'cmd',
  'sql',
  'json',
  'jsonc',
  'json5',
  'yaml',
  'yml',
  'toml',
  'xml',
  'xsl',
  'xsd',
  'html',
  'htm',
  'xhtml',
  'css',
  'scss',
  'sass',
  'less',
  'vue',
  'svelte',
  'astro',
  'ini',
  'cfg',
  'conf',
  'env',
  'properties',
  'gradle',
  'cmake',
  'dockerfile',
  'makefile',
  'mk',
  'tf',
  'hcl',
  'proto',
  'graphql',
  'gql',
  'dart',
  'zig',
  'nim',
  'ex',
  'exs',
  'erl',
  'clj',
  'hs',
  'ml',
  'mli',
  'pl',
  'pm',
  'awk',
  'sed',
  'tex',
  'bib',
  'gitignore',
  'dockerignore',
  'npmignore',
  'eslintignore',
  'prettierignore',
  'cursorignore',
  'hgignore',
  'ignore',
  'gitattributes',
  'diff',
  'patch',
  'plist',
  'csproj',
  'xaml',
  'pom',
]);

function extractNormalizedExt(mimeOrExt: string, title?: string): string {
  const cleaned = mimeOrExt.trim().toLowerCase().replace(/^\./, '');
  if (cleaned && !cleaned.includes('/')) {
    return cleaned;
  }
  if (title) {
    const trimmedTitle = title.trim();
    const dotIdx = trimmedTitle.lastIndexOf('.');
    if (dotIdx >= 0 && dotIdx < trimmedTitle.length - 1) {
      return trimmedTitle.slice(dotIdx + 1).trim().toLowerCase();
    }
  }
  return '';
}

function sumDetectedLevels(counts: LogLevelCounts | undefined): number {
  if (!counts) return 0;
  return counts.error + counts.warn + counts.info + counts.debug;
}

export interface ResolveTextCapabilitiesInput {
  mimeOrExt: string;
  title?: string;
  info: TextDocumentInfo | null;
  compressed?: boolean;
  minimap: TextMinimapResponse | null;
  filterSummary: TextFilterSummary | null;
  selectedLevels: string[];
  forceLogMode: boolean;
  tailEnabled: boolean;
  foldAllStacks: boolean;
  includeStackTraces: boolean;
  histogramOpen: boolean;
  hasSelectedTimeRange: boolean;
  hasSearchHits: boolean;
}

export function resolveTextAdaptiveCapabilities(
  input: ResolveTextCapabilitiesInput,
): TextAdaptiveCapabilities {
  const {
    mimeOrExt,
    title,
    info,
    minimap,
    filterSummary,
    selectedLevels,
    forceLogMode,
    tailEnabled,
    foldAllStacks,
    includeStackTraces,
    histogramOpen,
    hasSelectedTimeRange,
    hasSearchHits,
  } = input;

  const ext = extractNormalizedExt(mimeOrExt, title);
  const isExplicitLogExt = EXPLICIT_LOG_EXTENSIONS.has(ext);
  const isMarkdown = Boolean(info?.is_markdown) || MARKDOWN_EXTENSIONS.has(ext);
  const isCsv = Boolean(info?.is_csv) || CSV_EXTENSIONS.has(ext);
  const isCode = CODE_AND_CONFIG_EXTENSIONS.has(ext);

  const detectedCounts = minimap?.level_counts;
  const activeCounts = filterSummary?.active ? filterSummary.level_counts : detectedCounts;
  const hasDetectedLevels = sumDetectedLevels(activeCounts) > 0;
  const hasDetectedTimestamps = minimap?.has_timestamps === true;
  const hasActiveLogState =
    selectedLevels.length > 0 || tailEnabled || hasSelectedTimeRange || histogramOpen || foldAllStacks;

  let profile: TextDocumentProfile;
  if (forceLogMode || isExplicitLogExt) {
    profile = 'log';
  } else if (isMarkdown) {
    profile = 'markdown';
  } else if (isCsv) {
    profile = 'csv';
  } else if (isCode) {
    profile = 'code';
  } else if (hasDetectedLevels || hasDetectedTimestamps || hasActiveLogState) {
    // Plain `.txt` or extensionless file containing log levels or timestamps auto-upgrades to log profile.
    profile = 'log';
  } else {
    profile = 'plain';
  }

  const isLogProfile = profile === 'log';

  let visibleLevels: LogLevelKey[];
  if (!isLogProfile) {
    visibleLevels = LOG_LEVEL_KEYS.filter((k) => selectedLevels.includes(k));
  } else if (activeCounts) {
    if (minimap?.sampled && !filterSummary?.active && (isExplicitLogExt || forceLogMode)) {
      // Guard against rare levels missed by 96-window sampling on > 16 MiB log files.
      visibleLevels = [...LOG_LEVEL_KEYS];
    } else {
      visibleLevels = LOG_LEVEL_KEYS.filter(
        (k) => activeCounts[k] > 0 || selectedLevels.includes(k),
      );
    }
  } else if (isExplicitLogExt || forceLogMode) {
    visibleLevels = [...LOG_LEVEL_KEYS];
  } else {
    visibleLevels = LOG_LEVEL_KEYS.filter((k) => selectedLevels.includes(k));
  }

  const hasStacksSignal = minimap?.has_stack_traces ?? true;
  const hasTimestampsSignal = minimap?.has_timestamps ?? true;
  const isSampledLarge = Boolean(minimap?.sampled);

  return {
    profile,
    isExplicitLogExt,
    isLogProfile,
    visibleLevels,
    showLevelFacets: visibleLevels.length > 0,
    showTail: !input.compressed && !info?.gzip && (isLogProfile || tailEnabled),
    showKeepStacks:
      isLogProfile && (hasStacksSignal || isSampledLarge || !includeStackTraces || forceLogMode),
    showFoldStacks:
      isLogProfile && (hasStacksSignal || isSampledLarge || foldAllStacks || forceLogMode),
    showTimeline:
      isLogProfile &&
      (hasTimestampsSignal || isSampledLarge || histogramOpen || hasSelectedTimeRange || forceLogMode),
    showLogRowTinting: isLogProfile,
    showLogMinimap: isLogProfile || hasSearchHits,
    showLogPresets: isLogProfile,
    showLogModeToggleInTools: !isExplicitLogExt,
  };
}
