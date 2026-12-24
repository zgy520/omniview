import { useState, type CSSProperties, type PointerEvent as ReactPointerEvent } from 'react';
import { useTranslation } from 'react-i18next';
import type { ExplorerSortKey } from '../../generated/core';
import { IconChevronDown } from '../Icons';
import { clampColumnWidth, type ExplorerColumn, type ExplorerColumnWidths } from './displayPrefs';

/** Header and rows read the same variables, so they cannot drift apart. */
export function columnWidthStyle(widths: ExplorerColumnWidths): CSSProperties {
  return {
    '--ov-col-modified': `${widths.modified}px`,
    '--ov-col-kind': `${widths.kind}px`,
    '--ov-col-size': `${widths.size}px`,
  } as CSSProperties;
}

export function ExplorerListHeader({ detailed, sortKey, sortDesc, widths, onSort, onResize, onResizeEnd }: {
  detailed: boolean;
  sortKey: ExplorerSortKey;
  sortDesc: boolean;
  widths: ExplorerColumnWidths;
  onSort: (key: ExplorerSortKey) => void;
  onResize: (column: ExplorerColumn, width: number) => void;
  onResizeEnd: () => void;
}) {
  const { t } = useTranslation('common');
  const [dragging, setDragging] = useState<ExplorerColumn | null>(null);

  const drag = (column: ExplorerColumn, event: ReactPointerEvent) => {
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = widths[column];
    // The handle sits on the leading edge: pulling it outwards widens the column.
    const direction = document.documentElement.dir === 'rtl' ? 1 : -1;
    setDragging(column);
    const move = (e: PointerEvent) =>
      onResize(column, clampColumnWidth(startWidth + (e.clientX - startX) * direction));
    const end = () => {
      setDragging(null);
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', end);
      window.removeEventListener('pointercancel', end);
      onResizeEnd();
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', end);
    window.addEventListener('pointercancel', end);
  };

  const sortButton = (key: ExplorerSortKey, className: string) => (
    <button
      type="button"
      aria-label={t(`explorer.${key}`)}
      onClick={() => onSort(key)}
      className={`inline-flex min-w-0 cursor-pointer items-center gap-1 truncate transition-colors hover:text-[var(--ov-fg)] ${className}`}
    >
      <span className="truncate">{t(`explorer.${key}`)}</span>
      {sortKey === key && (
        <IconChevronDown
          size={10}
          className={`shrink-0 transition-transform ${sortDesc ? '' : 'rotate-180'}`}
        />
      )}
    </button>
  );

  return (
    <div className="ov-explorer-header flex min-w-0 shrink-0 items-center gap-2 px-3.5 py-1.5 text-[11px] font-medium text-[var(--ov-muted)]">
      {sortButton('name', 'flex-1 text-start')}
      {detailed && (['modified', 'kind', 'size'] as const).map((column) => (
        <div key={column} className={`ov-col-${column} relative flex min-w-0 shrink-0 items-center`}>
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label={t('explorer.resize_column', { column: t(`explorer.${column}`) })}
            aria-valuenow={widths[column]}
            tabIndex={0}
            data-testid={`explorer-resize-${column}`}
            data-dragging={dragging === column || undefined}
            onPointerDown={(event) => drag(column, event)}
            onKeyDown={(event) => {
              if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
              const wider = (event.key === 'ArrowLeft') !== (document.documentElement.dir === 'rtl');
              onResize(column, clampColumnWidth(widths[column] + (wider ? 12 : -12)));
              onResizeEnd();
            }}
            className="ov-explorer-resizer ov-explorer-col-resizer"
          />
          {sortButton(column, `w-full ${column === 'size' ? 'justify-end text-end' : 'text-start'}`)}
        </div>
      ))}
    </div>
  );
}
