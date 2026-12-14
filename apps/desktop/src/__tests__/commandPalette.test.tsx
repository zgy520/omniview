import { fireEvent, render, screen } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { describe, expect, it, vi } from 'vitest';
import { CommandPalette } from '../components/CommandPalette';
import { SettingsModal } from '../components/SettingsModal';
import { initI18nWithManifest } from '../i18n';
import { registerViewerCommandProvider } from '../utils/commandRegistry';
import { registerViewportFitController } from '../utils/viewportFitRegistry';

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

  it('R1-E: evaluates viewer command registry strictly on open, surfaces controller & shell actions, and searches all recent files', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const onRunPresentation = vi.fn();
    const onToggleFind = vi.fn();
    const onToggleZenMode = vi.fn();
    const onOpenRecent = vi.fn();

    const providerSpy = vi.fn(() => [
      {
        id: 'pdf-presentation',
        label: 'Presentation Mode',
        shortcut: 'F5',
        keywords: 'slide fullscreen',
        run: onRunPresentation,
      },
    ]);
    const unregisterCmds = registerViewerCommandProvider(42, providerSpy);
    const unregisterCtrl = registerViewportFitController(42, {
      toggleFind: onToggleFind,
      zoomIn: vi.fn(),
    });

    const recentFiles = Array.from({ length: 16 }, (_, idx) => ({
      file_id: `f-${idx}`,
      local_uri: `file:///D:/docs/report-${idx + 1}.pdf`,
      display_name: `report-${idx + 1}.pdf`,
      mime_or_ext: 'pdf',
      last_opened_at: 1700000000 - idx,
      file_size: 1024,
      pinned: false,
    }));

    try {
      const commonProps = {
        onClose: vi.fn(),
        tabs: [],
        activeDocId: 42,
        recentFiles,
        themeIds: ['light', 'dark'] as const,
        onPickFile: vi.fn(),
        onSelectTab: vi.fn(),
        onOpenRecent,
        onSetTheme: vi.fn(),
        onChangeLocale: vi.fn(),
        onOpenEntitlement: vi.fn(),
        onToggleZenMode,
        onTogglePinActiveTab: vi.fn(),
        onToggleCloseToTray: vi.fn(),
        onOpenAbout: vi.fn(),
      };

      // Closed palette must perform zero provider evaluations
      const { rerender } = render(
        <I18nextProvider i18n={i18n}>
          <CommandPalette open={false} {...commonProps} />
        </I18nextProvider>,
      );
      expect(providerSpy).not.toHaveBeenCalled();

      // Opening palette pulls both ViewportFitController & registered viewer commands
      rerender(
        <I18nextProvider i18n={i18n}>
          <CommandPalette open {...commonProps} />
        </I18nextProvider>,
      );
      expect(providerSpy).toHaveBeenCalledTimes(1);

      const input = await screen.findByPlaceholderText(
        'Type a command, switch tab, theme, or language...',
      );

      // Default empty query caps recent list to 12 (report-15 hidden initially)
      expect(screen.getByText('report-12.pdf (pdf)')).toBeInTheDocument();
      expect(screen.queryByText('report-15.pdf (pdf)')).toBeNull();

      // Searching finds recent files beyond the initial 12
      fireEvent.change(input, { target: { value: 'report-15' } });
      fireEvent.click(screen.getByText('report-15.pdf (pdf)'));
      expect(onOpenRecent).toHaveBeenCalledWith('file:///D:/docs/report-15.pdf');

      // Keyword / shortcut filtering finds registered viewer command & executes it
      fireEvent.change(input, { target: { value: 'F5' } });
      expect(screen.getByText('Presentation Mode')).toBeInTheDocument();
      fireEvent.keyDown(input, { key: 'Enter' });
      expect(onRunPresentation).toHaveBeenCalledTimes(1);

      // Standard ViewportFitController action (Find) & shell setting (Zen Mode) are exposed
      fireEvent.change(input, { target: { value: 'Ctrl+F' } });
      fireEvent.click(screen.getByText('Find'));
      expect(onToggleFind).toHaveBeenCalledTimes(1);

      fireEvent.change(input, { target: { value: 'Zen Mode' } });
      fireEvent.click(screen.getByText('Zen Mode'));
      expect(onToggleZenMode).toHaveBeenCalledTimes(1);
    } finally {
      unregisterCmds();
      unregisterCtrl();
    }
  });
});
