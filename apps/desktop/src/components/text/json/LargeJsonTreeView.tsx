import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { engineClient, nextEngineRequestId } from '../../../services/engineClient';
import type {
  JsonLazyChild,
  JsonSearchHit,
  TextJsonChildrenResponse,
  TextJsonSearchResponse,
} from '../../../types/engine';
import { useInlineLimit } from '../structuredViewPrefs';
import { useStructuredSurface } from '../structuredBookmarks';
import { formatJsonPath, formatJsonPointer, type JsonPathSegment } from '../utils/jsonAst';
import {
  cutInline,
  effectiveInlineLimit,
  NON_VIRTUALIZED_INLINE_LIMIT_MAX,
  stringLiteralDisplay,
} from '../utils/jsonValueFormat';
import { InlineLimitControl, ValueSizeBadge } from './InlineLimitControl';

interface LargeJsonTreeViewProps {
  docId: number;
  fileSize: number;
  /** Bumped when document content may have changed (external edit, encoding switch). */
  contentRevision?: number;
  fontSize: number;
  onSwitchToSource: () => void;
}

interface LazyBranchState {
  loading: boolean;
  children: JsonLazyChild[];
  hasMore: boolean;
  nextOffset: number;
  error: string | null;
  /** Byte range of the container this branch lists (0 / 0 for the document root). */
  startByte: number;
  endByte: number;
  /** Smallest character budget any loaded page of this branch was requested with. */
  previewChars: number;
}

const PAGE_SIZE = 200;
/** Largest page the engine serves in one `text.json_inspect_children` call. */
const MAX_ENGINE_PAGE = 500;

export function LargeJsonTreeView({
  docId,
  fileSize,
  contentRevision = 0,
  fontSize,
  onSwitchToSource,
}: LargeJsonTreeViewProps) {
  const { t, i18n } = useTranslation('common');
  const [rootMeta, setRootMeta] = useState<TextJsonChildrenResponse | null>(null);
  const [rootLoading, setRootLoading] = useState(true);
  const [expandedKeys, setExpandedKeys] = useState<Set<string>>(() => new Set(['$']));
  const [branches, setBranches] = useState<Record<string, LazyBranchState>>({});
  const [selectedPath, setSelectedPath] = useState<JsonPathSegment[]>([]);
  const [hoveredContainerPath, setHoveredContainerPath] = useState<string | null>(null);
  const [copiedMsg, setCopiedMsg] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchCaseSensitive, setSearchCaseSensitive] = useState(false);
  const [searchLoading, setSearchLoading] = useState(false);
  const [searchResult, setSearchResult] = useState<TextJsonSearchResponse | null>(null);
  const [highlightedStartByte, setHighlightedStartByte] = useState<number | null>(null);
  const treeBodyRef = useRef<HTMLDivElement | null>(null);

  // This tree renders every loaded row (no virtualization), so rows are capped below the
  // largest selectable limit.
  const rowLimit = effectiveInlineLimit(useInlineLimit(), NON_VIRTUALIZED_INLINE_LIMIT_MAX);
  const rowLimitRef = useRef(rowLimit);
  rowLimitRef.current = rowLimit;
  /** Bumped whenever the shown document changes; late re-reads compare against it. */
  const generationRef = useRef(0);
  /** Bumped whenever the search query/case/document changes; late results compare. */
  const searchGenerationRef = useRef(0);
  /** Request id of the in-flight `text.json_search` call, cancelled on invalidation/unmount. */
  const searchRequestIdRef = useRef(0);
  /** Bumped on each hit jump so a newer click supersedes an older pagination loop. */
  const jumpGenerationRef = useRef(0);
  const cancelInFlightSearch = useCallback(() => {
    const reqId = searchRequestIdRef.current;
    if (reqId > 0) {
      searchRequestIdRef.current = 0;
      void engineClient.requestCancel(reqId);
    }
  }, []);
  const invalidateSearch = useCallback(() => {
    searchGenerationRef.current += 1;
    jumpGenerationRef.current += 1;
    cancelInFlightSearch();
    setSearchResult(null);
    setHighlightedStartByte(null);
    setSearchLoading(false);
  }, [cancelInFlightSearch]);

  const flashCopied = (label: string) => {
    setCopiedMsg(label);
    window.setTimeout(() => setCopiedMsg((cur) => (cur === label ? null : cur)), 1400);
  };

  useEffect(() => {
    let cancelled = false;
    generationRef.current += 1;
    searchGenerationRef.current += 1;
    jumpGenerationRef.current += 1;
    cancelInFlightSearch();
    const previewChars = rowLimitRef.current;
    setRootLoading(true);
    setBranches({});
    setExpandedKeys(new Set(['$']));
    setSelectedPath([]);
    setSearchResult(null);
    setHighlightedStartByte(null);
    setSearchLoading(false);
    void engineClient
      .textJsonInspectChildren(docId, 0, 0, 0, PAGE_SIZE, previewChars)
      .then((res) => {
        if (cancelled) return;
        setRootMeta(res);
        setBranches({
          $: {
            loading: false,
            children: res.children,
            hasMore: res.has_more,
            nextOffset: res.children.length,
            error: res.error,
            startByte: 0,
            endByte: 0,
            previewChars,
          },
        });
      })
      .catch((err) => {
        if (cancelled) return;
        setRootMeta({
          container_kind: 'null',
          start_byte: 0,
          end_byte: 0,
          offset: 0,
          children: [],
          has_more: false,
          is_jsonl: false,
          error: String(err),
        });
      })
      .finally(() => {
        if (!cancelled) setRootLoading(false);
      });
    return () => {
      cancelled = true;
      cancelInFlightSearch();
    };
  }, [docId, fileSize, contentRevision, cancelInFlightSearch]);

  const loadMoreBranch = useCallback(
    async (branchKey: string, startByte: number, endByte: number, offset: number) => {
      const generation = generationRef.current;
      const previewChars = rowLimitRef.current;
      setBranches((prev) => ({
        ...prev,
        [branchKey]: {
          loading: true,
          children: prev[branchKey]?.children ?? [],
          hasMore: prev[branchKey]?.hasMore ?? false,
          nextOffset: offset,
          error: null,
          startByte,
          endByte,
          previewChars: prev[branchKey]?.previewChars ?? previewChars,
        },
      }));
      try {
        const res = await engineClient.textJsonInspectChildren(
          docId,
          startByte,
          endByte,
          offset,
          PAGE_SIZE,
          previewChars,
        );
        if (generationRef.current !== generation) return;
        setBranches((prev) => {
          const existing = offset === 0 ? [] : (prev[branchKey]?.children ?? []);
          const merged = [...existing, ...res.children];
          return {
            ...prev,
            [branchKey]: {
              loading: false,
              children: merged,
              hasMore: res.has_more,
              nextOffset: merged.length,
              error: res.error,
              startByte,
              endByte,
              previewChars:
                offset === 0
                  ? previewChars
                  : Math.min(prev[branchKey]?.previewChars ?? previewChars, previewChars),
            },
          };
        });
      } catch (err) {
        if (generationRef.current !== generation) return;
        setBranches((prev) => ({
          ...prev,
          [branchKey]: {
            loading: false,
            children: prev[branchKey]?.children ?? [],
            hasMore: false,
            nextOffset: offset,
            error: String(err),
            startByte,
            endByte,
            previewChars: prev[branchKey]?.previewChars ?? previewChars,
          },
        }));
      }
    },
    [docId],
  );

  // Raising the inline limit needs longer previews than the loaded rows carry: re-read the
  // already loaded range of each affected branch in place, keeping expansion and position.
  // (Lowering the limit needs no I/O; rows are simply cut shorter.)
  const upgradeBranchPreviews = useCallback(
    async (branchKey: string, branch: LazyBranchState, previewChars: number) => {
      const generation = generationRef.current;
      setBranches((prev) =>
        prev[branchKey] ? { ...prev, [branchKey]: { ...prev[branchKey], loading: true } } : prev,
      );
      const wanted = branch.children.length;
      const fresh: JsonLazyChild[] = [];
      let hasMore = branch.hasMore;
      try {
        while (fresh.length < wanted) {
          const res = await engineClient.textJsonInspectChildren(
            docId,
            branch.startByte,
            branch.endByte,
            fresh.length,
            Math.min(MAX_ENGINE_PAGE, wanted - fresh.length),
            previewChars,
          );
          if (res.children.length === 0) break;
          fresh.push(...res.children);
          hasMore = res.has_more;
        }
      } catch {
        // Keep the rows already shown; they stay cut at their original preview length.
      }
      // The view moved on to another document while this re-read was in flight: its rows
      // belong to the old document and must not touch the new tree.
      if (generationRef.current !== generation) return;
      setBranches((prev) => {
        const current = prev[branchKey];
        if (!current) return prev;
        const sameContainer =
          current.startByte === branch.startByte && current.endByte === branch.endByte;
        const complete =
          sameContainer && fresh.length === wanted && current.children.length === wanted;
        return {
          ...prev,
          [branchKey]: {
            ...current,
            loading: false,
            children: complete ? fresh : current.children,
            hasMore: complete ? hasMore : current.hasMore,
            // Recorded even when the re-read failed so it is not retried in a loop.
            previewChars,
          },
        };
      });
    },
    [docId],
  );

  useEffect(() => {
    for (const [branchKey, branch] of Object.entries(branches)) {
      if (!branch.loading && branch.children.length > 0 && branch.previewChars < rowLimit) {
        void upgradeBranchPreviews(branchKey, branch, rowLimit);
      }
    }
  }, [branches, rowLimit, upgradeBranchPreviews]);

  const toggleNode = (branchKey: string, node: JsonLazyChild) => {
    const next = new Set(expandedKeys);
    if (next.has(branchKey)) {
      next.delete(branchKey);
      setExpandedKeys(next);
      return;
    }
    next.add(branchKey);
    setExpandedKeys(next);
    if (!branches[branchKey]) {
      void loadMoreBranch(branchKey, node.start_byte, node.end_byte, 0);
    }
  };

  const runJsonSearch = useCallback(async () => {
    const q = searchQuery.trim();
    if (!q) {
      cancelInFlightSearch();
      setSearchResult(null);
      setHighlightedStartByte(null);
      return;
    }
    const generation = generationRef.current;
    const searchGeneration = (searchGenerationRef.current += 1);
    cancelInFlightSearch();
    const requestId = nextEngineRequestId();
    searchRequestIdRef.current = requestId;
    const isCurrent = () =>
      generationRef.current === generation && searchGenerationRef.current === searchGeneration;
    setSearchLoading(true);
    try {
      const res = await engineClient.textJsonSearch(docId, q, searchCaseSensitive, 500, requestId);
      if (!isCurrent()) return;
      setSearchResult(res);
    } catch (err) {
      if (!isCurrent()) return;
      setSearchResult({
        query: q,
        matches: [],
        truncated: false,
        cancelled: false,
        error: String(err),
      });
    } finally {
      if (searchRequestIdRef.current === requestId) {
        searchRequestIdRef.current = 0;
      }
      if (isCurrent()) {
        setSearchLoading(false);
      }
    }
  }, [docId, searchQuery, searchCaseSensitive, cancelInFlightSearch]);

  const jumpToSearchHit = useCallback(
    async (hit: JsonSearchHit) => {
      const generation = generationRef.current;
      const jumpGeneration = (jumpGenerationRef.current += 1);
      const isJumpCurrent = () =>
        generationRef.current === generation && jumpGenerationRef.current === jumpGeneration;
      const previewChars = rowLimitRef.current;
      let parentKey = '$';
      let parentStart = 0;
      let parentEnd = 0;
      const nextExpanded = new Set<string>(['$']);
      const segments: JsonPathSegment[] = [];
      const fetchedBranches: Record<string, LazyBranchState> = {};

      for (let depth = 0; depth < hit.path.length; depth += 1) {
        const step = hit.path[depth];
        const seg: JsonPathSegment = step.key !== null ? step.key : step.index;
        segments.push(seg);
        const childKey = `${parentKey}/${step.index}`;

        // Locate child strictly by index so duplicate keys & paginated arrays resolve accurately.
        let branchState = fetchedBranches[parentKey] ?? branches[parentKey];
        let matched = branchState?.children.find((c) => c.index === step.index);
        if (!matched) {
          let offset = branchState?.nextOffset ?? 0;
          const acc: JsonLazyChild[] = [...(branchState?.children ?? [])];
          let hasMore = branchState?.hasMore ?? true;
          while (!matched && hasMore) {
            const pageSize = Math.min(
              MAX_ENGINE_PAGE,
              Math.max(PAGE_SIZE, step.index - offset + 1),
            );
            const res = await engineClient.textJsonInspectChildren(
              docId,
              parentStart,
              parentEnd,
              offset,
              Math.min(MAX_ENGINE_PAGE, pageSize),
              previewChars,
            );
            if (!isJumpCurrent()) return;
            if (res.children.length === 0) break;
            acc.push(...res.children);
            hasMore = res.has_more;
            offset = acc.length;
            matched = res.children.find((c) => c.index === step.index);
            if (res.children[res.children.length - 1].index >= step.index && !matched) {
              break;
            }
          }
          branchState = {
            loading: false,
            children: acc,
            hasMore,
            nextOffset: offset,
            error: null,
            startByte: parentStart,
            endByte: parentEnd,
            previewChars,
          };
          fetchedBranches[parentKey] = branchState;
        }
        if (!matched) break;
        const isLast = depth === hit.path.length - 1;
        if (!isLast && (matched.kind === 'object' || matched.kind === 'array')) {
          nextExpanded.add(childKey);
          parentKey = childKey;
          parentStart = matched.start_byte;
          parentEnd = matched.end_byte;
        }
      }

      if (!isJumpCurrent()) return;
      if (Object.keys(fetchedBranches).length > 0) {
        setBranches((prev) => ({ ...prev, ...fetchedBranches }));
      }
      setExpandedKeys((prev) => {
        const merged = new Set(prev);
        for (const k of nextExpanded) merged.add(k);
        return merged;
      });
      setSelectedPath(segments);
      setHighlightedStartByte(hit.start_byte);
      window.requestAnimationFrame(() => {
        if (!isJumpCurrent()) return;
        const el = treeBodyRef.current?.querySelector(
          `[data-start-byte="${hit.start_byte}"]`,
        );
        if (el && typeof el.scrollIntoView === 'function') {
          el.scrollIntoView({ block: 'center' });
        }
      });
    },
    [branches, docId],
  );

  const handleCopyLazyNode = async (node: JsonLazyChild, pretty: boolean) => {
    const slice = await engineClient.textJsonReadNode(
      docId,
      node.start_byte,
      node.end_byte,
      4 * 1024 * 1024,
    );
    let out = slice.content;
    if (pretty && !slice.truncated && (node.kind === 'object' || node.kind === 'array')) {
      try {
        // Keep raw slice if 64-bit ints might lose precision; otherwise pretty-print
        if (!/\b\d{16,}\b/.test(out)) {
          out = JSON.stringify(JSON.parse(out), null, 2);
        }
      } catch {
        // Keep exact raw slice
      }
    }
    await navigator.clipboard?.writeText(out);
    flashCopied(pretty ? 'pretty' : 'raw');
  };

  const renderChildren = (
    branchKey: string,
    parentSegments: JsonPathSegment[],
    startByte: number,
    endByte: number,
    depth: number,
    branchPath: string = branchKey,
  ): React.ReactNode => {
    const branch = branches[branchKey];
    if (!branch) return null;
    if (branch.loading && branch.children.length === 0) {
      return (
        <div
          style={{ paddingInlineStart: `${depth * 16 + 20}px` }}
          className="py-1 text-[11px] text-[var(--ov-muted)]"
        >
          {t('text_viewer.inspector_loading_full')}
        </div>
      );
    }
    return (
      <div>
        {branch.children.map((child) => {
          const seg: JsonPathSegment = child.key !== null ? child.key : child.index;
          const childSegments = [...parentSegments, seg];
          const childPath = formatJsonPath(childSegments);
          // Internal identity by index: duplicate keys share a display path but
          // must not share expansion/branch state.
          const childKey = `${branchKey}/${child.index}`;
          const childPointer = formatJsonPointer(childSegments);
          const isContainer = child.kind === 'object' || child.kind === 'array';
          const isOpen = expandedKeys.has(childKey);
          const isBracketActive = isContainer && isOpen && hoveredContainerPath === childKey;
          // Inline rule: show the value in full up to `rowLimit` characters on its single
          // row; beyond that cut it and flag the row with the value's size in the file.
          const shown = cutInline(child.preview, rowLimit);
          const isCut = shown.truncated || child.preview_truncated === true;
          const showsValueText = !isContainer || !isOpen;

          return (
            <div key={`${childPath}-${child.start_byte}`}>
              <div
                data-testid={`lazy-json-node-${childPath}`}
                data-start-byte={child.start_byte}
                data-bm-byte={child.start_byte}
                onClick={() => {
                  jumpGenerationRef.current++;
                  setHighlightedStartByte(null);
                  setSelectedPath(childSegments);
                  if (isContainer) toggleNode(childKey, child);
                }}
                onMouseEnter={() => {
                  if (isContainer && isOpen) setHoveredContainerPath(childKey);
                }}
                onMouseLeave={() => {
                  if (isContainer) {
                    setHoveredContainerPath((cur) => (cur === childPath ? null : cur));
                  }
                }}
                style={{ paddingInlineStart: `${depth * 16 + 8}px` }}
                className={`group flex cursor-pointer items-baseline whitespace-nowrap rounded px-1 py-0.5 hover:bg-[var(--ov-surface)] ${
                  highlightedStartByte === child.start_byte ? 'bg-[var(--ov-accent-soft)]' : ''
                }`}
              >
                <span className="me-1 inline-block w-3 shrink-0 text-center text-[10px] text-[var(--ov-muted)]">
                  {isContainer ? (isOpen ? '▾' : '▸') : '·'}
                </span>
                <span
                  className="me-1 font-medium"
                  style={{
                    color: child.key !== null ? 'var(--ov-syn-type)' : 'var(--ov-muted)',
                  }}
                >
                  {child.key !== null ? JSON.stringify(child.key) : `[${child.index}]`}
                  <span className="text-[var(--ov-muted)]">:</span>
                </span>
                {isCut && showsValueText && (
                  <ValueSizeBadge
                    testId={`lazy-json-size-${childPath}`}
                    shownChars={shown.text.length}
                    totalBytes={child.end_byte - child.start_byte}
                  />
                )}
                {isContainer ? (
                  <span data-testid={`lazy-json-value-${childPath}`} className="text-[var(--ov-muted)]">
                    <span className={isBracketActive ? 'ov-bracket-match px-0.5' : undefined}>
                      {isOpen ? (child.kind === 'array' ? '[' : '{') : shown.text}
                    </span>
                    {!isOpen && isCut && '…'}
                  </span>
                ) : child.kind === 'string' ? (
                  <span
                    data-testid={`lazy-json-value-${childPath}`}
                    style={{ color: 'var(--ov-syn-string)' }}
                  >
                    {stringLiteralDisplay({ text: shown.text, truncated: isCut })}
                    {isCut && '…'}
                  </span>
                ) : (
                  <span
                    data-testid={`lazy-json-value-${childPath}`}
                    style={{ color: 'var(--ov-syn-number)' }}
                  >
                    {shown.text}
                    {isCut && '…'}
                  </span>
                )}

                {/* Pinned to the visible right edge on rows wider than the window, so the copy
                    actions stay reachable without scrolling to the end of a long value. */}
                <span
                  data-testid={`lazy-json-actions-${childPath}`}
                  className="sticky end-0 ms-2 inline-flex shrink-0 items-center gap-1 rounded bg-[var(--ov-bg)] ps-1 opacity-0 transition-opacity focus-within:opacity-100 group-focus-within:opacity-100 group-hover:opacity-100"
                >
                  <button
                    type="button"
                    data-testid={`lazy-copy-path-${childPath}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      void navigator.clipboard?.writeText(childPath);
                      flashCopied(childPath);
                    }}
                    className="rounded border border-[var(--ov-border-subtle)] bg-[var(--ov-surface)] px-1 text-[10px] text-[var(--ov-muted)] hover:text-[var(--ov-fg)]"
                  >
                    {t('text_viewer.json_copy_path')}
                  </button>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      void navigator.clipboard?.writeText(childPointer);
                      flashCopied(childPointer);
                    }}
                    className="rounded border border-[var(--ov-border-subtle)] bg-[var(--ov-surface)] px-1 text-[10px] text-[var(--ov-muted)] hover:text-[var(--ov-fg)]"
                  >
                    {t('text_viewer.json_copy_pointer')}
                  </button>
                  <button
                    type="button"
                    data-testid={`lazy-copy-val-${childPath}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      void handleCopyLazyNode(child, true);
                    }}
                    className="rounded border border-[var(--ov-border-subtle)] bg-[var(--ov-surface)] px-1 text-[10px] text-[var(--ov-muted)] hover:text-[var(--ov-fg)]"
                  >
                    {t('text_viewer.json_copy_value')}
                  </button>
                </span>
              </div>
              {isContainer && isOpen && (
                <>
                  {renderChildren(
                    childKey,
                    childSegments,
                    child.start_byte,
                    child.end_byte,
                    depth + 1,
                    childPath,
                  )}
                  <div
                    data-testid={`lazy-json-close-${childPath}`}
                    onMouseEnter={() => setHoveredContainerPath(childKey)}
                    onMouseLeave={() =>
                      setHoveredContainerPath((cur) => (cur === childKey ? null : cur))
                    }
                    style={{ paddingInlineStart: `${depth * 16 + 22}px` }}
                    className="cursor-pointer px-1 py-0.5 text-[var(--ov-muted)] hover:bg-[var(--ov-surface)]"
                  >
                    <span className={isBracketActive ? 'ov-bracket-match px-0.5' : undefined}>
                      {child.kind === 'array' ? ']' : '}'}
                    </span>
                  </div>
                </>
              )}
            </div>
          );
        })}

        {branch.hasMore && (
          <div style={{ paddingInlineStart: `${depth * 16 + 24}px` }} className="py-1">
            <button
              type="button"
              data-testid={`lazy-load-more-${branchPath}`}
              disabled={branch.loading}
              onClick={() =>
                void loadMoreBranch(branchKey, startByte, endByte, branch.nextOffset)
              }
              className="ov-btn-ghost border border-[var(--ov-border)] px-2 text-[11px]"
            >
              {branch.loading
                ? t('text_viewer.inspector_loading_full')
                : t('text_viewer.json_load_more_lazy')}
            </button>
          </div>
        )}
      </div>
    );
  };

  // Recover an unmounted node from the containing byte intervals. Do not use
  // displayed keys (duplicates) or re-run an unbounded full-document search.
  useStructuredSurface(!rootLoading && !!rootMeta && !rootMeta.error, async ({byte}, current) => {
    if (byte == null) return false;
    const jump = ++jumpGenerationRef.current;
    const valid = () => current() && jump === jumpGenerationRef.current;
    let key = '$', start = 0, end = 0;
    const opened: string[] = [];
    const loaded: Record<string, LazyBranchState> = {};
    const path: JsonPathSegment[] = [];
    let budget = 32;
    for (let depth = 0; depth < 128 && valid(); depth++) {
      const cached = branches[key];
      const children = [...(cached?.children ?? [])];
      let more = cached?.hasMore ?? true;
      let match: JsonLazyChild | undefined = children.find(c => c.start_byte <= byte && byte < c.end_byte);
      while (!match && more && budget-- > 0) {
        const result = await engineClient.textJsonInspectChildren(docId, start, end, children.length, PAGE_SIZE, rowLimit);
        if (!valid() || result.error || !result.children.length) return false;
        children.push(...result.children);
        more = result.has_more;
        match = result.children.find(c => c.start_byte <= byte && byte < c.end_byte);
        loaded[key] = {children, loading:false, hasMore:more, nextOffset:children.length, error:null,
          startByte:start, endByte:end, previewChars:rowLimit};
      }
      if (!match) return false;
      opened.push(key);
      path.push(match.key ?? match.index);
      if (match.start_byte === byte) {
        setBranches(prev => ({...prev,...loaded}));
        setExpandedKeys(prev => new Set([...prev,...opened]));
        setSelectedPath(path);
        setHighlightedStartByte(byte);
        return true;
      }
      if (match.kind !== 'object' && match.kind !== 'array') return false;
      key += `/${match.index}`;
      start = match.start_byte; end = match.end_byte;
    }
    return false;
  }, {root:treeBodyRef, lazy:true, scope:`${docId}:${contentRevision}:${fileSize}`});

  if (rootLoading) {
    return (
      <div className="flex min-w-0 flex-1 items-center justify-center text-xs text-[var(--ov-muted)]">
        {t('text_viewer.inspector_loading_full')}
      </div>
    );
  }

  if (rootMeta?.error) {
    return (
      <div
        data-testid="json-large-error"
        className="flex min-w-0 flex-1 flex-col items-center justify-center gap-2 p-6 text-xs text-[var(--ov-muted)]"
      >
        <span className="max-w-full text-[var(--ov-log-error)] wrap-anywhere">
          {rootMeta.error === 'non_utf8_large_json_unsupported'
            ? t('text_viewer.json_non_utf8_too_large', { limit: '16 MiB' })
            : rootMeta.error}
        </span>
        <button
          type="button"
          onClick={onSwitchToSource}
          className="ov-btn-ghost border border-[var(--ov-border)] px-3 text-[var(--ov-fg)]"
        >
          {t('text_viewer.mode_source')}
        </button>
      </div>
    );
  }

  const sizeMb = new Intl.NumberFormat(i18n.language, { maximumFractionDigits: 1 }).format(
    fileSize / (1024 * 1024),
  );

  return (
    <div data-testid="large-json-tree-view" className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="flex flex-wrap items-center gap-2 border-b border-[var(--ov-border-subtle)] bg-[var(--ov-chrome)] px-3 py-1.5 text-xs">
        <span className="rounded bg-[var(--ov-accent-soft)] px-2 py-0.5 font-mono text-[10px] font-semibold text-[var(--ov-fg)]">
          {t('text_viewer.json_streaming_badge', { sizeMb })}
        </span>
        {rootMeta?.is_jsonl && (
          <span className="rounded border border-[var(--ov-border)] bg-[var(--ov-surface)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--ov-fg)]">
            JSONL
          </span>
        )}
        <InlineLimitControl viewMax={NON_VIRTUALIZED_INLINE_LIMIT_MAX} />
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void runJsonSearch();
          }}
          className="flex min-w-0 items-center gap-1"
        >
          <input
            type="text"
            data-testid="large-json-search-input"
            value={searchQuery}
            onChange={(e) => {
              setSearchQuery(e.target.value);
              invalidateSearch();
            }}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.preventDefault();
                setSearchQuery('');
                invalidateSearch();
              }
            }}
            placeholder={t('text_viewer.json_search_placeholder')}
            aria-label={t('text_viewer.json_search_placeholder')}
            className="h-6 w-40 min-w-0 rounded border border-[var(--ov-border)] bg-[var(--ov-bg)] px-2 text-xs text-[var(--ov-fg)] outline-none focus:border-[var(--ov-accent)]"
          />
          <button
            type="button"
            data-testid="large-json-search-case"
            aria-pressed={searchCaseSensitive}
            onClick={() => {
              setSearchCaseSensitive((v) => !v);
              invalidateSearch();
            }}
            title={t('text_viewer.case_toggle')}
            className={`ov-btn-ghost h-6 px-1.5 font-mono text-[10px] ${
              searchCaseSensitive ? 'bg-[var(--ov-accent-soft)] text-[var(--ov-accent)]' : ''
            }`}
          >
            Aa
          </button>
          <button
            type="submit"
            data-testid="large-json-search-btn"
            disabled={searchLoading}
            className="ov-btn-ghost h-6 border border-[var(--ov-border)] px-2 text-[11px]"
          >
            {searchLoading ? '…' : t('text_viewer.json_search_btn')}
          </button>
          {searchResult && (
            <button
              type="button"
              data-testid="large-json-search-clear"
              onClick={() => {
                setSearchQuery('');
                invalidateSearch();
              }}
              className="ov-btn-ghost h-6 px-1.5 text-[11px]"
            >
              ×
            </button>
          )}
        </form>
        <span
          data-testid="large-json-selected-path"
          className="min-w-0 break-all font-mono text-[11px] text-[var(--ov-muted)]"
        >
          {formatJsonPath(selectedPath)}
        </span>
        {copiedMsg && (
          <span className="ms-auto rounded bg-[var(--ov-accent-soft)] px-2 py-0.5 text-[11px] font-medium text-[var(--ov-fg)]">
            {t('text_viewer.json_copied')}
          </span>
        )}
      </div>

      {searchResult && (
        <div
          data-testid="large-json-search-results"
          className="max-h-40 min-w-0 overflow-auto border-b border-[var(--ov-border-subtle)] bg-[var(--ov-surface)] px-3 py-1.5 text-xs"
        >
          {searchResult.error && (
            <div data-testid="large-json-search-error" className="mb-0.5 break-all text-[var(--ov-danger)]">
              {searchResult.error}
            </div>
          )}
          {searchResult.matches.length === 0 && !searchResult.error ? (
            <div className="text-[var(--ov-muted)]">{t('text_viewer.json_search_no_results')}</div>
          ) : searchResult.matches.length > 0 || searchResult.cancelled || searchResult.truncated ? (
            <div className="flex flex-col gap-0.5">
              <div className="mb-0.5 flex flex-wrap items-center gap-2 text-[11px] text-[var(--ov-muted)]">
                {searchResult.matches.length > 0 && (
                  <span>
                    {t('text_viewer.json_search_count', { count: searchResult.matches.length })}
                  </span>
                )}
                {searchResult.cancelled && (
                  <span
                    data-testid="large-json-search-cancelled"
                    className="rounded bg-[var(--ov-accent-soft)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--ov-fg)]"
                  >
                    {t('text_viewer.json_search_cancelled')}
                  </span>
                )}
                {searchResult.truncated && (
                  <span
                    data-testid="large-json-search-truncated"
                    className="rounded bg-[var(--ov-accent-soft)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--ov-fg)]"
                  >
                    {t('text_viewer.json_search_truncated')}
                  </span>
                )}
              </div>
              {searchResult.matches.map((hit, i) => {
                const segs: JsonPathSegment[] = hit.path.map((s) =>
                  s.key !== null ? s.key : s.index,
                );
                return (
                  <button
                    key={`${hit.start_byte}-${i}`}
                    type="button"
                    data-testid={`large-json-search-hit-${i}`}
                    onClick={() => void jumpToSearchHit(hit)}
                    className="flex min-w-0 items-baseline gap-2 rounded px-1.5 py-0.5 text-start hover:bg-[var(--ov-accent-soft)]"
                  >
                    <span className="shrink-0 rounded bg-[var(--ov-chrome)] px-1 text-[10px] text-[var(--ov-muted)]">
                      {hit.match_in === 'key'
                        ? t('text_viewer.json_search_in_key')
                        : t('text_viewer.json_search_in_value')}
                    </span>
                    <span className="min-w-0 shrink break-all font-mono text-[11px] text-[var(--ov-fg)]">
                      {formatJsonPath(segs)}
                    </span>
                    <span className="min-w-0 truncate font-mono text-[11px] text-[var(--ov-muted)]">
                      {hit.preview}
                    </span>
                  </button>
                );
              })}
            </div>
          ) : null}
        </div>
      )}

      {/* Rows are single-line: values within the inline limit are shown in full and the body
          scrolls horizontally when a row is wider than the window. */}
      <div
        ref={treeBodyRef}
        data-testid="large-json-tree-body"
        className="ov-text-mono min-h-0 flex-1 overflow-auto p-3"
        style={{ fontSize: `${fontSize}px`, lineHeight: 1.55 }}
      >
        {/* As wide as the widest row, so every row box (hover highlight, pinned copy actions)
            spans the whole horizontal scroll range. */}
        <div data-testid="large-json-tree-rows" className="w-max min-w-full">
          {rootMeta && !rootMeta.is_jsonl && (rootMeta.container_kind === 'object' || rootMeta.container_kind === 'array') && (
            <div
              onMouseEnter={() => setHoveredContainerPath('$')}
              onMouseLeave={() => setHoveredContainerPath((cur) => (cur === '$' ? null : cur))}
              className="cursor-pointer px-1 py-0.5 text-[var(--ov-muted)]"
            >
              <span className={hoveredContainerPath === '$' ? 'ov-bracket-match px-0.5' : undefined}>
                {rootMeta.container_kind === 'array' ? '[' : '{'}
              </span>
            </div>
          )}
          {renderChildren('$', [], 0, 0, rootMeta && !rootMeta.is_jsonl ? 1 : 0)}
          {rootMeta && !rootMeta.is_jsonl && (rootMeta.container_kind === 'object' || rootMeta.container_kind === 'array') && (
            <div
              data-testid="lazy-json-close-$"
              onMouseEnter={() => setHoveredContainerPath('$')}
              onMouseLeave={() => setHoveredContainerPath((cur) => (cur === '$' ? null : cur))}
              className="cursor-pointer px-1 py-0.5 text-[var(--ov-muted)]"
            >
              <span className={hoveredContainerPath === '$' ? 'ov-bracket-match px-0.5' : undefined}>
                {rootMeta.container_kind === 'array' ? ']' : '}'}
              </span>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
