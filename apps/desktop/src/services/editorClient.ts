import { invoke } from '@tauri-apps/api/core';
import {
  CORE_COMMANDS,
  type EditorConfigKind,
  type EditorDiffWithDiskResult,
  type EditorEncoding,
  type EditorFormatJsonResult,
  type EditorLineEnding,
  type EditorRecoveryItem,
  type EditorRenderMarkdownResult,
  type EditorSavePastedImageResult,
  type EditorSaveResult,
  type EditorSessionSnapshot,
  type EditorValidateConfigResult,
} from '../generated/core';
import { DESKTOP_SYSTEM_COMMANDS } from '../generated/desktop/system';
import { invokeDesktopCommand } from './contractClient';
import { invokeCoreCommand } from './coreContractClient';
import { invokeEditorFrame } from './editorFrame';
import { isTauriRuntime } from './transport';

export const editorClient = {
  async openFile(args: {
    uri: string;
    preferredEncoding?: EditorEncoding | null;
    initialLine?: number | null;
  }): Promise<EditorSessionSnapshot> {
    return invokeEditorFrame(CORE_COMMANDS.editorOpenFile, {
      uri: args.uri,
      preferredEncoding: args.preferredEncoding ?? null,
      initialLine: args.initialLine ?? null,
    });
  },

  async createDraft(args?: {
    title?: string | null;
    initialText?: string | null;
    encoding?: EditorEncoding | null;
    lineEnding?: EditorLineEnding | null;
    uri?: string | null;
    recoveryDraftId?: string | null;
  }): Promise<EditorSessionSnapshot> {
    return invokeEditorFrame(CORE_COMMANDS.editorCreateDraft, {
      title: args?.title ?? null,
      initialText: args?.initialText ?? null,
      encoding: args?.encoding ?? null,
      lineEnding: args?.lineEnding ?? null,
      uri: args?.uri ?? null,
      recoveryDraftId: args?.recoveryDraftId ?? null,
    });
  },

  async save(args: {
    draftId: string;
    content: string;
    encoding: EditorEncoding;
    lineEnding: EditorLineEnding;
    forceOverwrite?: boolean;
    normalizeLineEndings?: boolean | null;
  }): Promise<EditorSaveResult> {
    return invokeEditorFrame(CORE_COMMANDS.editorSave, {
      draftId: args.draftId,
      content: args.content,
      encoding: args.encoding,
      lineEnding: args.lineEnding,
      forceOverwrite: Boolean(args.forceOverwrite),
      ...(args.normalizeLineEndings !== undefined
        ? { normalizeLineEndings: args.normalizeLineEndings }
        : {}),
    });
  },

  async saveAs(args: {
    draftId: string;
    targetUri: string;
    content: string;
    encoding: EditorEncoding;
    lineEnding: EditorLineEnding;
    forceOverwrite?: boolean;
    normalizeLineEndings?: boolean | null;
  }): Promise<EditorSaveResult> {
    return invokeEditorFrame(CORE_COMMANDS.editorSaveAs, {
      draftId: args.draftId,
      targetUri: args.targetUri,
      content: args.content,
      encoding: args.encoding,
      lineEnding: args.lineEnding,
      forceOverwrite: Boolean(args.forceOverwrite),
      ...(args.normalizeLineEndings !== undefined
        ? { normalizeLineEndings: args.normalizeLineEndings }
        : {}),
    });
  },

  async diffWithDisk(args: {
    draftId: string;
    content: string;
    encoding: EditorEncoding;
    lineEnding: EditorLineEnding;
    normalizeLineEndings?: boolean | null;
  }): Promise<EditorDiffWithDiskResult> {
    return invokeEditorFrame(CORE_COMMANDS.editorDiffWithDisk, args);
  },

  async writeRecovery(args: {
    draftId: string;
    uri?: string | null;
    title: string;
    content: string;
    encoding: EditorEncoding;
    lineEnding: EditorLineEnding;
  }): Promise<void> {
    await invokeEditorFrame(CORE_COMMANDS.editorWriteRecovery, {
      draftId: args.draftId,
      uri: args.uri ?? null,
      title: args.title,
      content: args.content,
      encoding: args.encoding,
      lineEnding: args.lineEnding,
    });
  },

  async listRecoveries(): Promise<EditorRecoveryItem[]> {
    if (!isTauriRuntime()) return [];
    return invokeCoreCommand(CORE_COMMANDS.editorListRecoveries, undefined);
  },

  async discardRecovery(draftId: string): Promise<void> {
    await invokeCoreCommand(CORE_COMMANDS.editorDiscardRecovery, { draftId });
  },

  async closeDraft(draftId: string): Promise<void> {
    await invokeCoreCommand(CORE_COMMANDS.editorCloseDraft, { draftId });
  },

  async pickSaveUri(defaultName: string): Promise<string | null> {
    if (!isTauriRuntime()) return null;
    return invokeDesktopCommand(DESKTOP_SYSTEM_COMMANDS.editorPickSaveUri, {
      defaultName,
    });
  },

  async validateConfig(args: {
    kind: EditorConfigKind;
    content: string;
  }): Promise<EditorValidateConfigResult> {
    return invokeEditorFrame(CORE_COMMANDS.editorValidateConfig, {
      kind: args.kind,
      content: args.content,
    });
  },

  async formatJson(args: {
    content: string;
    minify?: boolean;
  }): Promise<EditorFormatJsonResult> {
    return invokeEditorFrame(CORE_COMMANDS.editorFormatJson, {
      content: args.content,
      minify: Boolean(args.minify),
    });
  },

  async renderMarkdownPreview(content: string): Promise<EditorRenderMarkdownResult> {
    return invokeEditorFrame(CORE_COMMANDS.editorRenderMarkdownPreview, {
      content,
    });
  },

  /**
   * Sends raw image bytes over Tauri IPC (`InvokeBody::Raw`) with zero JSON Base64.
   */
  async savePastedImage(
    docUri: string,
    bytes: Uint8Array,
  ): Promise<EditorSavePastedImageResult> {
    return invoke<EditorSavePastedImageResult>('editor_save_pasted_image', bytes, {
      headers: {
        'x-omniview-doc-uri': encodeURIComponent(docUri),
      },
    });
  },
};
