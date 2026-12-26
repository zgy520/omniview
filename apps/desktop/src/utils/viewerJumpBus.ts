import { normalizeResourceUriKey } from '../components/explorer/directoryUri';

/**
 * Typed cross-viewer anchor jump target dispatched when a user clicks a
 * `doc_ref` excerpt card on the infinite canvas (ADR-009 / ADR-025).
 * Pure zero-dependency TypeScript so eager shell modules never pull canvas code.
 */
export type ViewerJumpTarget =
  | {
      kind: 'text_line';
      uri: string;
      line: number;
    }
  | {
      kind: 'pdf_page';
      uri: string;
      pageIndex: number;
    }
  | {
      kind: 'epub_chapter';
      uri: string;
      spineIndex?: number;
      chapterTitle?: string;
      blockIndex?: number;
    }
  | {
      kind: 'office_location';
      uri: string;
      officeKind?: string;
      sheetIndex?: number;
      row?: number;
      col?: number;
      slideIndex?: number;
      paragraphIndex?: number;
    };

type JumpListener = (target: ViewerJumpTarget) => void;

const pendingByUri = new Map<string, ViewerJumpTarget>();
const listenersByUri = new Map<string, Set<JumpListener>>();

export function publishViewerJump(target: ViewerJumpTarget): void {
  const key = normalizeResourceUriKey(target.uri);
  const listeners = listenersByUri.get(key);
  if (listeners && listeners.size > 0) {
    for (const listener of listeners) {
      listener(target);
    }
    pendingByUri.delete(key);
    return;
  }
  pendingByUri.set(key, target);
}

export function consumePendingViewerJump(uri: string): ViewerJumpTarget | null {
  const key = normalizeResourceUriKey(uri);
  const target = pendingByUri.get(key) ?? null;
  if (target) {
    pendingByUri.delete(key);
  }
  return target;
}

export function subscribeViewerJump(uri: string, listener: JumpListener): () => void {
  const key = normalizeResourceUriKey(uri);
  let set = listenersByUri.get(key);
  if (!set) {
    set = new Set();
    listenersByUri.set(key, set);
  }
  set.add(listener);
  return () => {
    const cur = listenersByUri.get(key);
    if (!cur) return;
    cur.delete(listener);
    if (cur.size === 0) {
      listenersByUri.delete(key);
    }
  };
}

export function parseAnchorJsonToJumpTarget(
  uri: string,
  anchorJson?: string | null,
): ViewerJumpTarget | null {
  if (!anchorJson) return null;
  try {
    const parsed = JSON.parse(anchorJson) as Record<string, unknown>;
    const kind = typeof parsed.kind === 'string' ? parsed.kind : '';
    if (kind === 'text_byte_range' && typeof parsed.line_hint === 'number' && parsed.line_hint > 0) {
      return { kind: 'text_line', uri, line: Math.floor(parsed.line_hint) };
    }
    if (kind === 'pdf_page_rect' && typeof parsed.page_index === 'number' && parsed.page_index >= 0) {
      return { kind: 'pdf_page', uri, pageIndex: Math.floor(parsed.page_index) };
    }
    if (kind === 'epub_chapter') {
      return {
        kind: 'epub_chapter',
        uri,
        spineIndex:
          typeof parsed.spine_index === 'number' && parsed.spine_index >= 0
            ? Math.floor(parsed.spine_index)
            : undefined,
        chapterTitle: typeof parsed.chapter_title === 'string' ? parsed.chapter_title : undefined,
        blockIndex:
          typeof parsed.block_index === 'number' && parsed.block_index >= 0
            ? Math.floor(parsed.block_index)
            : undefined,
      };
    }
    if (kind === 'office_location') {
      return {
        kind: 'office_location',
        uri,
        officeKind: typeof parsed.office_kind === 'string' ? parsed.office_kind : undefined,
        sheetIndex:
          typeof parsed.sheet_index === 'number' && parsed.sheet_index >= 0
            ? Math.floor(parsed.sheet_index)
            : undefined,
        row: typeof parsed.row === 'number' && parsed.row >= 0 ? Math.floor(parsed.row) : undefined,
        col: typeof parsed.col === 'number' && parsed.col >= 0 ? Math.floor(parsed.col) : undefined,
        slideIndex:
          typeof parsed.slide_index === 'number' && parsed.slide_index >= 0
            ? Math.floor(parsed.slide_index)
            : undefined,
        paragraphIndex:
          typeof parsed.paragraph_index === 'number' && parsed.paragraph_index >= 0
            ? Math.floor(parsed.paragraph_index)
            : undefined,
      };
    }
  } catch {
    // ignore malformed anchor JSON
  }
  return null;
}
