import { act, createEvent, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { NotesCanvasWorkspace } from '../components/canvas/NotesCanvasWorkspace';
import type { CanvasBlockDto, NotePageSummary, NotesSavePagePatchArgs } from '../generated/core';
import { initI18nWithManifest } from '../i18n';
import { notesClient } from '../services/notesClient';
import { confirmCloseViews, hasDirtyViews, setDirtyPromptResolver } from '../utils/dirtyGuardRegistry';
import { markdownOf } from './support/noteEditor';

vi.mock('../services/notesClient', () => ({
  notesClient: {
    listTree: vi.fn(),
    loadPage: vi.fn(),
    savePagePatch: vi.fn(),
    ingestAttachment: vi.fn(),
  },
}));

const page: NotePageSummary = { id: 'pg', section_id: 's', title: 'Page', sort_order: 0, updated_at: 1 };
const text: CanvasBlockDto = {
  id: 't1', page_id: 'pg', block_type: 'text', x: 0, y: 0, w: 220, h: 100, z_index: 0,
  payload_json: JSON.stringify({ text: 'caption' }), attachment_ids: [], file_id: null,
  canonical_key: null, source_uri: null, anchor_json: null, source_missing: false,
  fallback_text: null, schema_version: 1, updated_at: 1,
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(notesClient.listTree).mockResolvedValue({
    notebooks: [{ id: 'n', title: 'N', sort_order: 0, updated_at: 1 }],
    sections: [{ id: 's', notebook_id: 'n', title: 'S', sort_order: 0, updated_at: 1 }],
    pages: [page],
  });
  vi.mocked(notesClient.loadPage).mockResolvedValue({
    page, viewport: { x: 0, y: 0, zoom: 1 }, blocks: [text], edges: [],
  });
  vi.mocked(notesClient.savePagePatch).mockResolvedValue(undefined as never);
});

afterEach(() => setDirtyPromptResolver(null));

it('keeps a pasted picture when the edit ends before it is stored', async () => {
  let store!: (value: unknown) => void;
  vi.mocked(notesClient.ingestAttachment).mockReturnValue(
    new Promise((resolve) => { store = resolve; }) as never,
  );
  const i18n = await initI18nWithManifest(undefined, undefined, 'en');
  render(<I18nextProvider i18n={i18n}><NotesCanvasWorkspace viewId="v-paste" /></I18nextProvider>);

  fireEvent.doubleClick(await screen.findByText('caption'));
  const editor = await waitFor(() => {
    const found = document.querySelector<HTMLElement>('[contenteditable="true"]');
    expect(found).not.toBeNull();
    return found!;
  });
  const paste = createEvent.paste(editor);
  Object.defineProperty(paste, 'clipboardData', {
    value: {
      files: [{ type: 'image/png', name: 'a.png', arrayBuffer: async () => new ArrayBuffer(8) }],
      items: [], types: ['Files'], getData: () => '',
    },
  });
  fireEvent(editor, paste);
  await waitFor(() => expect(notesClient.ingestAttachment).toHaveBeenCalledTimes(1));
  // Until it lands, closing has to ask.
  expect(hasDirtyViews(['v-paste'])).toBe(true);

  fireEvent.blur(editor);
  await waitFor(() => expect(document.querySelector('[contenteditable="true"]')).toBeNull());

  setDirtyPromptResolver(async () => 'save');
  const closing = confirmCloseViews(['v-paste'], 'tab');
  await act(async () => {
    store({ attachment: { id: 'pic' }, asset_url: '' });
    expect(await closing).toBe(true);
  });
  const saved = vi.mocked(notesClient.savePagePatch).mock.calls
    .flatMap(([patch]) => (patch as NotesSavePagePatchArgs).upsertBlocks)
    .filter((b) => b.id === 't1')
    .at(-1)!;
  expect(markdownOf(saved.payload_json)).toBe('caption\n\n![](pic)');
  expect(saved.attachment_ids).toEqual(['pic']);
});
