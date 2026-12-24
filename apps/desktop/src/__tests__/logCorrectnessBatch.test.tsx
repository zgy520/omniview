import { act, fireEvent, render, screen } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { initI18nWithManifest } from '../i18n';
import { LogHistogramPanel } from '../components/text/LogHistogramPanel';
import { LogInspectorDrawer } from '../components/text/LogInspectorDrawer';
import { engineClient } from '../services/engineClient';
import type { TextTimeHistogramResponse } from '../types/engine';

describe('Large-log correctness', () => {
  afterEach(() => vi.restoreAllMocks());

  it('LOG-33 distinguishes loading, failure and a real empty timeline', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const retry = vi.fn();
    const panel = { selectedRange: null, onSelectBucket: vi.fn(), onSelectRange: vi.fn(), onClearRange: vi.fn(), onClose: vi.fn(), onRetry: retry };
    const { rerender } = render(<I18nextProvider i18n={i18n}><LogHistogramPanel {...panel} histogram={null} loading /></I18nextProvider>);
    expect(screen.getByTestId('histogram-loading-badge')).toBeInTheDocument();
    expect(screen.queryByText('No parseable timestamps detected in this log')).not.toBeInTheDocument();
    rerender(<I18nextProvider i18n={i18n}><LogHistogramPanel {...panel} histogram={null} error /></I18nextProvider>);
    expect(screen.getByRole('alert')).toHaveTextContent('Aggregation failed.');
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(retry).toHaveBeenCalledOnce();
  });

  it('LOG-35/36 uses exact level anchors, blocks empty/stale jumps, and passes level mode to range selection', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const jump = vi.fn(), select = vi.fn();
    const panel = { selectedRange: null, onSelectBucket: select, onSelectRange: vi.fn(), onClearRange: vi.fn(), onClose: vi.fn(), onJumpToBucket: jump };
    const bucket = { start_ms: 15, end_ms: 20, label: '00:00:00', start_line: 200, first_error_line: 205, first_warn_line: 203, total_count: 6, error_count: 1, warn_count: 1 };
    const histogram: TextTimeHistogramResponse = {
      has_timestamps: true, min_ms: 15, max_ms: 26, buckets: [bucket,
        { start_ms: 21, end_ms: 26, label: '00:00:01', start_line: 300, total_count: 0, error_count: 0, warn_count: 0 }],
      sampled: false, partial: false, total_matched: 6, total_errors: 1, total_warns: 1, filtered: false,
      peak_error_bucket_idx: 0, peak_total_bucket_idx: 0, largest_gap_start_idx: null, largest_gap_end_idx: null,
    };
    const { rerender } = render(<I18nextProvider i18n={i18n}><LogHistogramPanel {...panel} histogram={histogram} /></I18nextProvider>);
    fireEvent.click(screen.getByTestId('histogram-focus-error'));
    fireEvent.click(screen.getByTestId('histogram-bar-0'));
    expect(jump).toHaveBeenLastCalledWith(expect.objectContaining({ start_line: 205 }));
    fireEvent.click(screen.getByTestId('histogram-focus-error-warn'));
    fireEvent.click(screen.getByTestId('histogram-bar-0'));
    expect(jump).toHaveBeenLastCalledWith(expect.objectContaining({ start_line: 203 }));
    fireEvent.click(screen.getByTestId('histogram-bar-1'));
    expect(jump).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByTestId('histogram-bar-0'), { shiftKey: true });
    expect(select).toHaveBeenCalledWith(bucket, true, 'error_warn');
    rerender(<I18nextProvider i18n={i18n}><LogHistogramPanel {...panel} histogram={histogram} loading /></I18nextProvider>);
    fireEvent.click(screen.getByTestId('histogram-bar-0'));
    expect(jump).toHaveBeenCalledTimes(2);
  });

  it('LOG-28: truncated read cannot be copied as complete or used as a field token', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const row = { line_number: 10, byte_offset: 0, text: 'key=prefix', truncated: true, total_line_bytes: 600000 };
    vi.spyOn(engineClient, 'requestCancel').mockResolvedValue();
    vi.spyOn(engineClient, 'textReadFullLine').mockResolvedValue({ ...row, text: 'key=partial-only' });
    const include = vi.fn();
    render(<I18nextProvider i18n={i18n}><LogInspectorDrawer docId={7} line={row} onClose={() => {}} onIncludeField={include} onExcludeField={() => {}} onHighlightField={() => {}} /></I18nextProvider>);
    expect(await screen.findByTestId('inspector-incomplete')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Copy Raw' })).toBeDisabled();
    expect(screen.getByTestId('inspector-include-message')).toBeDisabled();
    fireEvent.click(screen.getByTestId('inspector-include-message'));
    expect(include).not.toHaveBeenCalled();
  });

  it('LOG-28: mixed logfmt includes unparsed prefix and message separately', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const row = { line_number: 10, byte_offset: 0, text: '20:02:18.410 INFO service=payment payId=P123 对账补偿成功', truncated: false, total_line_bytes: 80 };
    render(<I18nextProvider i18n={i18n}><LogInspectorDrawer docId={7} line={row} onClose={() => {}} onIncludeField={() => {}} onExcludeField={() => {}} onHighlightField={() => {}} /></I18nextProvider>);
    await act(async () => {});
    expect(screen.getByText('20:02:18.410 INFO 对账补偿成功')).toBeInTheDocument();
    expect(screen.getByText('P123')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Copy Raw' })).not.toBeDisabled();
  });
});
