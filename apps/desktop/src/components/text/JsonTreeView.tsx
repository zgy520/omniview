import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useStructuredSurface, type SourcePoint } from './structuredBookmarks';
import { useExcerptItem } from './textExcerpt';
import { useTranslation } from 'react-i18next';
import { DISMISS_PRIORITY, registerDismissible } from '../../utils/shortcut';
import {
  detectSemanticHint,
  formatJsonPath,
  formatJsonPointer,
  isObjectArrayNode,
  parseJsonLosslessTolerant,
  stringifyAst,
  tryParseEmbeddedJson,
  type JsonAstNode,
  type JsonPathSegment,
} from './utils/jsonAst';
import { ContextMenu, MenuGroup } from '../ContextMenu';
import { useTransientHint } from '../../hooks/useTransientHint';
import { evaluateJsonPath } from './utils/jsonPath';
import {
  astSerializedByteLength,
  compactAstPreview,
  cutInline,
  stringLiteralDisplay,
  type InlineCut,
} from './utils/jsonValueFormat';
import { InlineLimitControl, ValueSizeBadge } from './json/InlineLimitControl';
import { FileContextMenuActions, type ViewerFileContextActions } from '../FileContextMenuActions';
import { JsonArrayTable } from './json/JsonArrayTable';
import { LargeJsonTreeView } from './json/LargeJsonTreeView';
import { useInlineLimit } from './structuredViewPrefs';

import { IconClose } from '../Icons';

interface JsonTreeViewProps {
  docId: number;
  fileSize: number;
  rawJson: string | null;
  loading: boolean;
  tooLarge: boolean;
  fontSize: number;
  contentRevision?: number;
  onSwitchToSource: () => void;
  onJumpToSourceLine?: (zeroBasedLine: number) => void;
  fileActions?: ViewerFileContextActions;
}

interface VisibleTreeRow {
  rowKey: string;
  path: string;
  pointer: string;
  segments: JsonPathSegment[];
  parentPath: string | null;
  name: string | number | null;
  node: JsonAstNode;
  depth: number;
  isContainer: boolean;
  childCount: number;
  expanded: boolean;
  embeddedRoot: JsonAstNode | null;
  embeddedExpanded: boolean;
  isShowMore?: { containerPath: string; remaining: number };
  closingBrace?: { char: '}' | ']'; ownerPath: string };
}

interface NodeContextMenuState {
  x: number;
  y: number;
  row: VisibleTreeRow;
}

const INITIAL_PAGE_SIZE = 200;
const OVERSCAN_ROWS = 12;

/**
 * Compact one-line previews of collapsed containers, cached per AST node so scrolling the
 * virtualized tree does not rebuild them on every frame. Nodes are immutable after parsing.
 */
const compactPreviewCache = new WeakMap<JsonAstNode, { limit: number; cut: InlineCut }>();

function compactPreviewFor(node: JsonAstNode, limit: number): InlineCut {
  const cached = compactPreviewCache.get(node);
  if (cached && cached.limit === limit) return cached.cut;
  const cut = compactAstPreview(node, limit);
  compactPreviewCache.set(node, { limit, cut });
  return cut;
}

interface AstMatchBudget {
  steps: number;
  exhausted: boolean;
}

function astMatchesNeedle(
  name: string | number | null,
  node: JsonAstNode,
  needle: string,
  budget: AstMatchBudget = { steps: 0, exhausted: false },
): boolean {
  if (!needle) return true;
  if (budget.steps > 2000) {
    budget.exhausted = true;
    return false;
  }
  budget.steps += 1;
  if (name !== null && String(name).toLowerCase().includes(needle)) return true;
  switch (node.kind) {
    case 'string':
      return (node.stringValue ?? '').toLowerCase().includes(needle);
    case 'number':
      return (node.rawNumber ?? '').toLowerCase().includes(needle);
    case 'boolean':
      return (node.boolValue ? 'true' : 'false').includes(needle);
    case 'null':
      return 'null'.includes(needle);
    case 'array':
      return (node.items ?? []).some((item, idx) => astMatchesNeedle(idx, item, needle, budget));
    case 'object':
      return (node.entries ?? []).some((e) => astMatchesNeedle(e.key, e.value, needle, budget));
  }
}

function collectContainerPaths(
  node: JsonAstNode,
  segments: JsonPathSegment[],
  depth: number,
  maxDepth: number,
  out: Set<string>,
) {
  if (depth >= maxDepth) return;
  const path = formatJsonPath(segments);
  if (node.kind === 'object' && node.entries && node.entries.length > 0) {
    out.add(path);
    for (const entry of node.entries) {
      collectContainerPaths(entry.value, [...segments, entry.key], depth + 1, maxDepth, out);
    }
  } else if (node.kind === 'array' && node.items && node.items.length > 0) {
    out.add(path);
    for (let i = 0; i < node.items.length; i += 1) {
      collectContainerPaths(node.items[i], [...segments, i], depth + 1, maxDepth, out);
    }
  }
}

function collectSubtreePaths(node: JsonAstNode, segments: JsonPathSegment[], out: Set<string>) {
  const path = formatJsonPath(segments);
  if (node.kind === 'object' && node.entries) {
    out.add(path);
    for (const entry of node.entries) {
      collectSubtreePaths(entry.value, [...segments, entry.key], out);
    }
  } else if (node.kind === 'array' && node.items) {
    out.add(path);
    for (let i = 0; i < node.items.length; i += 1) {
      collectSubtreePaths(node.items[i], [...segments, i], out);
    }
  }
}

export function JsonTreeView({
  docId,
  fileSize,
  rawJson,
  loading,
  tooLarge,
  fontSize,
  contentRevision,
  onSwitchToSource,
  onJumpToSourceLine,
  fileActions,
}: JsonTreeViewProps) {
  const { t } = useTranslation('common');
  const inlineLimit = useInlineLimit();
  const [filterInput, setFilterInput] = useState('');
  const [expandedPaths, setExpandedPaths] = useState<Set<string>>(() => new Set(['$']));
  const [embeddedExpandedPaths, setEmbeddedExpandedPaths] = useState<Set<string>>(() => new Set());
  const [pageLimits, setPageLimits] = useState<Record<string, number>>({});
  const [selectedPath, setSelectedPath] = useState<string>('$');
  const [selectedNode, setSelectedNode] = useState<JsonAstNode | null>(null);
  const [copiedNotice, showCopied] = useTransientHint<string>(1500);
  const excerptItem = useExcerptItem();
  const [repairsOpen, setRepairsOpen] = useState(false);
  const [copyMenuOpen, setCopyMenuOpen] = useState(false);
  const [nodeMenu, setNodeMenu] = useState<NodeContextMenuState | null>(null);
  const [tableScope, setTableScope] = useState<{ path: string; node: JsonAstNode } | null>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(480);
  const [hoveredContainerPath, setHoveredContainerPath] = useState<string | null>(null);

  const treeScrollRef = useRef<HTMLDivElement | null>(null);
  const copyMenuRef = useRef<HTMLDivElement | null>(null);
  const nodeMenuRef = useRef<HTMLDivElement | null>(null);

  const parsed = useMemo(() => {
    if (tooLarge || rawJson === null) return null;
    return parseJsonLosslessTolerant(rawJson);
  }, [rawJson, tooLarge]);

  // Initialize default depth-2 expansion whenever document changes
  useEffect(() => {
    setTableScope(null);
    setEmbeddedExpandedPaths(new Set());
    setPageLimits({});
    setSelectedPath('$');
    setSelectedNode(null);
    setHoveredContainerPath(null);
    setScrollTop(0);
    if (parsed && parsed.ok) {
      const next = new Set<string>();
      collectContainerPaths(parsed.root, [], 0, 2, next);
      setExpandedPaths(next);
    } else {
      setExpandedPaths(new Set(['$']));
    }
  }, [parsed]);

  // Track virtual scroll container height
  useEffect(() => {
    const el = treeScrollRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver((entries) => {
      const h = entries[0]?.contentRect.height;
      if (h && h > 0) setViewportHeight(h);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [parsed, tableScope]);

  // Dismiss copy menu and node context menu on outside mousedown or Escape
  useEffect(() => {
    if (!copyMenuOpen && !nodeMenu) return;
    const onMouseDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (copyMenuOpen && !(target && copyMenuRef.current?.contains(target))) {
        setCopyMenuOpen(false);
      }
      if (nodeMenu && !(target && nodeMenuRef.current?.contains(target))) {
        setNodeMenu(null);
      }
    };
    window.addEventListener('mousedown', onMouseDown);
    const unregisterCopy = copyMenuOpen
      ? registerDismissible(DISMISS_PRIORITY.POPOVER, () => {
          setCopyMenuOpen(false);
          return true;
        })
      : undefined;
    const unregisterNode = nodeMenu
      ? registerDismissible(DISMISS_PRIORITY.CONTEXT_MENU, () => {
          setNodeMenu(null);
          return true;
        })
      : undefined;
    return () => {
      window.removeEventListener('mousedown', onMouseDown);
      unregisterCopy?.();
      unregisterNode?.();
    };
  }, [copyMenuOpen, nodeMenu]);

  const trimmedQuery = filterInput.trim();
  const isJsonPathMode = trimmedQuery.startsWith('$');
  const filterNeedle = isJsonPathMode ? '' : trimmedQuery.toLowerCase();

  const jsonPathResult = useMemo(() => {
    if (!isJsonPathMode || !parsed || !parsed.ok) return null;
    return evaluateJsonPath(parsed.root, trimmedQuery);
  }, [isJsonPathMode, parsed, trimmedQuery]);

  // Flatten AST into virtualizable rows
  const { visibleRows, filterTruncated } = useMemo<{
    visibleRows: VisibleTreeRow[];
    filterTruncated: boolean;
  }>(() => {
    if (!parsed || !parsed.ok) return { visibleRows: [], filterTruncated: false };

    if (isJsonPathMode && jsonPathResult && !jsonPathResult.error) {
      const out: VisibleTreeRow[] = [];
      const pushNode = (
        node: JsonAstNode,
        name: string | number | null,
        segments: JsonPathSegment[],
        parentPath: string | null,
        depth: number,
        rowKeyPrefix: string,
      ) => {
        const path = formatJsonPath(segments);
        const pointer = formatJsonPointer(segments);
        const isContainer = node.kind === 'object' || node.kind === 'array';
        const childCount =
          node.kind === 'object'
            ? (node.entries?.length ?? 0)
            : node.kind === 'array'
              ? (node.items?.length ?? 0)
              : 0;
        const expanded = isContainer && expandedPaths.has(path);
        const embeddedRoot =
          node.kind === 'string' && node.stringValue
            ? tryParseEmbeddedJson(node.stringValue)
            : null;
        const embeddedExpanded = embeddedRoot !== null && embeddedExpandedPaths.has(path);

        out.push({
          rowKey: `${rowKeyPrefix}:${path}`,
          path,
          pointer,
          segments,
          parentPath,
          name,
          node,
          depth,
          isContainer,
          childCount,
          expanded,
          embeddedRoot,
          embeddedExpanded,
        });

        if (isContainer && expanded && childCount > 0) {
          const limit = pageLimits[path] ?? INITIAL_PAGE_SIZE;
          if (node.kind === 'object' && node.entries) {
            const shown = node.entries.slice(0, limit);
            for (const entry of shown) {
              pushNode(entry.value, entry.key, [...segments, entry.key], path, depth + 1, rowKeyPrefix);
            }
            if (node.entries.length > shown.length) {
              out.push({
                rowKey: `${rowKeyPrefix}:${path}:__more`,
                path: `${path}:__more`,
                pointer,
                segments,
                parentPath: path,
                name: null,
                node,
                depth: depth + 1,
                isContainer: false,
                childCount: 0,
                expanded: false,
                embeddedRoot: null,
                embeddedExpanded: false,
                isShowMore: { containerPath: path, remaining: node.entries.length - shown.length },
              });
            }
          } else if (node.kind === 'array' && node.items) {
            const shown = node.items.slice(0, limit);
            for (let idx = 0; idx < shown.length; idx += 1) {
              pushNode(shown[idx], idx, [...segments, idx], path, depth + 1, rowKeyPrefix);
            }
            if (node.items.length > shown.length) {
              out.push({
                rowKey: `${rowKeyPrefix}:${path}:__more`,
                path: `${path}:__more`,
                pointer,
                segments,
                parentPath: path,
                name: null,
                node,
                depth: depth + 1,
                isContainer: false,
                childCount: 0,
                expanded: false,
                embeddedRoot: null,
                embeddedExpanded: false,
                isShowMore: { containerPath: path, remaining: node.items.length - shown.length },
              });
            }
          }
          out.push({
            rowKey: `${rowKeyPrefix}:${path}:__close`,
            path: `${path}:__close`,
            pointer,
            segments,
            parentPath,
            name: null,
            node,
            depth,
            isContainer: false,
            childCount: 0,
            expanded: false,
            embeddedRoot: null,
            embeddedExpanded: false,
            closingBrace: { char: node.kind === 'array' ? ']' : '}', ownerPath: path },
          });
        }
      };

      jsonPathResult.matches.slice(0, 500).forEach((m, idx) => {
        pushNode(m.node, m.path, m.segments, null, 0, `jp-${idx}`);
      });
      return { visibleRows: out, filterTruncated: false };
    }

    const out: VisibleTreeRow[] = [];
    let filterTruncated = false;
    const visit = (
      node: JsonAstNode,
      name: string | number | null,
      segments: JsonPathSegment[],
      parentPath: string | null,
      depth: number,
      rowKeyPrefix: string,
    ) => {
      const path = formatJsonPath(segments);
      const pointer = formatJsonPointer(segments);
      const isContainer = node.kind === 'object' || node.kind === 'array';
      const childCount =
        node.kind === 'object'
          ? (node.entries?.length ?? 0)
          : node.kind === 'array'
            ? (node.items?.length ?? 0)
            : 0;
      const expanded = isContainer && (filterNeedle.length > 0 || expandedPaths.has(path));
      const embeddedRoot =
        node.kind === 'string' && node.stringValue
          ? tryParseEmbeddedJson(node.stringValue)
          : null;
      const embeddedExpanded = embeddedRoot !== null && embeddedExpandedPaths.has(path);

      out.push({
        rowKey: `${rowKeyPrefix}:${path}`,
        path,
        pointer,
        segments,
        parentPath,
        name,
        node,
        depth,
        isContainer,
        childCount,
        expanded,
        embeddedRoot,
        embeddedExpanded,
      });

      if (embeddedRoot && embeddedExpanded) {
        if (embeddedRoot.kind === 'object' && embeddedRoot.entries) {
          for (const entry of embeddedRoot.entries.slice(0, INITIAL_PAGE_SIZE)) {
            visit(
              entry.value,
              entry.key,
              [...segments, entry.key],
              path,
              depth + 1,
              `${rowKeyPrefix}:emb`,
            );
          }
        } else if (embeddedRoot.kind === 'array' && embeddedRoot.items) {
          embeddedRoot.items.slice(0, INITIAL_PAGE_SIZE).forEach((item, idx) => {
            visit(item, idx, [...segments, idx], path, depth + 1, `${rowKeyPrefix}:emb`);
          });
        }
      }

      if (!isContainer || !expanded || childCount === 0) return;

      const limit = pageLimits[path] ?? INITIAL_PAGE_SIZE;
      if (node.kind === 'object' && node.entries) {
        const filtered = filterNeedle
          ? node.entries.filter((e) => {
              const budget: AstMatchBudget = { steps: 0, exhausted: false };
              const matched = astMatchesNeedle(e.key, e.value, filterNeedle, budget);
              if (budget.exhausted) filterTruncated = true;
              return matched;
            })
          : node.entries;
        const shown = filtered.slice(0, limit);
        for (const entry of shown) {
          visit(entry.value, entry.key, [...segments, entry.key], path, depth + 1, rowKeyPrefix);
        }
        if (filtered.length > shown.length) {
          out.push({
            rowKey: `${rowKeyPrefix}:${path}:__more`,
            path: `${path}:__more`,
            pointer,
            segments,
            parentPath: path,
            name: null,
            node,
            depth: depth + 1,
            isContainer: false,
            childCount: 0,
            expanded: false,
            embeddedRoot: null,
            embeddedExpanded: false,
            isShowMore: { containerPath: path, remaining: filtered.length - shown.length },
          });
        }
      } else if (node.kind === 'array' && node.items) {
        const pairs = node.items.map((item, idx) => ({ idx, item }));
        const filtered = filterNeedle
          ? pairs.filter((p) => {
              const budget: AstMatchBudget = { steps: 0, exhausted: false };
              const matched = astMatchesNeedle(p.idx, p.item, filterNeedle, budget);
              if (budget.exhausted) filterTruncated = true;
              return matched;
            })
          : pairs;
        const shown = filtered.slice(0, limit);
        for (const pair of shown) {
          visit(
            pair.item,
            pair.idx,
            [...segments, pair.idx],
            path,
            depth + 1,
            rowKeyPrefix,
          );
        }
        if (filtered.length > shown.length) {
          out.push({
            rowKey: `${rowKeyPrefix}:${path}:__more`,
            path: `${path}:__more`,
            pointer,
            segments,
            parentPath: path,
            name: null,
            node,
            depth: depth + 1,
            isContainer: false,
            childCount: 0,
            expanded: false,
            embeddedRoot: null,
            embeddedExpanded: false,
            isShowMore: { containerPath: path, remaining: filtered.length - shown.length },
          });
        }
      }
      out.push({
        rowKey: `${rowKeyPrefix}:${path}:__close`,
        path: `${path}:__close`,
        pointer,
        segments,
        parentPath,
        name: null,
        node,
        depth,
        isContainer: false,
        childCount: 0,
        expanded: false,
        embeddedRoot: null,
        embeddedExpanded: false,
        closingBrace: { char: node.kind === 'array' ? ']' : '}', ownerPath: path },
      });
    };

    visit(parsed.root, null, [], null, 0, 'root');
    return { visibleRows: out, filterTruncated };
  }, [parsed, isJsonPathMode, jsonPathResult, expandedPaths, embeddedExpandedPaths, pageLimits, filterNeedle]);

  const rowHeight = Math.max(22, Math.round(fontSize * 1.65));
  const keyboardTarget = useRef<{point: SourcePoint; top: number} | null>(null);
  const [pending, setPending] = useState<{point: SourcePoint; current: () => boolean} | null>(null);
  const isOriginal = (row: VisibleTreeRow) => !row.closingBrace && !row.isShowMore && !row.rowKey.startsWith('root:emb') &&
    !(parsed?.ok && parsed.isJsonl && row.node === parsed.root);
  const matches = (node: JsonAstNode, point: SourcePoint) => node.line - 1 === point.line &&
    (point.column == null || node.col - 1 === point.column);
  useStructuredSurface(!!parsed?.ok && !loading && !tooLarge && !tableScope, (point, current) => {
    if (!parsed?.ok) return false;
    keyboardTarget.current = null;
    if (!visibleRows.some(r => isOriginal(r) && matches(r.node, point))) {
      if (trimmedQuery) return false;
      // Node coordinates distinguish duplicate keys even when display paths coincide.
      // Only follow the child preceding this position at each level, in source order.
      const paths = new Set(expandedPaths);
      const limits = {...pageLimits};
      const segments: JsonPathSegment[] = [];
      let node = parsed.root;
      while (!matches(node, point) || (parsed.isJsonl && node === parsed.root)) {
        const path = formatJsonPath(segments);
        const child = (i: number): JsonAstNode | undefined => node.entries?.[i]?.value ?? node.items?.[i];
        let lo = 0, hi = node.entries?.length ?? node.items?.length ?? 0;
        while (lo < hi) {
          const mid = (lo + hi) >>> 1;
          const value = child(mid)!;
          if (value.line - 1 < point.line || (value.line - 1 === point.line && value.col - 1 <= (point.column ?? Infinity))) lo = mid + 1;
          else hi = mid;
        }
        const next = child(lo - 1);
        if (!next || lo > Math.max(5000, limits[path] ?? 0)) return false;
        paths.add(path);
        limits[path] = Math.max(limits[path] ?? INITIAL_PAGE_SIZE, lo);
        segments.push(node.entries?.[lo - 1]?.key ?? lo - 1);
        node = next;
      }
      setExpandedPaths(paths); setPageLimits(limits);
    }
    setPending({point, current});
    return true;
  }, {root: treeScrollRef, scope: trimmedQuery, selected: () => {
    const target = keyboardTarget.current;
    return target && treeScrollRef.current?.scrollTop === target.top ? target.point : null;
  }});
  useLayoutEffect(() => {
    if (!pending) return;
    setPending(null);
    const el = treeScrollRef.current;
    if (!el || !pending.current()) return;
    const idx = visibleRows.findIndex(r => isOriginal(r) && matches(r.node, pending.point));
    if (idx < 0) return;
    const row = visibleRows[idx];
    setSelectedPath(row.path); setSelectedNode(row.node);
    if (visibleRows.length > 200) {
      el.scrollTop = Math.max(0, idx * rowHeight - el.clientHeight / 2);
      setScrollTop(el.scrollTop);
    }
  }, [pending, visibleRows, rowHeight]);
  useEffect(() => { keyboardTarget.current = null; }, [parsed, trimmedQuery]);

  const handleCopy = (text: string, label: string) => {
    void navigator.clipboard?.writeText(text);
    showCopied(label);
  };

  if (tooLarge) {
    return (
      <LargeJsonTreeView
        docId={docId}
        fileSize={fileSize}
        fontSize={fontSize}
        contentRevision={contentRevision}
        onSwitchToSource={onSwitchToSource}
      />
    );
  }

  if (loading) {
    return (
      <div className="flex min-w-0 flex-1 items-center justify-center text-xs text-[var(--ov-muted)]">
        {t('text_viewer.inspector_loading_full')}
      </div>
    );
  }

  if (!parsed || !parsed.ok) {
    const errInfo = parsed && !parsed.ok ? parsed.error : null;
    return (
      <div
        data-testid="json-tree-invalid"
        className="flex min-w-0 flex-1 flex-col items-center justify-center gap-2 p-6 text-center text-xs text-[var(--ov-muted)]"
      >
        <span className="font-medium text-[var(--ov-log-error)]">
          {t('text_viewer.json_invalid')}
        </span>
        {errInfo && (
          <code
            data-testid="json-error-detail"
            className="max-w-xl rounded bg-[var(--ov-surface)] px-2.5 py-1.5 font-mono text-[11px] text-[var(--ov-fg)] wrap-anywhere"
          >
            {t('text_viewer.json_error_location', {
              line: errInfo.line,
              col: errInfo.col,
              message: errInfo.message,
            })}
          </code>
        )}
        <div className="mt-1 flex items-center gap-2">
          {errInfo && onJumpToSourceLine && (
            <button
              type="button"
              data-testid="json-error-jump-btn"
              onClick={() => onJumpToSourceLine(Math.max(0, errInfo.line - 1))}
              className="ov-btn-ghost border border-[var(--ov-border)] px-3 text-[var(--ov-fg)]"
            >
              {t('text_viewer.json_jump_error_line', { line: errInfo.line })}
            </button>
          )}
          <button
            type="button"
            onClick={onSwitchToSource}
            className="ov-btn-ghost border border-[var(--ov-border)] px-3 text-[var(--ov-fg)]"
          >
            {t('text_viewer.mode_source')}
          </button>
        </div>
      </div>
    );
  }

  if (tableScope) {
    return (
      <JsonArrayTable
        arrayNode={tableScope.node}
        titlePath={tableScope.path}
        onBackToTree={() => setTableScope(null)}
      />
    );
  }

  const selectedRowIdx = Math.max(
    0,
    visibleRows.findIndex((r) => r.path === selectedPath && (!selectedNode || selectedNode === r.node)),
  );
  const selectedRow = visibleRows[selectedRowIdx] ?? visibleRows[0] ?? null;

  const ensureRowVisible = (idx: number) => {
    const target = visibleRows[idx];
    setSelectedNode(target?.node ?? null);
    const el = treeScrollRef.current;
    if (!el) return;
    const top = idx * rowHeight;
    const bottom = top + rowHeight;
    const viewH = el.clientHeight || viewportHeight;
    if (top < el.scrollTop) {
      el.scrollTop = top;
      setScrollTop(top);
    } else if (bottom > el.scrollTop + viewH) {
      const nextTop = Math.max(0, bottom - viewH);
      el.scrollTop = nextTop;
      setScrollTop(nextTop);
    }
    keyboardTarget.current = target && isOriginal(target)
      ? {point: {line: target.node.line - 1, column: target.node.col - 1}, top: el.scrollTop} : null;
  };

  const applyDepthLevel = (maxDepth: number) => {
    const next = new Set<string>();
    collectContainerPaths(parsed.root, [], 0, maxDepth, next);
    setExpandedPaths(next);
  };

  const toggleRowExpand = (row: VisibleTreeRow) => {
    if (!row.isContainer) return;
    setExpandedPaths((prev) => {
      const next = new Set(prev);
      if (next.has(row.path)) {
        next.delete(row.path);
      } else {
        next.add(row.path);
      }
      return next;
    });
  };

  const toggleEmbeddedExpand = (path: string) => {
    setEmbeddedExpandedPaths((prev) => {
      const next = new Set(prev);
      if (next.has(path)) {
        next.delete(path);
      } else {
        next.add(path);
      }
      return next;
    });
  };

  const handleTreeKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (visibleRows.length === 0) return;
    if (selectedRow && (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10'))) {
      e.preventDefault();
      const rect = e.currentTarget.getBoundingClientRect();
      setNodeMenu({ x: rect.x + 24, y: rect.y + 24, row: selectedRow });
      return;
    }
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      let nextIdx = selectedRowIdx + 1;
      while (nextIdx < visibleRows.length && visibleRows[nextIdx].closingBrace) {
        nextIdx += 1;
      }
      if (nextIdx < visibleRows.length) {
        setSelectedPath(visibleRows[nextIdx].path);
        ensureRowVisible(nextIdx);
      }
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      let prevIdx = selectedRowIdx - 1;
      while (prevIdx >= 0 && visibleRows[prevIdx].closingBrace) {
        prevIdx -= 1;
      }
      if (prevIdx >= 0) {
        setSelectedPath(visibleRows[prevIdx].path);
        ensureRowVisible(prevIdx);
      }
    } else if (e.key === 'ArrowRight' && selectedRow) {
      e.preventDefault();
      if (selectedRow.isContainer && !selectedRow.expanded) {
        toggleRowExpand(selectedRow);
      } else if (selectedRow.isContainer && selectedRow.expanded && selectedRowIdx + 1 < visibleRows.length) {
        setSelectedPath(visibleRows[selectedRowIdx + 1].path);
        ensureRowVisible(selectedRowIdx + 1);
      }
    } else if (e.key === 'ArrowLeft' && selectedRow) {
      e.preventDefault();
      if (selectedRow.isContainer && selectedRow.expanded) {
        toggleRowExpand(selectedRow);
      } else if (selectedRow.parentPath) {
        const parentIdx = visibleRows.findIndex((r) => r.path === selectedRow.parentPath);
        if (parentIdx >= 0) {
          setSelectedPath(visibleRows[parentIdx].path);
          ensureRowVisible(parentIdx);
        }
      }
    } else if (e.key === 'Enter' && selectedRow && selectedRow.isContainer) {
      e.preventDefault();
      toggleRowExpand(selectedRow);
    } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'c' && selectedRow && !selectedRow.isShowMore) {
      e.preventDefault();
      const serialized =
        selectedRow.node.kind === 'string'
          ? (selectedRow.node.stringValue ?? '')
          : stringifyAst(selectedRow.node, { indent: 2 });
      handleCopy(serialized, selectedRow.path);
    }
  };

  const visibleCount = Math.max(12, Math.ceil(viewportHeight / rowHeight));
  const useVirtual = visibleRows.length > 200;
  const startIdx = useVirtual ? Math.max(0, Math.floor(scrollTop / rowHeight) - OVERSCAN_ROWS) : 0;
  const endIdx = useVirtual
    ? Math.min(visibleRows.length, startIdx + visibleCount + OVERSCAN_ROWS * 2)
    : visibleRows.length;
  const sliceRows = visibleRows.slice(startIdx, endIdx);
  const totalHeight = visibleRows.length * rowHeight;

  const rootIsObjectArray = isObjectArrayNode(parsed.root);
  const selectedIsObjectArray = Boolean(selectedRow && isObjectArrayNode(selectedRow.node));

  const breadcrumbSegments = selectedRow?.segments ?? [];

  return (
    <div data-testid="json-tree-view" className="relative flex min-h-0 min-w-0 flex-1 flex-col">
      {/* Repair / JSONL Banner */}
      {(parsed.repairs.length > 0 || parsed.isJsonl) && (
        <div
          data-testid="json-repair-banner"
          className="flex flex-col border-b border-[var(--ov-border)] bg-[var(--ov-surface)] px-3 py-1 text-[11px]"
        >
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-medium text-[var(--ov-log-warn)]">
              {parsed.isJsonl
                ? t('text_viewer.json_jsonl_banner', { count: parsed.recordCount })
                : t('text_viewer.json_repaired_banner', { count: parsed.repairs.length })}
            </span>
            <button
              type="button"
              data-testid="json-repair-details-toggle"
              onClick={() => setRepairsOpen((o) => !o)}
              className="ov-btn-ghost h-5 px-1.5 text-[10px]"
            >
              {t('text_viewer.json_repair_details')} {repairsOpen ? '▴' : '▾'}
            </button>
            <button
              type="button"
              data-testid="json-copy-repaired-btn"
              onClick={() => handleCopy(stringifyAst(parsed.root, { indent: 2 }), 'repaired')}
              className="ov-btn-ghost ms-auto h-5 px-2 text-[10px]"
            >
              {t('text_viewer.json_copy_repaired')}
            </button>
          </div>
          {repairsOpen && (
            <ul className="mt-1 max-h-28 overflow-y-auto border-t border-[var(--ov-border-subtle)] pt-1 font-mono text-[10px] text-[var(--ov-muted)]">
              {parsed.repairs.map((r, i) => (
                <li key={i} className="flex items-center gap-2 py-0.5">
                  <span className="ov-num">
                    Ln {r.line}:{r.col}
                  </span>
                  <span>{r.detail}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {/* Top JSON Toolbar */}
      <div className="flex flex-wrap items-center gap-1.5 border-b border-[var(--ov-border-subtle)] bg-[var(--ov-chrome)] px-3 py-1.5 text-xs">
        <div className="relative flex items-center">
          <input
            type="text"
            data-testid="json-tree-filter-input"
            value={filterInput}
            onChange={(e) => setFilterInput(e.target.value)}
            placeholder={t('text_viewer.json_filter_placeholder')}
            className="ov-input h-6 w-60 pe-6 text-xs font-mono"
          />
          {filterInput && (
            <button
              type="button"
              onClick={() => setFilterInput('')}
              className="absolute end-1 top-1/2 -translate-y-1/2 px-1 text-xs text-[var(--ov-muted)] hover:text-[var(--ov-fg)]"
            >
              <IconClose size={12} />
            </button>
          )}
        </div>

        {!isJsonPathMode && filterNeedle && filterTruncated && (
          <span
            data-testid="json-tree-filter-truncated"
            role="status"
            className="shrink-0 rounded border border-[var(--ov-border-subtle)] bg-[var(--ov-surface)] px-1.5 py-0.5 text-[10px] text-[var(--ov-warn,var(--ov-muted))]"
          >
            {t('text_viewer.json_filter_truncated')}
          </span>
        )}

        {isJsonPathMode && jsonPathResult && (
          <div className="flex items-center gap-1.5">
            {jsonPathResult.error ? (
              <span className="text-[11px] text-[var(--ov-log-error)]">
                {jsonPathResult.error}
              </span>
            ) : (
              <>
                <span
                  data-testid="json-path-match-count"
                  className="ov-num rounded bg-[var(--ov-accent-soft)] px-1.5 py-0.5 font-mono text-[10px] font-medium text-[var(--ov-fg)]"
                >
                  JSONPath · {jsonPathResult.matches.length}
                  {jsonPathResult.truncated ? '+' : ''}
                </span>
                {jsonPathResult.matches.length > 0 && (
                  <button
                    type="button"
                    data-testid="json-path-copy-btn"
                    onClick={() => {
                      const outNode: JsonAstNode =
                        jsonPathResult.matches.length === 1
                          ? jsonPathResult.matches[0].node
                          : {
                              kind: 'array',
                              line: 1,
                              col: 1,
                              items: jsonPathResult.matches.map((m) => m.node),
                            };
                      handleCopy(stringifyAst(outNode, { indent: 2 }), 'jsonpath');
                    }}
                    className="ov-btn-ghost h-6 px-2 text-[11px]"
                  >
                    {t('text_viewer.json_copy_query_result')}
                  </button>
                )}
              </>
            )}
          </div>
        )}

        {/* Depth Folding Controls */}
        <div className="ov-segmented">
          <button
            type="button"
            data-testid="json-fold-level-1"
            onClick={() => applyDepthLevel(1)}
            className="ov-seg-item px-1.5 font-mono text-[10px]"
          >
            L1
          </button>
          <button
            type="button"
            data-testid="json-fold-level-2"
            onClick={() => applyDepthLevel(2)}
            className="ov-seg-item px-1.5 font-mono text-[10px]"
          >
            L2
          </button>
          <button
            type="button"
            data-testid="json-fold-level-3"
            onClick={() => applyDepthLevel(3)}
            className="ov-seg-item px-1.5 font-mono text-[10px]"
          >
            L3
          </button>
        </div>

        <button
          type="button"
          data-testid="json-expand-all-btn"
          onClick={() => applyDepthLevel(128)}
          className="ov-btn-ghost h-6 px-2 text-[11px]"
        >
          {t('text_viewer.json_expand_all')}
        </button>
        <button
          type="button"
          data-testid="json-collapse-all-btn"
          onClick={() => applyDepthLevel(1)}
          className="ov-btn-ghost h-6 px-2 text-[11px]"
        >
          {t('text_viewer.json_collapse_all')}
        </button>

        {/* Copy Actions */}
        <button
          type="button"
          data-testid="json-pretty-copy-btn"
          onClick={() => handleCopy(stringifyAst(parsed.root, { indent: 2 }), 'pretty')}
          className="ov-btn-ghost h-6 px-2 text-[11px]"
        >
          {t('text_viewer.json_copy_pretty')}
        </button>

        <div ref={copyMenuRef} className="relative">
          <button
            type="button"
            data-testid="json-copy-menu-btn"
            onClick={() => setCopyMenuOpen((o) => !o)}
            className="ov-btn-ghost h-6 px-1.5 text-[11px]"
          >
            ▾
          </button>
          {copyMenuOpen && (
            <div
              data-testid="json-copy-menu-popover"
              role="menu"
              className="ov-popover absolute end-0 top-full z-40 mt-1 flex min-w-44 flex-col gap-0.5 rounded-lg p-1 text-xs"
            >
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  handleCopy(stringifyAst(parsed.root, { indent: 2 }), 'pretty2');
                  setCopyMenuOpen(false);
                }}
                className="ov-menu-item text-start"
              >
                {t('text_viewer.json_copy_pretty')} (2)
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  handleCopy(stringifyAst(parsed.root, { indent: 4 }), 'pretty4');
                  setCopyMenuOpen(false);
                }}
                className="ov-menu-item text-start"
              >
                {t('text_viewer.json_copy_pretty')} (4)
              </button>
              <button
                type="button"
                role="menuitem"
                data-testid="json-copy-minify-btn"
                onClick={() => {
                  handleCopy(stringifyAst(parsed.root, { indent: 0 }), 'minify');
                  setCopyMenuOpen(false);
                }}
                className="ov-menu-item text-start"
              >
                {t('text_viewer.json_copy_minify')}
              </button>
              <button
                type="button"
                role="menuitem"
                data-testid="json-copy-sorted-btn"
                onClick={() => {
                  handleCopy(
                    stringifyAst(parsed.root, { indent: 2, sortKeys: true }),
                    'sorted',
                  );
                  setCopyMenuOpen(false);
                }}
                className="ov-menu-item text-start"
              >
                {t('text_viewer.json_copy_sorted')}
              </button>
            </div>
          )}
        </div>

        {(rootIsObjectArray || selectedIsObjectArray) && (
          <button
            type="button"
            data-testid="json-table-toggle-btn"
            onClick={() => {
              if (selectedIsObjectArray && selectedRow) {
                setTableScope({ path: selectedRow.path, node: selectedRow.node });
              } else {
                setTableScope({ path: '$', node: parsed.root });
              }
            }}
            className="ov-btn-ghost h-6 px-2 text-[11px]"
          >
            {t('text_viewer.json_view_as_table')}
          </button>
        )}

        <InlineLimitControl />

        {copiedNotice && (
          <span
            data-testid="json-copied-toast"
            className="ms-auto rounded bg-[var(--ov-accent-soft)] px-2 py-0.5 text-[11px] font-medium text-[var(--ov-fg)]"
          >
            {t('text_viewer.json_copied')}
          </span>
        )}
      </div>

      {/* Interactive Breadcrumb Bar */}
      <div
        data-testid="json-breadcrumb-bar"
        className="flex shrink-0 items-center gap-1 overflow-x-auto border-b border-[var(--ov-border-subtle)] bg-[var(--ov-bg)] px-3 py-1 font-mono text-[11px] text-[var(--ov-muted)]"
      >
        <button
          type="button"
          onClick={() => {
            setSelectedPath('$');
            ensureRowVisible(0);
          }}
          className="rounded px-1 hover:bg-[var(--ov-surface)] hover:text-[var(--ov-fg)]"
        >
          $
        </button>
        {breadcrumbSegments.map((seg, idx) => {
          const crumbPath = formatJsonPath(breadcrumbSegments.slice(0, idx + 1));
          return (
            <span key={crumbPath} className="flex items-center gap-1">
              <span className="opacity-50">›</span>
              <button
                type="button"
                onClick={() => {
                  setSelectedPath(crumbPath);
                  const rowIdx = visibleRows.findIndex((r) => r.path === crumbPath);
                  if (rowIdx >= 0) ensureRowVisible(rowIdx);
                }}
                className="rounded px-1 hover:bg-[var(--ov-surface)] hover:text-[var(--ov-fg)]"
              >
                {typeof seg === 'number' ? `[${seg}]` : seg}
              </button>
            </span>
          );
        })}
        {selectedRow && !selectedRow.isShowMore && (
          <span className="ms-auto shrink-0 text-[10px] opacity-75">
            Ln {selectedRow.node.line}
          </span>
        )}
      </div>

      {/* Virtualized Keyboard-Navigable Tree Body */}
      <div
        ref={treeScrollRef}
        tabIndex={0}
        onKeyDown={handleTreeKeyDown}
        onScroll={(e) => {
          if (keyboardTarget.current?.top !== e.currentTarget.scrollTop) keyboardTarget.current = null;
          setScrollTop(e.currentTarget.scrollTop);
        }}
        className="ov-text-mono min-h-0 flex-1 overflow-auto p-2 outline-none"
        style={{ fontSize: `${fontSize}px`, lineHeight: `${rowHeight}px` }}
      >
        <div style={useVirtual ? { height: `${totalHeight}px`, position: 'relative' } : undefined}>
          {/* As wide as the widest rendered row, so every row box (selection highlight, pinned
              copy actions) spans the whole horizontal scroll range. */}
          <div
            data-testid="json-tree-rows"
            className="w-max min-w-full"
            style={
              useVirtual ? { transform: `translateY(${startIdx * rowHeight}px)` } : undefined
            }
          >
            {sliceRows.map((row) => {
              const activeBracketPath =
                hoveredContainerPath ??
                (selectedRow?.isContainer && selectedRow.expanded && selectedRow.childCount > 0
                  ? selectedRow.path
                  : null);

              if (row.closingBrace) {
                const { char, ownerPath } = row.closingBrace;
                const isOwnerSelected = ownerPath === selectedPath;
                const isBracketActive = activeBracketPath === ownerPath;
                return (
                  <div
                    key={`${row.rowKey}:${row.node.line}:${row.node.col}`}
                    data-testid={`json-close-${ownerPath}`}
                    data-bm-blocked="true"
                    onClick={() => { setSelectedNode(row.node); setSelectedPath(ownerPath); }}
                    onMouseEnter={() => setHoveredContainerPath(ownerPath)}
                    onMouseLeave={() =>
                      setHoveredContainerPath((cur) => (cur === ownerPath ? null : cur))
                    }
                    style={{
                      height: `${rowHeight}px`,
                      paddingInlineStart: `${row.depth * 16 + 22}px`,
                    }}
                    className={`flex cursor-pointer items-center whitespace-nowrap rounded px-1 text-[var(--ov-muted)] ${
                      isOwnerSelected ? 'bg-[var(--ov-accent-soft)]/50' : 'hover:bg-[var(--ov-surface)]'
                    }`}
                  >
                    <span
                      data-testid={`json-close-bracket-${ownerPath}`}
                      className={isBracketActive ? 'ov-bracket-match px-0.5' : undefined}
                    >
                      {char}
                    </span>
                  </div>
                );
              }

              if (row.isShowMore) {
                const { containerPath, remaining } = row.isShowMore;
                return (
                  <div
                    key={`${row.rowKey}:${row.node.line}:${row.node.col}`}
                    data-bm-blocked="true"
                    style={{
                      height: `${rowHeight}px`,
                      paddingInlineStart: `${row.depth * 16 + 20}px`,
                    }}
                    className="flex items-center"
                  >
                    <button
                      type="button"
                      onClick={() =>
                        setPageLimits((prev) => ({
                          ...prev,
                          [containerPath]: (prev[containerPath] ?? INITIAL_PAGE_SIZE) + INITIAL_PAGE_SIZE,
                        }))
                      }
                      className="ov-btn-ghost h-5 border border-[var(--ov-border)] px-2 text-[11px]"
                    >
                      {t('text_viewer.json_show_more', { count: remaining })}
                    </button>
                  </div>
                );
              }

              const isSelected = row.path === selectedPath && (!selectedNode || selectedNode === row.node);
              const isBracketActive =
                row.isContainer && row.expanded && row.childCount > 0 && activeBracketPath === row.path;
              const hint = detectSemanticHint(row.node);
              // Inline rule: a value is shown in full on its single row up to `inlineLimit`
              // characters; beyond that it is cut and the row is flagged with the value's size.
              const isCollapsedContainer = row.isContainer && !row.expanded && row.childCount > 0;
              const containerPreview = isCollapsedContainer
                ? compactPreviewFor(row.node, inlineLimit)
                : null;
              const stringCut =
                row.node.kind === 'string' ? cutInline(row.node.stringValue ?? '', inlineLimit) : null;
              const cutChars = containerPreview?.truncated
                ? containerPreview.text.length
                : stringCut?.truncated
                  ? stringCut.text.length
                  : null;

              return (
                <div
                  key={`${row.rowKey}:${row.node.line}:${row.node.col}`}
                  data-testid={`json-row-${row.path}`}
                  data-bm-line={isOriginal(row) ? row.node.line - 1 : undefined}
                  data-bm-column={isOriginal(row) ? row.node.col - 1 : undefined}
                  data-bm-blocked={isOriginal(row) ? undefined : true}
                  onClick={() => {
                    keyboardTarget.current = null;
                    setSelectedNode(row.node);
                    setSelectedPath(row.path);
                    if (row.isContainer) toggleRowExpand(row);
                  }}
                  onMouseEnter={() => {
                    if (row.isContainer && row.expanded && row.childCount > 0) {
                      setHoveredContainerPath(row.path);
                    }
                  }}
                  onMouseLeave={() => {
                    if (row.isContainer) {
                      setHoveredContainerPath((cur) => (cur === row.path ? null : cur));
                    }
                  }}
                  onContextMenu={(e) => {
                    setSelectedNode(row.node);
                    e.preventDefault();
                    setSelectedPath(row.path);
                    setNodeMenu({ x: e.clientX, y: e.clientY, row });
                  }}
                  style={{
                    height: `${rowHeight}px`,
                    paddingInlineStart: `${row.depth * 16 + 6}px`,
                  }}
                  className={`group flex cursor-pointer items-center whitespace-nowrap rounded px-1 ${
                    isSelected ? 'bg-[var(--ov-accent-soft)]' : 'hover:bg-[var(--ov-surface)]'
                  }`}
                >
                  <span className="me-1 inline-block w-3 shrink-0 text-center text-[10px] text-[var(--ov-muted)]">
                    {row.isContainer
                      ? row.childCount === 0
                        ? '·'
                        : row.expanded
                          ? '▾'
                          : '▸'
                      : ' '}
                  </span>

                  {row.name !== null && (
                    <span
                      className="me-1 font-medium"
                      style={{
                        color:
                          typeof row.name === 'number' ? 'var(--ov-muted)' : 'var(--ov-syn-type)',
                      }}
                    >
                      {typeof row.name === 'number'
                        ? `[${row.name}]`
                        : isJsonPathMode && row.depth === 0
                          ? row.name
                          : JSON.stringify(row.name)}
                      <span className="text-[var(--ov-muted)]">:</span>
                    </span>
                  )}

                  {cutChars !== null && (
                    <ValueSizeBadge
                      testId={`json-size-${row.path}`}
                      shownChars={cutChars}
                      totalBytes={astSerializedByteLength(row.node)}
                    />
                  )}

                  {row.isContainer ? (
                    <span className="text-[var(--ov-muted)]">
                      <span
                        data-testid={`json-open-bracket-${row.path}`}
                        className={isBracketActive ? 'ov-bracket-match px-0.5' : undefined}
                      >
                        {row.node.kind === 'array' ? '[' : '{'}
                      </span>
                      {(!row.expanded || row.childCount === 0) && (
                        <>
                          {row.childCount > 0 && (
                            <span className="mx-1 text-[11px]">
                              {row.node.kind === 'array'
                                ? t('text_viewer.json_items_count', { count: row.childCount })
                                : t('text_viewer.json_keys_count', { count: row.childCount })}
                            </span>
                          )}
                          {containerPreview && (
                            <span data-testid={`json-preview-${row.path}`}>
                              {containerPreview.truncated
                                ? `${containerPreview.text.slice(1)}…`
                                : containerPreview.text.slice(1, -1)}
                            </span>
                          )}
                          {!containerPreview?.truncated && (row.node.kind === 'array' ? ']' : '}')}
                        </>
                      )}
                    </span>
                  ) : stringCut ? (
                    <span data-testid={`json-value-${row.path}`} style={{ color: 'var(--ov-syn-string)' }}>
                      {stringLiteralDisplay(stringCut)}
                      {stringCut.truncated && '…'}
                    </span>
                  ) : row.node.kind === 'number' ? (
                    <span style={{ color: 'var(--ov-syn-number)' }}>{row.node.rawNumber}</span>
                  ) : row.node.kind === 'boolean' ? (
                    <span style={{ color: 'var(--ov-syn-number)' }}>
                      {row.node.boolValue ? 'true' : 'false'}
                    </span>
                  ) : (
                    <span style={{ color: 'var(--ov-syn-number)' }}>null</span>
                  )}

                  {/* Semantic Badges (Color swatch / Timestamp / Embedded JSON) */}
                  {hint?.kind === 'color' && (
                    <span
                      data-testid="json-color-swatch"
                      title={hint.value}
                      style={{ backgroundColor: hint.value }}
                      className="ms-1.5 inline-block h-3 w-3 shrink-0 rounded-xs border border-[var(--ov-border)]"
                    />
                  )}
                  {hint?.kind === 'timestamp' && (
                    <span
                      data-testid="json-ts-hint"
                      className="ms-1.5 rounded bg-[var(--ov-surface)] px-1 font-sans text-[10px] text-[var(--ov-muted)]"
                    >
                      {hint.iso}
                    </span>
                  )}
                  {row.embeddedRoot && (
                    <button
                      type="button"
                      data-testid={`json-embedded-toggle-${row.path}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        toggleEmbeddedExpand(row.path);
                      }}
                      className={`ms-1.5 rounded border px-1 font-mono text-[9px] font-semibold ${
                        row.embeddedExpanded
                          ? 'border-[var(--ov-fg)] bg-[var(--ov-accent-soft)] text-[var(--ov-fg)]'
                          : 'border-[var(--ov-border)] bg-[var(--ov-surface)] text-[var(--ov-syn-type)]'
                      }`}
                    >
                      {row.embeddedExpanded ? '▾ JSON' : '▸ JSON'}
                    </button>
                  )}

                  {/* Hover Quick Copy Actions: pinned to the visible right edge on rows wider
                      than the window so they stay reachable without scrolling to the row end. */}
                  <span
                    data-testid={`json-actions-${row.path}`}
                    className="sticky end-0 ms-2 inline-flex shrink-0 items-center gap-1 rounded bg-[var(--ov-bg)] ps-1 opacity-0 transition-opacity focus-within:opacity-100 group-focus-within:opacity-100 group-hover:opacity-100"
                  >
                    <button
                      type="button"
                      data-testid={`json-copy-path-${row.path}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        handleCopy(row.path, row.path);
                      }}
                      className="rounded border border-[var(--ov-border-subtle)] bg-[var(--ov-surface)] px-1 text-[10px] text-[var(--ov-muted)] hover:border-[var(--ov-border)] hover:text-[var(--ov-fg)]"
                    >
                      {t('text_viewer.json_copy_path')}
                    </button>
                    <button
                      type="button"
                      data-testid={`json-copy-val-${row.path}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        const serialized =
                          row.node.kind === 'string'
                            ? (row.node.stringValue ?? '')
                            : stringifyAst(row.node, { indent: 2 });
                        handleCopy(serialized, row.path);
                      }}
                      className="rounded border border-[var(--ov-border-subtle)] bg-[var(--ov-surface)] px-1 text-[10px] text-[var(--ov-muted)] hover:border-[var(--ov-border)] hover:text-[var(--ov-fg)]"
                    >
                      {t('text_viewer.json_copy_value')}
                    </button>
                  </span>
                </div>
              );
            })}
          </div>
        </div>
      </div>

      {/* Node Right-Click Context Menu */}
      {nodeMenu && (
        <ContextMenu key={nodeMenu.row.path} menuRef={nodeMenuRef} x={nodeMenu.x} y={nodeMenu.y}
          testId="json-node-context-menu" onClose={() => setNodeMenu(null)}>
          <button
            type="button"
            role="menuitem"
            data-testid="json-ctx-copy-value"
            onClick={() => {
              const n = nodeMenu.row.node;
              const serialized =
                n.kind === 'string' ? (n.stringValue ?? '') : stringifyAst(n, { indent: 2 });
              handleCopy(serialized, 'val');
              setNodeMenu(null);
            }}
            className="ov-menu-item text-start"
          >
            {t('text_viewer.json_copy_value')}
          </button>
          {/* A node inside an embedded JSON string has no position of its own in the file. */}
          {isOriginal(nodeMenu.row) && excerptItem(() => {
            const { name, node } = nodeMenu.row;
            const value = stringifyAst(node, { indent: 2 });
            return typeof name === 'string' && nodeMenu.row.path !== '$' ? `${JSON.stringify(name)}: ${value}` : value;
          }, { line: nodeMenu.row.node.line - 1, column: nodeMenu.row.node.col - 1 }).map((action) => (
            <button
              key={action.id}
              type="button"
              role="menuitem"
              data-testid="json-ctx-excerpt"
              onClick={() => {
                action.run();
                setNodeMenu(null);
              }}
              className="ov-menu-item text-start"
            >
              {action.label}
            </button>
          ))}
          {typeof nodeMenu.row.name === 'string' && (
            <>
              <button
                type="button"
                role="menuitem"
                data-testid="json-ctx-copy-key"
                onClick={() => {
                  handleCopy(String(nodeMenu.row.name), 'key');
                  setNodeMenu(null);
                }}
                className="ov-menu-item text-start"
              >
                {t('text_viewer.json_copy_key')}
              </button>
              <button
                type="button"
                role="menuitem"
                data-testid="json-ctx-copy-kv"
                onClick={() => {
                  const kv = `${JSON.stringify(nodeMenu.row.name)}: ${stringifyAst(nodeMenu.row.node, { indent: 2 })}`;
                  handleCopy(kv, 'kv');
                  setNodeMenu(null);
                }}
                className="ov-menu-item text-start"
              >
                {t('text_viewer.json_copy_kv')}
              </button>
            </>
          )}
          <MenuGroup id="ctx-node-path" label={t('menu.copy_node_path')}>
            <button
              type="button"
              role="menuitem"
              data-testid="json-ctx-copy-path"
              onClick={() => {
                handleCopy(nodeMenu.row.path, 'path');
                setNodeMenu(null);
              }}
              className="ov-menu-item text-start"
            >
              {t('text_viewer.json_copy_path')} ({nodeMenu.row.path})
            </button>
            <button
              type="button"
              role="menuitem"
              data-testid="json-ctx-copy-pointer"
              onClick={() => {
                handleCopy(nodeMenu.row.pointer || '/', 'ptr');
                setNodeMenu(null);
              }}
              className="ov-menu-item text-start"
            >
              {t('text_viewer.json_copy_pointer')}
            </button>
          </MenuGroup>
          {nodeMenu.row.isContainer && (
            <>
              <div className="ov-menu-separator" />
              <button
                type="button"
                role="menuitem"
                data-testid="json-ctx-expand-subtree"
                onClick={() => {
                  setExpandedPaths((prev) => {
                    const next = new Set(prev);
                    collectSubtreePaths(nodeMenu.row.node, nodeMenu.row.segments, next);
                    return next;
                  });
                  setNodeMenu(null);
                }}
                className="ov-menu-item text-start"
              >
                {t('text_viewer.json_expand_subtree')}
              </button>
              <button
                type="button"
                role="menuitem"
                data-testid="json-ctx-collapse-subtree"
                onClick={() => {
                  const sub = new Set<string>();
                  collectSubtreePaths(nodeMenu.row.node, nodeMenu.row.segments, sub);
                  setExpandedPaths((prev) => {
                    const next = new Set(prev);
                    for (const p of sub) next.delete(p);
                    return next;
                  });
                  setNodeMenu(null);
                }}
                className="ov-menu-item text-start"
              >
                {t('text_viewer.json_collapse_subtree')}
              </button>
              {isObjectArrayNode(nodeMenu.row.node) && (
                <button
                  type="button"
                  role="menuitem"
                  data-testid="json-ctx-view-table"
                  onClick={() => {
                    setTableScope({ path: nodeMenu.row.path, node: nodeMenu.row.node });
                    setNodeMenu(null);
                  }}
                  className="ov-menu-item text-start"
                >
                  {t('text_viewer.json_view_as_table')}
                </button>
              )}
            </>
          )}
          {onJumpToSourceLine && (
            <>
              <div className="ov-menu-separator" />
              <button
                type="button"
                role="menuitem"
                data-testid="json-ctx-jump-source"
                onClick={() => {
                  onJumpToSourceLine(Math.max(0, nodeMenu.row.node.line - 1));
                  setNodeMenu(null);
                }}
                className="ov-menu-item text-start"
              >
                {t('text_viewer.jump_to_line', { line: nodeMenu.row.node.line })}
              </button>
            </>
          )}
          {fileActions && (
            <FileContextMenuActions
              {...fileActions}
              onAfterAction={() => setNodeMenu(null)}
              testIds={{
                reload: 'json-ctx-reload',
                reveal: 'json-ctx-reveal-folder',
                openDefault: 'json-ctx-open-default-app',
                copyPath: 'json-ctx-copy-file-path',
              }}
            />
          )}
        </ContextMenu>
      )}
    </div>
  );
}
