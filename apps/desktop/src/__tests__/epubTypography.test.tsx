import { fireEvent, render, screen } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { describe, expect, it, vi } from 'vitest';
import { EpubFootnotePopover } from '../components/epub/EpubFootnotePopover';
import { EpubTypographyPopover } from '../components/epub/EpubTypographyPopover';
import {
  clampLineHeight,
  clampMarginPx,
  epubReaderTextAttrs,
  parsePersistedEpubState,
} from '../components/epub/epubPagination';
import { initI18nWithManifest } from '../i18n';

describe('EPUB-06 typography settings', () => {
  it('clamps and snaps continuous line height and margin', () => {
    expect(clampLineHeight(99)).toBe(2.4);
    expect(clampLineHeight(0.5)).toBe(1.3);
    expect(clampLineHeight(1.83)).toBe(1.85);
    expect(clampLineHeight(Number.NaN)).toBe(1.75);
    expect(clampMarginPx(1000)).toBe(96);
    expect(clampMarginPx(1)).toBe(12);
    expect(clampMarginPx(43)).toBe(44);
  });

  it('migrates legacy margin tiers and rejects forged typography values', () => {
    expect(parsePersistedEpubState({ marginLevel: 2 })?.marginPx).toBe(68);
    expect(parsePersistedEpubState({ marginLevel: 0, marginPx: 52 })).toMatchObject({
      marginPx: 52,
      marginLevel: 1,
    });
    expect(
      parsePersistedEpubState({
        lineHeight: 100,
        letterSpacing: 9,
        wordSpacing: -3,
        paragraphIndent: 'bogus',
      }),
    ).toMatchObject({
      lineHeight: 2.4,
      letterSpacing: 0.06,
      wordSpacing: 0,
      paragraphIndent: 'publisher',
    });
    expect(parsePersistedEpubState({ paragraphIndent: 'indent' })?.paragraphIndent).toBe('indent');
  });

  it('shares one reader-attribute set across stage, split and notes', () => {
    const attrs = epubReaderTextAttrs({
      fontStack: 'Georgia, serif',
      textAlign: 'justify',
      hyphens: true,
      measureWidth: 'narrow',
      paragraphSpacing: 'relaxed',
      fontWeight: 'medium',
      letterSpacing: 0.03,
      wordSpacing: 0.08,
      paragraphIndent: 'none',
    });
    expect(attrs).toMatchObject({
      'data-ov-font': 'override',
      'data-ov-align': 'justify',
      'data-ov-letter': 'custom',
      'data-ov-word': 'custom',
      'data-ov-indent': 'none',
    });
    const plain = epubReaderTextAttrs({
      textAlign: 'auto',
      hyphens: false,
      measureWidth: 'normal',
      paragraphSpacing: 'normal',
      fontWeight: 'normal',
    });
    expect(plain['data-ov-letter']).toBeUndefined();
    expect(plain['data-ov-indent']).toBeUndefined();
  });

  it('steps line height/margin finely and hides reflow controls for fixed layout', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const onStepLineHeight = vi.fn();
    const onStepMargin = vi.fn();
    const onChangeLetterSpacing = vi.fn();
    const props = {
      layout: 'scroll' as const,
      fxlSpreadEnabled: false,
      lineHeight: 1.8,
      marginPx: 44,
      letterSpacing: 0,
      wordSpacing: 0,
      paragraphIndent: 'publisher' as const,
      fontFamily: 'publisher' as const,
      styleMode: 'publisher' as const,
      textAlign: 'auto' as const,
      hyphens: false,
      orphanTighten: true,
      measureWidth: 'normal' as const,
      writingMode: 'horizontal' as const,
      verticalStepMode: 'page' as const,
      onChangeLayout: vi.fn(),
      onToggleFxlSpread: vi.fn(),
      onStepLineHeight,
      onStepMargin,
      onChangeLetterSpacing,
      onChangeWordSpacing: vi.fn(),
      onChangeParagraphIndent: vi.fn(),
      onChangeFontFamily: vi.fn(),
      onChangeStyleMode: vi.fn(),
      onChangeTextAlign: vi.fn(),
      onToggleHyphens: vi.fn(),
      onToggleOrphanTighten: vi.fn(),
      onChangeMeasureWidth: vi.fn(),
      onChangeWritingMode: vi.fn(),
      onChangeVerticalStepMode: vi.fn(),
    };
    const { rerender } = render(
      <I18nextProvider i18n={i18n}>
        <EpubTypographyPopover isFixedLayout={false} {...props} />
      </I18nextProvider>,
    );
    fireEvent.click(screen.getByTestId('epub-line-height-inc'));
    fireEvent.click(screen.getByTestId('epub-margin-dec'));
    fireEvent.click(screen.getByTestId('epub-letter-spacing-0.03'));
    expect(onStepLineHeight).toHaveBeenCalledWith(1);
    expect(onStepMargin).toHaveBeenCalledWith(-1);
    expect(onChangeLetterSpacing).toHaveBeenCalledWith(0.03);
    expect(screen.getByTestId('epub-indent-indent')).toBeTruthy();

    rerender(
      <I18nextProvider i18n={i18n}>
        <EpubTypographyPopover isFixedLayout {...props} />
      </I18nextProvider>,
    );
    expect(screen.queryByTestId('epub-line-height-inc')).toBeNull();
    expect(screen.queryByTestId('epub-font-select')).toBeNull();
    expect(screen.getByTestId('epub-fxl-spread-btn')).toBeTruthy();
  });

  it('footnote pop-up follows reader typography', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const bounds = document.createElement('div');
    render(
      <I18nextProvider i18n={i18n}>
        <EpubFootnotePopover
          docId={1}
          footnote={{ label: '1', html: '<p>note text</p>', targetSpine: 0, targetFragment: null }}
          boundsRef={{ current: bounds }}
          readerFontSize={20}
          readerLineHeight={2.05}
          readerFontFamily="sans"
          readerTextAlign="justify"
          readerLetterSpacing={0.03}
          readerParagraphIndent="indent"
          onJumpToSource={vi.fn()}
          onClose={vi.fn()}
        />
      </I18nextProvider>,
    );
    const frame = screen.getByTestId('epub-note-frame') as HTMLIFrameElement;
    const note = frame.contentDocument?.querySelector('.ov-epub-content') as HTMLElement;
    expect(note).toBeTruthy();
    expect(note.getAttribute('data-ov-align')).toBe('justify');
    expect(note.getAttribute('data-ov-letter')).toBe('custom');
    expect(note.getAttribute('data-ov-indent')).toBe('indent');
    expect(note.style.lineHeight).toBe('2.05');
    expect(note.style.fontSize).toBe('16px');
  });
});
