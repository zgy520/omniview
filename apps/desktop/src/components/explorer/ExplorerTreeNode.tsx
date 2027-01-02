import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { IconChevronRight, IconFolderFilled, IconStar } from '../Icons';
import {
  isAncestorDirectoryUri,
  sameDirectoryUri,
  VOLUMES_URI,
} from './directoryUri';
import type { TreeNodeOptions } from './ExplorerSidebar';
import { togglePinned, updateQuickAccess } from './quickAccess';
import type { ChildListing } from './useExplorerTree';

export interface ExplorerTreeNodeProps {
  nodeUri: string;
  label: string;
  depth: number;
  options?: TreeNodeOptions;
  currentUri: string;
  treeExpanded: ReadonlySet<string>;
  treeChildren: ReadonlyMap<string, ChildListing | null>;
  pinnedUris: readonly string[];
  onNavigate: (targetUri: string) => void;
  onToggleNode: (nodeUri: string) => void;
  onRefreshNode: (nodeUri: string) => void;
}

export function ExplorerTreeNode({
  nodeUri,
  label,
  depth,
  options,
  currentUri,
  treeExpanded,
  treeChildren,
  pinnedUris,
  onNavigate,
  onToggleNode,
  onRefreshNode,
}: ExplorerTreeNodeProps): ReactNode {
  const { t } = useTranslation('common');
  const expandable = options?.expandable !== false;
  const expanded = expandable && treeExpanded.has(nodeUri);
  const children = treeChildren.get(nodeUri);
  const active = sameDirectoryUri(nodeUri, currentUri);
  const ancestor = isAncestorDirectoryUri(nodeUri, currentUri);
  const isPinned = pinnedUris.some((p) => sameDirectoryUri(p, nodeUri));
  const canPin = nodeUri !== VOLUMES_URI;
  const tooltip = options?.tooltip ?? label;

  return (
    <div key={nodeUri} data-explorer-node className="min-w-0">
      <div
        data-active={active || undefined}
        data-ancestor={ancestor || undefined}
        data-file-folder={nodeUri}
        className="ov-explorer-nav-item group/node flex min-w-0 items-center gap-0.5"
      >
        {expandable ? (
          <button
            type="button"
            aria-label={t(expanded ? 'explorer.collapse' : 'explorer.expand')}
            aria-description={label}
            aria-expanded={expanded}
            data-testid={`explorer-tree-toggle-${nodeUri}`}
            onClick={() => onToggleNode(nodeUri)}
            className={`shrink-0 rounded p-1 text-[var(--ov-muted)] transition-opacity hover:bg-[var(--ov-surface-hover)] hover:text-[var(--ov-fg)] focus-visible:opacity-100 ${
              expanded || active ? 'opacity-100' : 'opacity-45 group-hover/node:opacity-100'
            }`}
          >
            <IconChevronRight
              size={10}
              className={`ov-dir-glyph transition-transform duration-150 ${expanded ? 'rotate-90' : ''}`}
            />
          </button>
        ) : (
          <span aria-hidden="true" className="inline-block w-5 shrink-0" />
        )}
        <div className="flex min-w-0 flex-1 flex-col py-1 pe-1.5">
          <div className="flex min-w-0 items-center gap-1.5">
            <button
              type="button"
              title={tooltip}
              data-tree-link
              aria-expanded={expandable ? expanded : undefined}
              aria-current={active ? 'page' : undefined}
              onClick={() => onNavigate(nodeUri)}
              onDoubleClick={() => {
                if (expandable) onToggleNode(nodeUri);
              }}
              onKeyDown={(e) => {
                if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
                const node = e.currentTarget.closest('[data-explorer-node]');
                if (['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(e.key)) {
                  const links = [...(node?.closest('nav')?.querySelectorAll<HTMLButtonElement>('[data-tree-link]') ?? [])];
                  const index = links.indexOf(e.currentTarget);
                  const target = e.key === 'Home' ? 0 : e.key === 'End' ? links.length - 1 :
                    index + (e.key === 'ArrowUp' ? -1 : 1);
                  e.preventDefault();
                  links[target]?.focus();
                  return;
                }
                if (!expandable) return;
                const rtl = document.documentElement.dir === 'rtl';
                const openKey = rtl ? 'ArrowLeft' : 'ArrowRight';
                const closeKey = rtl ? 'ArrowRight' : 'ArrowLeft';
                if (e.key === openKey) {
                  e.preventDefault();
                  if (!expanded) onToggleNode(nodeUri);
                  else node?.querySelector<HTMLButtonElement>('.ov-explorer-tree-branch [data-tree-link]')?.focus();
                } else if (e.key === closeKey) {
                  e.preventDefault();
                  if (expanded) onToggleNode(nodeUri);
                  else node?.parentElement?.closest('[data-explorer-node]')?.querySelector<HTMLButtonElement>('[data-tree-link]')?.focus();
                }
              }}
              className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 text-start"
            >
              <span
                className={`shrink-0 ${
                  active
                    ? 'text-[var(--ov-log-info)]'
                    : ancestor
                      ? 'text-[var(--ov-log-info)]/80'
                      : depth > 0
                        ? 'text-[var(--ov-syn-number)]'
                        : 'text-[var(--ov-muted)]'
                }`}
              >
                {options?.icon ?? <IconFolderFilled size={13} />}
              </span>
              <span className="min-w-0 flex-1 truncate">{label}</span>
              {options?.badge && (
                <span className="ov-num shrink-0 rounded bg-[var(--ov-surface)] px-1 py-0 font-mono text-[9.5px] font-medium text-[var(--ov-muted)]">
                  {options.badge}
                </span>
              )}
              {ancestor && !active && (
                <span
                  aria-hidden="true"
                  className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--ov-log-info)]"
                />
              )}
            </button>
            {canPin && (
              <button
                type="button"
                aria-label={t(isPinned ? 'explorer.unpin_directory' : 'explorer.pin_directory')}
                title={t(isPinned ? 'explorer.unpin_directory' : 'explorer.pin_directory')}
                onClick={(e) => {
                  e.stopPropagation();
                  updateQuickAccess((state) => togglePinned(state, nodeUri));
                }}
                className={`shrink-0 cursor-pointer rounded p-0.5 transition-opacity hover:bg-[var(--ov-surface-hover)] focus-visible:opacity-100 group-focus-within/node:opacity-100 group-hover/node:opacity-100 ${
                  isPinned
                    ? 'text-amber-500 opacity-100'
                    : 'text-[var(--ov-muted)] opacity-0 hover:text-amber-500'
                }`}
              >
                <IconStar size={11} />
              </button>
            )}
          </div>
          {options?.subtitleBar}
        </div>
      </div>
      {expanded && (
        <div aria-busy={children === undefined} className="ov-explorer-tree-branch flex flex-col gap-0.5 pt-0.5">
          {children === undefined ? (
            <div className="px-2 py-0.5 text-[11px] text-[var(--ov-muted)]">{t('explorer.loading')}</div>
          ) : children === null ? (
            <div className="flex min-w-0 flex-wrap items-center gap-1 px-2 text-[11px] text-[var(--ov-muted)]">
              <span className="min-w-0 wrap-anywhere">{t('explorer.error')}</span>
              <button
                type="button"
                data-testid="explorer-tree-retry"
                className="ov-btn-ghost"
                onClick={() => onRefreshNode(nodeUri)}
              >
                {t('explorer.retry')}
              </button>
            </div>
          ) : children.items.length === 0 ? (
            <div className="px-2 py-0.5 text-[11px] text-[var(--ov-muted)]">{t('explorer.empty')}</div>
          ) : (
            children.items.map((child) => (
              <ExplorerTreeNode
                key={child.uri}
                nodeUri={child.uri}
                label={child.name}
                depth={depth + 1}
                currentUri={currentUri}
                treeExpanded={treeExpanded}
                treeChildren={treeChildren}
                pinnedUris={pinnedUris}
                onNavigate={onNavigate}
                onToggleNode={onToggleNode}
                onRefreshNode={onRefreshNode}
              />
            ))
          )}
          {children?.incomplete && (
            <span className="min-w-0 wrap-anywhere px-2 text-[11px] text-[var(--ov-muted)]">
              {t('explorer.search_incomplete')}
            </span>
          )}
        </div>
      )}
    </div>
  );
}
