export interface ProseBlock {
  id: string;
  lineNumber: number; // 0-based
  endLine: number;
  kind: 'chapter' | 'paragraph';
  text: string;
}

export interface ProseChapterItem {
  id: string;
  lineNumber: number;
  title: string;
}

export interface ProseDocumentModel {
  blocks: ProseBlock[];
  chapters: ProseChapterItem[];
  charCount: number;
  estimatedReadMinutes: number;
}

const CHAPTER_PATTERNS: RegExp[] = [
  /^第[零一二三四五六七八九十百千万两\d]+[章节回卷篇部集讲](?:[\s:：、.-].*)?$/,
  /^(?:序章|楔子|引子|前言|后记|尾声|番外|附录)(?:[\s:：.-].*)?$/,
  /^(?:chapter|part|section|book|act|prologue|epilogue|appendix)\s+(?:[ivxlcdm]+|\d+)(?:[\s:.-].*)?$/i,
  /^\d+(?:\.\d+){0,2}\s+\S.{1,60}$/,
];

function isChapterHeading(trimmed: string): boolean {
  if (trimmed.length === 0 || trimmed.length > 72) return false;
  // Avoid matching sentences ending in full stops
  if (/[。！？!?；;]$/.test(trimmed)) return false;
  return CHAPTER_PATTERNS.some((re) => re.test(trimmed));
}

export function parseProseDocument(rawText: string): ProseDocumentModel {
  const rawLines = rawText.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  const blocks: ProseBlock[] = [];
  const chapters: ProseChapterItem[] = [];

  let charCount = 0;
  let paraBuffer: string[] = [];
  let paraStartLine = 0;

  const flushParagraph = () => {
    if (paraBuffer.length === 0) return;
    const text = paraBuffer.join('\n').trim();
    if (text) {
      const id = `prose-p-${paraStartLine}-${blocks.length}`;
      blocks.push({ id, lineNumber: paraStartLine, endLine: paraStartLine + paraBuffer.length - 1, kind: 'paragraph', text });
    }
    paraBuffer = [];
  };

  for (let i = 0; i < rawLines.length; i += 1) {
    const line = rawLines[i];
    const trimmed = line.trim();
    charCount += trimmed.length;

    if (!trimmed) {
      flushParagraph();
      continue;
    }

    if (isChapterHeading(trimmed)) {
      flushParagraph();
      const id = `prose-ch-${chapters.length}`;
      blocks.push({ id, lineNumber: i, endLine: i, kind: 'chapter', text: trimmed });
      chapters.push({ id, lineNumber: i, title: trimmed });
      continue;
    }

    // For Chinese/CJK TXT novels that separate paragraphs with single newlines & indentation,
    // treat each indented line or CJK-heavy line as its own paragraph for breathable typography.
    const startsIndented = /^[\u3000\t ]{2,}/.test(line);
    if (startsIndented && paraBuffer.length > 0) {
      flushParagraph();
    }

    if (paraBuffer.length === 0) {
      paraStartLine = i;
    }
    paraBuffer.push(trimmed);

    // If line ends with CJK sentence punctuation, flush cleanly as paragraph
    if (/[。！？……”」】]$/.test(trimmed)) {
      flushParagraph();
    }
  }
  flushParagraph();

  const estimatedReadMinutes = Math.max(1, Math.round(charCount / 450));

  return {
    blocks,
    chapters,
    charCount,
    estimatedReadMinutes,
  };
}
