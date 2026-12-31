import type { MouseEvent } from 'react';
import { useTranslation } from 'react-i18next';
import type { CanvasBlockDto } from '../../generated/core';
import { PORT_SIDES, shapeHorizontalPortInset, type PortSide } from './canvasGeometry';

const PORT_CLASS: Record<PortSide, string> = {
  top: 'left-1/2 -top-2 -translate-x-1/2',
  bottom: 'left-1/2 -bottom-2 -translate-x-1/2',
  left: '-left-2 top-1/2 -translate-y-1/2',
  right: '-right-2 top-1/2 -translate-y-1/2',
};

export interface CanvasPortsProps {
  block?: CanvasBlockDto;
  onStart: (ev: MouseEvent, side: PortSide) => void;
}

/** The four dots a connector is dragged from. */
export function CanvasPorts({ block, onStart }: CanvasPortsProps) {
  const { t } = useTranslation('common');
  const inset = block ? shapeHorizontalPortInset(block) : 0;
  return PORT_SIDES.map((side) => {
    const sloped = Boolean(block && inset > 0 && (side === 'left' || side === 'right'));
    const posClass = sloped ? 'top-1/2 -translate-y-1/2' : PORT_CLASS[side];
    const style = sloped
      ? {
          left: (side === 'left' ? inset : block!.w - inset) - 8,
          transform: 'scale(var(--canvas-grip-scale, 1))',
        }
      : { transform: 'scale(var(--canvas-grip-scale, 1))' };
    return (
      <button
        key={side}
        type="button"
        aria-label={t('notes.connect_port', { port: t(`notes.port_${side}`) })}
        data-testid={`canvas-block-port-${side}`}
        onMouseDown={(ev) => onStart(ev, side)}
        style={style}
        className={`pointer-events-auto absolute ${posClass} h-4 w-4 cursor-crosshair rounded-full border-2 border-transparent bg-[var(--ov-bg)] bg-clip-padding shadow-[inset_0_0_0_1.5px_var(--ov-muted)] hover:bg-[var(--ov-log-info)] hover:shadow-[inset_0_0_0_1.5px_var(--ov-log-info)]`}
      />
    );
  });
}
