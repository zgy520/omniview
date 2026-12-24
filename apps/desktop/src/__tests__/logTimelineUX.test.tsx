import { fireEvent, render, screen, within } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { expect, it, vi } from 'vitest';
import { LogHistogramPanel } from '../components/text/LogHistogramPanel';
import { initI18nWithManifest } from '../i18n';
import type { TextTimeHistogramResponse } from '../types/engine';

it('LOG-34 shows full bounds, inclusive bucket duration, population and separate peak actions', async () => {
  const i18n = await initI18nWithManifest(undefined, undefined, 'en');
  const start = Date.parse('2026-11-11T19:32:00.000Z');
  const end = start + 4_920_000 - 1; // exactly 82 minutes in inclusive coordinates
  const h: TextTimeHistogramResponse = {
    has_timestamps: true, min_ms: start, max_ms: end, filtered: true, sampled: false, partial: false,
    total_matched: 2500, total_errors: 1994, total_warns: 5, peak_error_bucket_idx: 0,
    peak_total_bucket_idx: 0, largest_gap_start_idx: null, largest_gap_end_idx: null,
    buckets: [{ start_ms: start, end_ms: end, label: '11-11 19:32', start_line: 101,
      first_error_line: 107, total_count: 2500, error_count: 1994, warn_count: 5 }],
  };
  const jump = vi.fn(), filter = vi.fn();
  const props = { histogram: h, selectedRange: null, recentPopulation: true, scanStartedAt: Date.now(),
    onSelectBucket: vi.fn(), onSelectRange: filter, onJumpToBucket: jump, onClearRange: vi.fn(), onClose: vi.fn() };
  const { rerender } = render(<I18nextProvider i18n={i18n}><LogHistogramPanel {...props} /></I18nextProvider>);
  expect(screen.getByTestId('histogram-population')).toHaveTextContent('current recent-log scope');
  expect(screen.getByTestId('histogram-time-range')).toHaveTextContent('19:32:00.000');
  expect(screen.getByTestId('histogram-time-range')).toHaveTextContent('20:53:59.999');
  expect(screen.getByTestId('histogram-bucket-width')).toHaveTextContent('1 hr, 22 min');
  expect(screen.getByText(/not unique orders or failure rates/i)).toBeInTheDocument();
  expect(screen.getByText(/attached stack lines without timestamps are excluded/i)).toBeInTheDocument();
  expect(screen.getByTestId('histogram-count-summary')).toHaveTextContent('2,500');
  expect(screen.getByTestId('histogram-scan-start')).toBeInTheDocument();
  const peak = screen.getByTestId('histogram-peak-error-chip');
  expect(peak).toHaveTextContent('1,994 ERROR');
  expect(peak).toHaveAttribute('title', expect.stringContaining('filter'));
  fireEvent.click(screen.getByTestId('histogram-peak-jump'));
  expect(jump).toHaveBeenCalledWith(expect.objectContaining({ start_line: 107 }));
  expect(filter).not.toHaveBeenCalled();
  fireEvent.click(peak);
  expect(filter).toHaveBeenCalledWith({ startMs: start, endMs: end }, 'error');
  fireEvent.focus(screen.getByTestId('histogram-bar-0'));
  expect(within(screen.getByTestId('histogram-tooltip')).getByText(/19:32:00\.000/)).toBeVisible();
  expect(screen.getByTestId('histogram-tooltip')).toHaveTextContent('E 1,994');
  fireEvent.click(screen.getByTestId('histogram-focus-error'));
  expect(screen.getByTestId('histogram-focus-error')).toHaveAttribute('aria-pressed', 'true');
  expect(filter).toHaveBeenCalledTimes(1); // chart level alone is not a filter
  rerender(<I18nextProvider i18n={i18n}><LogHistogramPanel {...props} loading /></I18nextProvider>);
  expect(screen.getByTestId('histogram-previous-hint')).toBeInTheDocument();
  fireEvent.click(screen.getByTestId('histogram-peak-jump'));
  expect(jump).toHaveBeenCalledTimes(1);
  // A plain click can still jump to a stable exact prefix in a same-identity
  // append-only snapshot, but changing time/level selection remains blocked.
  rerender(<I18nextProvider i18n={i18n}><LogHistogramPanel {...props} loading recentPopulation={false} snapshotJumpMaxLine={110} /></I18nextProvider>);
  fireEvent.click(screen.getByTestId('histogram-bar-0'));
  expect(jump).toHaveBeenCalledTimes(2);
  expect(jump).toHaveBeenLastCalledWith(expect.objectContaining({ start_line: 107 }));
  fireEvent.click(screen.getByTestId('histogram-bar-0'), { shiftKey: true });
  fireEvent.click(peak);
  expect(filter).toHaveBeenCalledTimes(1);
  // The old last line may have been extended by append, so do not jump there.
  rerender(<I18nextProvider i18n={i18n}><LogHistogramPanel {...props} loading recentPopulation={false} snapshotJumpMaxLine={106} /></I18nextProvider>);
  fireEvent.click(screen.getByTestId('histogram-bar-0'));
  expect(jump).toHaveBeenCalledTimes(2);
});
