import { fireEvent, render, screen } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { describe, expect, it, vi } from 'vitest';
import { EpubPropertiesModal } from '../components/epub/EpubPropertiesModal';
import { EpubTocSidebar } from '../components/epub/EpubTocSidebar';
import { initI18nWithManifest } from '../i18n';
import type { EpubBookInfo } from '../types/epub';

const book = {
  title: 'Accessible Book',
  author: 'Author',
  language: 'ja',
  publisher: '',
  description: '',
  unique_identifier: 'urn:x',
  cover_href: null,
  page_progression: 'rtl',
  rendition_layout: 'pre-paginated',
  rendition_spread: 'auto',
  rendition_orientation: 'landscape',
  total_spine_bytes: 100,
  spine_count: 1,
  spine: [],
  toc: [{ title: 'Ch1', level: 1, spine_index: 0, fragment: null, href: 'ch1.xhtml' }],
  landmarks: [],
  page_list: [],
  contributors: ['Translator A (trl)'],
  collections: ['Series Name #3'],
  access_modes: ['textual', 'visual'],
  accessibility_features: ['alternativeText'],
  accessibility_hazards: ['noFlashingHazard'],
  accessibility_summary: 'Fully described.',
  accessibility_conformance: 'EPUB Accessibility 1.1 - WCAG 2.2 AA',
  list_of_illustrations: [
    { title: 'Figure 1', level: 1, spine_index: 0, fragment: 'fig1', href: 'ch1.xhtml' },
  ],
  list_of_tables: [
    { title: 'Table 1', level: 1, spine_index: 0, fragment: 'tab1', href: 'ch1.xhtml' },
  ],
  epub_version: '3.0',
  pub_date: '',
  rights: '',
  subjects: [],
  writing_mode_hint: null,
  direction_hint: null,
} as unknown as EpubBookInfo;

describe('EPUB-08 compatibility and accessibility metadata', () => {
  it('presents loi/lot navigation sections that jump via onSelectToc', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const onSelectToc = vi.fn();
    render(
      <I18nextProvider i18n={i18n}>
        <EpubTocSidebar
          docId={7}
          book={book}
          fallbackTitle="Accessible Book"
          activeItem={book.toc[0]}
          sidebarTab="toc"
          onChangeSidebarTab={vi.fn()}
          bookmarks={[]}
          onAddCurrentBookmark={vi.fn()}
          onSelectBookmark={vi.fn()}
          onDeleteBookmark={vi.fn()}
          bookmarkReview={{ confirm: vi.fn(), clear: vi.fn() }}
          searchHits={[]}
          activeSearchHitIndex={-1}
          onSelectSearchHit={vi.fn()}
          panelRef={{ current: null }}
          onSelectToc={onSelectToc}
        />
      </I18nextProvider>,
    );
    fireEvent.click(screen.getByTestId('epub-loi-toggle'));
    fireEvent.click(screen.getByText('Figure 1'));
    expect(onSelectToc).toHaveBeenCalledWith(
      expect.objectContaining({ fragment: 'fig1', spine_index: 0 }),
    );
    fireEvent.click(screen.getByTestId('epub-lot-toggle'));
    fireEvent.click(screen.getByText('Table 1'));
    expect(onSelectToc).toHaveBeenCalledWith(expect.objectContaining({ fragment: 'tab1' }));
  });

  it('presents contributor, collection and accessibility metadata in properties', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    render(
      <I18nextProvider i18n={i18n}>
        <EpubPropertiesModal
          open
          docId={7}
          book={book}
          fallbackTitle="Accessible Book"
          fileSizeBytes={1234}
          onClose={vi.fn()}
        />
      </I18nextProvider>,
    );
    expect(screen.getByText('Translator A (trl)')).toBeInTheDocument();
    expect(screen.getByText('Series Name #3')).toBeInTheDocument();
    expect(screen.getByText(/alternativeText/)).toBeInTheDocument();
    expect(screen.getByText('Fully described.')).toBeInTheDocument();
    expect(screen.getByText(/WCAG 2\.2 AA/)).toBeInTheDocument();
  });
});
