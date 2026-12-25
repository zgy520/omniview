import { createContext, useContext, useMemo, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useViewerHostMode } from '../viewers/ViewerHostModeContext';

export interface ShellSlotsValue {
  statusSlot: HTMLElement | null;
}

export const ShellSlotsContext = createContext<ShellSlotsValue>({
  statusSlot: null,
});

export const PaneStatusActive = createContext(true);

interface ShellSlotsProviderProps {
  statusSlot: HTMLElement | null;
  children: ReactNode;
}

export function ShellSlotsProvider({ statusSlot, children }: ShellSlotsProviderProps) {
  // A new value would re-render every slot consumer (the viewer's status items) on
  // each shell render.
  const value = useMemo(() => ({ statusSlot }), [statusSlot]);
  return <ShellSlotsContext.Provider value={value}>{children}</ShellSlotsContext.Provider>;
}

/**
 * Portals document-specific live metrics into the shell's bottom status bar when mounted inside App,
 * or falls back to an inline status bar when a viewer is rendered standalone in tests.
 */
export function ViewerStatusItems({ children }: { children: ReactNode }) {
  const { statusSlot } = useContext(ShellSlotsContext);
  const active = useContext(PaneStatusActive);
  if (useViewerHostMode() === 'preview' || !active) return null;
  if (statusSlot) {
    return createPortal(children, statusSlot);
  }
  return (
    <div data-testid="viewer-inline-status" className="ov-statusbar">
      <div className="flex flex-wrap items-center gap-2">{children}</div>
    </div>
  );
}
