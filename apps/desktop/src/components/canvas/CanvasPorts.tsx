import type { MouseEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { PORT_SIDES, type PortSide } from './canvasGeometry';

const PORT_CLASS: Record<PortSide, string> = {
  top: 'left-1/2 -top-2 -translate-x-1/2',
  bottom: 'left-1/2 -bottom-2 -translate-x-1/2',
  left: '-left-2 top-1/2 -translate-y-1/2',
  right: '-right-2 top-1/2 -translate-y-1/2',
};

export interface CanvasPortsProps {
  visible: boolean;
  onStart: (ev: MouseEvent, side: PortSide) => void;
}

/** The four dots a connector is dragged from. */
export function CanvasPorts({ visible, onStart }: CanvasPortsProps) {
  const { t } = useTranslation('common');
  return PORT_SIDES.map((side) => (
    <button
      key={side}
      type="button"
      aria-label={t('notes.connect_port', { port: t(`notes.port_${side}`) })}
      data-testid={`canvas-block-port-${side}`}
      onMouseDown={(ev) => onStart(ev, side)}
      style={{ transform: 'scale(var(--canvas-grip-scale, 1))' }}
      className={`absolute ${PORT_CLASS[side]} h-4 w-4 cursor-crosshair rounded-full border-2 border-transparent bg-[var(--ov-bg)] bg-clip-padding shadow-[inset_0_0_0_1px_var(--ov-border)] transition-opacity hover:bg-[var(--ov-log-info)] ${
        visible
          ? 'pointer-events-auto opacity-100'
          : 'pointer-events-none opacity-0 focus-visible:pointer-events-auto focus-visible:opacity-100'
      }`}
    />
  ));
}
