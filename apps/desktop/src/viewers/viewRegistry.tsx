import type { ReactNode } from 'react';
import type { EditorSessionSnapshot } from '../generated/core';
import type { DocOpenResponse } from '../types/core';
import { isEphemeralUri } from '../utils/clipboardPreview';
import { isPreviewTab } from '../utils/explorerPreview';
import { isLightweightEditableExt } from '../utils/lightweightEditing';
import { ActiveViewerHost } from './ActiveViewerHost';
import { LazyLightweightEditor } from './lightweightEditorEntry';
import { LazyNotesCanvas } from './notesCanvasEntry';
import { getViewerComponent } from './registry';

/** Declarative capability flags for any workspace view kind. */
export interface ViewCapabilities {
  hasDiskFile: boolean;
  persistInSession: boolean;
  recordInClosedHistory: boolean;
  allowTrayHibernation: boolean;
  ownsFullStatusSlot: boolean;
  allowDuplicate: boolean;
  allowDetach: boolean;
  allowPin: boolean;
}

export interface WorkspaceViewRenderContext {
  tab: DocOpenResponse;
  viewId: string;
  autoFocus?: boolean;
  editingSession?: (EditorSessionSnapshot & { initialDirty?: boolean }) | null;
  editorJumpRequest?: { line: number; seq: number } | null;
  viewerCallbacks: {
    onOpenUri: (uri: string, options?: { fragment?: string | null }) => void;
    onRevealUri: (uri: string) => void;
    onReplaceTabUri: (oldDocId: number, uri: string, fallbackUris?: string[]) => void;
    onReloadTab: (docId: number) => void;
    onCloseTab: (docId: number) => void;
    onOpenWithDefaultApp: (uri: string) => void;
  };
  onRequestEdit: (tab: DocOpenResponse, ctx?: { line?: number; encoding?: string }) => void;
  onExitEditMode: (docId: number, saved: boolean, line?: number) => void;
  onReloadedEditSession: (docId: number, oldDraftId: string, fresh: EditorSessionSnapshot) => void;
  onSavedEditUri: (
    tab: DocOpenResponse,
    draftId: string,
    nextUri: string,
    nextTitle: string,
    sizeBytes: number,
  ) => void;
  onLocateInExplorer: (uri: string) => void;
  onOpenUriForEdit: (uri: string, line?: number, opts?: { forceReload?: boolean }) => void;
  onJumpToCanvasRef: (uri: string, anchorJson?: string | null, source?: { canonicalKey?: string | null; excerpt?: string }) => void;
  onOpenNotesCanvas: (pageId?: string, opts?: { forceNewTab?: boolean }) => void;
  onUpdateTab: (docId: number, updater: (tab: DocOpenResponse) => DocOpenResponse) => void;
}

/** First-class descriptor for a workspace view kind (built-in or dynamically registered). */
export interface ViewDescriptor {
  kind: string;
  /** Lowercase URI schemes with trailing colon owned by this view (e.g. 'note:', 'draft:'). */
  uriSchemes?: readonly string[];
  capabilities: ViewCapabilities;
  createRestoredTab?: (args: {
    uri: string;
    docId: number;
    t: (key: string) => string;
  }) => DocOpenResponse;
  render?: (ctx: WorkspaceViewRenderContext) => ReactNode;
}

const NO_VIEW_CAPABILITIES: ViewCapabilities = {
  hasDiskFile: false,
  persistInSession: false,
  recordInClosedHistory: false,
  allowTrayHibernation: false,
  ownsFullStatusSlot: false,
  allowDuplicate: false,
  allowDetach: false,
  allowPin: false,
};

export const DEFAULT_FILE_VIEW_CAPABILITIES: ViewCapabilities = {
  hasDiskFile: true,
  persistInSession: true,
  recordInClosedHistory: true,
  allowTrayHibernation: true,
  ownsFullStatusSlot: false,
  allowDuplicate: true,
  allowDetach: true,
  allowPin: true,
};

let nextSyntheticDocId = -100_000;

/** Allocates a unique negative doc_id for non-engine synthetic views (drafts, canvases, plugins). */
export function allocateSyntheticDocId(): number {
  const id = nextSyntheticDocId;
  nextSyntheticDocId -= 1;
  return id;
}

export function createEditorDraftTab(
  snap: EditorSessionSnapshot,
  docId: number = allocateSyntheticDocId(),
): DocOpenResponse {
  return {
    doc_id: docId,
    file_id: `draft:${snap.draft_id}`,
    uri: snap.uri ?? `draft://${snap.draft_id}`,
    viewer_kind: 'editor_draft',
    capabilities: {
      read: true,
      search: true,
      outline: false,
      text_extract: true,
      edit: true,
      export: false,
    },
    metadata: {
      title: snap.title,
      mime_or_ext: 'txt',
      size_bytes: snap.size_bytes,
    },
    fast_fingerprint: '',
    canonical_key: null,
    identity_verified: false,
    last_anchor: null,
    zoom_scale: 1,
    view_state: null,
    open_ms: 0,
  };
}

export function createCanvasViewTab(args: {
  pageId?: string;
  uri?: string;
  title: string;
  docId?: number;
}): DocOpenResponse {
  const docId = args.docId ?? allocateSyntheticDocId();
  const pageId = args.pageId && args.pageId !== 'workspace' ? args.pageId : undefined;
  return {
    doc_id: docId,
    file_id: pageId ? `note:${pageId}` : `note:workspace:${docId}`,
    uri: args.uri ?? (pageId ? `note://${pageId}` : 'note://workspace'),
    viewer_kind: 'canvas_page',
    capabilities: {
      read: true,
      search: true,
      outline: false,
      text_extract: false,
      edit: true,
      export: false,
    },
    metadata: {
      title: args.title,
      mime_or_ext: 'ovnote',
      size_bytes: 0,
    },
    fast_fingerprint: '',
    canonical_key: null,
    identity_verified: false,
    last_anchor: null,
    zoom_scale: 1,
    view_state: null,
    open_ms: 0,
  };
}

const descriptorRegistry = new Map<string, ViewDescriptor>();
const schemeToKind = new Map<string, string>();

function extractUriScheme(uri: string): string | null {
  const colonIdx = uri.indexOf(':');
  if (colonIdx <= 0) return null;
  return uri.slice(0, colonIdx + 1).toLowerCase();
}

function normalizeSchemes(schemes?: readonly string[]): string[] {
  if (!schemes || schemes.length === 0) return [];
  return schemes
    .map((s) => {
      const lower = s.trim().toLowerCase();
      return lower.endsWith(':') ? lower : `${lower}:`;
    })
    .filter((s) => s.length > 1);
}

/**
 * Registers or replaces a workspace view descriptor and its owned URI schemes.
 * Returns a disposer that restores the previous descriptor and scheme bindings.
 */
export function registerViewDescriptor(descriptor: ViewDescriptor): () => void {
  const prevDescriptor = descriptorRegistry.get(descriptor.kind);
  const schemes = normalizeSchemes(descriptor.uriSchemes);
  const prevSchemeOwners = new Map<string, string | undefined>();

  // Release schemes previously owned by the replaced descriptor for this same kind.
  if (prevDescriptor) {
    for (const oldScheme of normalizeSchemes(prevDescriptor.uriSchemes)) {
      if (schemeToKind.get(oldScheme) === descriptor.kind) {
        prevSchemeOwners.set(oldScheme, descriptor.kind);
        schemeToKind.delete(oldScheme);
      }
    }
  }

  descriptorRegistry.set(descriptor.kind, descriptor);
  for (const scheme of schemes) {
    if (!prevSchemeOwners.has(scheme)) {
      prevSchemeOwners.set(scheme, schemeToKind.get(scheme));
    }
    schemeToKind.set(scheme, descriptor.kind);
  }

  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    if (descriptorRegistry.get(descriptor.kind) === descriptor) {
      if (prevDescriptor) descriptorRegistry.set(descriptor.kind, prevDescriptor);
      else descriptorRegistry.delete(descriptor.kind);
    }
    for (const [scheme, owner] of prevSchemeOwners.entries()) {
      if (owner === undefined) {
        if (schemeToKind.get(scheme) === descriptor.kind) schemeToKind.delete(scheme);
      } else {
        schemeToKind.set(scheme, owner);
      }
    }
  };
}

export function getViewDescriptor(kind: string): ViewDescriptor | undefined {
  return descriptorRegistry.get(kind);
}

export function getViewDescriptorForUri(uri: string): ViewDescriptor | undefined {
  const scheme = extractUriScheme(uri);
  if (!scheme) return undefined;
  const kind = schemeToKind.get(scheme);
  return kind ? descriptorRegistry.get(kind) : undefined;
}

export function resolveViewDescriptor(
  tab: Pick<DocOpenResponse, 'viewer_kind' | 'uri'>,
): ViewDescriptor | undefined {
  return getViewDescriptor(tab.viewer_kind) ?? getViewDescriptorForUri(tab.uri);
}

/** True for in-memory ephemeral previews and any URI scheme owned by a non-disk view. */
export function isNonFileViewUri(uri: string): boolean {
  return isEphemeralUri(uri) || getViewDescriptorForUri(uri)?.capabilities.hasDiskFile === false;
}

export function resolveViewCapabilities(
  tab: Pick<DocOpenResponse, 'doc_id' | 'viewer_kind' | 'uri' | 'preview'> | null | undefined,
  opts?: { isEditing?: boolean },
): ViewCapabilities {
  if (!tab) return { ...NO_VIEW_CAPABILITIES };
  const base = resolveViewDescriptor(tab)?.capabilities ?? DEFAULT_FILE_VIEW_CAPABILITIES;
  const caps: ViewCapabilities = { ...base };
  if (isEphemeralUri(tab.uri)) {
    caps.hasDiskFile = false;
    caps.persistInSession = false;
    caps.recordInClosedHistory = false;
    caps.allowTrayHibernation = false;
    caps.allowDuplicate = false;
    caps.allowDetach = false;
  }
  if (isPreviewTab(tab)) {
    caps.persistInSession = false;
    caps.recordInClosedHistory = false;
    caps.allowDuplicate = false;
  }
  if (opts?.isEditing) {
    caps.allowTrayHibernation = false;
    caps.ownsFullStatusSlot = true;
  }
  if (tab.doc_id <= 0) {
    caps.recordInClosedHistory = false;
    caps.allowTrayHibernation = false;
  }
  return caps;
}

export function listRegisteredViewKinds(): string[] {
  return Array.from(descriptorRegistry.keys());
}

/**
 * Renders any workspace view tab: active lightweight edit session overrides the
 * underlying view, otherwise delegates to a descriptor's custom `render` hook, or
 * falls back to the standard lazy read-only viewer host.
 */
export function renderWorkspaceView(
  ctx: WorkspaceViewRenderContext,
  fallbackUnavailable: ReactNode,
): ReactNode {
  const { tab, viewId, editingSession, editorJumpRequest } = ctx;
  if (editingSession) {
    return (
      <LazyLightweightEditor
        key={editingSession.draft_id}
        viewId={viewId}
        docId={tab.doc_id}
        draftId={editingSession.draft_id}
        autoFocus={ctx.autoFocus}
        initialUri={editingSession.uri}
        initialTitle={editingSession.title}
        initialContent={editingSession.content}
        savedSizeBytes={editingSession.size_bytes}
        initialEncoding={editingSession.encoding}
        initialLineEnding={editingSession.line_ending}
        initialMixedLineEndings={editingSession.mixed_line_endings}
        initialLine={editingSession.initial_line}
        jumpLineRequest={editorJumpRequest ?? null}
        initialDirty={editingSession.initialDirty}
        onExitToReadOnly={
          tab.doc_id > 0 || tab.uri.startsWith('file:')
            ? (saved, line) => ctx.onExitEditMode(tab.doc_id, saved, line)
            : undefined
        }
        onReloadedSession={(fresh) =>
          ctx.onReloadedEditSession(tab.doc_id, editingSession.draft_id, fresh)
        }
        onSavedUri={(nextUri, nextTitle, sizeBytes) =>
          ctx.onSavedEditUri(tab, editingSession.draft_id, nextUri, nextTitle, sizeBytes)
        }
      />
    );
  }

  const descriptor = resolveViewDescriptor(tab);
  if (descriptor?.render) {
    return descriptor.render(ctx);
  }

  const ViewerComp = getViewerComponent(tab.viewer_kind);
  if (!ViewerComp) {
    return fallbackUnavailable;
  }

  const editCb =
    tab.viewer_kind === 'text' && !tab.preview && isLightweightEditableExt(tab.metadata.title)
      ? (editCtx: { line?: number; encoding?: string }) => ctx.onRequestEdit(tab, editCtx)
      : undefined;

  return (
    <ActiveViewerHost
      key={tab.doc_id}
      viewer={ViewerComp}
      tab={tab}
      onOpenUri={ctx.viewerCallbacks.onOpenUri}
      onRevealUri={ctx.viewerCallbacks.onRevealUri}
      onReplaceTabUri={ctx.viewerCallbacks.onReplaceTabUri}
      onReloadTab={ctx.viewerCallbacks.onReloadTab}
      onCloseTab={ctx.viewerCallbacks.onCloseTab}
      onOpenWithDefaultApp={ctx.viewerCallbacks.onOpenWithDefaultApp}
      onRequestEdit={editCb}
    />
  );
}

// Register built-in read-only document viewer kinds.
for (const kind of ['text', 'image', 'epub', 'pdf', 'office'] as const) {
  registerViewDescriptor({
    kind,
    capabilities: DEFAULT_FILE_VIEW_CAPABILITIES,
  });
}

// Register built-in lightweight editor draft view.
registerViewDescriptor({
  kind: 'editor_draft',
  uriSchemes: ['draft:'],
  capabilities: {
    hasDiskFile: false,
    persistInSession: false,
    recordInClosedHistory: false,
    allowTrayHibernation: false,
    ownsFullStatusSlot: true,
    allowDuplicate: false,
    allowDetach: false,
    allowPin: true,
  },
});

// Register built-in free-form notes & infinite canvas view.
registerViewDescriptor({
  kind: 'canvas_page',
  uriSchemes: ['note:'],
  capabilities: {
    hasDiskFile: false,
    persistInSession: true,
    recordInClosedHistory: false,
    allowTrayHibernation: false,
    ownsFullStatusSlot: true,
    allowDuplicate: false,
    allowDetach: false,
    allowPin: true,
  },
  createRestoredTab: ({ uri, docId, t }) => {
    const rawPageId = uri.startsWith('note://') ? uri.slice('note://'.length) : '';
    const pageId = rawPageId && rawPageId !== 'workspace' ? rawPageId : undefined;
    return createCanvasViewTab({
      uri,
      pageId,
      title: t('notes.open_canvas'),
      docId,
    });
  },
  render: (ctx) => {
    const rawId = ctx.tab.uri.startsWith('note://') ? ctx.tab.uri.slice('note://'.length) : '';
    const initialPageId = rawId && rawId !== 'workspace' ? rawId : null;
    return (
      <LazyNotesCanvas
        key={ctx.viewId}
        viewId={ctx.viewId}
        docId={ctx.tab.doc_id}
        initialPageId={initialPageId}
        // Not `onOpenUri`: that is for links inside a document, which pass on its source folder.
        onOpenUri={(uri) => ctx.onJumpToCanvasRef(uri)}
        onOpenWithDefaultApp={ctx.viewerCallbacks.onOpenWithDefaultApp}
        onLocateInExplorer={ctx.onLocateInExplorer}
        onEditUri={ctx.onOpenUriForEdit}
        onJumpToRef={ctx.onJumpToCanvasRef}
        onOpenPageInNewTab={(pageId) => ctx.onOpenNotesCanvas(pageId, { forceNewTab: true })}
        onPageTitleChange={(pageId, nextTitle) => {
          ctx.onUpdateTab(ctx.tab.doc_id, (tb) => ({
            ...tb,
            uri: `note://${pageId}`,
            metadata: { ...tb.metadata, title: nextTitle },
          }));
        }}
      />
    );
  },
});
