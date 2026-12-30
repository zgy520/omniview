import { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { getActiveExplorerDirUri } from '../../../services/notesBridge';
import type { StageMonitor } from '../model/frame';
import type { PxPoint } from '../model/geometry';
import { browserMeasurer, TEXT_FONT_FAMILY } from '../render/text';
import { BAR, CONTEXT_MENU } from '../tokens';
import { StageWidget } from './StageWidget';

export type ContextMenuAction = 'copy' | 'save' | 'save_to_dir' | 'pin' | 'send_to_canvas' | 'exit';

const ITEMS: { id: ContextMenuAction; labelKey: string }[] = [
  { id: 'copy', labelKey: 'snapshot.action_copy' },
  { id: 'save', labelKey: 'snapshot.menu_save_as' },
  { id: 'save_to_dir', labelKey: 'snapshot.menu_save_to_dir' },
  { id: 'pin', labelKey: 'snapshot.action_pin' },
  { id: 'send_to_canvas', labelKey: 'notes.snapshot_send_to_canvas' },
  { id: 'exit', labelKey: 'snapshot.action_exit' },
];

/** Actions that are not built yet; their entries are shown but cannot be chosen. */
const UNAVAILABLE: readonly ContextMenuAction[] = [];

const FONT = `${CONTEXT_MENU.fontSize}px ${TEXT_FONT_FAMILY}`;

interface ContextMenuProps {
  /** Where the right button was pressed, in stage pixels: the top-left corner of the menu's box. */
  at: PxPoint;
  /** The monitor that point is on; the menu stays on it. */
  monitor: StageMonitor;
  onAction: (action: ContextMenuAction) => void;
  onDismiss: () => void;
}

/** The menu a right-click inside the selection opens: copy, save, pin to the screen, exit. */
export function ContextMenu({ at, monitor, onAction, onDismiss }: ContextMenuProps) {
  const { t } = useTranslation();
  const rootRef = useRef<HTMLDivElement | null>(null);
  const onDismissRef = useRef(onDismiss);
  onDismissRef.current = onDismiss;

  // A press anywhere else closes the menu, and does nothing else.
  useEffect(() => {
    const onPointerDown = (e: PointerEvent) => {
      if (e.target instanceof Node && rootRef.current?.contains(e.target)) return;
      e.stopPropagation();
      onDismissRef.current();
    };
    window.addEventListener('pointerdown', onPointerDown, true);
    return () => window.removeEventListener('pointerdown', onPointerDown, true);
  }, []);

  const activeDirUri = getActiveExplorerDirUri();
  const visibleItems = activeDirUri ? ITEMS : ITEMS.filter((item) => item.id !== 'save_to_dir');
  const labels = visibleItems.map((item) => t(item.labelKey));
  // Keep a minimum width for short labels; expand to fit longer translations.
  const widest = Math.max(...labels.map((label) => browserMeasurer.width(FONT, label)));
  const logicalWidth = Math.max(
    CONTEXT_MENU.width,
    Math.ceil(widest) + (CONTEXT_MENU.paddingX + CONTEXT_MENU.inset) * 2,
  );
  const menuHeight =
    visibleItems.length * CONTEXT_MENU.rowHeight +
    (CONTEXT_MENU.paddingY + CONTEXT_MENU.inset) * 2;
  const width = logicalWidth * monitor.scale;
  const height = menuHeight * monitor.scale;
  const left = Math.max(monitor.rect.left, Math.min(at.x, monitor.rect.right - width));
  const top = Math.max(monitor.rect.top, Math.min(at.y, monitor.rect.bottom - height));

  return (
    <StageWidget left={left} top={top} scale={monitor.scale} testId="snapshot-context-menu" className="z-50">
      <div
        ref={rootRef}
        className="box-border"
        style={{ width: logicalWidth, padding: CONTEXT_MENU.inset }}
        onPointerDown={(e) => e.stopPropagation()}
        onDoubleClick={(e) => e.stopPropagation()}
        onContextMenu={(e) => {
          e.preventDefault();
          e.stopPropagation();
        }}
      >
        <div
          role="menu"
          aria-label={t('snapshot.menu_label')}
          className="box-border flex flex-col overflow-hidden bg-white"
          style={{
            paddingBlock: CONTEXT_MENU.paddingY,
            borderRadius: CONTEXT_MENU.radius,
            boxShadow: CONTEXT_MENU.shadow,
            color: BAR.ink,
            // Exactly the font the labels were measured in.
            fontFamily: TEXT_FONT_FAMILY,
            fontSize: CONTEXT_MENU.fontSize,
            fontWeight: 400,
            fontFeatureSettings: 'normal',
            letterSpacing: 'normal',
          }}
        >
          {visibleItems.map((item, idx) => {
            const disabled = UNAVAILABLE.includes(item.id);
            return (
              <button
                key={item.id}
                type="button"
                role="menuitem"
                data-testid={`snapshot-menu-${item.id}`}
                aria-disabled={disabled}
                className={`box-border block w-full shrink-0 truncate border-0 bg-transparent text-start outline-none ${
                  disabled ? 'cursor-default' : 'cursor-pointer hover:bg-[#F2F3F5]'
                }`}
                style={{
                  height: CONTEXT_MENU.rowHeight,
                  paddingInline: CONTEXT_MENU.paddingX,
                  paddingBlock: 0,
                  lineHeight: `${CONTEXT_MENU.rowHeight}px`,
                  color: disabled ? '#B8BCC2' : undefined,
                }}
                // Keeps the keyboard focus where it is.
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => {
                  if (!disabled) onAction(item.id);
                }}
              >
                {labels[idx]}
              </button>
            );
          })}
        </div>
      </div>
    </StageWidget>
  );
}
