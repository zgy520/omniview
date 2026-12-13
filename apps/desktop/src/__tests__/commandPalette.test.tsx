import { fireEvent, render, screen } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { describe, expect, it, vi } from 'vitest';
import { CommandPalette } from '../components/CommandPalette';
import { SettingsModal } from '../components/SettingsModal';
import { initI18nWithManifest } from '../i18n';

describe('CommandPalette and SettingsModal components', () => {
  it('filters commands and switches theme via keyboard in CommandPalette', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const onSetTheme = vi.fn();
    const onClose = vi.fn();

    render(
      <I18nextProvider i18n={i18n}>
        <CommandPalette
          open
          onClose={onClose}
          tabs={[]}
          activeDocId={null}
          recentFiles={[]}
          themeIds={['light', 'paper', 'sepia', 'dark']}
          onPickFile={vi.fn()}
          onSelectTab={vi.fn()}
          onCloseActiveTab={vi.fn()}
          onOpenRecent={vi.fn()}
          onSetTheme={onSetTheme}
          onChangeLocale={vi.fn()}
          onOpenEntitlement={vi.fn()}
        />
      </I18nextProvider>,
    );

    const input = await screen.findByPlaceholderText(
      'Type a command, switch tab, theme, or language...',
    );
    fireEvent.change(input, { target: { value: 'Dark' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    expect(onClose).toHaveBeenCalled();
    expect(onSetTheme).toHaveBeenCalledWith('dark');
  });

  it('invokes open-with-default-app command when active document exists', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const onOpenWithDefaultApp = vi.fn();

    render(
      <I18nextProvider i18n={i18n}>
        <CommandPalette
          open
          onClose={vi.fn()}
          tabs={[]}
          activeDocId={7}
          recentFiles={[]}
          themeIds={['light', 'paper', 'sepia', 'dark']}
          onPickFile={vi.fn()}
          onSelectTab={vi.fn()}
          onCloseActiveTab={vi.fn()}
          onOpenWithDefaultApp={onOpenWithDefaultApp}
          onOpenRecent={vi.fn()}
          onSetTheme={vi.fn()}
          onChangeLocale={vi.fn()}
          onOpenEntitlement={vi.fn()}
        />
      </I18nextProvider>,
    );

    const item = await screen.findByText('Open Active File in Default App');
    fireEvent.click(item);
    expect(onOpenWithDefaultApp).toHaveBeenCalledTimes(1);
  });

  it('toggles GDPR/CCPA ad privacy consent and displays offline grace banner', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const onToggleAdPrivacy = vi.fn(async () => {});

    render(
      <I18nextProvider i18n={i18n}>
        <SettingsModal
          open
          onClose={vi.fn()}
          entitlement={{ tier: 'pro', offline_grace_active: true }}
          adPrivacyConsent
          onToggleAdPrivacy={onToggleAdPrivacy}
          onApplyToken={vi.fn(async () => {})}
          onClearToken={vi.fn(async () => {})}
        />
      </I18nextProvider>,
    );

    expect(await screen.findByText('Current Plan: pro')).toBeInTheDocument();
    expect(
      screen.getByText('Offline grace window active — paid features remain unlocked'),
    ).toBeInTheDocument();

    const checkbox = screen.getByRole('checkbox');
    fireEvent.click(checkbox);
    expect(onToggleAdPrivacy).toHaveBeenCalledWith(false);
  });
});
