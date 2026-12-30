import { invoke } from '@tauri-apps/api/core';
import {
  CORE_COMMANDS,
  type AnchorCoordinate,
  type NotePageSnapshot,
  type NotePageSummary,
  type NoteSectionSummary,
  type NotebookSummary,
  type NotesAppendBlockResult,
  type NotesAttachmentMode,
  type NotesEmptyTrashResult,
  type NotesExportResult,
  type NotesExportScope,
  type NotesImportResult,
  type NotesIngestAttachmentResult,
  type NotesProbeFileResult,
  type NotesReference,
  type NotesRelinkResult,
  type NotesSavePagePatchArgs,
  type NotesSearchHit,
  type NotesTrashSnapshot,
  type NotesTreeSnapshot,
} from '../generated/core';
import { DESKTOP_SYSTEM_COMMANDS } from '../generated/desktop/system';
import { invokeDesktopCommand } from './contractClient';
import { invokeCoreCommand } from './coreContractClient';
import { isTauriRuntime } from './transport';

export const notesClient = {
  async listTree(): Promise<NotesTreeSnapshot> {
    return invokeCoreCommand(CORE_COMMANDS.notesListTree, undefined);
  },

  async ensureDefaultPage(args: {
    defaultNotebookTitle: string;
    defaultSectionTitle: string;
    defaultPageTitle: string;
  }): Promise<NotePageSnapshot> {
    return invokeCoreCommand(CORE_COMMANDS.notesEnsureDefaultPage, args);
  },

  async createNotebook(title: string): Promise<NotebookSummary> {
    return invokeCoreCommand(CORE_COMMANDS.notesCreateNotebook, { title });
  },

  async renameNotebook(notebookId: string, title: string): Promise<NotebookSummary> {
    return invokeCoreCommand(CORE_COMMANDS.notesRenameNotebook, { notebookId, title });
  },

  async deleteNotebook(notebookId: string): Promise<void> {
    await invokeCoreCommand(CORE_COMMANDS.notesDeleteNotebook, { notebookId });
  },

  async createSection(notebookId: string, title: string): Promise<NoteSectionSummary> {
    return invokeCoreCommand(CORE_COMMANDS.notesCreateSection, { notebookId, title });
  },

  async renameSection(sectionId: string, title: string): Promise<NoteSectionSummary> {
    return invokeCoreCommand(CORE_COMMANDS.notesRenameSection, { sectionId, title });
  },

  async deleteSection(sectionId: string): Promise<void> {
    await invokeCoreCommand(CORE_COMMANDS.notesDeleteSection, { sectionId });
  },

  async createPage(sectionId: string, title: string): Promise<NotePageSummary> {
    return invokeCoreCommand(CORE_COMMANDS.notesCreatePage, { sectionId, title });
  },

  async renamePage(pageId: string, title: string): Promise<NotePageSummary> {
    return invokeCoreCommand(CORE_COMMANDS.notesRenamePage, { pageId, title });
  },

  async deletePage(pageId: string): Promise<void> {
    await invokeCoreCommand(CORE_COMMANDS.notesDeletePage, { pageId });
  },

  async reorderSections(notebookId: string, orderedIds: string[]): Promise<void> {
    await invokeCoreCommand(CORE_COMMANDS.notesReorderSections, { notebookId, orderedIds });
  },

  async moveSection(sectionId: string, targetNotebookId: string): Promise<NoteSectionSummary> {
    return invokeCoreCommand(CORE_COMMANDS.notesMoveSection, { sectionId, targetNotebookId });
  },

  async reorderPages(sectionId: string, orderedIds: string[]): Promise<void> {
    await invokeCoreCommand(CORE_COMMANDS.notesReorderPages, { sectionId, orderedIds });
  },

  async movePage(pageId: string, targetSectionId: string): Promise<NotePageSummary> {
    return invokeCoreCommand(CORE_COMMANDS.notesMovePage, { pageId, targetSectionId });
  },

  async duplicatePage(pageId: string, newTitle: string): Promise<NotePageSnapshot> {
    return invokeCoreCommand(CORE_COMMANDS.notesDuplicatePage, { pageId, newTitle });
  },

  async listTrash(): Promise<NotesTrashSnapshot> {
    return invokeCoreCommand(CORE_COMMANDS.notesListTrash, undefined);
  },

  async emptyTrash(): Promise<NotesEmptyTrashResult> {
    return invokeCoreCommand(CORE_COMMANDS.notesEmptyTrash, undefined);
  },

  async restoreNotebook(notebookId: string): Promise<void> {
    await invokeCoreCommand(CORE_COMMANDS.notesRestoreNotebook, { notebookId });
  },

  async restoreSection(sectionId: string): Promise<void> {
    await invokeCoreCommand(CORE_COMMANDS.notesRestoreSection, { sectionId });
  },

  async restorePage(pageId: string): Promise<void> {
    await invokeCoreCommand(CORE_COMMANDS.notesRestorePage, { pageId });
  },

  /** Searches every notebook when `notebookId` is null. */
  async searchNotebook(
    notebookId: string | null,
    query: string,
    limit?: number,
  ): Promise<NotesSearchHit[]> {
    return invokeCoreCommand(CORE_COMMANDS.notesSearchNotebook, {
      notebookId,
      query,
      limit: limit ?? null,
    });
  },

  async listReferences(args: {
    uri: string;
    fileId?: string | null;
    canonicalKey?: string | null;
  }): Promise<NotesReference[]> {
    return invokeCoreCommand(CORE_COMMANDS.notesListReferences, {
      uri: args.uri,
      fileId: args.fileId ?? null,
      canonicalKey: args.canonicalKey ?? null,
    });
  },

  async checkSources(pageId: string): Promise<void> {
    await invokeCoreCommand(CORE_COMMANDS.notesCheckSources, { pageId });
  },

  /** Points only the given card, or every card using `oldUri`, at another file. */
  async relinkSource(args: {
    oldUri: string;
    newUri: string;
    blockId: string | null;
    acceptDifferent: boolean;
  }): Promise<NotesRelinkResult> {
    return invokeCoreCommand(CORE_COMMANDS.notesRelinkSource, {
      oldUri: args.oldUri,
      newUri: args.newUri,
      scope: args.blockId === null ? 'all' : 'block',
      blockId: args.blockId,
      acceptDifferent: args.acceptDifferent,
    });
  },

  async loadPage(pageId: string): Promise<NotePageSnapshot> {
    return invokeCoreCommand(CORE_COMMANDS.notesLoadPage, { pageId });
  },

  async savePagePatch(args: NotesSavePagePatchArgs): Promise<void> {
    await invokeCoreCommand(CORE_COMMANDS.notesSavePagePatch, args);
  },

  async appendDocRef(args: {
    pageId?: string | null;
    defaultNotebookTitle: string;
    defaultSectionTitle: string;
    defaultPageTitle: string;
    title: string;
    sourceUri: string;
    viewerKind?: string | null;
    excerpt: string;
    lineHint?: number | null;
    fileId?: string | null;
    canonicalKey?: string | null;
    anchor?: AnchorCoordinate | null;
  }): Promise<NotesAppendBlockResult> {
    return invokeCoreCommand(CORE_COMMANDS.notesAppendDocRef, {
      pageId: args.pageId ?? null,
      defaultNotebookTitle: args.defaultNotebookTitle,
      defaultSectionTitle: args.defaultSectionTitle,
      defaultPageTitle: args.defaultPageTitle,
      title: args.title,
      sourceUri: args.sourceUri,
      viewerKind: args.viewerKind ?? null,
      excerpt: args.excerpt,
      lineHint: args.lineHint ?? null,
      fileId: args.fileId ?? null,
      canonicalKey: args.canonicalKey ?? null,
      anchor: args.anchor ?? null,
    });
  },

  async appendImageBlock(args: {
    pageId?: string | null;
    defaultNotebookTitle: string;
    defaultSectionTitle: string;
    defaultPageTitle: string;
    mime: string;
    bytes: Uint8Array;
    caption?: string | null;
  }): Promise<NotesAppendBlockResult> {
    return invoke<NotesAppendBlockResult>('notes_append_image_block', args.bytes, {
      headers: {
        'x-omniview-page-id': encodeURIComponent(args.pageId ?? ''),
        'x-omniview-mime': encodeURIComponent(args.mime),
        'x-omniview-default-notebook': encodeURIComponent(args.defaultNotebookTitle),
        'x-omniview-default-section': encodeURIComponent(args.defaultSectionTitle),
        'x-omniview-default-page': encodeURIComponent(args.defaultPageTitle),
        'x-omniview-caption': encodeURIComponent(args.caption ?? ''),
      },
    });
  },

  async registerLinkedAttachment(args: {
    pageId: string;
    uri: string;
    mime: string;
    sizeBytes: number;
  }): Promise<NotesIngestAttachmentResult> {
    return invokeCoreCommand(CORE_COMMANDS.notesRegisterLinkedAttachment, args);
  },

  async probeFileUri(uri: string): Promise<NotesProbeFileResult> {
    return invokeCoreCommand(CORE_COMMANDS.notesProbeFileUri, { uri });
  },

  async ingestFileUri(args: {
    pageId: string;
    uri: string;
    mode: NotesAttachmentMode;
    mime?: string | null;
  }): Promise<NotesIngestAttachmentResult> {
    return invokeCoreCommand(CORE_COMMANDS.notesIngestFileUri, {
      pageId: args.pageId,
      uri: args.uri,
      mode: args.mode,
      mime: args.mime ?? null,
    });
  },

  /**
   * Sends raw binary bytes via Tauri `InvokeBody::Raw` (zero JSON Base64).
   */
  async ingestAttachment(
    pageId: string,
    mime: string,
    bytes: Uint8Array,
  ): Promise<NotesIngestAttachmentResult> {
    return invoke<NotesIngestAttachmentResult>('notes_ingest_attachment', bytes, {
      headers: {
        'x-omniview-page-id': encodeURIComponent(pageId),
        'x-omniview-mime': encodeURIComponent(mime),
      },
    });
  },

  async pickExportOvnoteUri(defaultName: string): Promise<string | null> {
    if (!isTauriRuntime()) return null;
    return invokeDesktopCommand(DESKTOP_SYSTEM_COMMANDS.notesPickExportOvnoteUri, {
      defaultName,
    });
  },

  async exportOvnote(args: {
    scope: NotesExportScope;
    targetId: string;
    outputUri: string;
  }): Promise<NotesExportResult> {
    return invokeCoreCommand(CORE_COMMANDS.notesExportOvnote, args);
  },

  async importOvnote(inputUri: string): Promise<NotesImportResult> {
    return invokeCoreCommand(CORE_COMMANDS.notesImportOvnote, { inputUri });
  },

  async exportMarkdownDir(args: {
    scope: NotesExportScope;
    targetId: string;
    outputDirUri: string;
  }): Promise<NotesExportResult> {
    return invokeCoreCommand(CORE_COMMANDS.notesExportMarkdownDir, args);
  },
};
