import { fireEvent, render, screen } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PdfPropertiesModal } from '../components/pdf/PdfPropertiesModal';
import { initI18nWithManifest } from '../i18n';
import type { PdfDocumentInfo } from '../types/engine';
import { detectShortcutConflict, parseShortcutOverrides } from '../utils/customShortcuts';
import { prefersReducedMotion, smoothScrollBehavior } from '../utils/motion';

const INFO: PdfDocumentInfo = {
  plugin_installed: true,
  password_required: false,
  page_count: 1,
  title: 'a.pdf',
  pages: [{ page_index: 0, width_pt: 595, height_pt: 842, label: '1' }],
  outline: [],
  metadata: {
    title: 'A',
    author: null,
    subject: null,
    keywords: null,
    creator: null,
    producer: null,
    creation_date: null,
    mod_date: null,
    pdf_version: null,
    encrypted: false,
    permissions: null,
  },
} as unknown as PdfDocumentInfo;

afterEach(() => {
  vi.restoreAllMocks();
});

describe('QA-05 desktop compatibility', () => {
  it('custom shortcuts cannot shadow fixed app shortcuts', () => {
    for (const combo of ['Ctrl+F', 'Ctrl+P', 'Ctrl+G', 'Ctrl+B', 'Ctrl+D', 'F2', 'F5', 'Alt+Shift+S']) {
      expect(detectShortcutConflict('open_file', combo, {})).toEqual({ kind: 'reserved' });
      expect(parseShortcutOverrides({ open_file: combo })).toEqual({});
    }
    expect(detectShortcutConflict('open_file', 'Ctrl+Shift+O', {})).toBeNull();
  });

  it('smooth scrolling is gated by prefers-reduced-motion', () => {
    const stub = (matches: boolean) =>
      vi.spyOn(window, 'matchMedia').mockImplementation(
        (query: string) =>
          ({
            matches,
            media: query,
            addEventListener: () => {},
            removeEventListener: () => {},
          }) as unknown as MediaQueryList,
      );
    stub(true);
    expect(prefersReducedMotion()).toBe(true);
    expect(smoothScrollBehavior()).toBe('auto');
    stub(false);
    expect(prefersReducedMotion()).toBe(false);
    expect(smoothScrollBehavior()).toBe('smooth');
  });

  it('pdf properties modal traps Tab and returns focus on close', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const opener = document.createElement('button');
    document.body.appendChild(opener);
    opener.focus();
    const { rerender } = render(
      <I18nextProvider i18n={i18n}>
        <PdfPropertiesModal
          open
          info={INFO}
          currentPageMetric={INFO.pages[0]}
          fileSizeBytes={1}
          onClose={() => {}}
        />
      </I18nextProvider>,
    );
    const dialog = screen.getByTestId('pdf-properties-modal');
    const close = screen.getByTestId('pdf-properties-close');
    // Initial focus moved inside the dialog.
    expect(dialog.contains(document.activeElement)).toBe(true);
    // Tab from the last focusable wraps instead of escaping to the background.
    close.focus();
    fireEvent.keyDown(document, { key: 'Tab' });
    expect(dialog.contains(document.activeElement)).toBe(true);
    rerender(
      <I18nextProvider i18n={i18n}>
        <PdfPropertiesModal
          open={false}
          info={INFO}
          currentPageMetric={INFO.pages[0]}
          fileSizeBytes={1}
          onClose={() => {}}
        />
      </I18nextProvider>,
    );
    expect(document.activeElement).toBe(opener);
    opener.remove();
  });
});
