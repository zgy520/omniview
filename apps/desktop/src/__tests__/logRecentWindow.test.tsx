import { fireEvent, render, screen } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { initI18nWithManifest } from '../i18n';
import { LogWindowMenu } from '../components/text/LogWindowMenu';
import { parseWindowTimestamp } from '../components/text/utils/logTime';

describe('LOG-31 custom recent scope', () => {
  afterEach(() => localStorage.removeItem('omniview.log.recentRanges'));

  it('keeps a matching-record limit distinct from physical rows and applies selected scope', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const apply = vi.fn();
    render(<I18nextProvider i18n={i18n}><LogWindowMenu filtered onApply={apply}/></I18nextProvider>);
    fireEvent.click(screen.getByTestId('log-window-custom-toggle'));
    expect(screen.getByTestId('log-window-scope')).toHaveValue('current');
    fireEvent.change(screen.getByTestId('log-window-kind'), {target: {value:'matches'}});
    fireEvent.change(screen.getByTestId('log-window-quantity'), {target: {value:'2'}});
    fireEvent.click(screen.getByTestId('log-window-apply'));
    expect(apply).toHaveBeenCalledWith({key:'recent_matches', matches:2, scope:'current'});
    fireEvent.click(screen.getByTestId('log-window-custom-toggle'));
    fireEvent.change(screen.getByTestId('log-window-scope'), {target: {value:'file'}});
    fireEvent.change(screen.getByTestId('log-window-kind'), {target: {value:'lines'}});
    fireEvent.change(screen.getByTestId('log-window-quantity'), {target: {value:'100'}});
    fireEvent.click(screen.getByTestId('log-window-apply'));
    expect(apply).toHaveBeenLastCalledWith({key:'recent_lines', lines:100, scope:'file'});
  });

  it('pins only a rule, accepts seconds and restores pinned range under a new scope', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const apply = vi.fn();
    render(<I18nextProvider i18n={i18n}><LogWindowMenu filtered onApply={apply}/></I18nextProvider>);
    fireEvent.click(screen.getByTestId('log-window-custom-toggle'));
    fireEvent.change(screen.getByTestId('log-window-kind'), {target: {value:'duration'}});
    fireEvent.change(screen.getByTestId('log-window-quantity'), {target: {value:'15'}});
    fireEvent.change(screen.getByTestId('log-window-unit'), {target: {value:'seconds'}});
    fireEvent.click(screen.getByTestId('log-window-pin'));
    expect(JSON.parse(localStorage.getItem('omniview.log.recentRanges')!)).toEqual([{key:'recent_seconds', durationMs:15000}]);
    fireEvent.change(screen.getByTestId('log-window-scope'), {target: {value:'file'}});
    fireEvent.click(screen.getByText('Last 15 seconds'));
    expect(apply).toHaveBeenCalledWith({key:'recent_seconds', durationMs:15000, scope:'file'});
  });

  it('validates milliseconds, ordering, and invalid calendar dates', async () => {
    expect(parseWindowTimestamp('2026-02-30T15:14')).toBeNull();
    expect(parseWindowTimestamp('2026-11-11T20:02:18.410')).toBe(Date.UTC(2026,10,11,20,2,18,410));
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const apply = vi.fn();
    render(<I18nextProvider i18n={i18n}><LogWindowMenu filtered={false} onApply={apply}/></I18nextProvider>);
    fireEvent.click(screen.getByTestId('log-window-custom-toggle'));
    expect(screen.queryByTestId('log-window-scope')).not.toBeInTheDocument();
    fireEvent.change(screen.getByTestId('log-window-kind'), {target: {value:'interval'}});
    fireEvent.change(screen.getByTestId('log-window-start'), {target: {value:'2026-11-11T20:02:18.414'}});
    fireEvent.change(screen.getByTestId('log-window-end'), {target: {value:'2026-11-11T20:02:18.410'}});
    expect(screen.getByTestId('log-window-apply')).toBeDisabled();
    fireEvent.change(screen.getByTestId('log-window-end'), {target: {value:'2026-11-11T20:02:18.415'}});
    fireEvent.click(screen.getByTestId('log-window-apply'));
    expect(apply).toHaveBeenCalledWith({
      key:'recent_interval', scope:'file', startMs:Date.UTC(2026,10,11,20,2,18,414), endMs:Date.UTC(2026,10,11,20,2,18,415)
    });
  });
});
