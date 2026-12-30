import { useCallback, useEffect, useState, type ComponentType, type LazyExoticComponent } from 'react';
import { useTranslation } from 'react-i18next';
import type { DocOpenResponse } from '../types/core';

/**
 * Props of a registered viewer. The host (ActiveViewerHost) passes the tab as it was when the
 * viewer mounted and stable callbacks: a viewer reads the tab's saved reading state
 * (`view_state`, `last_anchor`, `zoom_scale`) when it mounts or switches documents, never as an
 * update, and keeps its own position in state.
 */
export interface ViewerHostProps {
  tab: DocOpenResponse;
  /** Opens a resource in a tab; `fragment` is a spot to show once it is rendered. */
  onOpenUri?: (uri: string, options?: { fragment?: string | null }) => void;
  /** Shows a local folder in the system file manager. */
  onRevealUri?: (uri: string) => void;
  onReplaceTabUri?: (oldDocId: number, primaryUri: string, fallbackUris?: string[]) => void;
  /** Reloads the tab document from disk. */
  onReloadTab?: (docId: number) => void;
  /** Closes the tab document. */
  onCloseTab?: (docId: number) => void;
  /** Opens the resource with the OS default application. */
  onOpenWithDefaultApp?: (uri: string) => void;
  /** Enters lightweight edit mode (only provided for eligible text documents). */
  onRequestEdit?: (ctx: { line?: number; encoding?: string }) => void;
}

export type RegisteredViewerComponent =
  | ComponentType<ViewerHostProps>
  | LazyExoticComponent<ComponentType<ViewerHostProps>>;

// Trigger a normal update when the selected chunk is ready. A Suspense
// retry can keep the loading fallback on screen after the import completes,
// and a pending second pane should never hide an already mounted viewer.
function loadOnMount(load: () => Promise<{ default: ComponentType<ViewerHostProps> }>) {
  let ready: ComponentType<ViewerHostProps> | undefined;
  let pending: Promise<void> | undefined;
  return function ViewerEntry(props: ViewerHostProps) {
    const { t } = useTranslation('common');
    const [Viewer, setViewer] = useState(() => ready);
    const [failure, setFailure] = useState<unknown>();
    useEffect(() => {
      if (Viewer) return;
      let active = true;
      pending ??= load().then((module) => { ready = module.default; });
      void pending.then(
        () => { if (active) setViewer(() => ready); },
        (error) => {
          pending = undefined;
          if (active) setFailure(() => error);
        },
      );
      return () => { active = false; };
    }, [Viewer]);
    if (failure) throw failure;
    if (Viewer) return <Viewer {...props} />;
    return (
      <div className="flex flex-1 items-center justify-center p-6 text-xs text-[var(--ov-muted)]">
        {t('app.loading')}
      </div>
    );
  };
}

const TextViewerEntry = loadOnMount(() =>
  import('../components/TextViewer').then((m) => ({
    default: function RegisteredTextViewer({
      tab,
      onOpenUri,
      onRevealUri,
      onReloadTab,
      onCloseTab,
      onOpenWithDefaultApp,
      onRequestEdit,
    }: ViewerHostProps) {
      return (
        <m.TextViewer
          tab={tab}
          onOpenUri={onOpenUri}
          onRevealUri={onRevealUri}
          onReloadTab={onReloadTab}
          onCloseTab={onCloseTab}
          onOpenWithDefaultApp={onOpenWithDefaultApp}
          onRequestEdit={onRequestEdit}
        />
      );
    },
  })),
);

const ImageViewerEntry = loadOnMount(() =>
  import('../components/ImageViewer').then((m) => ({
    default: function RegisteredImageViewer({
      tab,
      onReplaceTabUri,
      onReloadTab,
      onCloseTab,
      onOpenWithDefaultApp,
    }: ViewerHostProps) {
      const docId = tab.doc_id;
      // Stable: the image viewer re-installs its keyboard handling whenever this changes.
      const onNavigateUri = useCallback(
        (uri: string, fallbackUris?: string[]) => onReplaceTabUri?.(docId, uri, fallbackUris),
        [docId, onReplaceTabUri],
      );
      return (
        <m.ImageViewer
          tab={tab}
          onNavigateUri={onNavigateUri}
          onReloadTab={onReloadTab}
          onCloseTab={onCloseTab}
          onOpenWithDefaultApp={onOpenWithDefaultApp}
        />
      );
    },
  })),
);

const EpubViewerEntry = loadOnMount(() =>
  import('../components/EpubViewer').then((m) => ({ default: m.EpubViewer })),
);

const PdfViewerEntry = loadOnMount(() =>
  import('../components/PdfViewer').then((m) => ({ default: m.PdfViewer })),
);

const OfficeViewerEntry = loadOnMount(() =>
  import('../components/OfficeViewer').then((m) => ({ default: m.OfficeViewer })),
);

const viewerRegistry = new Map<string, RegisteredViewerComponent>([
  ['text', TextViewerEntry],
  ['image', ImageViewerEntry],
  ['epub', EpubViewerEntry],
  ['pdf', PdfViewerEntry],
  ['office', OfficeViewerEntry],
]);

export function registerViewer(kind: string, component: RegisteredViewerComponent): void {
  viewerRegistry.set(kind, component);
}

export function getViewerComponent(kind: string): RegisteredViewerComponent | null {
  return viewerRegistry.get(kind) ?? null;
}

export function listRegisteredViewerKinds(): string[] {
  return Array.from(viewerRegistry.keys());
}
