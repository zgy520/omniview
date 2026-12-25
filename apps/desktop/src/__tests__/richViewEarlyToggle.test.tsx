import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TextViewer } from '../components/TextViewer';
import { initI18nWithManifest } from '../i18n';
import { engineClient } from '../services/engineClient';
import { useAppStore } from '../store/appStore';
import type { DocOpenResponse, TextDocumentInfo } from '../types/engine';

/**
 * The toolbar renders from the tab metadata alone, so a view toggle can be clicked before
 * `text_get_info` has answered: every tab switch remounts the viewer, and the info of a large
 * file takes a moment. The view must then load as soon as the info is there.
 *
 * It used to skip the load for good. Config / XML / prose views stayed on their loading text
 * and the JSON tree reported valid JSON as invalid, until the view was toggled off and on.
 */

function textTab(docId: number, title: string, ext: string): DocOpenResponse {
  return {
    doc_id: docId,
    file_id: `early-toggle-${docId}`,
    uri: `file:///D:/samples/${encodeURIComponent(title)}`,
    viewer_kind: 'text',
    capabilities: {
      read: true,
      search: true,
      outline: false,
      text_extract: true,
      edit: false,
      export: false,
    },
    metadata: { title, mime_or_ext: ext, size_bytes: 4096 },
    fast_fingerprint: `fp-early-toggle-${docId}`,
  canonical_key: null,
  identity_verified: false,
    last_anchor: null,
    zoom_scale: 1,
    view_state: null,
    open_ms: 1,
  };
}

/** Mocks a small document whose `text_get_info` answer is held back until `releaseInfo()`. */
function mockDocumentWithPendingInfo(lines: string[]) {
  const slices = lines.map((text, idx) => ({
    line_number: idx,
    byte_offset: idx * 100,
    text,
    truncated: false,
    total_line_bytes: text.length,
  }));
  const info: TextDocumentInfo = {
    encoding: 'UTF-8',
    detected_encoding: 'UTF-8',
    supported_encodings: ['UTF-8'],
    total_lines: slices.length,
    indexing_complete: true,
    is_markdown: false,
    is_csv: false,
    file_size: lines.join('\n').length,
  };
  let resolveInfo: (value: TextDocumentInfo) => void = () => {};
  const pendingInfo = new Promise<TextDocumentInfo>((resolve) => {
    resolveInfo = resolve;
  });

  vi.spyOn(engineClient, 'onEngineEvent').mockResolvedValue(() => {});
  vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
  vi.spyOn(engineClient, 'requestCancel').mockResolvedValue();
  vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
  vi.spyOn(engineClient, 'textGetInfo').mockReturnValue(pendingInfo);
  vi.spyOn(engineClient, 'textReadViewport').mockResolvedValue({
    start_line: 0,
    total_lines: slices.length,
    indexing_complete: true,
    lines: slices,
  });
  vi.spyOn(engineClient, 'textGetMinimap').mockResolvedValue({
    total_lines: slices.length,
    buckets: [{ start_line: 0, error_count: 0, warn_count: 0, match_count: 0 }],
    sampled: false,
    level_counts: { error: 0, warn: 0, info: 0, debug: 0, other: slices.length },
    has_timestamps: false,
    has_stack_traces: false,
  });

  return { releaseInfo: () => resolveInfo(info) };
}

const CASES = [
  {
    name: 'config view',
    docId: 911,
    file: 'settings.toml',
    ext: 'toml',
    toggle: 'config-view-toggle-btn',
    view: 'config-structured-view',
    loadingKey: 'text_viewer.cfg_loading',
    lines: ['[server]', 'port = 8080'],
    shows: 'port',
  },
  {
    name: 'JSON tree',
    docId: 912,
    file: 'records.json',
    ext: 'json',
    toggle: 'json-tree-toggle-btn',
    view: 'json-tree-view',
    loadingKey: 'text_viewer.inspector_loading_full',
    lines: ['{', '  "answer": 42', '}'],
    shows: 'answer',
  },
  {
    name: 'XML tree',
    docId: 913,
    file: 'feed.xml',
    ext: 'xml',
    toggle: 'xml-tree-toggle-btn',
    view: 'xml-tree-view',
    loadingKey: 'text_viewer.xml_loading',
    lines: ['<?xml version="1.0"?>', '<root><item id="1">x</item></root>'],
    shows: 'item',
  },
  {
    name: 'prose reader',
    docId: 914,
    file: 'story.txt',
    ext: 'txt',
    toggle: 'prose-reader-toggle-btn',
    view: 'prose-reader-view',
    loadingKey: 'text_viewer.prose_loading',
    lines: ['Chapter One', '', 'A sentence of ordinary prose for the reader view.'],
    shows: 'ordinary prose',
  },
];

describe('rich views toggled before the document info has arrived', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    useAppStore.setState({ tabs: [], activeDocId: null, viewerStates: {}, lastError: null });
  });

  it.each(CASES)('$name waits in its loading state and loads once the info is there', async (c) => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const doc = mockDocumentWithPendingInfo(c.lines);

    render(
      <I18nextProvider i18n={i18n}>
        <TextViewer tab={textTab(c.docId, c.file, c.ext)} />
      </I18nextProvider>,
    );

    fireEvent.click(await screen.findByTestId(c.toggle));

    // Once the panel code is ready, the document info is still pending.
    await waitFor(() => expect(screen.getByTestId('text-rich-stage')).toHaveTextContent(i18n.t(c.loadingKey)));
    expect(screen.queryByTestId(c.view)).not.toBeInTheDocument();
    expect(screen.queryByTestId('json-tree-invalid')).not.toBeInTheDocument();
    expect(engineClient.textReadViewport).not.toHaveBeenCalled();

    await act(async () => {
      doc.releaseInfo();
    });

    expect(await screen.findByTestId(c.view)).toHaveTextContent(c.shows);
    expect(screen.queryByTestId('json-tree-invalid')).not.toBeInTheDocument();
  });
});
