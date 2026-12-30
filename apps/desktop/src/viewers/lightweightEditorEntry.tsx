import { useEffect, useState, type ComponentType } from 'react';
import { useTranslation } from 'react-i18next';
import type { LightweightEditorProps } from '../components/editor/LightweightTextEditor';

let ready: ComponentType<LightweightEditorProps> | undefined;
let pending: Promise<void> | undefined;

/**
 * Lazy-loaded entry point for the CodeMirror 6 lightweight text editor.
 * Keeps `App.tsx`, `main.tsx`, and `TextViewer.tsx` completely free of static
 * editor or `@codemirror/*` imports (guarded by `check_architecture.py`).
 */
export function LazyLightweightEditor(props: LightweightEditorProps) {
  const { t } = useTranslation('common');
  const [Editor, setEditor] = useState<ComponentType<LightweightEditorProps> | undefined>(
    () => ready,
  );
  const [failure, setFailure] = useState<unknown>();

  useEffect(() => {
    if (Editor) return;
    let active = true;
    pending ??= import('../components/editor/LightweightTextEditor').then((mod) => {
      ready = mod.LightweightTextEditor;
    });
    void pending.then(
      () => {
        if (active) setEditor(() => ready);
      },
      (err) => {
        pending = undefined;
        if (active) setFailure(() => err);
      },
    );
    return () => {
      active = false;
    };
  }, [Editor]);

  if (failure) throw failure;
  if (Editor) return <Editor {...props} />;
  return (
    <div className="flex flex-1 items-center justify-center p-6 text-xs text-[var(--ov-muted)]">
      {t('app.loading')}
    </div>
  );
}
