import type { RecentFileSummary } from '../types/core';

export const RECENT_PREVIEW_LIMIT = 12;

// Display groups only: opening a resource still goes through the engine's format detection.
const formatKeys = {
  pdf: 'pdf application/pdf',
  image: 'jpg jpeg png gif webp bmp svg ico tif tiff avif cr2 cr3 nef nrw arw srf sr2 dng orf rw2 pef srw raf erf kdc dcs iiq 3fr fff mos x3f mrw',
  word: 'doc docx application/msword application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  excel: 'xls xlsx xlsm xlsb ods application/vnd.ms-excel application/vnd.openxmlformats-officedocument.spreadsheetml.sheet application/vnd.oasis.opendocument.spreadsheet',
  powerpoint: 'ppt pptx application/vnd.ms-powerpoint application/vnd.openxmlformats-officedocument.presentationml.presentation',
  epub: 'epub application/epub+zip',
  log: 'log log.gz out err syslog trace',
  markdown: 'md markdown text/markdown',
  json: 'json jsonc json5 jsonl ndjson application/json application/x-ndjson',
  csv: 'csv tsv text/csv text/tab-separated-values',
  text: 'txt gz rs ts tsx js jsx mjs cjs py c cpp cc cxx h hpp hh go java kt kts cs sh bash zsh ps1 bat cmd sql toml yaml yml xml html htm css scss less gitignore dockerignore npmignore eslintignore prettierignore cursorignore hgignore ignore gitattributes diff patch ini cfg conf env properties plist csproj xaml pom',
  other: '',
};

export type RecentFormat = keyof typeof formatKeys;
export const recentFormats = Object.keys(formatKeys) as RecentFormat[];
const byKey = new Map<string, RecentFormat>();
for (const format of recentFormats) {
  for (const key of formatKeys[format].split(' ')) {
    if (key) byKey.set(key, format);
  }
}

function normalize(value: string): string {
  return value.normalize('NFKC').trim().toLowerCase();
}

export function indexRecentFile(file: RecentFileSummary) {
  const name = normalize(file.display_name);
  const hint = normalize(file.mime_or_ext).split(';', 1)[0].replace(/^\./, '');
  const suffix = name.includes('.') ? name.slice(name.lastIndexOf('.') + 1) : '';
  const ext = hint && !hint.includes('/') ? hint : suffix;
  let format = byKey.get(hint) ?? byKey.get(suffix);
  if (name.endsWith('.log.gz')) format = 'log';
  if (hint.startsWith('image/')) format = 'image';
  format ??= hint.startsWith('text/') ? 'text' : 'other';
  return { file, name, ext, format };
}

export function filterRecentFiles<T extends ReturnType<typeof indexRecentFile>>(
  files: T[], query: string, format: RecentFormat | 'all',
) {
  const words = normalize(query).split(/\s+/).filter(Boolean);
  return files.filter((entry) =>
    (format === 'all' || entry.format === format) && words.every((word) => entry.name.includes(word)),
  );
}
