import { editorClient } from './editorClient';

/** A canceled picker creates no session. Always close a temporary draft after save. */
export async function exportTextFile(title: string, render: (uri: string) => string) {
  const targetUri = await editorClient.pickSaveUri(title);
  if (!targetUri) return null;
  const content = render(targetUri);
  const format = { encoding: 'utf8', lineEnding: 'lf' } as const;
  const draft = await editorClient.createDraft({ title, ...format });
  try {
    // The native save dialog confirms overwrite before returning a target.
    return await editorClient.saveAs({
      draftId: draft.draft_id, targetUri, content, ...format, forceOverwrite: true,
    });
  } finally {
    await editorClient.closeDraft(draft.draft_id);
  }
}
