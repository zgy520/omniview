import type { SyntaxLanguage } from './syntaxHighlight';

export type CodeSymbolKind =
  | 'fn'
  | 'class'
  | 'struct'
  | 'trait'
  | 'impl'
  | 'interface'
  | 'type'
  | 'section'
  | 'file'
  | 'hunk'
  | 'table'
  | 'tag';

export interface CodeOutlineItem {
  id: string;
  lineNumber: number; // 0-based
  kind: CodeSymbolKind;
  name: string;
  depth: number;
}

export const MAX_OUTLINE_ITEMS = 600;

export interface CodeOutlineResult {
  items: CodeOutlineItem[];
  /** True when more symbols exist beyond `MAX_OUTLINE_ITEMS`. */
  truncated: boolean;
}

export function extractCodeOutline(
  rawText: string,
  lang: SyntaxLanguage | null,
): CodeOutlineItem[] {
  return extractCodeOutlineWithMeta(rawText, lang).items;
}

export function extractCodeOutlineWithMeta(
  rawText: string,
  lang: SyntaxLanguage | null,
): CodeOutlineResult {
  if (!rawText || !lang) return { items: [], truncated: false };
  const lines = rawText.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  const out: CodeOutlineItem[] = [];
  let truncated = false;

  const push = (lineNumber: number, kind: CodeSymbolKind, name: string, depth = 0) => {
    const clean = name.trim();
    if (!clean) return;
    if (out.length >= MAX_OUTLINE_ITEMS) {
      truncated = true;
      return;
    }
    out.push({
      id: `sym-${lineNumber}-${out.length}`,
      lineNumber,
      kind,
      name: clean,
      depth,
    });
  };

  for (let i = 0; i < lines.length && !truncated; i += 1) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed) continue;

    if (lang === 'diff') {
      const fileMatch = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
      if (fileMatch) {
        push(i, 'file', fileMatch[2], 0);
        continue;
      }
      if (line.startsWith('+++ b/')) {
        const name = line.slice(6).trim();
        if (out.length === 0 || out[out.length - 1].name !== name) {
          push(i, 'file', name, 0);
        }
        continue;
      }
      const hunkMatch = /^@@\s+([^\s]+)\s+([^\s]+)\s+@@(.*)$/.exec(line);
      if (hunkMatch) {
        const ctx = hunkMatch[3].trim();
        push(i, 'hunk', ctx ? `${hunkMatch[2]} ${ctx}` : `${hunkMatch[1]} ${hunkMatch[2]}`, 1);
      }
      continue;
    }

    if (lang === 'rust') {
      const indent = line.length - trimmed.length;
      const depth = indent >= 4 ? 1 : 0;
      const mFn = /^(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?(?:const\s+)?fn\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(trimmed);
      if (mFn) {
        push(i, 'fn', mFn[1], depth);
        continue;
      }
      const mStruct = /^(?:pub(?:\([^)]*\))?\s+)?struct\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(trimmed);
      if (mStruct) {
        push(i, 'struct', mStruct[1], depth);
        continue;
      }
      const mEnum = /^(?:pub(?:\([^)]*\))?\s+)?enum\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(trimmed);
      if (mEnum) {
        push(i, 'type', mEnum[1], depth);
        continue;
      }
      const mTrait = /^(?:pub(?:\([^)]*\))?\s+)?(?:unsafe\s+)?trait\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(trimmed);
      if (mTrait) {
        push(i, 'trait', mTrait[1], depth);
        continue;
      }
      const mImpl = /^(?:unsafe\s+)?impl(?:<[^>]*>)?\s+([A-Za-z0-9_:<>\s]+?)(?:\s+where|\s*\{)/.exec(trimmed);
      if (mImpl) {
        push(i, 'impl', mImpl[1].trim(), 0);
        continue;
      }
      const mMod = /^(?:pub(?:\([^)]*\))?\s+)?mod\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(trimmed);
      if (mMod) {
        push(i, 'section', `mod ${mMod[1]}`, depth);
      }
      continue;
    }

    if (lang === 'js') {
      const indent = line.length - trimmed.length;
      const depth = indent >= 2 ? 1 : 0;
      const mClass = /^(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][A-Za-z0-9_$]*)/.exec(trimmed);
      if (mClass) {
        push(i, 'class', mClass[1], depth);
        continue;
      }
      const mIface = /^(?:export\s+)?interface\s+([A-Za-z_$][A-Za-z0-9_$]*)/.exec(trimmed);
      if (mIface) {
        push(i, 'interface', mIface[1], depth);
        continue;
      }
      const mType = /^(?:export\s+)?type\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=/.exec(trimmed);
      if (mType) {
        push(i, 'type', mType[1], depth);
        continue;
      }
      const mFn = /^(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][A-Za-z0-9_$]*)/.exec(trimmed);
      if (mFn) {
        push(i, 'fn', mFn[1], depth);
        continue;
      }
      const mArrow = /^(?:export\s+)?const\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*(?:async\s+)?(?:\([^)]*\)|[A-Za-z_$][A-Za-z0-9_$]*)\s*=>/.exec(trimmed);
      if (mArrow) {
        push(i, 'fn', mArrow[1], depth);
      }
      continue;
    }

    if (lang === 'python') {
      const indent = line.length - trimmed.length;
      const depth = indent >= 2 ? 1 : 0;
      const mClass = /^class\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(trimmed);
      if (mClass) {
        push(i, 'class', mClass[1], depth);
        continue;
      }
      const mDef = /^(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(trimmed);
      if (mDef) {
        push(i, 'fn', mDef[1], depth);
      }
      continue;
    }

    if (lang === 'go') {
      const mType = /^type\s+([A-Za-z_][A-Za-z0-9_]*)\s+(struct|interface)\b/.exec(trimmed);
      if (mType) {
        push(i, mType[2] === 'interface' ? 'interface' : 'struct', mType[1], 0);
        continue;
      }
      const mFunc = /^func\s+(?:\([^)]*\)\s*)?([A-Za-z_][A-Za-z0-9_]*)\s*\(/.exec(trimmed);
      if (mFunc) {
        push(i, 'fn', mFunc[1], 0);
      }
      continue;
    }

    if (lang === 'cfamily') {
      const indent = line.length - trimmed.length;
      const depth = indent >= 2 ? 1 : 0;
      const mClass = /^(?:public|private|protected|internal|final|abstract|sealed|static|data|\s)*(class|interface|struct|enum|record)\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(trimmed);
      if (mClass) {
        const k = mClass[1] === 'interface' ? 'interface' : mClass[1] === 'struct' ? 'struct' : mClass[1] === 'enum' ? 'type' : 'class';
        push(i, k, mClass[2], depth);
        continue;
      }
      const mFn = /^(?:public|private|protected|internal|static|virtual|override|async|inline|extern|fun|\s)+[A-Za-z0-9_<>,[\]*&\s]+\s+([A-Za-z_][A-Za-z0-9_]*)\s*\([^;]*\)\s*(?:\{|const\s*\{)?$/.exec(trimmed);
      if (mFn && !/^(if|for|while|switch|catch|return|else)$/.test(mFn[1])) {
        push(i, 'fn', mFn[1], depth);
      }
      continue;
    }

    if (lang === 'sql') {
      const mSql = /^CREATE\s+(?:OR\s+REPLACE\s+)?(?:TEMP(?:ORARY)?\s+)?(TABLE|VIEW|INDEX|TRIGGER|FUNCTION|PROCEDURE)\s+(?:IF\s+NOT\s+EXISTS\s+)?([A-Za-z0-9_."`[\]]+)/i.exec(trimmed);
      if (mSql) {
        const kind: CodeSymbolKind = /FUNCTION|PROCEDURE/i.test(mSql[1]) ? 'fn' : 'table';
        push(i, kind, `${mSql[1].toUpperCase()} ${mSql[2]}`, 0);
      }
      continue;
    }

    if (lang === 'shell') {
      const mSh = /^(?:function\s+)?([A-Za-z_][A-Za-z0-9_-]*)\s*\(\s*\)\s*\{?/.exec(trimmed);
      if (mSh) {
        push(i, 'fn', mSh[1], 0);
        continue;
      }
      const mTarget = /^([A-Za-z0-9_.-]+)\s*:(?!=)/.exec(line);
      if (mTarget && !trimmed.startsWith('#') && !trimmed.includes('://')) {
        push(i, 'section', mTarget[1], 0);
      }
      continue;
    }

    if (lang === 'config') {
      if (trimmed.startsWith('[') && trimmed.includes(']')) {
        const close = trimmed.indexOf(']');
        const title = trimmed.slice(0, close + 1).replace(/^\[+|\]+$/g, '').trim();
        if (title) {
          push(i, 'section', title, trimmed.startsWith('[[') ? 1 : 0);
        }
        continue;
      }
      // Top-level YAML keys (column 0)
      if (!line.startsWith(' ') && !line.startsWith('\t') && !trimmed.startsWith('#')) {
        const mYaml = /^([A-Za-z0-9_.-]+)\s*:\s*(.*)$/.exec(line);
        if (mYaml && !mYaml[2]) {
          push(i, 'section', mYaml[1], 0);
        }
      }
      continue;
    }

    if (lang === 'markup') {
      const indent = line.length - trimmed.length;
      if (indent <= 4) {
        const mTag = /^<([A-Za-z][A-Za-z0-9:_-]*)(?:\s+[^>]*)?>/.exec(trimmed);
        if (mTag && !trimmed.startsWith('</') && !trimmed.startsWith('<?') && !trimmed.startsWith('<!')) {
          const idAttr = /\b(?:id|name)=["']([^"']+)["']/.exec(trimmed);
          const label = idAttr ? `<${mTag[1]} #${idAttr[1]}>` : `<${mTag[1]}>`;
          push(i, 'tag', label, indent >= 2 ? 1 : 0);
        }
      }
    }
  }

  return { items: out, truncated };
}

/** Longest plain-text line still considered a chapter heading (in characters). */
export const MAX_PLAIN_HEADING_CHARS = 80;

// Zero-backtracking heading probes: every quantifier is bounded and anchored, and no
// alternative can re-consume text another alternative already matched, so a hostile
// 80-character line costs linear time. CJK: 第…章/节/回/卷/篇 with Arabic, full-width
// or Chinese numerals. English: Chapter/Section/Part/Appendix + numeral. Numbered:
// top-level `1. ` / `1.1 ` (up to three components).
const PLAIN_CJK_HEADING =
  /^第[ 　]{0,2}(?:[0-9０-９]{1,6}|[零〇一二三四五六七八九十百千万两]{1,8})[ 　]{0,2}(卷|篇|章|回|节)(?:[ 　]{1,4}|[：:、.．\-—]{1,2}[ 　]{0,2})?(.{0,72})$/;
const PLAIN_EN_HEADING =
  /^(?:(part|chapter|section)[ \t]{1,4}(?:[0-9]{1,6}|[ivxlcdm]{1,8}|[a-z]|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty)|(appendix)(?:[ \t]{1,4}(?:[0-9]{1,6}|[ivxlcdm]{1,8}|[a-z]))?)(?:[ \t]{1,4}|[.:：\-—]{1,2}[ \t]{0,2}|$)/i;
const PLAIN_NUMBERED_HEADING =
  /^([0-9]{1,3}(?:\.[0-9]{1,3}){0,2})(?:[.、)]|[ \t]{1,4})[ \t]{0,4}\S/;

/**
 * Depth of a plain-text heading line, or `null` when the line is body text.
 * 卷/篇/Part sit at depth 0, 章/回/Chapter/Appendix at 1, 节/Section at 2, and a
 * numbered heading at its component count minus one (`1.` → 0, `1.1` → 1).
 */
export function plainHeadingDepth(rawLine: string): number | null {
  const line = rawLine.trim();
  if (!line || line.length > MAX_PLAIN_HEADING_CHARS * 2) return null;
  if ([...line].length > MAX_PLAIN_HEADING_CHARS) return null;

  const cjk = PLAIN_CJK_HEADING.exec(line);
  if (cjk) {
    // A title glued straight onto 章/节 (第一章引言) is a heading; a sentence that
    // merely starts with 第一章…。 is body text, told apart by its punctuation/length.
    const rest = cjk[2];
    const glued = rest.length > 0 && !/^[ 　：:、.．\-—]/.test(line.slice(line.indexOf(cjk[1]) + 1));
    if (glued && (rest.length > 24 || /[。！？；]/.test(rest) || /^[的是了在和与也都就]/.test(rest))) return null;
    return cjk[1] === '卷' || cjk[1] === '篇' ? 0 : cjk[1] === '节' ? 2 : 1;
  }

  const en = PLAIN_EN_HEADING.exec(line);
  if (en) {
    const word = (en[1] ?? en[2]).toLowerCase();
    return word === 'part' ? 0 : word === 'section' ? 2 : 1;
  }

  const numbered = PLAIN_NUMBERED_HEADING.exec(line);
  if (numbered) {
    // `1.1` needs no trailing dot, a bare `1 ` list item is not a heading: the
    // single-component form must carry its `.`/`、` /`)` marker.
    const components = numbered[1].split('.').length;
    if (components === 1 && !/^[0-9]{1,3}[.、)]/.test(line)) return null;
    return components - 1;
  }

  return null;
}

/**
 * Chapter outline of a plain-text document (novels, manuals, notes). Same item
 * shape and `MAX_OUTLINE_ITEMS` cap as the code outline; `truncated` reports
 * headings beyond the cap instead of silently dropping them.
 */
export function extractPlainTextOutlineWithMeta(rawText: string): CodeOutlineResult {
  if (!rawText) return { items: [], truncated: false };
  const lines = rawText.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  const out: CodeOutlineItem[] = [];
  let truncated = false;
  for (let i = 0; i < lines.length; i += 1) {
    const depth = plainHeadingDepth(lines[i]);
    if (depth === null) continue;
    if (out.length >= MAX_OUTLINE_ITEMS) {
      truncated = true;
      break;
    }
    out.push({
      id: `sym-${i}-${out.length}`,
      lineNumber: i,
      kind: 'section',
      name: lines[i].trim(),
      depth,
    });
  }
  return { items: out, truncated };
}

export function extractPlainTextOutline(rawText: string): CodeOutlineItem[] {
  return extractPlainTextOutlineWithMeta(rawText).items;
}
