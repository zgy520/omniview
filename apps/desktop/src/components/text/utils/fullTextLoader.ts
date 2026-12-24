import { engineClient } from '../../../services/engineClient';

/**
 * The engine clamps every `text_read_viewport` call to a bounded window (500 lines).
 * Views that need the whole document (JSON / XML / prose / outline / config / ignore)
 * must page through it and verify completeness instead of trusting a single response.
 */
export const ENGINE_VIEWPORT_MAX_LINES = 500;

export type FullTextLoadResult =
  | { status: 'complete'; text: string; totalLines: number }
  | { status: 'too_large'; totalLines: number };

export interface FullTextLoadOptions {
  /** Line budget; documents with more lines resolve to `too_large` instead of a partial text. */
  maxLines: number;
  /** Byte budget for a single over-long line fetched via `text_read_full_line`. */
  maxLineBytes: number;
  maxCols: number;
  /** Returns true when the caller no longer needs the result (doc switched, view closed). */
  isStale?: () => boolean;
}

/** Thrown when the engine stops returning the expected contiguous window. */
export class FullTextIncompleteError extends Error {
  constructor(public readonly loadedLines: number, public readonly totalLines: number) {
    super('full_text_incomplete');
    this.name = 'FullTextIncompleteError';
  }
}

/** Thrown when `isStale()` reports the result is no longer wanted. */
export class FullTextStaleError extends Error {
  constructor() {
    super('full_text_stale');
    this.name = 'FullTextStaleError';
  }
}

/**
 * Reads every line of a text document in engine-sized pages.
 * Never returns a silently truncated text: it either yields the complete document,
 * reports `too_large`, or throws.
 */
export async function loadFullDocumentText(
  docId: number,
  initialTotalLines: number,
  opts: FullTextLoadOptions,
): Promise<FullTextLoadResult> {
  const checkStale = () => {
    if (opts.isStale?.()) throw new FullTextStaleError();
  };

  let total = Math.max(0, initialTotalLines);
  if (total > opts.maxLines) return { status: 'too_large', totalLines: total };

  const out: string[] = [];
  let next = 0;
  // Each loop iteration either advances `next` or terminates; the guard only protects
  // against a misbehaving backend that keeps reporting an unfinished index.
  let idlePolls = 0;

  for (;;) {
    const want = Math.min(ENGINE_VIEWPORT_MAX_LINES, Math.max(1, total - next));
    const vp = await engineClient.textReadViewport(docId, next, want, 0, opts.maxCols);
    checkStale();
    total = vp.total_lines;
    if (total > opts.maxLines) return { status: 'too_large', totalLines: total };

    if (vp.locating || vp.approximate || vp.lines.length === 0) {
      if (vp.indexing_complete || idlePolls > 0) break;
      idlePolls += 1;
      continue;
    }
    idlePolls = 0;

    for (let i = 0; i < vp.lines.length; i += 1) {
      const line = vp.lines[i];
      if (line.line_number !== next + i) {
        throw new FullTextIncompleteError(out.length, total);
      }
      if (line.truncated) {
        const full = await engineClient.textReadFullLine(
          docId,
          line.line_number,
          opts.maxLineBytes,
        );
        checkStale();
        if (!full || full.truncated) return { status: 'too_large', totalLines: total };
        out.push(full.text);
      } else {
        out.push(line.text);
      }
    }
    next += vp.lines.length;

    // Reading past the indexed tail makes the engine finish its line index, so an
    // incomplete index is resolved by one more probe instead of stopping early.
    if (next >= total && vp.indexing_complete) break;
  }

  if (out.length !== total) {
    throw new FullTextIncompleteError(out.length, total);
  }
  return { status: 'complete', text: out.join('\n'), totalLines: total };
}
