import {
  CORE_COMMANDS,
  type EditorEncoding,
  type EditorLineEnding,
  type EditorRecoveryItem,
  type EditorSaveResult,
  type EditorSessionSnapshot,
} from '../generated/core';
import { DESKTOP_SYSTEM_COMMANDS } from '../generated/desktop/system';
import { invokeDesktopCommand } from './contractClient';
import { invokeCoreCommand } from './coreContractClient';
import { isTauriRuntime } from './transport';

export const editorClient = {
  async openFile(args: {
    uri: string;
    preferredEncoding?: EditorEncoding | null;
    initialLine?: number | null;
  }): Promise<EditorSessionSnapshot> {
    return invokeCoreCommand(CORE_COMMANDS.editorOpenFile, {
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
  }): Promise<EditorSessionSnapshot> {
    return invokeCoreCommand(CORE_COMMANDS.editorCreateDraft, {
      title: args?.title ?? null,
      initialText: args?.initialText ?? null,
      encoding: args?.encoding ?? null,
      lineEnding: args?.lineEnding ?? null,
    });
  },

  async save(args: {
    draftId: string;
    content: string;
    encoding: EditorEncoding;
    lineEnding: EditorLineEnding;
    forceOverwrite?: boolean;
  }): Promise<EditorSaveResult> {
    return invokeCoreCommand(CORE_COMMANDS.editorSave, {
      draftId: args.draftId,
      content: args.content,
      encoding: args.encoding,
      lineEnding: args.lineEnding,
      forceOverwrite: Boolean(args.forceOverwrite),
    });
  },

  async saveAs(args: {
    draftId: string;
    targetUri: string;
    content: string;
    encoding: EditorEncoding;
    lineEnding: EditorLineEnding;
    forceOverwrite?: boolean;
  }): Promise<EditorSaveResult> {
    return invokeCoreCommand(CORE_COMMANDS.editorSaveAs, {
      draftId: args.draftId,
      targetUri: args.targetUri,
      content: args.content,
      encoding: args.encoding,
      lineEnding: args.lineEnding,
      forceOverwrite: Boolean(args.forceOverwrite),
    });
  },

  async writeRecovery(args: {
    draftId: string;
    uri?: string | null;
    title: string;
    content: string;
    encoding: EditorEncoding;
    lineEnding: EditorLineEnding;
  }): Promise<void> {
    await invokeCoreCommand(CORE_COMMANDS.editorWriteRecovery, {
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
};
