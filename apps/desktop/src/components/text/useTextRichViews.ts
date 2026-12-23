import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from 'react';
import { engineClient, nextEngineRequestId } from '../../services/engineClient';
import {
  publishTextTailPoll,
  registerExternalChangeOwner,
  subscribeTextTailPoll,
} from '../../services/externalChangeRegistry';
import { useAppStore } from '../../store/appStore';
import type {
  MarkdownWidthMode,
  TextDocumentInfo,
  TextLineSlice,
  TextTailPollResponse,
  TextViewMode,
} from '../../types/text';
import { detectConfigFormat } from './utils/configParser';
import { FullTextStaleError, loadFullDocumentText } from './utils/fullTextLoader';
import { isIgnoreFile as detectIgnoreFile } from './utils/ignoreRules';
import {
  readerTargetForLine,
  sameReaderAnchor,
  type MarkdownReaderAnchor,
  type MarkdownReaderTarget,
} from './utils/markdownPosition';
import { isXmlDocument } from './utils/xmlParser';

export const MAX_JSON_TREE_BYTES = 4 * 1024 * 1024;
export const MAX_IGNORE_VIEW_BYTES = 256 * 1024;
export const MAX_RICH_TEXT_BYTES = 2 * 1024 * 1024;
// Line budgets for whole-document views; exceeding them shows the "too large" state, never a partial text.
export const MAX_JSON_TREE_LINES = 100_000;
export const MAX_IGNORE_VIEW_LINES = 20_000;
export const MAX_RICH_TEXT_LINES = 50_000;

interface TextBudgetLoadConfig {
  maxBytes: number;
  maxLines: number;
  maxCols: number;
  setRawText: Dispatch<SetStateAction<string | null>>;
  setLoading: Dispatch<SetStateAction<boolean>>;
  setTooLarge: Dispatch<SetStateAction<boolean>>;
}

export interface UseTextRichViewsParams {
  docId: number;
  mimeOrExt: string;
  title: string;
  maxCols: number;
  initialMdTocOpen?: boolean;
  initialCodeOutlineOpen?: boolean;
  initialMdWidthMode?: MarkdownWidthMode;
  initialMdChunkedMode?: boolean;
  initialMdReaderAnchor?: MarkdownReaderAnchor;
  viewMode: TextViewMode;
  setViewMode: Dispatch<SetStateAction<TextViewMode>>;
  info: TextDocumentInfo | null;
  lines: TextLineSlice[];
  startLine: number;
  setStartLine: Dispatch<SetStateAction<number>>;
  /** Clamps a source line to the source view's scroll range (its last page starts earlier). */
  clampSourceLine: (line: number) => number;
  /** Called when the rendered view picked up a change of the file on disk. */
  onContentChanged?: (resp: TextTailPollResponse) => void;
  activeDocIdRef: MutableRefObject<number>;
  needsScrollSyncRef: MutableRefObject<boolean>;
}

/** How often the rendered Markdown checks its file for changes while it is in front. */
export const MARKDOWN_AUTO_REFRESH_MS = 2000;

/** A request for the Markdown reader to scroll to `target`; a new `key` re-applies it. */
export interface MarkdownRestoreRequest {
  target: MarkdownReaderTarget;
  key: number;
}

export function useTextRichViews({
  docId,
  mimeOrExt,
  title,
  maxCols,
  initialMdTocOpen,
  initialCodeOutlineOpen,
  initialMdWidthMode,
  initialMdChunkedMode,
  initialMdReaderAnchor,
  viewMode,
  setViewMode,
  info,
  lines,
  startLine,
  setStartLine,
  clampSourceLine,
  onContentChanged,
  activeDocIdRef,
  needsScrollSyncRef,
}: UseTextRichViewsParams) {
  const [markdownHtml, setMarkdownHtml] = useState<string>('');
  const markdownHtmlRef = useRef(markdownHtml);
  markdownHtmlRef.current = markdownHtml;
  // Bumped whenever the document content may have changed (external edit, encoding
  // switch, re-entry), even when the capped preview HTML is byte-identical: the
  // chunked reader re-indexes on this signal instead of serving a stale index.
  const [markdownRevision, setMarkdownRevision] = useState(0);
  const bumpMarkdownRevision = useCallback(() => {
    setMarkdownRevision((n) => n + 1);
  }, []);
  const [mdTocOpen, setMdTocOpen] = useState<boolean>(initialMdTocOpen ?? false);
  const [mdChunkedMode, setMdChunkedMode] = useState<boolean>(initialMdChunkedMode ?? false);
  const mdPrintRef = useRef<(() => void) | null>(null);
  const [mdWidthMode, setMdWidthMode] = useState<MarkdownWidthMode>(() => {
    if (initialMdWidthMode) {
      return initialMdWidthMode === 'full' || initialMdWidthMode === 'wide' ? 'full' : 'standard';
    }
    return useAppStore.getState().defaultFitMode === 'fit_width' ? 'full' : 'standard';
  });
  const [mdReaderHitCount, setMdReaderHitCount] = useState<number>(0);
  const [mdReaderHitIdx, setMdReaderHitIdx] = useState<number>(0);

  // Reading position of the rendered view. The ref is read while tearing down (tab switch);
  // the state only triggers the debounced persistence.
  const mdReaderAnchorRef = useRef<MarkdownReaderAnchor | null>(initialMdReaderAnchor ?? null);
  // Source line the anchor was last mirrored to; while `startLine` still equals it, the source
  // position has not moved and the exact anchor is still the place to return to.
  const anchorSyncedLineRef = useRef<number | null>(null);
  const [mdReaderAnchor, setMdReaderAnchor] = useState<MarkdownReaderAnchor | null>(
    initialMdReaderAnchor ?? null,
  );
  const [mdRestore, setMdRestore] = useState<MarkdownRestoreRequest | null>(null);
  // Filled by the reader with a function measuring the live position.
  const readerProbeRef = useRef<(() => MarkdownReaderAnchor | null) | null>(null);
  const markdownRequestRef = useRef<{ controller: AbortController; requestId: number } | null>(
    null,
  );
  const clampSourceLineRef = useRef(clampSourceLine);
  clampSourceLineRef.current = clampSourceLine;

  const requestMdRestore = useCallback((target: MarkdownReaderTarget) => {
    setMdRestore((prev) => ({ target, key: (prev?.key ?? 0) + 1 }));
  }, []);

  /** The reader's position is the document position: it also moves the shared start line. */
  const handleReaderAnchorChange = useCallback(
    (anchor: MarkdownReaderAnchor) => {
      // Re-rendering the whole viewer for a position that did not move would be wasted work.
      if (sameReaderAnchor(anchor, mdReaderAnchorRef.current)) return;
      const synced = clampSourceLineRef.current(anchor.topLine);
      mdReaderAnchorRef.current = anchor;
      anchorSyncedLineRef.current = synced;
      setMdReaderAnchor(anchor);
      setStartLine(synced);
    },
    [setStartLine],
  );

  /** Takes over the reader's live position before leaving it for another view. */
  const syncPositionFromReader = useCallback(() => {
    const live = readerProbeRef.current?.() ?? null;
    if (live) handleReaderAnchorChange(live);
  }, [handleReaderAnchorChange]);

  /**
   * Schedules the reader restore for entering the rendered view. Unless the target is the saved
   * anchor itself, that anchor no longer describes the position, so it is dropped instead of
   * being persisted again.
   */
  const enterReaderAt = useCallback(
    (target: MarkdownReaderTarget) => {
      if (target.kind !== 'anchor') {
        mdReaderAnchorRef.current = null;
        anchorSyncedLineRef.current = null;
        setMdReaderAnchor(null);
      }
      requestMdRestore(target);
    },
    [requestMdRestore],
  );

  const cancelMarkdownRequest = useCallback(() => {
    const inflight = markdownRequestRef.current;
    if (!inflight) return;
    markdownRequestRef.current = null;
    inflight.controller.abort();
    void engineClient.requestCancel(inflight.requestId).catch(() => {});
  }, []);

  /**
   * Fetches the rendered HTML, superseding (aborting and cancelling) any request still in
   * flight. Resolves to `null` when this request was superseded or the document changed.
   */
  const fetchMarkdownHtml = useCallback(
    async (targetDocId: number): Promise<string | null> => {
      cancelMarkdownRequest();
      const request = { controller: new AbortController(), requestId: nextEngineRequestId() };
      markdownRequestRef.current = request;
      try {
        const html = await engineClient.textRenderMarkdown(targetDocId, {
          requestId: request.requestId,
          signal: request.controller.signal,
        });
        const current =
          markdownRequestRef.current === request && activeDocIdRef.current === targetDocId;
        return current ? html : null;
      } catch (err) {
        if (markdownRequestRef.current !== request) return null;
        throw err;
      } finally {
        if (markdownRequestRef.current === request) markdownRequestRef.current = null;
      }
    },
    [activeDocIdRef, cancelMarkdownRequest],
  );

  useEffect(() => cancelMarkdownRequest, [cancelMarkdownRequest]);

  const [jsonRawText, setJsonRawText] = useState<string | null>(null);
  const [jsonLoading, setJsonLoading] = useState<boolean>(false);
  const [jsonTooLarge, setJsonTooLarge] = useState<boolean>(false);
  const [ignoreRawText, setIgnoreRawText] = useState<string | null>(null);
  const [ignoreLoading, setIgnoreLoading] = useState<boolean>(false);
  const [ignoreTooLarge, setIgnoreTooLarge] = useState<boolean>(false);
  const [richRawText, setRichRawText] = useState<string | null>(null);
  const [richLoading, setRichLoading] = useState<boolean>(false);
  const [richTooLarge, setRichTooLarge] = useState<boolean>(false);
  const [codeOutlineOpen, setCodeOutlineOpen] = useState<boolean>(initialCodeOutlineOpen ?? false);
  const codeOutlineOpenRef = useRef(codeOutlineOpen);
  codeOutlineOpenRef.current = codeOutlineOpen;

  const isJsonFile = useMemo(() => {
    const ext = mimeOrExt.trim().toLowerCase().replace(/^\./, '');
    const titleLower = title.trim().toLowerCase();
    return (
      ext === 'json' ||
      ext === 'jsonc' ||
      ext === 'json5' ||
      ext === 'jsonl' ||
      ext === 'ndjson' ||
      /\.(?:json|jsonc|json5|jsonl|ndjson)$/.test(titleLower)
    );
  }, [mimeOrExt, title]);

  const isIgnoreDoc = useMemo(
    () => detectIgnoreFile(mimeOrExt ?? '', title),
    [mimeOrExt, title],
  );

  const configFormat = useMemo(
    () => detectConfigFormat(mimeOrExt ?? '', title),
    [mimeOrExt, title],
  );

  const isXmlDoc = useMemo(
    () => isXmlDocument(mimeOrExt ?? '', title),
    [mimeOrExt, title],
  );

  // Loads requested before the document info has arrived, keyed by the view they feed. The
  // toolbar renders from the tab metadata alone, so a view can be toggled that early (every
  // tab switch remounts the viewer, and the info of a large file takes a moment).
  const pendingLoadsRef = useRef(
    new Map<TextBudgetLoadConfig['setRawText'], { docId: number; cfg: TextBudgetLoadConfig }>(),
  );

  const loadFullTextWithBudget = useCallback(
    async (
      targetDocId: number,
      docInfo: TextDocumentInfo | null,
      cfg: TextBudgetLoadConfig,
    ) => {
      if (!docInfo) {
        // Nothing can be read without the info. Keep the request and show the view's loading
        // state instead of dropping it; the effect below runs it once the info is available.
        pendingLoadsRef.current.set(cfg.setRawText, { docId: targetDocId, cfg });
        cfg.setLoading(true);
        return;
      }
      if (docInfo.file_size > cfg.maxBytes) {
        cfg.setTooLarge(true);
        cfg.setRawText(null);
        cfg.setLoading(false);
        return;
      }
      cfg.setTooLarge(false);
      cfg.setLoading(true);
      try {
        const result = await loadFullDocumentText(targetDocId, docInfo.total_lines, {
          maxLines: cfg.maxLines,
          maxLineBytes: cfg.maxBytes,
          maxCols: cfg.maxCols,
          isStale: () => activeDocIdRef.current !== targetDocId,
        });
        if (result.status === 'too_large') {
          cfg.setTooLarge(true);
          cfg.setRawText(null);
          return;
        }
        cfg.setRawText(result.text);
      } catch (err) {
        if (err instanceof FullTextStaleError) return;
        if (activeDocIdRef.current === targetDocId) {
          cfg.setRawText(null);
        }
      } finally {
        if (activeDocIdRef.current === targetDocId) {
          cfg.setLoading(false);
        }
      }
    },
    [activeDocIdRef],
  );

  // Runs the loads that were requested before the document info was available.
  useEffect(() => {
    if (!info || pendingLoadsRef.current.size === 0) return;
    const pending = Array.from(pendingLoadsRef.current.values());
    pendingLoadsRef.current.clear();
    for (const { docId: requestedDocId, cfg } of pending) {
      // Requests of a previous document are dropped: its views were reset on the switch.
      if (requestedDocId === docId) void loadFullTextWithBudget(docId, info, cfg);
    }
  }, [docId, info, loadFullTextWithBudget]);

  const loadFullJsonText = useCallback(
    (targetDocId: number, docInfo: TextDocumentInfo | null) =>
      loadFullTextWithBudget(targetDocId, docInfo, {
        maxBytes: MAX_JSON_TREE_BYTES,
        maxLines: MAX_JSON_TREE_LINES,
        maxCols,
        setRawText: setJsonRawText,
        setLoading: setJsonLoading,
        setTooLarge: setJsonTooLarge,
      }),
    [loadFullTextWithBudget, maxCols],
  );

  const loadFullIgnoreText = useCallback(
    (targetDocId: number, docInfo: TextDocumentInfo | null) =>
      loadFullTextWithBudget(targetDocId, docInfo, {
        maxBytes: MAX_IGNORE_VIEW_BYTES,
        maxLines: MAX_IGNORE_VIEW_LINES,
        maxCols,
        setRawText: setIgnoreRawText,
        setLoading: setIgnoreLoading,
        setTooLarge: setIgnoreTooLarge,
      }),
    [loadFullTextWithBudget, maxCols],
  );

  const loadFullRichText = useCallback(
    (targetDocId: number, docInfo: TextDocumentInfo | null) =>
      loadFullTextWithBudget(targetDocId, docInfo, {
        maxBytes: MAX_RICH_TEXT_BYTES,
        maxLines: MAX_RICH_TEXT_LINES,
        maxCols,
        setRawText: setRichRawText,
        setLoading: setRichLoading,
        setTooLarge: setRichTooLarge,
      }),
    [loadFullTextWithBudget, maxCols],
  );

  const ensureRichTextLoaded = useCallback(async () => {
    if (richRawText !== null || richTooLarge) return;
    if (
      info &&
      info.file_size <= MAX_RICH_TEXT_BYTES &&
      info.indexing_complete &&
      startLine === 0 &&
      lines.length >= info.total_lines &&
      !lines.some((l) => l.truncated)
    ) {
      setRichTooLarge(false);
      setRichLoading(false);
      setRichRawText(lines.map((l) => l.text).join('\n'));
      return;
    }
    await loadFullRichText(docId, info);
  }, [docId, info, lines, loadFullRichText, richRawText, richTooLarge, startLine]);

  const resetRichViewsForDocSwitch = useCallback(
    (
      restoredMdTocOpen: boolean,
      restoredMdWidthMode: MarkdownWidthMode,
      restoredMdReaderAnchor: MarkdownReaderAnchor | null,
      restoredMdChunkedMode = false,
      restoredCodeOutlineOpen = false,
    ) => {
      pendingLoadsRef.current.clear();
      cancelMarkdownRequest();
      setMarkdownHtml('');
      setMdTocOpen(restoredMdTocOpen);
      setMdWidthMode(restoredMdWidthMode);
      setMdChunkedMode(restoredMdChunkedMode);
      setMdReaderHitCount(0);
      setMdReaderHitIdx(0);
      mdReaderAnchorRef.current = restoredMdReaderAnchor;
      anchorSyncedLineRef.current = null;
      setMdReaderAnchor(restoredMdReaderAnchor);
      setMdRestore(null);
      setJsonRawText(null);
      setJsonLoading(false);
      setJsonTooLarge(false);
      setIgnoreRawText(null);
      setIgnoreLoading(false);
      setIgnoreTooLarge(false);
      setRichRawText(null);
      setRichLoading(false);
      setRichTooLarge(false);
      setCodeOutlineOpen(restoredCodeOutlineOpen);
      codeOutlineOpenRef.current = restoredCodeOutlineOpen;
    },
    [cancelMarkdownRequest],
  );

  /**
   * Requests the rendered HTML while the viewer is still reading its first source page, so
   * both travel at the same time. A failed request resolves to an empty page.
   */
  const prefetchMarkdownHtml = useCallback(
    (targetDocId: number): Promise<string | null> =>
      fetchMarkdownHtml(targetDocId).catch(() => ''),
    [fetchMarkdownHtml],
  );

  const hydrateRichViewsOnInit = useCallback(
    async (opts: {
      docId: number;
      docInfo: TextDocumentInfo;
      effectiveMode: TextViewMode;
      restoredMode: TextViewMode;
      isIgnoreTab: boolean;
      /** Saved shared position (not clamped to the source view's scroll range). */
      restoredStartLine: number;
      /** Spot requested by the link that opened this document (`#heading`), if any. */
      pendingFragment: string | null;
      targetStart: number;
      respLines: TextLineSlice[];
      respTotalLines: number;
      respIndexingComplete: boolean;
      /** Rendered HTML requested ahead of time (see `prefetchMarkdownHtml`). */
      markdownHtml?: Promise<string | null>;
      isCancelled: () => boolean;
    }) => {
      const {
        docId: initDocId,
        docInfo,
        effectiveMode,
        restoredMode,
        isIgnoreTab,
        restoredStartLine,
        pendingFragment,
        targetStart,
        respLines,
        respTotalLines,
        respIndexingComplete,
        markdownHtml: prefetchedHtml,
        isCancelled,
      } = opts;
      if (effectiveMode === 'markdown' && docInfo.is_markdown) {
        const target: MarkdownReaderTarget = pendingFragment
          ? { kind: 'fragment', href: `#${encodeURIComponent(pendingFragment)}` }
          : readerTargetForLine(restoredStartLine, mdReaderAnchorRef.current);
        // The source view starts at the clamped line; it mirrors the restored anchor.
        if (target.kind === 'anchor') anchorSyncedLineRef.current = targetStart;
        const html = await (prefetchedHtml ?? fetchMarkdownHtml(initDocId)).catch(() => '');
        if (html === null || isCancelled()) return;
        enterReaderAt(target);
        setMarkdownHtml(html);
        bumpMarkdownRevision();
        setViewMode('markdown');
      }
      if (effectiveMode === 'ignore_rules' && isIgnoreTab) {
        setViewMode('ignore_rules');
        if (
          docInfo.file_size <= MAX_IGNORE_VIEW_BYTES &&
          respIndexingComplete &&
          targetStart === 0 &&
          respLines.length >= respTotalLines &&
          !respLines.some((l) => l.truncated)
        ) {
          setIgnoreTooLarge(false);
          setIgnoreLoading(false);
          setIgnoreRawText(respLines.map((l) => l.text).join('\n'));
        } else {
          void loadFullIgnoreText(initDocId, docInfo);
        }
      }
      const loadedRichForReader =
        effectiveMode === 'config_view' ||
        effectiveMode === 'xml_tree' ||
        effectiveMode === 'prose_reader';
      if (loadedRichForReader) {
        if (
          docInfo.file_size <= MAX_RICH_TEXT_BYTES &&
          respIndexingComplete &&
          targetStart === 0 &&
          respLines.length >= respTotalLines &&
          !respLines.some((l) => l.truncated)
        ) {
          setRichTooLarge(false);
          setRichLoading(false);
          setRichRawText(respLines.map((l) => l.text).join('\n'));
        } else {
          void loadFullRichText(initDocId, docInfo);
        }
      }
      if (restoredMode === 'json_tree') {
        void loadFullJsonText(initDocId, docInfo);
      }
      if (codeOutlineOpenRef.current && !loadedRichForReader) {
        void loadFullRichText(initDocId, docInfo);
      }
    },
    [
      bumpMarkdownRevision,
      enterReaderAt,
      fetchMarkdownHtml,
      loadFullIgnoreText,
      loadFullJsonText,
      loadFullRichText,
      setViewMode,
    ],
  );

  const reloadRichViewsOnEncodingChange = useCallback(
    async (targetDocId: number, updated: TextDocumentInfo): Promise<boolean> => {
      setJsonRawText(null);
      setIgnoreRawText(null);
      setRichRawText(null);
      if (viewMode === 'markdown' && updated.is_markdown) {
        // Line numbers survive a re-decode, so the reader returns to the same place.
        const anchor = readerProbeRef.current?.() ?? mdReaderAnchorRef.current;
        const html = await fetchMarkdownHtml(targetDocId);
        if (html === null) return true;
        if (anchor) requestMdRestore({ kind: 'anchor', anchor });
        setMarkdownHtml(html);
        bumpMarkdownRevision();
        return true;
      }
      if (viewMode === 'json_tree') {
        await loadFullJsonText(targetDocId, updated);
        return true;
      }
      if (viewMode === 'ignore_rules') {
        await loadFullIgnoreText(targetDocId, updated);
        return true;
      }
      if (
        viewMode === 'config_view' ||
        viewMode === 'xml_tree' ||
        viewMode === 'prose_reader'
      ) {
        await loadFullRichText(targetDocId, updated);
        return true;
      }
      if (codeOutlineOpen) {
        void loadFullRichText(targetDocId, updated);
      }
      return false;
    },
    [
      bumpMarkdownRevision,
      codeOutlineOpen,
      fetchMarkdownHtml,
      loadFullIgnoreText,
      loadFullJsonText,
      loadFullRichText,
      requestMdRestore,
      viewMode,
    ],
  );

  const handleToggleMarkdown = useCallback(async (accept: () => boolean) => {
    if (viewMode === 'markdown') {
      if (!accept()) return;
      cancelMarkdownRequest();
      syncPositionFromReader();
      needsScrollSyncRef.current = true;
      setViewMode('source');
      return;
    }
    // Enter at the source view's current line (or the exact reader spot if it is unchanged).
    const target = readerTargetForLine(
      startLine,
      mdReaderAnchorRef.current,
      anchorSyncedLineRef.current,
    );
    let html: string | null;
    try {
      html = await fetchMarkdownHtml(docId);
    } catch {
      return;
    }
    if (html === null || !accept()) return;
    enterReaderAt(target);
    setMarkdownHtml(html);
    bumpMarkdownRevision();
    setViewMode('markdown');
  }, [
    bumpMarkdownRevision,
    cancelMarkdownRequest,
    docId,
    enterReaderAt,
    fetchMarkdownHtml,
    needsScrollSyncRef,
    setViewMode,
    startLine,
    syncPositionFromReader,
    viewMode,
  ]);

  const onContentChangedRef = useRef(onContentChanged);
  onContentChangedRef.current = onContentChanged;
  const startLineRef = useRef(startLine);
  startLineRef.current = startLine;

  const canPollMarkdown = Boolean(info && !info.gzip);
  // Picks up edits saved by another program while the rendered view is in front: checked
  // periodically and whenever the window regains focus; the reading position is kept.
  useEffect(() => {
    if (viewMode !== 'markdown' || !canPollMarkdown) return;
    const unregisterOwner = registerExternalChangeOwner(docId, 'markdown_refresh');
    const origin = Symbol('markdown_refresh');
    let active = true;
    let polling = false;
    let pendingRefresh = false;
    const refresh = async () => {
      const anchor = readerProbeRef.current?.() ?? mdReaderAnchorRef.current;
      const html = await fetchMarkdownHtml(docId);
      if (!active || html === null) {
        pendingRefresh = true;
        return;
      }
      pendingRefresh = false;
      // Saved again without a visible change: keep the rendered page as it is, but
      // still signal the revision — the change may sit beyond the preview cap,
      // where only the chunked reader would otherwise keep serving stale blocks.
      if (html === markdownHtmlRef.current) {
        bumpMarkdownRevision();
        return;
      }
      // Edited content may shift blocks: an anchor that no longer matches falls back to its line.
      requestMdRestore(
        anchor ? { kind: 'anchor', anchor } : { kind: 'line', line: startLineRef.current },
      );
      setMarkdownHtml(html);
      bumpMarkdownRevision();
    };
    const unsubscribePoll = subscribeTextTailPoll((pollDocId, resp, pollOrigin) => {
      if (!active || pollDocId !== docId || pollOrigin === origin || resp.kind === 'unchanged') {
        return;
      }
      pendingRefresh = true;
      void refresh().catch(() => {
        pendingRefresh = true;
      });
    });
    const poll = async () => {
      if (!active || polling) return;
      if (document.visibilityState !== 'visible' || !document.hasFocus()) return;
      polling = true;
      try {
        const resp = await engineClient.textPollTail(docId);
        if (!active) return;
        publishTextTailPoll(docId, resp, origin);
        if (resp.kind === 'unchanged' && !pendingRefresh) return;
        if (resp.kind !== 'unchanged') onContentChangedRef.current?.(resp);
        await refresh();
      } catch {
        // A failed check/refresh is retried on the next tick; the adopted
        // source version is not lost because pendingRefresh survives.
        pendingRefresh = true;
      } finally {
        polling = false;
      }
    };
    const timer = window.setInterval(() => void poll(), MARKDOWN_AUTO_REFRESH_MS);
    const onFocus = () => void poll();
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onFocus);
    return () => {
      active = false;
      window.clearInterval(timer);
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onFocus);
      unsubscribePoll();
      unregisterOwner();
    };
  }, [bumpMarkdownRevision, docId, fetchMarkdownHtml, requestMdRestore, viewMode, canPollMarkdown]);

  const handleToggleJsonTree = useCallback(async () => {
    if (viewMode === 'json_tree') {
      needsScrollSyncRef.current = true;
      setViewMode('source');
      return;
    }
    setViewMode('json_tree');
    await loadFullJsonText(docId, info);
  }, [docId, info, loadFullJsonText, needsScrollSyncRef, setViewMode, viewMode]);

  const handleToggleIgnoreRules = useCallback(async () => {
    if (viewMode === 'ignore_rules') {
      needsScrollSyncRef.current = true;
      setViewMode('source');
      return;
    }
    setViewMode('ignore_rules');
    await loadFullIgnoreText(docId, info);
  }, [docId, info, loadFullIgnoreText, needsScrollSyncRef, setViewMode, viewMode]);

  const handleToggleRichMode = useCallback(
    async (target: 'config_view' | 'xml_tree' | 'prose_reader') => {
      if (viewMode === target) {
        needsScrollSyncRef.current = true;
        setViewMode('source');
        return;
      }
      setViewMode(target);
      await ensureRichTextLoaded();
    },
    [ensureRichTextLoaded, needsScrollSyncRef, setViewMode, viewMode],
  );

  const handleToggleCodeOutline = useCallback(async () => {
    if (codeOutlineOpen) {
      setCodeOutlineOpen(false);
      return;
    }
    setCodeOutlineOpen(true);
    await ensureRichTextLoaded();
  }, [codeOutlineOpen, ensureRichTextLoaded]);

  return {
    markdownHtml,
    markdownRevision,
    mdTocOpen,
    setMdTocOpen,
    mdWidthMode,
    setMdWidthMode,
    mdChunkedMode,
    setMdChunkedMode,
    mdPrintRef,
    mdReaderHitCount,
    setMdReaderHitCount,
    mdReaderHitIdx,
    setMdReaderHitIdx,
    mdReaderAnchor,
    mdReaderAnchorRef,
    mdRestore,
    enterReaderAt,
    readerProbeRef,
    handleReaderAnchorChange,
    syncPositionFromReader,
    jsonRawText,
    jsonLoading,
    jsonTooLarge,
    ignoreRawText,
    ignoreLoading,
    ignoreTooLarge,
    richRawText,
    richLoading,
    richTooLarge,
    codeOutlineOpen,
    setCodeOutlineOpen,
    isJsonFile,
    isIgnoreDoc,
    configFormat,
    isXmlDoc,
    resetRichViewsForDocSwitch,
    prefetchMarkdownHtml,
    hydrateRichViewsOnInit,
    reloadRichViewsOnEncodingChange,
    handleToggleMarkdown,
    handleToggleJsonTree,
    handleToggleIgnoreRules,
    handleToggleRichMode,
    handleToggleCodeOutline,
  };
}
