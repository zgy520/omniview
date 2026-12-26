import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { initI18nWithManifest } from '../i18n';
import { MarkdownViewerPane } from '../components/text/MarkdownViewerPane';
import { takeContextMenuContributions } from '../utils/contextMenuContributions';
import { readerHitElements, readerHitTexts } from './support/highlightApi';

/** Formulas as the Rust renderer writes them (MathML Core, source in `data-md-tex`). */
const MATH_HTML = [
  '<p data-source-line="0">Area x of <span class="ov-md-math" data-md-tex="\\pi r^2"><math>',
  '<mi>π</mi><msup><mi>r</mi><mn>2</mn></msup></math></span> with x again.</p>',
  '<div class="ov-md-math ov-md-math-display" data-source-line="2" data-md-tex="\\frac{x}{y}">',
  '<math display="block"><mfrac><mi>x</mi><mi>y</mi></mfrac></math></div>',
  '<p data-source-line="6">Bad <span class="ov-md-math" data-md-tex="\\badcmd{x}" data-md-math-error="">',
  '<code>\\badcmd{x}</code></span> formula.</p>',
].join('');

async function renderPane(props: Partial<Parameters<typeof MarkdownViewerPane>[0]> = {}) {
  const i18n = await initI18nWithManifest(undefined, undefined, 'en');
  const ui = (extra: Partial<Parameters<typeof MarkdownViewerPane>[0]>) => (
    <I18nextProvider i18n={i18n}>
      <MarkdownViewerPane
        docId={970}
        html={MATH_HTML}
        fontSize={14}
        widthMode="standard"
        tocOpen={false}
        onTocChange={vi.fn()}
        onAdjustFontSize={vi.fn()}
        {...props}
        {...extra}
      />
    </I18nextProvider>
  );
  const view = render(ui({}));
  return { ...view, rerenderWith: (extra: Partial<Parameters<typeof MarkdownViewerPane>[0]>) => view.rerender(ui(extra)) };
}

describe('Markdown reader formulas', () => {
  it('explains formulas that could not be rendered', async () => {
    await renderPane();
    const failed = screen.getByTestId('md-article').querySelector('[data-md-math-error]');
    expect(failed).toHaveAttribute(
      'title',
      'This formula could not be rendered; its LaTeX source is shown',
    );
    expect(failed).toHaveTextContent('\\badcmd{x}');
  });

  it('never puts search highlights inside MathML', async () => {
    const onReaderSearchCountChange = vi.fn();
    const { rerenderWith } = await renderPane({ onReaderSearchCountChange });
    rerenderWith({ searchQuery: 'x' });

    const article = screen.getByTestId('md-article');
    // Two prose hits ("Area x", "x again"); the source of the failed formula is plain text too.
    // Highlighting waits for typing to pause.
    await waitFor(() => expect(readerHitTexts()).toHaveLength(3));
    expect(readerHitElements().map((el) => el.closest('math'))).toEqual([null, null, null]);
    expect(onReaderSearchCountChange).toHaveBeenLastCalledWith(3);
    expect(article.querySelector('math mark')).toBeNull();
    expect(article.querySelector('mfrac')?.children).toHaveLength(2);
  });

  it('offers the LaTeX source of a formula in the context menu', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    await renderPane();
    const article = screen.getByTestId('md-article');

    fireEvent.contextMenu(article.querySelector('mfrac mi')!);
    let items = takeContextMenuContributions();
    expect(items.map((i) => i.id)).toEqual(['md-copy-latex']);
    expect(items[0].label).toBe('Copy LaTeX');
    items[0].run();
    expect(writeText).toHaveBeenLastCalledWith('\\frac{x}{y}');

    // A formula that failed to render still offers its source.
    fireEvent.contextMenu(article.querySelector('[data-md-math-error] code')!);
    items = takeContextMenuContributions();
    items.find((i) => i.id === 'md-copy-latex')!.run();
    expect(writeText).toHaveBeenLastCalledWith('\\badcmd{x}');

    // Prose has no formula entry.
    fireEvent.contextMenu(screen.getByText(/with x again/));
    expect(takeContextMenuContributions().map((i) => i.id)).toEqual(['md-select-all']);
  });
});
