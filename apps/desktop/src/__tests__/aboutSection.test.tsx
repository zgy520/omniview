import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AboutSection } from '../components/AboutSection';
import { engineClient } from '../services/engineClient';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) =>
      params ? `${key}:${JSON.stringify(params)}` : key,
    i18n: { language: 'en' },
  }),
}));

const originalUserAgent = navigator.userAgent;

function setUserAgent(value: string) {
  Object.defineProperty(navigator, 'userAgent', { value, configurable: true });
}

describe('UI-02 AboutSection hardening', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    setUserAgent('Mozilla/5.0 (X11; Linux x86_64)');
  });

  afterEach(() => {
    setUserAgent(originalUserAgent);
  });

  it('probe failure reports unknown instead of claiming PDFium is bundled', async () => {
    vi.spyOn(engineClient, 'pluginStatus').mockRejectedValue(new Error('no bridge'));
    render(<AboutSection version="0.2.0" />);
    await waitFor(() =>
      expect(screen.getByTestId('about-pdfium-status')).toHaveTextContent(
        'about.pdfium_unknown',
      ),
    );
  });

  it('null probe result settles as unknown instead of checking forever', async () => {
    vi.spyOn(engineClient, 'pluginStatus').mockResolvedValue(null as never);
    render(<AboutSection version="0.2.0" />);
    await waitFor(() =>
      expect(screen.getByTestId('about-pdfium-status')).toHaveTextContent(
        'about.pdfium_unknown',
      ),
    );
  });

  it('missing PDFium shows the repair guidance state', async () => {
    vi.spyOn(engineClient, 'pluginStatus').mockResolvedValue({
      plugin_id: 'omniview.viewer.pdfium',
      installed: false,
      version: null,
      abi_version: 1,
      policy: 'dynamic_download',
    } as never);
    render(<AboutSection version="0.2.0" />);
    await waitFor(() =>
      expect(screen.getByTestId('about-pdfium-status')).toHaveTextContent(
        'about.pdfium_missing',
      ),
    );
  });

  it('non-Windows default-apps click shows guidance and never fires ms-settings', async () => {
    vi.spyOn(engineClient, 'pluginStatus').mockRejectedValue(new Error('no bridge'));
    const openSpy = vi.spyOn(engineClient, 'openExternalUrl').mockResolvedValue(undefined);
    render(<AboutSection version="0.2.0" />);
    fireEvent.click(screen.getByTestId('about-default-apps-btn'));
    expect(openSpy).not.toHaveBeenCalled();
    expect(screen.getByTestId('about-default-apps-unsupported')).toHaveTextContent(
      'about.default_apps_unsupported',
    );
  });

  it('Windows default-apps click opens the settings guidance URI only', async () => {
    setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64)');
    vi.spyOn(engineClient, 'pluginStatus').mockRejectedValue(new Error('no bridge'));
    const openSpy = vi.spyOn(engineClient, 'openExternalUrl').mockResolvedValue(undefined);
    render(<AboutSection version="0.2.0" />);
    fireEvent.click(screen.getByTestId('about-default-apps-btn'));
    expect(openSpy).toHaveBeenCalledWith('ms-settings:defaultapps');
    expect(screen.getByTestId('about-default-apps-hint')).toHaveTextContent(
      'ms-settings:defaultapps',
    );
  });
});
