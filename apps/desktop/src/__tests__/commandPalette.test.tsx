import { fireEvent, render, screen } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { describe, expect, it, vi } from 'vitest';
import { CommandPalette } from '../components/CommandPalette';
import { SettingsModal } from '../components/SettingsModal';
import { initI18nWithManifest } from '../i18n';
import { collectViewerCommands, registerViewerCommandProvider } from '../utils/commandRegistry';
import { DocxReaderView } from '../components/office/DocxReaderView';
import { SpreadsheetCanvasView } from '../components/office/SpreadsheetCanvasView';
import { engineClient } from '../services/engineClient';
import { registerPropertiesCapability } from '../viewers/propertiesCapability';
import { registerFindCapability } from '../viewers/findCapability';
import { registerZoomFitCapability } from '../viewers/zoomFitCapability';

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

  it('FILE-03: exposes the focused document properties command', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const onOpenProperties = vi.fn();
    const unregister = registerPropertiesCapability('document:43', {
      openProperties: onOpenProperties,
    });
    try {
      render(
        <I18nextProvider i18n={i18n}>
          <CommandPalette
            open
            onClose={vi.fn()}
            tabs={[]}
            activeDocId={43}
            recentFiles={[]}
            themeIds={['light', 'dark']}
            onPickFile={vi.fn()}
            onSelectTab={vi.fn()}
            onCloseActiveTab={vi.fn()}
            onOpenRecent={vi.fn()}
            onSetTheme={vi.fn()}
            onChangeLocale={vi.fn()}
            onOpenEntitlement={vi.fn()}
          />
        </I18nextProvider>,
      );
      const item = await screen.findByText('Document Properties');
      expect(item.closest('button')?.textContent).toContain('Alt+Enter');
      fireEvent.click(item);
      expect(onOpenProperties).toHaveBeenCalledTimes(1);
    } finally {
      unregister();
    }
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

    fireEvent.click(await screen.findByTestId('settings-category-subscription'));
    expect(await screen.findByText('Current Plan: Pro')).toBeInTheDocument();
    expect(
      screen.getByText('Offline grace window active — paid features remain unlocked'),
    ).toBeInTheDocument();

    fireEvent.click(await screen.findByTestId('settings-category-privacy'));
    const checkbox = screen.getByRole('checkbox', {
      name: i18n.t('entitlement.privacy_toggle'),
    });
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
    const unregisterFind = registerFindCapability('document:42', {
      open: onToggleFind,
      toggle: onToggleFind,
      close: vi.fn(),
    });
    const unregisterCtrl = registerZoomFitCapability('document:42', {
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
      unregisterFind();
      unregisterCtrl();
    }
  });

  it('W5: exposes DOCX and Spreadsheet command providers and recordRecentFiles setting toggle', async () => {
    const i18n = await initI18nWithManifest(undefined, undefined, 'en');
    const onToggleOutline = vi.fn();
    const onCycleWidth = vi.fn();
    vi.spyOn(engineClient, 'officeFetchDocxHtml').mockResolvedValue('<p id="ov-p-0">Hello</p>');
    vi.spyOn(engineClient, 'officeSheetRange').mockResolvedValue({
      sheet_index: 0,
      sheet_name: 'Summary',
      total_rows: 10,
      total_cols: 5,
      row_start: 0,
      col_start: 0,
      rows: [['A1']],
      cell_types: [[0]],
      cell_styles: [[0]],
      styles: [],
      formulas: [],
      merges: [],
      col_widths: [],
      row_heights: [],
      freeze_rows: 1,
      freeze_cols: 0,
    });

    const docxUnmount = render(
      <I18nextProvider i18n={i18n}>
        <DocxReaderView
          docId={701}
          info={{
            kind: 'docx',
            title: 'Spec.docx',
            format_ext: 'docx',
            sheets: [],
            slides: [],
            slide_count: 0,
            docx_outline: [{ level: 1, title: 'Intro', paragraph_index: 0 }],
            docx_page_layout: null,
            has_complex_elements: false,
            complex_element_reasons: [],
            aspect_ratio: 0,
            canvas_width: 0,
            canvas_height: 0,
          }}
          outlineOpen={false}
          onToggleOutline={onToggleOutline}
          paragraphIndex={0}
          onSelectParagraph={vi.fn()}
          docxWidthMode="standard"
          onSetWidthMode={vi.fn()}
          onCycleWidthMode={onCycleWidth}
          docxZoom={1}
          onZoomChange={vi.fn()}
        />
      </I18nextProvider>,
    );
    const docxCmds = collectViewerCommands(701);
    expect(docxCmds.map((c) => c.id)).toEqual(['docx-outline', 'docx-width-cycle']);
    docxCmds[0].run();
    docxCmds[1].run();
    expect(onToggleOutline).toHaveBeenCalledTimes(1);
    expect(onCycleWidth).toHaveBeenCalledTimes(1);
    docxUnmount.unmount();

    const onSheetState = vi.fn();
    const sheetUnmount = render(
      <I18nextProvider i18n={i18n}>
        <SpreadsheetCanvasView
          docId={702}
          info={{
            kind: 'spreadsheet',
            title: 'Book.xlsx',
            format_ext: 'xlsx',
            sheets: [
              { index: 0, name: 'Summary', row_count: 10, col_count: 5, hidden: false },
              { index: 1, name: 'Metrics', row_count: 10, col_count: 5, hidden: false },
            ],
            slides: [],
            slide_count: 0,
            docx_outline: [],
            docx_page_layout: null,
            has_complex_elements: false,
            complex_element_reasons: [],
            aspect_ratio: 0,
            canvas_width: 0,
            canvas_height: 0,
          }}
          initialSheetIndex={0}
          initialRow={0}
          initialCol={0}
          initialFreezeHeader={false}
          onStateChange={onSheetState}
        />
      </I18nextProvider>,
    );
    const sheetCmds = collectViewerCommands(702);
    expect(sheetCmds.map((c) => c.id)).toContain('sheet-freeze-header');
    expect(sheetCmds.map((c) => c.id)).toContain('sheet-copy-cell');
    expect(sheetCmds.map((c) => c.id)).toContain('sheet-goto-cell');
    expect(sheetCmds.map((c) => c.id)).toContain('sheet-tab-1');
    sheetCmds.find((c) => c.id === 'sheet-tab-1')?.run();
    expect(onSheetState).toHaveBeenCalledWith(expect.objectContaining({ sheetIndex: 1 }));
    sheetUnmount.unmount();

    const onToggleRecent = vi.fn();
    render(
      <I18nextProvider i18n={i18n}>
        <CommandPalette
          open
          onClose={vi.fn()}
          tabs={[]}
          activeDocId={null}
          recentFiles={[]}
          themeIds={['system', 'light', 'dark']}
          onPickFile={vi.fn()}
          onSelectTab={vi.fn()}
          onOpenRecent={vi.fn()}
          onSetTheme={vi.fn()}
          onChangeLocale={vi.fn()}
          onOpenEntitlement={vi.fn()}
          recordRecentFiles={true}
          onToggleRecordRecentFiles={onToggleRecent}
        />
      </I18nextProvider>,
    );
    const input = await screen.findByPlaceholderText(
      'Type a command, switch tab, theme, or language...',
    );
    fireEvent.change(input, { target: { value: 'privacy' } });
    fireEvent.click(screen.getByText(/Record recently opened files/));
    expect(onToggleRecent).toHaveBeenCalledTimes(1);
  });
});
