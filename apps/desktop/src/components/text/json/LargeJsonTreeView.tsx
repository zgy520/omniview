import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { engineClient } from '../../../services/engineClient';
import type { JsonLazyChild, TextJsonChildrenResponse } from '../../../types/engine';
import { useInlineLimit } from '../structuredViewPrefs';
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

  // This tree renders every loaded row (no virtualization), so rows are capped below the
  // largest selectable limit.
  const rowLimit = effectiveInlineLimit(useInlineLimit(), NON_VIRTUALIZED_INLINE_LIMIT_MAX);
  const rowLimitRef = useRef(rowLimit);
  rowLimitRef.current = rowLimit;
  /** Bumped whenever the shown document changes; late re-reads compare against it. */
  const generationRef = useRef(0);

  const flashCopied = (label: string) => {
    setCopiedMsg(label);
    window.setTimeout(() => setCopiedMsg((cur) => (cur === label ? null : cur)), 1400);
  };

  useEffect(() => {
    let cancelled = false;
    generationRef.current += 1;
    const previewChars = rowLimitRef.current;
    setRootLoading(true);
    setBranches({});
    setExpandedKeys(new Set(['$']));
    setSelectedPath([]);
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
    };
  }, [docId]);

  const loadMoreBranch = useCallback(
    async (branchKey: string, startByte: number, endByte: number, offset: number) => {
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
          const childPointer = formatJsonPointer(childSegments);
          const isContainer = child.kind === 'object' || child.kind === 'array';
          const isOpen = expandedKeys.has(childPath);
          const isBracketActive = isContainer && isOpen && hoveredContainerPath === childPath;
          // Inline rule: show the value in full up to `rowLimit` characters on its single
          // row; beyond that cut it and flag the row with the value's size in the file.
          const shown = cutInline(child.preview, rowLimit);
          const isCut = shown.truncated || child.preview_truncated === true;
          const showsValueText = !isContainer || !isOpen;

          return (
            <div key={`${childPath}-${child.start_byte}`}>
              <div
                data-testid={`lazy-json-node-${childPath}`}
                onClick={() => {
                  setSelectedPath(childSegments);
                  if (isContainer) toggleNode(childPath, child);
                }}
                onMouseEnter={() => {
                  if (isContainer && isOpen) setHoveredContainerPath(childPath);
                }}
                onMouseLeave={() => {
                  if (isContainer) {
                    setHoveredContainerPath((cur) => (cur === childPath ? null : cur));
                  }
                }}
                style={{ paddingInlineStart: `${depth * 16 + 8}px` }}
                className="group flex cursor-pointer items-baseline whitespace-nowrap rounded px-1 py-0.5 hover:bg-[var(--ov-surface)]"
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
                  className="sticky end-0 ms-2 inline-flex shrink-0 items-center gap-1 rounded bg-[var(--ov-bg)] ps-1 opacity-0 transition-opacity group-hover:opacity-100"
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
                    childPath,
                    childSegments,
                    child.start_byte,
                    child.end_byte,
                    depth + 1,
                  )}
                  <div
                    data-testid={`lazy-json-close-${childPath}`}
                    onMouseEnter={() => setHoveredContainerPath(childPath)}
                    onMouseLeave={() =>
                      setHoveredContainerPath((cur) => (cur === childPath ? null : cur))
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
              data-testid={`lazy-load-more-${branchKey}`}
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

      {/* Rows are single-line: values within the inline limit are shown in full and the body
          scrolls horizontally when a row is wider than the window. */}
      <div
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
