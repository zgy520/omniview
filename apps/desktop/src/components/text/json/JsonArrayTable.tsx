import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useTransientHint } from '../../../hooks/useTransientHint';
import { useInlineLimit } from '../structuredViewPrefs';
import { stringifyAst, type JsonAstNode } from '../utils/jsonAst';
import {
  astSerializedByteLength,
  compactAstPreview,
  cutInline,
  effectiveInlineLimit,
  NON_VIRTUALIZED_INLINE_LIMIT_MAX,
  type InlineCut,
} from '../utils/jsonValueFormat';
import { InlineLimitControl, ValueSizeBadge } from './InlineLimitControl';

interface JsonArrayTableProps {
  arrayNode: JsonAstNode;
  titlePath: string;
  onBackToTree: () => void;
}

const MAX_TABLE_ROWS = 500;

function formatCellValue(node: JsonAstNode | undefined): string {
  if (!node) return '';
  switch (node.kind) {
    case 'string':
      return node.stringValue ?? '';
    case 'number':
      return node.rawNumber ?? '';
    case 'boolean':
      return node.boolValue ? 'true' : 'false';
    case 'null':
      return 'null';
    case 'array':
    case 'object':
      return stringifyAst(node, { indent: 0 });
  }
}

/**
 * Text a cell shows, built only up to `limit` characters: nested objects / arrays are
 * serialized with the bounded previewer instead of in full for every rendered cell.
 */
function cellDisplay(node: JsonAstNode | undefined, limit: number): InlineCut {
  if (!node) return { text: '', truncated: false };
  if (node.kind === 'object' || node.kind === 'array') return compactAstPreview(node, limit);
  return cutInline(formatCellValue(node), limit);
}

export function JsonArrayTable({ arrayNode, titlePath, onBackToTree }: JsonArrayTableProps) {
  const { t } = useTranslation('common');
  // Every row of the table is rendered (no virtualization), so cells are capped below the
  // largest selectable limit.
  const cellLimit = effectiveInlineLimit(useInlineLimit(), NON_VIRTUALIZED_INLINE_LIMIT_MAX);
  const [selected, setSelected] = useState<{ row: number; col: string; value: string } | null>(
    null,
  );
  const [copied, showCopied] = useTransientHint<true>(1200);

  const items = arrayNode.items ?? [];
  const visibleItems = useMemo(() => items.slice(0, MAX_TABLE_ROWS), [items]);

  const columns = useMemo(() => {
    const seen = new Set<string>();
    const ordered: string[] = [];
    for (const item of visibleItems.slice(0, 200)) {
      if (item.kind !== 'object' || !item.entries) continue;
      for (const entry of item.entries) {
        if (!seen.has(entry.key)) {
          seen.add(entry.key);
          ordered.push(entry.key);
        }
      }
    }
    return ordered;
  }, [visibleItems]);

  const handleCopyCell = () => {
    if (!selected) return;
    void navigator.clipboard?.writeText(selected.value);
    showCopied(true);
  };

  return (
    <div data-testid="json-array-table" className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="flex flex-wrap items-center gap-2 border-b border-[var(--ov-border)] bg-[var(--ov-chrome)] px-3 py-1.5 text-xs">
        <button
          type="button"
          data-testid="json-table-back-btn"
          onClick={onBackToTree}
          className="ov-btn-ghost h-6 px-2 text-[11px]"
        >
          ← {t('text_viewer.json_back_to_tree')}
        </button>
        <span className="min-w-0 break-all font-mono text-[11px] font-semibold text-[var(--ov-fg)]">
          {titlePath}
        </span>
        <span className="ov-num text-[11px] text-[var(--ov-muted)]">
          {t('text_viewer.json_items_count', { count: items.length })}
        </span>
        <InlineLimitControl viewMax={NON_VIRTUALIZED_INLINE_LIMIT_MAX} />
        {selected && (
          <>
            <span className="ov-divider" />
            <span
              title={`[${selected.row}].${selected.col}`}
              className="ov-num min-w-0 max-w-64 truncate rounded bg-[var(--ov-surface)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--ov-muted)]"
            >
              [{selected.row}].{selected.col}
            </span>
            {/* `basis-48` (not a zero basis): wraps to its own toolbar line instead of being
                squeezed to a few pixels when the line is nearly full. */}
            <span
              data-testid="json-table-cell-value"
              className="min-w-0 grow basis-48 truncate font-mono text-[11px] text-[var(--ov-fg)]"
              title={selected.value}
            >
              {selected.value}
            </span>
            <button
              type="button"
              data-testid="json-table-copy-cell-btn"
              onClick={handleCopyCell}
              className="ov-btn-ghost h-5 px-2 text-[10px]"
            >
              {copied ? t('text_viewer.json_copied') : t('text_viewer.csv_copy_cell')}
            </button>
          </>
        )}
      </div>

      {/* Cells follow the inline rule: values up to the limit are shown in full on one line
          and the table scrolls horizontally; longer values are cut and size-marked. */}
      <div data-testid="json-table-scroller" className="min-h-0 flex-1 overflow-auto">
        <table className="w-full border-collapse text-start text-xs">
          <thead className="sticky top-0 z-10 bg-[var(--ov-surface)] shadow-[0_1px_0_var(--ov-border)]">
            <tr>
              <th className="w-12 border-e border-[var(--ov-border)] px-2 py-1.5 text-end font-mono text-[10px] text-[var(--ov-muted)]">
                #
              </th>
              {columns.map((col) => {
                const head = cutInline(col, cellLimit);
                return (
                  <th
                    key={col}
                    className="whitespace-nowrap border-e border-[var(--ov-border)] px-2.5 py-1.5 text-start font-mono text-[11px] font-semibold text-[var(--ov-fg)]"
                    title={col}
                  >
                    {head.text}
                    {head.truncated && '…'}
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {visibleItems.map((item, rIdx) => {
              const map = new Map<string, JsonAstNode>();
              if (item.kind === 'object' && item.entries) {
                for (const e of item.entries) map.set(e.key, e.value);
              }
              return (
                <tr
                  key={rIdx}
                  className="border-b border-[var(--ov-border-subtle)] hover:bg-[var(--ov-surface)]"
                >
                  <td className="ov-num border-e border-[var(--ov-border)] bg-[var(--ov-surface)]/70 px-2 py-1 text-end font-mono text-[11px] text-[var(--ov-muted)]">
                    {rIdx}
                  </td>
                  {columns.map((col) => {
                    const node = map.get(col);
                    const shown = cellDisplay(node, cellLimit);
                    const isSel = selected?.row === rIdx && selected.col === col;
                    return (
                      <td
                        key={col}
                        data-testid={`json-table-cell-${rIdx}-${col}`}
                        onClick={() =>
                          setSelected({ row: rIdx, col, value: formatCellValue(node) })
                        }
                        className={`cursor-pointer whitespace-nowrap border-e border-[var(--ov-border-subtle)] px-2.5 py-1 font-mono text-[11px] ${
                          isSel
                            ? 'bg-[var(--ov-accent-soft)] ring-1 ring-inset ring-[var(--ov-fg)]/45'
                            : ''
                        }`}
                      >
                        {shown.truncated && node && (
                          <ValueSizeBadge
                            testId={`json-table-size-${rIdx}-${col}`}
                            shownChars={shown.text.length}
                            totalBytes={astSerializedByteLength(node)}
                          />
                        )}
                        {shown.text}
                        {shown.truncated && '…'}
                      </td>
                    );
                  })}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
