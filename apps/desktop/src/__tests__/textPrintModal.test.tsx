import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { initI18nWithManifest } from '../i18n';
import { engineClient } from '../services/engineClient';
import { MAX_TEXT_PRINT_LINES, TextPrintModal } from '../components/text/TextPrintModal';

async function renderModal(props: Parameters<typeof TextPrintModal>[0]) {
  const i18n = await initI18nWithManifest(undefined, undefined, 'en');
  const utils = render(
    <I18nextProvider i18n={i18n}>
      <TextPrintModal {...props} />
    </I18nextProvider>,
  );
  const rerenderModal = (next: Parameters<typeof TextPrintModal>[0]) =>
    utils.rerender(
      <I18nextProvider i18n={i18n}>
        <TextPrintModal {...next} />
      </I18nextProvider>,
    );
  return { ...utils, rerenderModal };
}

describe('TXT-03 TextPrintModal hardening', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('isolates split-pane print via data-ov-print-doc and restores peer roots afterward', async () => {
    vi.spyOn(engineClient, 'textReadViewport').mockResolvedValue({
      start_line: 0,
      total_lines: 1,
      indexing_complete: true,
      lines: [
        { line_number: 0, byte_offset: 0, byte_len: 5, text: 'hello', ending: 'lf', truncated: false },
      ],
    } as never);

    const peer = document.createElement('article');
    peer.setAttribute('data-ov-print-root', '');
    peer.setAttribute('data-ov-print-doc', '99');
    document.body.appendChild(peer);

    let peerHadRootDuringPrint = true;
    let activeDocDuringPrint: string | null = null;
    const printSpy = vi.spyOn(window, 'print').mockImplementation(() => {
      peerHadRootDuringPrint = peer.hasAttribute('data-ov-print-root');
      activeDocDuringPrint =
        document.querySelector('[data-ov-print-root]')?.getAttribute('data-ov-print-doc') ?? null;
      window.dispatchEvent(new Event('afterprint'));
    });

    const onClose = vi.fn();
    try {
      await renderModal({
        open: true,
        onClose,
        docId: 42,
        title: 'notes.txt',
        totalLines: 1,
      });

      fireEvent.click(screen.getByTestId('text-print-confirm'));
      await waitFor(() => expect(printSpy).toHaveBeenCalledTimes(1));
      expect(peerHadRootDuringPrint).toBe(false);
      expect(activeDocDuringPrint).toBe('42');
      expect(peer.hasAttribute('data-ov-print-root')).toBe(true);
      await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    } finally {
      peer.remove();
    }
  });

  it('cancels in-flight paged fetch on Esc / close without triggering window.print()', async () => {
    let resolveBatch!: (value: unknown) => void;
    vi.spyOn(engineClient, 'textReadViewport').mockImplementation(
      () => new Promise((resolve) => { resolveBatch = resolve; }) as never,
    );
    const printSpy = vi.spyOn(window, 'print').mockImplementation(() => {});
    const onClose = vi.fn();

    const { rerenderModal } = await renderModal({
      open: true,
      onClose,
      docId: 10,
      title: 'slow.log',
      totalLines: 100,
    });

    fireEvent.click(screen.getByTestId('text-print-confirm'));
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);

    rerenderModal({
      open: false,
      onClose,
      docId: 10,
      title: 'slow.log',
      totalLines: 100,
    });

    resolveBatch({
      start_line: 0,
      total_lines: 100,
      indexing_complete: true,
      lines: [
        { line_number: 0, byte_offset: 0, byte_len: 4, text: 'late', ending: 'lf', truncated: false },
      ],
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(printSpy).not.toHaveBeenCalled();
  });

  it('cancels in-flight paged fetch when docId switches', async () => {
    let resolveBatch!: (value: unknown) => void;
    vi.spyOn(engineClient, 'textReadViewport').mockImplementation(
      () => new Promise((resolve) => { resolveBatch = resolve; }) as never,
    );
    const printSpy = vi.spyOn(window, 'print').mockImplementation(() => {});
    const onClose = vi.fn();

    const { rerenderModal } = await renderModal({
      open: true,
      onClose,
      docId: 10,
      title: 'first.log',
      totalLines: 50,
    });

    fireEvent.click(screen.getByTestId('text-print-confirm'));
    rerenderModal({
      open: true,
      onClose,
      docId: 20,
      title: 'second.log',
      totalLines: 50,
    });

    resolveBatch({
      start_line: 0,
      total_lines: 50,
      indexing_complete: true,
      lines: [
        { line_number: 0, byte_offset: 0, byte_len: 5, text: 'stale', ending: 'lf', truncated: false },
      ],
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(printSpy).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('handles 0-line empty files cleanly without issuing textReadViewport', async () => {
    const readSpy = vi.spyOn(engineClient, 'textReadViewport');
    const printSpy = vi.spyOn(window, 'print').mockImplementation(() => {
      window.dispatchEvent(new Event('afterprint'));
    });
    const onClose = vi.fn();

    await renderModal({
      open: true,
      onClose,
      docId: 7,
      title: 'empty.txt',
      totalLines: 0,
    });

    fireEvent.click(screen.getByTestId('text-print-confirm'));
    await waitFor(() => expect(printSpy).toHaveBeenCalledTimes(1));
    expect(readSpy).not.toHaveBeenCalled();
    expect(screen.getByTestId('text-print-surface')).toHaveAttribute('data-ov-print-doc', '7');
  });

  it('renders localized message for structured AppError rejections instead of [object Object]', async () => {
    vi.spyOn(engineClient, 'textReadViewport').mockRejectedValue({
      code: 'PERMISSION_DENIED',
      recoverable: true,
      params: { reason: 'access_denied' },
    });
    const printSpy = vi.spyOn(window, 'print');

    await renderModal({
      open: true,
      onClose: vi.fn(),
      docId: 8,
      title: 'secret.log',
      totalLines: 10,
    });

    fireEvent.click(screen.getByTestId('text-print-confirm'));
    const errEl = await screen.findByTestId('text-print-error');
    expect(errEl.textContent).not.toContain('[object Object]');
    expect(errEl.textContent?.trim().length).toBeGreaterThan(0);
    expect(printSpy).not.toHaveBeenCalled();
  });

  it('enforces line cap notice on oversized selection scope', async () => {
    const bigSel = Array.from({ length: MAX_TEXT_PRINT_LINES + 5 }, (_, i) => `row-${i}`).join('\n');
    const printSpy = vi.spyOn(window, 'print').mockImplementation(() => {
      window.dispatchEvent(new Event('afterprint'));
    });

    await renderModal({
      open: true,
      onClose: vi.fn(),
      docId: 9,
      title: 'sel.txt',
      totalLines: MAX_TEXT_PRINT_LINES + 5,
      selectedText: bigSel,
    });

    fireEvent.click(screen.getByTestId('text-print-confirm'));
    await waitFor(() => expect(printSpy).toHaveBeenCalledTimes(1));
    expect(screen.getByTestId('text-print-truncated-note')).toBeInTheDocument();
  });
});
