import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TextViewer } from '../components/TextViewer';
import { initI18nWithManifest } from '../i18n';
import { engineClient } from '../services/engineClient';
import { useAppStore } from '../store/appStore';
import type { DocOpenResponse } from '../types/engine';
import {
  isIgnoreFile,
  parseIgnoreDocument,
  testIgnorePath,
} from '../components/text/utils/ignoreRules';
import { resolveSyntaxLanguage, tokenizeSyntaxLine } from '../components/text/utils/syntaxHighlight';
import { resolveTextAdaptiveCapabilities } from '../components/text/utils/textDocumentProfile';

function makeIgnoreTab(docId: number, title = '.gitignore', mimeOrExt = 'gitignore'): DocOpenResponse {
  return {
    doc_id: docId,
    file_id: `ignore-${docId}`,
    uri: `file:///D:/repo/${title}`,
    viewer_kind: 'text',
    capabilities: {
      read: true,
      search: true,
      outline: false,
      text_extract: true,
      edit: false,
      export: false,
    },
    metadata: {
      title,
      mime_or_ext: mimeOrExt,
      size_bytes: 512,
    },
    last_anchor: null,
    zoom_scale: 1,
    view_state: null,
    fast_fingerprint: `fp-${docId}`,
    canonical_key: `key-${docId}`,
    identity_verified: true,
    open_ms: 1,
  };
}

describe('.gitignore parser, static linter, path match simulator, and Rules View UI', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    useAppStore.setState({
      tabs: [],
      activeDocId: null,
      viewerStates: {},
    });
  });

  it('recognizes dotfile ignore formats, classifies profile as code, and highlights ignore tokens', () => {
    expect(isIgnoreFile('gitignore', '.gitignore')).toBe(true);
    expect(isIgnoreFile('txt', '.dockerignore')).toBe(true);
    expect(isIgnoreFile('txt', 'exclude')).toBe(true);
    expect(isIgnoreFile('rs', 'main.rs')).toBe(false);

    expect(resolveSyntaxLanguage('gitignore', '.gitignore')).toBe('ignore');
    expect(resolveSyntaxLanguage('', '.npmignore')).toBe('ignore');

    const caps = resolveTextAdaptiveCapabilities({
      mimeOrExt: 'gitignore',
      title: '.gitignore',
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
    expect(caps.profile).toBe('code');
    expect(caps.isLogProfile).toBe(false);

    expect(tokenizeSyntaxLine('# Build artifacts', 'ignore')).toEqual([
      { text: '# Build artifacts', kind: 'comment' },
    ]);
    const negTokens = tokenizeSyntaxLine('!apps/**/keep*.log', 'ignore');
    expect(negTokens[0]).toEqual({ text: '!', kind: 'keyword' });
    expect(negTokens.some((t) => t.kind === 'attr' && t.text === '**')).toBe(true);
    expect(negTokens.some((t) => t.kind === 'type' && t.text === '/')).toBe(true);
  });

  it('parses comment groups, detects all 6 static pitfalls, and accurately simulates git check-ignore -v', () => {
    const sample = [
      '# Build outputs',
      '/target/',
      'build/',
      '!build/important.txt',
      'dist/*',
      '!dist/keep.txt',
      '',
      '# Logs & traps',
      '!app.log',
      '*.log',
      '*.log',
      '*.tmp # inline note',
      'win\\path.txt',
      'trailing.txt   ',
      'a/**/b/*.js',
    ].join('\n');

    const model = parseIgnoreDocument(sample);
    expect(model.sections.length).toBe(2);
    expect(model.sections[0].title).toBe('Build outputs');
    expect(model.sections[1].title).toBe('Logs & traps');
    expect(model.stats.ruleCount).toBe(12);
    expect(model.stats.negationCount).toBe(3);

    const codes = model.diagnostics.map((d) => d.code);
    expect(codes).toContain('unreachable_negation'); // !build/important.txt blocked by build/
    expect(codes).toContain('shadowed_rule'); // !app.log overridden by later *.log
    expect(codes).toContain('duplicate_rule'); // second *.log
    expect(codes).toContain('inline_comment'); // *.tmp # inline note
    expect(codes).toContain('windows_backslash'); // win\path.txt
    expect(codes).toContain('trailing_whitespace'); // trailing.txt   

    // !dist/keep.txt is REACHABLE because parent used `dist/*` (not `dist/`)
    const distKeep = testIgnorePath(model, 'dist/keep.txt');
    expect(distKeep?.status).toBe('negated');
    expect(distKeep?.winningRule?.lineNumber).toBe(5);
    expect(distKeep?.trace.length).toBe(2);

    // !build/important.txt is BLOCKED by parent directory `build/` (line 2)
    const buildImportant = testIgnorePath(model, 'build\\important.txt');
    expect(buildImportant?.status).toBe('ignored');
    expect(buildImportant?.blockedByParentDir?.dirPath).toBe('build/');
    expect(buildImportant?.blockedByParentDir?.rule.lineNumber).toBe(2);

    // Root-anchored `/target/` matches root dir, NOT nested dir
    expect(testIgnorePath(model, 'target/debug/app')?.status).toBe('ignored');
    expect(testIgnorePath(model, 'sub/target/debug/app')?.status).toBe('tracked');

    // `a/**/b/*.js` matches zero or more intermediate dirs
    expect(testIgnorePath(model, 'a/b/index.js')?.status).toBe('ignored');
    expect(testIgnorePath(model, 'a/x/y/b/index.js')?.status).toBe('ignored');
    expect(testIgnorePath(model, 'a/b/c/index.js')?.status).toBe('tracked');

    // Last-match-wins: `!app.log` overridden by later `*.log`
    const appLog = testIgnorePath(model, 'app.log');
    expect(appLog?.status).toBe('ignored');
    expect(appLog?.trace.length).toBe(3);
  });

  it('opens .gitignore directly in Rules View by default, runs path tester, filters issues, and jumps to Source line', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const lines = [
      '# Rust & Tauri build artifacts',
      '/target/',
      'build/',
      '!build/keep.txt',
      '*.log',
    ];

    vi.spyOn(engineClient, 'onEngineEvent').mockResolvedValue(() => {});
    vi.spyOn(engineClient, 'docListBookmarks').mockResolvedValue([]);
    vi.spyOn(engineClient, 'docSaveReadingState').mockResolvedValue();
    vi.spyOn(engineClient, 'requestCancel').mockResolvedValue();
    vi.spyOn(engineClient, 'textGetInfo').mockResolvedValue({
      encoding: 'UTF-8',
      detected_encoding: 'UTF-8',
      total_lines: lines.length,
      file_size: 128,
      indexing_complete: true,
      is_markdown: false,
      is_csv: false,
      supported_encodings: ['UTF-8'],
    });
    vi.spyOn(engineClient, 'textReadViewport').mockResolvedValue({
      start_line: 0,
      total_lines: lines.length,
      indexing_complete: true,
      lines: lines.map((text, idx) => ({
        line_number: idx,
        byte_offset: idx * 20,
        text,
        truncated: false,
        total_line_bytes: text.length,
      })),
    });
    vi.spyOn(engineClient, 'textGetMinimap').mockResolvedValue({
      total_lines: lines.length,
      buckets: [{ start_line: 0, error_count: 0, warn_count: 0, match_count: 0 }],
      sampled: false,
      level_counts: { error: 0, warn: 0, info: 0, debug: 0, other: lines.length },
      has_timestamps: false,
      has_stack_traces: false,
    });

    render(
      <I18nextProvider i18n={i18n}>
        <TextViewer tab={makeIgnoreTab(901)} />
      </I18nextProvider>,
    );

    // Defaults directly to Rules View (Option A)
    expect(await screen.findByTestId('ignore-rules-view')).toBeInTheDocument();
    expect(screen.getByText('Rust & Tauri build artifacts')).toBeInTheDocument();
    expect(screen.getByTestId('ignore-lint-unreachable_negation-3')).toBeInTheDocument();

    // Test path simulator with parent-dir short-circuit
    const testerInput = screen.getByTestId('ignore-tester-input');
    fireEvent.change(testerInput, { target: { value: 'build/keep.txt' } });
    expect(await screen.findByTestId('ignore-tester-verdict')).toHaveTextContent('Ignored');
    expect(screen.getByTestId('ignore-tester-parent-blocked')).toBeInTheDocument();

    // Test untracked path
    fireEvent.change(testerInput, { target: { value: 'src/main.rs' } });
    expect(screen.getByTestId('ignore-tester-verdict')).toHaveTextContent('Not Ignored (Tracked)');

    // Filter down to Issues only -> only line 3 rule stays visible
    fireEvent.click(screen.getByTestId('ignore-filter-issues'));
    expect(screen.getByTestId('ignore-rule-row-3')).toBeInTheDocument();
    expect(screen.queryByTestId('ignore-rule-row-1')).not.toBeInTheDocument();

    // Clicking line number L4 jumps cleanly to Source view
    fireEvent.click(screen.getByTestId('ignore-rule-jump-3'));
    await waitFor(() => {
      expect(screen.queryByTestId('ignore-rules-view')).not.toBeInTheDocument();
      expect(screen.getByTestId('ignore-rules-toggle-btn')).toHaveTextContent('Rules View');
    });
  });
});
