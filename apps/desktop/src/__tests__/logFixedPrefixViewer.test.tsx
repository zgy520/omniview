import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { afterEach, expect, it, vi } from 'vitest';
import { TextViewer } from '../components/TextViewer';
import { initI18nWithManifest } from '../i18n';
import { engineClient } from '../services/engineClient';
import { useAppStore } from '../store/appStore';
import type { DocOpenResponse } from '../types/engine';

const tab: DocOpenResponse = {
  doc_id: 729, file_id: 'log-fixed', uri: 'file:///D:/logs/fixed.log', viewer_kind: 'text',
  capabilities: { read: true, search: true, outline: false, text_extract: true, edit: false, export: false },
  metadata: { title: 'fixed.log', mime_or_ext: 'log', size_bytes: 64000 },
  fast_fingerprint: 'fp-fixed', canonical_key: null, identity_verified: false,
  last_anchor: null, zoom_scale: 1, view_state: null, open_ms: 1,
};
const line = (n: number) => ({ line_number: n, byte_offset: 64 * n,
  text: `2026-12-04 10:00:00.123Z INFO service=pay request=${n} event=captured amount=100`,
  truncated: false, total_line_bytes: 64 });

afterEach(() => { vi.restoreAllMocks(); useAppStore.setState({ tabs: [], activeDocId: null, viewerStates: {} }); });

it('LOG-29 toolbar config is per-view, changes no reading row, and pauses during wrap', async () => {
  useAppStore.setState({ tabs: [], activeDocId: null, viewerStates: {} });
  vi.spyOn(Element.prototype, 'clientWidth', 'get').mockImplementation(function (this: Element) {
    return this.getAttribute('data-testid') === 'text-virtual-scroller' ? 1400 : 0;
  });
  vi.spyOn(engineClient, 'onEngineEvent').mockResolvedValue(() => {});
  vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
  vi.spyOn(engineClient, 'requestCancel').mockResolvedValue();
  vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
  vi.spyOn(engineClient, 'textGetInfo').mockResolvedValue({
    encoding: 'UTF-8', detected_encoding: 'UTF-8', supported_encodings: ['UTF-8'],
    total_lines: 1000, indexing_complete: true, is_markdown: false, is_csv: false, file_size: 64000,
  });
  const viewport = vi.spyOn(engineClient, 'textReadViewport').mockImplementation(async (_id, start, count) => ({
    start_line: start, total_lines: 1000, indexing_complete: true,
    lines: Array.from({ length: Math.min(count, 1000 - start) }, (_, i) => line(start + i)),
  }));
  vi.spyOn(engineClient, 'textGetMinimap').mockResolvedValue({
    buckets: [], sampled: false, partial: false, total_lines: 1000,
  } as never);
  const i18n = await initI18nWithManifest(undefined, undefined, 'en');
  const { container } = render(<I18nextProvider i18n={i18n}><TextViewer tab={tab}/></I18nextProvider>);
  expect(await screen.findByTestId('log-line-0')).toBeInTheDocument();
  const scroller = screen.getByTestId('text-virtual-scroller');
  const first = () => scroller.querySelector('[data-source-content]')?.getAttribute('data-source-content');
  const originalTop = scroller.scrollTop;
  expect(first()).toBe('0');
  expect(scroller.querySelector('[data-log-fixed-prefix]')).toBeNull();
  fireEvent.click(screen.getByTestId('log-tools-menu-btn'));
  fireEvent.change(screen.getByTestId('log-fixed-prefix-mode'), { target: { value: 'field' } });
  await waitFor(() => expect(scroller.querySelector('[data-log-fixed-prefix]')?.textContent).toBe('2026-12-04 10:00:00.123Z INFO service=pay'));
  fireEvent.change(screen.getByTestId('log-fixed-prefix-field'), { target: { value: 'request' } });
  expect(scroller.querySelector('[data-log-fixed-prefix]')?.textContent).toBe('2026-12-04 10:00:00.123Z INFO service=pay request=0');
  const callCount = viewport.mock.calls.length;
  scroller.scrollLeft = 300;
  fireEvent.scroll(scroller);
  expect(first()).toBe('0');
  expect(scroller.scrollTop).toBe(originalTop);
  expect(viewport.mock.calls.length).toBe(callCount);
  fireEvent.click(screen.getByTestId('text-wrap-toggle-btn'));
  expect(scroller.querySelector('[data-log-fixed-prefix]')).toBeNull();
  fireEvent.click(screen.getByTestId('text-wrap-toggle-btn'));
  expect(scroller.querySelector('[data-log-fixed-prefix]')?.textContent).toContain('request=0');
  expect(container.querySelector('[data-source-content="0"]')?.textContent).toBe(line(0).text);
  await waitFor(() => expect(useAppStore.getState().viewerStates[tab.doc_id]).toMatchObject({
    logFixedPrefix: { mode: 'field', field: 'request' },
  }));
});
