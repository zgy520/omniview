import { render, waitFor } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { initI18nWithManifest } from '../i18n';
import { engineClient } from '../services/engineClient';
import { useAppStore } from '../store/appStore';

describe('Global external link interception', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    useAppStore.setState({
      tabs: [],
      activeDocId: null,
      recentFiles: [],
      lastError: null,
      shellErrors: [],
      wakeErrors: {},
    });
  });

  it('prevents WebView navigation and opens http/https/mailto links via engineClient while preserving internal anchors', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const openExternalSpy = vi
      .spyOn(engineClient, 'openExternalUrl')
      .mockResolvedValue(undefined);

    const { container } = render(
      <I18nextProvider i18n={i18n}>
        <App />
      </I18nextProvider>,
    );

    // Wait for initial bootstrap to settle
    await waitFor(() => {
      expect(container.firstElementChild).not.toBeNull();
    });

    const host = document.createElement('div');
    host.innerHTML = `
      <a id="ext" href="https://example.com/docs">Ext</a>
      <a id="mail" href="mailto:hi@example.com">Mail</a>
      <a id="epub-anchor" href="#ov-epub-link:ch2">Internal</a>
      <a id="unsafe" href="javascript:alert(1)">Unsafe</a>
      <a id="rel" href="relative/page.html">Relative</a>
    `;
    container.appendChild(host);

    const dispatchClick = (id: string) => {
      const el = host.querySelector<HTMLAnchorElement>(`#${id}`)!;
      const evt = new MouseEvent('click', { bubbles: true, cancelable: true });
      el.dispatchEvent(evt);
      return evt;
    };

    const extEvt = dispatchClick('ext');
    expect(extEvt.defaultPrevented).toBe(true);
    expect(openExternalSpy).toHaveBeenCalledWith('https://example.com/docs');

    const mailEvt = dispatchClick('mail');
    expect(mailEvt.defaultPrevented).toBe(true);
    expect(openExternalSpy).toHaveBeenCalledWith('mailto:hi@example.com');

    openExternalSpy.mockClear();

    dispatchClick('epub-anchor');
    expect(openExternalSpy).not.toHaveBeenCalled();

    const unsafeEvt = dispatchClick('unsafe');
    expect(unsafeEvt.defaultPrevented).toBe(true);
    expect(openExternalSpy).not.toHaveBeenCalled();

    const relEvt = dispatchClick('rel');
    expect(relEvt.defaultPrevented).toBe(true);
    expect(openExternalSpy).not.toHaveBeenCalled();
  });
});
