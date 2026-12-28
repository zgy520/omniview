import { contributeContextMenuItems } from '../../utils/contextMenuContributions';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useTransientHint } from '../../hooks/useTransientHint';
import { useStructuredSurface } from './structuredBookmarks';
import { MAX_EXCERPT_CHARS, useExcerptItem } from './textExcerpt';
import { MAX_XML_NODES, parseXmlDocument, type XmlTreeNode } from './utils/xmlParser';
import { syntaxTokenStyle, tokenizeSyntaxLine } from './utils/syntaxHighlight';

interface XmlTreeViewProps {
  rawText: string | null;
  loading: boolean;
  tooLarge: boolean;
  fontSize: number;
  onSwitchToSource: () => void;
  onJumpToSourceLine: (lineNumber: number) => void;
}

function nodeMatchesQuery(node: XmlTreeNode, q: string): boolean {
  if (node.name.toLowerCase().includes(q)) return true;
  if (node.text.toLowerCase().includes(q)) return true;
  if (node.attrs.some((a) => a.name.toLowerCase().includes(q) || a.value.toLowerCase().includes(q))) {
    return true;
  }
  return false;
}

function filterTree(node: XmlTreeNode, q: string): XmlTreeNode | null {
  const selfMatch = nodeMatchesQuery(node, q);
  if (selfMatch) return node;
  const filteredChildren = node.children
    .map((c) => filterTree(c, q))
    .filter((c): c is XmlTreeNode => c !== null);
  if (filteredChildren.length === 0) return null;
  return { ...node, children: filteredChildren };
}

/** The node as shown in the tree, with its children. Stops once `limit` characters are reached. */
function nodeSource(node: XmlTreeNode, limit: number, indent = ''): string {
  if (node.kind === 'comment') return `${indent}<!-- ${node.text} -->`;
  if (node.kind === 'cdata') return `${indent}<![CDATA[${node.text}]]>`;
  if (node.kind === 'text') return indent + node.text;
  const open = `${indent}<${node.name}${node.attrs.map((a) => ` ${a.name}="${a.value}"`).join('')}`;
  if (node.children.length === 0) {
    return node.inlineText === null ? `${open}/>` : `${open}>${node.inlineText}</${node.name}>`;
  }
  let out = `${open}>`;
  for (const child of node.children) {
    if (out.length >= limit) return out;
    out += `\n${nodeSource(child, limit - out.length, `${indent}  `)}`;
  }
  return `${out}\n${indent}</${node.name}>`;
}

function collectExpandableIds(node: XmlTreeNode, out: Set<string>) {
  if (node.children.length > 0) {
    out.add(node.id);
    for (const c of node.children) collectExpandableIds(c, out);
  }
}

export function XmlTreeView({
  rawText,
  loading,
  tooLarge,
  fontSize,
  onSwitchToSource,
  onJumpToSourceLine,
}: XmlTreeViewProps) {
  const { t } = useTranslation('common');
  const excerptItem = useExcerptItem();
  const [subMode, setSubMode] = useState<'tree' | 'formatted'>('tree');
  const [query, setQuery] = useState('');
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  const [selectedNode, setSelectedNode] = useState<XmlTreeNode | null>(null);
  const [copiedTag, showCopied] = useTransientHint<string>(1200);

  const parsed = useMemo(() => {
    if (rawText === null) return null;
    return parseXmlDocument(rawText);
  }, [rawText]);

  const displayRoot = useMemo(() => {
    if (!parsed?.root) return null;
    const q = query.trim().toLowerCase();
    if (!q) return parsed.root;
    return filterTree(parsed.root, q);
  }, [parsed, query]);

  const bookmarkRoot = useStructuredSurface(subMode === 'tree' && !!parsed?.root?.source && !loading && !tooLarge, ({line,column}) => {
    const path: XmlTreeNode[] = [];
    function find(node: XmlTreeNode): boolean {
      path.push(node);
      if (node.source?.line === line && (column == null || node.source.column === column)) return true;
      if (node.children.some(find)) return true;
      path.pop(); return false;
    }
    if (!displayRoot || !find(displayRoot)) return false;
    setSelectedNode(path.pop()!);
    setCollapsed(prev => { const next = new Set(prev); for (const ancestor of path) next.delete(ancestor.id); return next; });
    return true;
  }, {scope:query});

  const copyText = (key: string, text: string) => {
    void navigator.clipboard?.writeText(text);
    showCopied(key);
  };

  if (tooLarge) {
    return (
      <div
        data-testid="xml-too-large"
        className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center text-sm text-[var(--ov-muted)]"
      >
        <p>{t('text_viewer.xml_too_large')}</p>
        <button
          type="button"
          onClick={onSwitchToSource}
          className="ov-btn-ghost border border-[var(--ov-border)] px-3 py-1 text-xs text-[var(--ov-fg)]"
        >
          {t('text_viewer.mode_source')}
        </button>
      </div>
    );
  }

  if (loading || !parsed) {
    return (
      <div className="flex flex-1 items-center justify-center p-8 text-xs text-[var(--ov-muted)]">
        {t('text_viewer.xml_loading')}
      </div>
    );
  }

  if (parsed.error || !parsed.root) {
    return (
      <div
        data-testid="xml-parse-error"
        className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center text-xs"
      >
        <div className="max-w-lg rounded-lg border border-rose-500/40 bg-rose-500/10 p-4 text-rose-700 dark:text-rose-300">
          <div className="font-semibold">{t('text_viewer.xml_invalid_title')}</div>
          <div data-testid="xml-parse-error-detail" className="mt-1 text-[11px]">
            {parsed.errorLine !== null
              ? parsed.errorColumn !== null
                ? t('text_viewer.xml_parse_error_at_line_col', {
                    line: parsed.errorLine + 1,
                    column: parsed.errorColumn,
                  })
                : t('text_viewer.xml_parse_error_at_line', { line: parsed.errorLine + 1 })
              : t('text_viewer.xml_parse_error_generic')}
          </div>
        </div>
        <button
          type="button"
          onClick={() =>
            parsed.errorLine !== null
              ? onJumpToSourceLine(parsed.errorLine)
              : onSwitchToSource()
          }
          className="ov-btn-ghost border border-[var(--ov-border)] px-3 py-1 text-xs text-[var(--ov-fg)]"
        >
          {t('text_viewer.mode_source')}
        </button>
      </div>
    );
  }

  const activeNode = selectedNode ?? parsed.root;
  const allExpandable = new Set<string>();
  collectExpandableIds(parsed.root, allExpandable);
  const isAllCollapsed =
    allExpandable.size > 0 && Array.from(allExpandable).every((id) => collapsed.has(id));

  const renderNode = (node: XmlTreeNode, depth: number) => {
    const hasChildren = node.children.length > 0;
    const isCollapsed = !query.trim() && collapsed.has(node.id);
    const isSelected = activeNode?.id === node.id;
    const toggle = () => setCollapsed(prev => {
      const next = new Set(prev);
      if (next.has(node.id)) next.delete(node.id);
      else next.add(node.id);
      return next;
    });

    return (
      <div key={node.id}>
        <div
          data-testid={`xml-node-${node.name}`}
          data-bm-line={node.source?.line}
          data-bm-column={node.source?.column}
          data-bm-blocked={node.source ? undefined : true}
          onClick={() => setSelectedNode(node)}
          onContextMenu={() => {
            setSelectedNode(node);
            contributeContextMenuItems([
              { id: 'xml-path', label: t('text_viewer.xml_copy_xpath'), run: () => copyText('xpath', node.xpath) },
              ...excerptItem(() => nodeSource(node, MAX_EXCERPT_CHARS), node.source),
              ...(hasChildren && !query.trim() ? [{ id: 'xml-toggle', label: t(isCollapsed ? 'explorer.expand' : 'explorer.collapse'), run: toggle }] : []),
              { id: 'xml-source', label: t('text_viewer.mode_source'), run: () => node.source ? onJumpToSourceLine(node.source.line) : onSwitchToSource() },
            ]);
          }}
          style={{
            paddingInlineStart: `${depth * 18 + 8}px`,
            fontSize: `${Math.max(12, Math.min(18, fontSize))}px`,
          }}
          className={`flex cursor-pointer items-baseline gap-1.5 rounded px-2 py-0.5 font-mono transition-colors ${
            isSelected ? 'bg-[var(--ov-accent-soft)]' : 'hover:bg-[var(--ov-surface)]'
          }`}
        >
          {hasChildren ? (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                toggle();
              }}
              aria-expanded={!isCollapsed}
              aria-label={node.name ?? node.text}
              className="w-4 shrink-0 text-center text-[10px] text-[var(--ov-muted)]"
            >
              <span className="ov-dir-glyph" aria-hidden="true">{isCollapsed ? '▸' : '▾'}</span>
            </button>
          ) : (
            <span className="inline-block w-4 shrink-0" />
          )}

          {node.kind === 'comment' ? (
            <span className="italic" style={{ color: 'var(--ov-syn-comment)' }}>
              &lt;!-- {node.text} --&gt;
            </span>
          ) : node.kind === 'cdata' ? (
            <span style={{ color: 'var(--ov-syn-string)' }}>&lt;![CDATA[{node.text}]]&gt;</span>
          ) : node.kind === 'text' ? (
            <span className="text-[var(--ov-fg)]">{node.text}</span>
          ) : (
            <span className="flex flex-wrap items-baseline gap-x-1.5">
              <span style={{ color: 'var(--ov-syn-keyword)' }}>&lt;{node.name}</span>
              {node.attrs.map((attr, i) => (
                <span key={i} className="inline-flex items-baseline">
                  <span style={{ color: 'var(--ov-syn-attr)' }}>{attr.name}</span>
                  <span className="text-[var(--ov-muted)]">=</span>
                  <span style={{ color: 'var(--ov-syn-string)' }}>&quot;{attr.value}&quot;</span>
                </span>
              ))}
              {hasChildren ? (
                <>
                  <span style={{ color: 'var(--ov-syn-keyword)' }}>&gt;</span>
                  {isCollapsed && (
                    <span className="rounded bg-[var(--ov-surface)] px-1 text-[10px] text-[var(--ov-muted)]">
                      … {node.children.length}
                    </span>
                  )}
                  {isCollapsed && (
                    <span style={{ color: 'var(--ov-syn-keyword)' }}>&lt;/{node.name}&gt;</span>
                  )}
                </>
              ) : node.inlineText !== null ? (
                <>
                  <span style={{ color: 'var(--ov-syn-keyword)' }}>&gt;</span>
                  <span className="text-[var(--ov-fg)]">{node.inlineText}</span>
                  <span style={{ color: 'var(--ov-syn-keyword)' }}>&lt;/{node.name}&gt;</span>
                </>
              ) : (
                <span style={{ color: 'var(--ov-syn-keyword)' }}>/&gt;</span>
              )}
            </span>
          )}
        </div>

        {hasChildren && !isCollapsed && (
          <div>
            {node.children.map((c) => renderNode(c, depth + 1))}
            <div
              style={{
                paddingInlineStart: `${depth * 18 + 28}px`,
                fontSize: `${Math.max(12, Math.min(18, fontSize))}px`,
                color: 'var(--ov-syn-keyword)',
              }}
              className="px-2 py-0.5 font-mono opacity-80"
            >
              &lt;/{node.name}&gt;
            </div>
          </div>
        )}
      </div>
    );
  };

  return (
    <div data-testid="xml-tree-view" className="flex min-h-0 flex-1 flex-col overflow-hidden">
      {/* Top Toolbar */}
      <div className="flex flex-wrap items-center gap-2 border-b border-[var(--ov-border)] bg-[var(--ov-chrome)] px-3 py-2 text-xs">
        <div className="ov-segmented">
          <button
            type="button"
            data-testid="xml-submode-tree"
            onClick={() => setSubMode('tree')}
            className={`ov-seg-item px-2 text-[11px] ${subMode === 'tree' ? 'bg-[var(--ov-accent-soft)] font-semibold' : ''}`}
          >
            {t('text_viewer.xml_mode_tree')}
          </button>
          <button
            type="button"
            data-testid="xml-submode-formatted"
            onClick={() => setSubMode('formatted')}
            className={`ov-seg-item px-2 text-[11px] ${subMode === 'formatted' ? 'bg-[var(--ov-accent-soft)] font-semibold' : ''}`}
          >
            {t('text_viewer.xml_mode_formatted')}
          </button>
        </div>

        <span className="ov-num font-mono text-[11px] text-[var(--ov-muted)]">
          {t('text_viewer.xml_node_count', { count: parsed.nodeCount })}
        </span>

        <div className="ms-auto flex items-center gap-2">
          {subMode === 'tree' ? (
            <>
              <input
                type="text"
                data-testid="xml-filter-input"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={t('text_viewer.xml_filter_placeholder')}
                className="ov-input h-6 w-48 text-[11px]"
              />
              <button
                type="button"
                onClick={() => setCollapsed(isAllCollapsed ? new Set() : allExpandable)}
                className="ov-btn-ghost text-[11px]"
              >
                {isAllCollapsed
                  ? t('text_viewer.ignore_expand_all')
                  : t('text_viewer.ignore_collapse_all')}
              </button>
            </>
          ) : (
            <button
              type="button"
              data-testid="xml-copy-formatted-btn"
              onClick={() => copyText('fmt', parsed.prettyXml)}
              className="ov-btn-ghost border border-[var(--ov-border)] text-[11px]"
            >
              {copiedTag === 'fmt'
                ? t('text_viewer.json_copied')
                : t('text_viewer.xml_copy_formatted')}
            </button>
          )}
        </div>
      </div>

      {/* Main Content */}
      {parsed.truncated && (
        <div
          data-testid="xml-nodes-truncated"
          className="border-b border-[var(--ov-border)] bg-[var(--ov-surface)] px-3 py-1.5 text-xs text-[var(--ov-fg)]"
        >
          {t('text_viewer.xml_nodes_truncated', { count: MAX_XML_NODES })}
        </div>
      )}
      <div ref={bookmarkRoot} className="min-h-0 flex-1 overflow-auto p-3">
        {subMode === 'tree' ? (
          displayRoot ? (
            renderNode(displayRoot, 0)
          ) : (
            <div className="p-6 text-center text-xs text-[var(--ov-muted)]">
              {t('text_viewer.xml_no_matches')}
            </div>
          )
        ) : (
          <pre
            data-testid="xml-formatted-pre"
            className="ov-text-mono whitespace-pre"
            style={{ fontSize: `${fontSize}px`, lineHeight: `${Math.round(fontSize * 1.6)}px` }}
          >
            {parsed.prettyXml.split('\n').map((line, idx) => (
              <div key={idx} className="flex">
                <span className="ov-num w-12 shrink-0 select-none pe-3 text-end text-xs text-[var(--ov-muted)]/60">
                  {idx + 1}
                </span>
                <span>
                  {tokenizeSyntaxLine(line, 'markup').map((tok, ti) => (
                    <span key={ti} style={syntaxTokenStyle(tok.kind)}>
                      {tok.text}
                    </span>
                  ))}
                </span>
              </div>
            ))}
          </pre>
        )}
      </div>

      {/* Bottom XPath Inspector Bar */}
      {subMode === 'tree' && activeNode && (
        <div
          data-testid="xml-xpath-bar"
          className="flex flex-wrap items-center gap-2 border-t border-[var(--ov-border)] bg-[var(--ov-chrome)] px-3 py-1.5 text-xs"
        >
          <span className="font-semibold text-[11px] text-[var(--ov-muted)]">XPath</span>
          <code
            data-testid="xml-xpath-value"
            className="min-w-0 flex-1 truncate rounded bg-[var(--ov-surface)] px-2 py-0.5 font-mono text-[11px] text-[var(--ov-fg)]"
          >
            {activeNode.xpath}
          </code>
          <button
            type="button"
            data-testid="xml-copy-xpath-btn"
            onClick={() => copyText('xpath', activeNode.xpath)}
            className="ov-btn-ghost text-[11px]"
          >
            {copiedTag === 'xpath'
              ? t('text_viewer.json_copied')
              : t('text_viewer.xml_copy_xpath')}
          </button>
          <button
            type="button"
            onClick={() => activeNode.source ? onJumpToSourceLine(activeNode.source.line) : onSwitchToSource()}
            className="ov-btn-ghost text-[11px]"
          >
            {t('text_viewer.mode_source')}
          </button>
        </div>
      )}
    </div>
  );
}
