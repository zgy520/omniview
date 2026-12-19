import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { TextLineViewport } from '../components/text/TextLineViewport';
import type { TextLineEnding } from '../generated/text';
import type { FoldableLineRow } from '../components/text/utils/stackTraceFold';
import {
  resolveTextAdaptiveCapabilities,
  type TextAdaptiveCapabilities,
} from '../components/text/utils/textDocumentProfile';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: 'en' },
  }),
}));

const defaultCaps: TextAdaptiveCapabilities = resolveTextAdaptiveCapabilities({
  mimeOrExt: 'txt',
  title: 'sample.txt',
  info: null,
  minimap: null,
  filterSummary: null,
  selectedLevels: [],
  forceLogMode: false,
  tailEnabled: false,
  foldAllStacks: false,
  includeStackTraces: true,
  histogramOpen: false,
  hasSelectedTimeRange: false,
  hasSearchHits: false,
});

function makeRow(lineNumber: number, text: string, truncated = false): FoldableLineRow {
  return {
    line: {
      line_number: lineNumber,
      byte_offset: lineNumber * 32,
      text,
      truncated,
      total_line_bytes: text.length,
    },
    stackHeadLine: null,
    isStackHead: false,
    hiddenStackLines: 0,
    totalStackLines: 0,
    collapsed: false,
  };
}

function renderViewport(
  rows: FoldableLineRow[],
  options: {
    showWhitespace?: boolean;
    lineEnding?: TextLineEnding;
    searchOpen?: boolean;
    searchQuery?: string;
    wrap?: boolean;
  } = {},
) {
  return render(
    <div className="flex min-h-0 flex-1 flex-col overflow-auto">
      <TextLineViewport
        displayRows={rows}
        isFilterActive={false}
        filterSummary={null}
        activeHitLine={null}
        focusedLineNumber={null}
        adaptiveCaps={defaultCaps}
        syntaxLang={null}
        searchOpen={options.searchOpen ?? false}
        searchQuery={options.searchQuery ?? ''}
        includeChips={[]}
        caseSensitive={false}
        useRegex={false}
        highlightRules={[]}
        expandedContexts={{}}
        bookmarks={[]}
        wrap={options.wrap ?? false}
        showWhitespace={options.showWhitespace}
        lineEnding={options.lineEnding}
        onFocusLine={vi.fn()}
        onInspectLine={vi.fn()}
        onOpenContextMenu={vi.fn()}
        onToggleBookmark={vi.fn()}
        onToggleStackHead={vi.fn()}
        onToggleContext={vi.fn()}
        onJumpFromFilteredToSource={vi.fn()}
        onClearAllFilters={vi.fn()}
      />
    </div>,
  );
}

describe('TextLineViewport whitespace markers (TXT-02)', () => {
  it('decorates tabs, spaces, and EOL markers visually without mutating source textContent', () => {
    const raw = '\tfoo  bar baz';
    const { container } = renderViewport([makeRow(0, raw)], {
      showWhitespace: true,
      lineEnding: 'crlf',
    });

    const content = container.querySelector('[data-source-content="0"]')!;
    // Copy & coordinates still see the exact original bytes/text.
    expect(content.textContent).toBe(raw);
    expect(content.querySelectorAll('[data-ws="tab"]')).toHaveLength(1);
    expect(content.querySelectorAll('[data-ws="space"]')).toHaveLength(3);

    // EOL badge lives OUTSIDE data-source-content so copying a line excludes it.
    const eol = screen.getByTestId('ws-eol-marker');
    expect(eol).toHaveTextContent('CRLF');
    expect(content.contains(eol)).toBe(false);
    expect(eol).toHaveAttribute('aria-hidden', 'true');
  });

  it('preserves search highlight match text and original offsets when whitespace is shown', () => {
    const raw = 'alpha  beta  alpha';
    const { container } = renderViewport([makeRow(0, raw)], {
      showWhitespace: true,
      lineEnding: 'lf',
      searchOpen: true,
      searchQuery: 'beta  alpha',
    });

    const content = container.querySelector('[data-source-content="0"]')!;
    expect(content.textContent).toBe(raw);
    const mark = content.querySelector('mark[data-search-hit-idx="0"]')!;
    expect(mark.textContent).toBe('beta  alpha');
    expect(mark.querySelectorAll('[data-ws="space"]')).toHaveLength(2);
    expect(screen.getByTestId('ws-eol-marker')).toHaveTextContent('LF');
  });

  it('maps cr/mixed/none accurately and hides EOL marker on truncated lines', () => {
    const { rerender } = renderViewport([makeRow(0, 'a b')], {
      showWhitespace: true,
      lineEnding: 'cr',
    });
    expect(screen.getByTestId('ws-eol-marker')).toHaveTextContent('CR');

    rerender(
      <div className="flex min-h-0 flex-1 flex-col overflow-auto">
        <TextLineViewport
          displayRows={[makeRow(0, 'a b')]}
          isFilterActive={false}
          filterSummary={null}
          activeHitLine={null}
          focusedLineNumber={null}
          adaptiveCaps={defaultCaps}
          syntaxLang={null}
          searchOpen={false}
          searchQuery=""
          includeChips={[]}
          caseSensitive={false}
          useRegex={false}
          highlightRules={[]}
          expandedContexts={{}}
          bookmarks={[]}
          wrap={false}
          showWhitespace
          lineEnding="mixed"
          onFocusLine={vi.fn()}
          onInspectLine={vi.fn()}
          onOpenContextMenu={vi.fn()}
          onToggleBookmark={vi.fn()}
          onToggleStackHead={vi.fn()}
          onToggleContext={vi.fn()}
          onJumpFromFilteredToSource={vi.fn()}
          onClearAllFilters={vi.fn()}
        />
      </div>,
    );
    expect(screen.getByTestId('ws-eol-marker')).toHaveTextContent('EOL');

    rerender(
      <div className="flex min-h-0 flex-1 flex-col overflow-auto">
        <TextLineViewport
          displayRows={[makeRow(0, 'a b', true)]}
          isFilterActive={false}
          filterSummary={null}
          activeHitLine={null}
          focusedLineNumber={null}
          adaptiveCaps={defaultCaps}
          syntaxLang={null}
          searchOpen={false}
          searchQuery=""
          includeChips={[]}
          caseSensitive={false}
          useRegex={false}
          highlightRules={[]}
          expandedContexts={{}}
          bookmarks={[]}
          wrap={false}
          showWhitespace
          lineEnding="lf"
          onFocusLine={vi.fn()}
          onInspectLine={vi.fn()}
          onOpenContextMenu={vi.fn()}
          onToggleBookmark={vi.fn()}
          onToggleStackHead={vi.fn()}
          onToggleContext={vi.fn()}
          onJumpFromFilteredToSource={vi.fn()}
          onClearAllFilters={vi.fn()}
        />
      </div>,
    );
    expect(screen.queryByTestId('ws-eol-marker')).not.toBeInTheDocument();
  });

  it('caps whitespace decoration on huge lines and renders zero markers when disabled', () => {
    const huge = 'a '.repeat(2500);
    const { container } = renderViewport([makeRow(0, huge)], {
      showWhitespace: true,
      lineEnding: 'none',
      wrap: true,
    });
    expect(container.querySelectorAll('[data-ws]')).toHaveLength(0);
    expect(screen.queryByTestId('ws-eol-marker')).not.toBeInTheDocument();
    expect(container.querySelector('[data-source-content="0"]')?.textContent).toBe(huge);

    const { container: offContainer } = renderViewport([makeRow(1, '\tx y')], {
      showWhitespace: false,
      lineEnding: 'crlf',
    });
    expect(offContainer.querySelectorAll('[data-ws]')).toHaveLength(0);
    expect(offContainer.querySelector('[data-testid="ws-eol-marker"]')).not.toBeInTheDocument();
  });
});
