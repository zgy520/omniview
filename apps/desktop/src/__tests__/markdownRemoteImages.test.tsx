import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { initI18nWithManifest } from '../i18n';
import { engineClient } from '../services/engineClient';
import { MarkdownViewerPane } from '../components/text/MarkdownViewerPane';
import { resolveMarkdownAnchor } from '../components/text/utils/markdownAnchors';
import {
  grantRemoteImageConsent,
  hasRemoteImageConsent,
  isLoadableRemoteImage,
  remoteImageHost,
  resetRemoteImageConsent,
  transferRemoteImageConsent,
} from '../components/text/utils/remoteImages';
import { resolveFenceLanguage } from '../components/text/utils/syntaxHighlight';

/** Remote images as the Rust renderer writes them: no `src`, URL in `data-md-remote-src`. */
const REMOTE_HTML = [
  '<h1 id="ov-md-h-0" data-md-slug="readme" data-source-line="0">Readme</h1>',
  '<p data-source-line="2"><a href="https://github.com/acme/ci">',
  '<img data-md-remote-src="https://img.shields.io/badge/ci-passing-green.svg" alt=""></a> ',
  '<img data-md-remote-src="https://cdn.example/shot.png" alt="Screenshot" title="Main window"> ',
  '<img data-md-remote-src="http://old.example/logo.png" alt="Logo"></p>',
  '<p data-source-line="4"><img src="omniview-md-rel://docs/local.png" alt="local"></p>',
].join('');

async function renderPane(docId = 960, html = REMOTE_HTML, tocOpen = false) {
  const i18n = await initI18nWithManifest(undefined, undefined, 'en');
  return render(
    <I18nextProvider i18n={i18n}>
      <MarkdownViewerPane
        docId={docId}
        html={html}
        fontSize={14}
        widthMode="standard"
        tocOpen={tocOpen}
        onTocChange={vi.fn()}
        onAdjustFontSize={vi.fn()}
      />
    </I18nextProvider>,
  );
}

function remoteImages(): HTMLImageElement[] {
  return Array.from(
    screen.getByTestId('md-article').querySelectorAll<HTMLImageElement>('img[data-md-remote-src]'),
  );
}

describe('Markdown reader remote images', () => {
  beforeEach(() => {
    resetRemoteImageConsent();
  });

  it('blocks remote images behind placeholders and a privacy banner by default', async () => {
    await renderPane();

    expect(await screen.findByTestId('md-remote-images-banner')).toHaveTextContent(
      '3 remote images from img.shields.io, cdn.example were blocked to protect your privacy',
    );
    const placeholders = screen.getAllByTestId('md-remote-image');
    expect(placeholders.map((p) => p.textContent)).toEqual(['img.shields.io', 'Screenshot', 'Logo']);
    expect(placeholders.map((p) => p.dataset.state)).toEqual(['blocked', 'blocked', 'blocked']);
    expect(placeholders[1]).toHaveAttribute('title', 'Remote image not loaded: cdn.example');
    // The badge placeholder stays inside its link.
    expect(placeholders[0].closest('a')).toHaveAttribute('href', 'https://github.com/acme/ci');
    for (const img of remoteImages()) {
      expect(img).not.toHaveAttribute('src');
      expect(img).toHaveAttribute('data-md-remote-state', 'blocked');
    }
    // Local images are untouched.
    expect(screen.getByAltText('local').getAttribute('src')).toContain('omniview-asset');
  });

  it('loads https images after opting in via /remote-img proxy and reports loaded, failed and insecure images', async () => {
    const allowSpy = vi.spyOn(engineClient, 'remoteImageAllowHost').mockResolvedValue();
    await renderPane();
    fireEvent.click(await screen.findByRole('button', { name: 'Load remote images' }));

    await waitFor(() => expect(allowSpy).toHaveBeenCalledTimes(2));
    expect(allowSpy).toHaveBeenCalledWith(960, 'img.shields.io');
    expect(allowSpy).toHaveBeenCalledWith(960, 'cdn.example');
    expect(screen.queryByTestId('md-remote-images-banner')).not.toBeInTheDocument();
    const [badge, shot, insecure] = remoteImages();
    expect(badge.getAttribute('src')).toContain('/remote-img?doc_id=960&url=');
    expect(badge.getAttribute('src')).toContain(
      encodeURIComponent('https://img.shields.io/badge/ci-passing-green.svg'),
    );
    expect(shot.getAttribute('src')).toContain('/remote-img?doc_id=960&url=');
    expect(shot.getAttribute('src')).toContain(
      encodeURIComponent('https://cdn.example/shot.png'),
    );
    expect(insecure).not.toHaveAttribute('src');

    const placeholders = screen.getAllByTestId('md-remote-image');
    expect(placeholders.map((p) => p.dataset.state)).toEqual(['loading', 'loading', 'insecure']);
    expect(placeholders[2]).toHaveAttribute('title', 'Insecure (HTTP) image not loaded: old.example');

    act(() => {
      badge.dispatchEvent(new Event('load'));
      shot.dispatchEvent(new Event('error'));
    });
    expect(badge).toHaveAttribute('data-md-remote-state', 'loaded');
    expect(placeholders[0].dataset.state).toBe('loaded');
    expect(shot).not.toHaveAttribute('src');
    expect(placeholders[1].dataset.state).toBe('failed');
    expect(placeholders[1]).toHaveAttribute('title', 'Remote image failed to load: cdn.example');

    // A loaded remote image opens in the lightbox like a local one.
    fireEvent.click(badge);
    expect(screen.getByTestId('md-image-lightbox')).toBeInTheDocument();
  });

  it('remembers the choice for this opening of the document only', async () => {
    const first = await renderPane(961);
    fireEvent.click(await screen.findByRole('button', { name: 'Load remote images' }));
    first.unmount();

    // The same document (e.g. after switching tabs) keeps loading remote images ...
    const again = await renderPane(961);
    await waitFor(() => expect(screen.queryByTestId('md-remote-images-banner')).not.toBeInTheDocument());
    expect(remoteImages()[0].getAttribute('src')).toContain('/remote-img?doc_id=961');
    again.unmount();

    // ... while another document (a new opening gets a new id) asks again.
    await renderPane(962);
    expect(await screen.findByTestId('md-remote-images-banner')).toBeInTheDocument();
    expect(remoteImages()[0]).not.toHaveAttribute('src');
  });

  it('keeps images blocked and shows the error when Rust authorization fails', async () => {
    const allowSpy = vi
      .spyOn(engineClient, 'remoteImageAllowHost')
      .mockRejectedValue(new Error('denied'));
    await renderPane(964);
    fireEvent.click(await screen.findByRole('button', { name: 'Load remote images' }));

    const error = await screen.findByTestId('md-remote-images-allow-error');
    expect(error).toHaveTextContent('img.shields.io');
    expect(error).toHaveTextContent('cdn.example');
    // The failed grant is not recorded as consent and no image starts loading.
    expect(hasRemoteImageConsent(964)).toBe(false);
    expect(screen.getByTestId('md-remote-images-banner')).toBeInTheDocument();
    for (const img of remoteImages()) {
      expect(img).not.toHaveAttribute('src');
    }

    // Retrying after the failure succeeds loads the images and clears the error.
    allowSpy.mockResolvedValue();
    fireEvent.click(screen.getByRole('button', { name: 'Load remote images' }));
    await waitFor(() =>
      expect(screen.queryByTestId('md-remote-images-banner')).not.toBeInTheDocument(),
    );
    expect(hasRemoteImageConsent(964, 'cdn.example')).toBe(true);
    expect(remoteImages()[1].getAttribute('src')).toContain('/remote-img?doc_id=964');
    allowSpy.mockRestore();
  });

  it('re-authorizes hosts with the Rust proxy after consent moves to a reopened document', async () => {
    const allowSpy = vi.spyOn(engineClient, 'remoteImageAllowHost').mockResolvedValue();
    const first = await renderPane(970);
    fireEvent.click(await screen.findByRole('button', { name: 'Load remote images' }));
    await waitFor(() => expect(allowSpy).toHaveBeenCalledWith(970, 'cdn.example'));
    first.unmount();

    // Reload/wake: same opening, new doc_id. The Rust allowlist was revoked with the old
    // document, so the pane must authorize the hosts again for the new id before loading.
    transferRemoteImageConsent(970, 971);
    await renderPane(971);
    await waitFor(() => expect(allowSpy).toHaveBeenCalledWith(971, 'img.shields.io'));
    expect(allowSpy).toHaveBeenCalledWith(971, 'cdn.example');
    await waitFor(() =>
      expect(remoteImages()[0].getAttribute('src')).toContain('/remote-img?doc_id=971'),
    );
    expect(screen.queryByTestId('md-remote-images-banner')).not.toBeInTheDocument();
    allowSpy.mockRestore();
  });

  it('shows no banner for documents without remote images', async () => {
    await renderPane(963, '<p data-source-line="0">Plain text</p>');
    expect(screen.getByTestId('md-article')).toHaveTextContent('Plain text');
    expect(screen.queryByTestId('md-remote-images-banner')).not.toBeInTheDocument();
  });

  it('accepts only https URLs on port 443 as loadable and shows a host for others', () => {
    expect(isLoadableRemoteImage('https://a.example/x.png')).toBe(true);
    expect(isLoadableRemoteImage('https://a.example:443/x.png')).toBe(true);
    for (const url of [
      'http://a.example/x.png',
      'https://a.example:8443/x.png',
      'https://a.example:80/x.png',
      'javascript:alert(1)',
      'data:image/png;base64,AA',
      'nope',
    ]) {
      expect(isLoadableRemoteImage(url)).toBe(false);
    }
    expect(remoteImageHost('https://a.example:8443/x.png')).toBe('a.example:8443');
    expect(remoteImageHost('nope')).toBe('nope');
  });
});

describe('author anchors from raw HTML', () => {
  it('resolves #fragment links to namespaced ids and anchor names', () => {
    const article = document.createElement('article');
    article.innerHTML = [
      '<a name="ov-md-user-install"></a>',
      '<div id="ov-md-user-faq">FAQ</div>',
      '<h2 id="ov-md-h-0" data-md-slug="usage">Usage</h2>',
    ].join('');
    expect(resolveMarkdownAnchor(article, '#install')?.getAttribute('name')).toBe('ov-md-user-install');
    expect(resolveMarkdownAnchor(article, '#faq')?.id).toBe('ov-md-user-faq');
    expect(resolveMarkdownAnchor(article, '#user-content-faq')?.id).toBe('ov-md-user-faq');
    expect(resolveMarkdownAnchor(article, '#usage')?.id).toBe('ov-md-h-0');
    expect(resolveMarkdownAnchor(article, '#missing')).toBeNull();
  });

  it('gives raw HTML headings ids of their own, so outline entries never point at another heading', async () => {
    // A raw <h2> sits between Markdown headings, which the renderer numbered ov-md-h-0 and -1;
    // an author also repeated one of those ids.
    await renderPane(
      990,
      [
        '<h1 id="ov-md-h-0" data-source-line="0">First</h1>',
        '<h2>Raw heading</h2>',
        '<h2 id="ov-md-h-1" data-source-line="4">Second</h2>',
        '<h3 id="ov-md-h-1">Forged duplicate</h3>',
      ].join(''),
      true,
    );
    const ids = Array.from(
      screen.getByTestId('md-article').querySelectorAll('h1, h2, h3'),
      (h) => h.id,
    );
    expect(ids).toEqual(['ov-md-h-0', 'ov-md-rawh-1', 'ov-md-h-1', 'ov-md-rawh-3']);
    expect(new Set(ids).size).toBe(ids.length);
    expect(screen.getByTestId('md-toc-item-ov-md-h-1')).toHaveTextContent('Second');
    expect(screen.getByTestId('md-toc-item-ov-md-rawh-1')).toHaveTextContent('Raw heading');
  });
});

describe('remote image consent across reloads', () => {
  beforeEach(() => {
    resetRemoteImageConsent();
  });

  it('moves the choice to the reopened document only', () => {
    grantRemoteImageConsent(10);
    transferRemoteImageConsent(10, 11);
    expect(hasRemoteImageConsent(11)).toBe(true);
    expect(hasRemoteImageConsent(10)).toBe(false);
    // Nothing to carry over for a document that never allowed remote images.
    transferRemoteImageConsent(12, 13);
    expect(hasRemoteImageConsent(13)).toBe(false);
  });
});

describe('code fence languages', () => {
  it('recognizes common fence names besides file extensions', () => {
    const cases: Array<[string, string | null]> = [
      ['rust', 'rust'],
      ['rs', 'rust'],
      ['Python', 'python'],
      ['python3', 'python'],
      ['javascript', 'js'],
      ['TypeScript', 'js'],
      ['tsx', 'js'],
      ['golang', 'go'],
      ['c++', 'cfamily'],
      ['c#', 'cfamily'],
      ['csharp', 'cfamily'],
      ['kotlin', 'cfamily'],
      ['shell', 'shell'],
      ['console', 'shell'],
      ['powershell', 'shell'],
      ['yaml', 'config'],
      ['postgresql', 'sql'],
      ['{.py}', 'python'],
      ['text', null],
      ['ruby', null],
      ['', null],
    ];
    for (const [info, expected] of cases) {
      expect(resolveFenceLanguage(info), info).toBe(expected);
    }
  });

  it('highlights ```rust and ```python blocks in the reader', async () => {
    await renderPane(
      991,
      [
        '<pre data-source-line="0"><code class="language-rust">fn main() { let s = "x"; }</code></pre>',
        '<pre data-source-line="2"><code class="language-python">def f(): return "y"</code></pre>',
      ].join(''),
    );
    const codes = screen.getByTestId('md-article').querySelectorAll('code');
    expect(codes[0].querySelector('.ov-syn-keyword')).toHaveTextContent('fn');
    expect(codes[1].querySelector('.ov-syn-keyword')).toHaveTextContent('def');
    // The badge keeps the name the author wrote.
    expect(screen.getAllByTestId('md-code-lang-badge').map((b) => b.textContent)).toEqual([
      'rust',
      'python',
    ]);
  });
});
