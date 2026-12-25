import { useEffect, useState, type ComponentType } from 'react';
import { useTranslation } from 'react-i18next';
import type { NotesCanvasWorkspaceProps } from '../components/canvas/NotesCanvasWorkspace';

let ready: ComponentType<NotesCanvasWorkspaceProps> | undefined;
let pending: Promise<void> | undefined;

/**
 * Lazy-loaded entry point for the free-form notes & infinite canvas workspace.
 * Keeps `App.tsx`, `main.tsx`, and `TextViewer.tsx` completely free of static
 * canvas imports (guarded by `check_architecture.py`).
 */
export function LazyNotesCanvas(props: NotesCanvasWorkspaceProps) {
  const { t } = useTranslation('common');
  const [Workspace, setWorkspace] = useState<ComponentType<NotesCanvasWorkspaceProps> | undefined>(
    () => ready,
  );
  const [failure, setFailure] = useState<unknown>();

  useEffect(() => {
    if (Workspace) return;
    let active = true;
    pending ??= import('../components/canvas/NotesCanvasWorkspace').then((mod) => {
      ready = mod.NotesCanvasWorkspace;
    });
    void pending.then(
      () => {
        if (active) setWorkspace(() => ready);
      },
      (err) => {
        pending = undefined;
        if (active) setFailure(() => err);
      },
    );
    return () => {
      active = false;
    };
  }, [Workspace]);

  if (failure) throw failure;
  if (Workspace) return <Workspace {...props} />;
  return (
    <div className="flex flex-1 items-center justify-center p-6 text-xs text-[var(--ov-muted)]">
      {t('app.loading')}
    </div>
  );
}
