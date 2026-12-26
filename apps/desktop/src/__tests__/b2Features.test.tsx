import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ShortcutBindingsSection } from '../components/ShortcutBindingsSection';
import { PptxStageView } from '../components/office/PptxStageView';
import {
  getEffectiveShortcut,
  detectShortcutConflict,
  formatShortcutFromEvent,
  parseShortcutOverrides,
} from '../utils/customShortcuts';
import { ShellSlotsProvider } from '../components/ShellSlots';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: 'en' },
  }),
}));

describe('B2 features (KEY-02, PPT-03)', () => {
  it('KEY-02: validates custom shortcuts, blocks Hard Reserved & AltGraph, detects duplicates, and resets', () => {
    expect(
      parseShortcutOverrides({
        command_palette: 'Ctrl+Shift+P',
        reload_tab: 'Alt+F4', // Hard reserved — must be dropped
        unknown_action: 'Ctrl+Q',
      }),
    ).toEqual({ command_palette: 'Ctrl+Shift+P' });

    expect(
      formatShortcutFromEvent({
        ctrlKey: true,
        altKey: true,
        shiftKey: false,
        metaKey: false,
        key: '€',
        code: 'KeyE',
        isComposing: false,
        getModifierState: (k: string) => k === 'AltGraph',
      }),
    ).toBeNull();

    for (const key of ['X', 'Shift+X', 'Ctrl+V', 'Ctrl+Tab', 'Ctrl+PageUp', 'Ctrl+PageDown', 'Ctrl+ArrowLeft', 'F10', 'F11']) {
      expect(detectShortcutConflict('close_tab', key, {})).toEqual({ kind: 'reserved' });
      expect(parseShortcutOverrides({ close_tab: key })).toEqual({});
    }
    expect(detectShortcutConflict('open_file', 'Alt+F4', {})).toEqual({ kind: 'reserved' });
    expect(detectShortcutConflict('open_file', 'Ctrl+K', {})).toEqual({
      kind: 'duplicate',
      actionId: 'command_palette',
    });
    expect(detectShortcutConflict('open_file', 'Ctrl+Shift+J', {})).toBeNull();

    expect(detectShortcutConflict('open_file', 'Ctrl+Shift+O', {})).toEqual({
      kind: 'duplicate', actionId: 'open_default',
    });
    expect(getEffectiveShortcut('open_default', { open_file: 'Ctrl+Shift+O' })).toBe('');
    expect(getEffectiveShortcut('open_file', { open_file: 'Ctrl+Shift+O' })).toBe('Ctrl+Shift+O');
    const onChange = vi.fn();
    const { rerender } = render(
      <div className="flex min-h-0 flex-1 flex-col">
        <ShortcutBindingsSection overrides={{}} onChangeOverrides={onChange} />
      </div>,
    );

    // Record conflict -> rejected with alert, no change emitted.
    fireEvent.click(screen.getByTestId('shortcut-record-open_file'));
    fireEvent.keyDown(window, { key: 'k', code: 'KeyK', ctrlKey: true });
    expect(screen.getByTestId('shortcut-conflict-alert')).toBeInTheDocument();
    expect(onChange).not.toHaveBeenCalled();

    // Record valid unique combo -> emitted.
    fireEvent.keyDown(window, { key: 'J', code: 'KeyJ', ctrlKey: true, shiftKey: true });
    expect(onChange).toHaveBeenCalledWith({ open_file: 'Ctrl+Shift+J' });

    // Reset single action.
    rerender(
      <div className="flex min-h-0 flex-1 flex-col">
        <ShortcutBindingsSection
          overrides={{ open_file: 'Ctrl+Shift+J' }}
          onChangeOverrides={onChange}
        />
      </div>,
    );
    fireEvent.click(screen.getByTestId('shortcut-reset-open_file'));
    expect(onChange).toHaveBeenLastCalledWith({});
  });

  it('KEY-02: rejects a single reset when another action now owns the default key', () => {
    const onChange = vi.fn();
    render(
      <ShortcutBindingsSection
        overrides={{ open_file: 'Ctrl+Shift+J', reload_tab: 'Ctrl+O' }}
        onChangeOverrides={onChange}
      />,
    );
    fireEvent.click(screen.getByTestId('shortcut-reset-open_file'));
    expect(screen.getByTestId('shortcut-conflict-alert')).toBeVisible();
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('shortcut-reset-all-btn'));
    expect(onChange).toHaveBeenCalledExactlyOnceWith({});
  });

  it('PPT-03: toggles blackout (B), whiteout (W), laser pointer (L), and restores/clears on Esc', () => {
    const nextSlide = vi.fn();
    render(
      <ShellSlotsProvider statusSlot={null}>
        <div className="flex h-[600px] w-[900px] flex-col">
          <PptxStageView
            docId={101}
            info={{
              kind: 'pptx',
              title: 'deck.pptx',
              format_ext: 'pptx',
              has_complex_elements: false,
              complex_element_reasons: [],
              sheets: [],
              docx_outline: [],
              docx_page_layout: null,
              slide_count: 2,
              slides: [
                { slide_index: 0, title: 'S1' },
                { slide_index: 1, title: 'S2' },
              ],
              aspect_ratio: 16 / 9,
              canvas_width: 960,
              canvas_height: 540,
            }}
            slideIndex={0}
            activeSlide={{
              slide_index: 0,
              title: 'S1',
              html: '<p>Slide One</p>',
              aspect_ratio: 16 / 9,
              canvas_width: 960,
              canvas_height: 540,
              notes: null,
            }}
            slideLoadError={false}
            onRetrySlide={vi.fn()}
            onSelectSlide={vi.fn()}
            onPrevSlide={vi.fn()}
            onNextSlide={nextSlide}
          />
        </div>
      </ShellSlotsProvider>,
    );

    fireEvent.click(screen.getByTestId('pptx-present-btn'));
    const overlay = screen.getByTestId('pptx-presentation-overlay');
    expect(overlay).toBeInTheDocument();

    // B -> black screen
    fireEvent.keyDown(window, { key: 'b', cancelable: true });
    expect(screen.getByTestId('pptx-blank-black')).toBeInTheDocument();

    // W -> switches to white screen
    fireEvent.keyDown(window, { key: 'w', cancelable: true });
    expect(screen.queryByTestId('pptx-blank-black')).not.toBeInTheDocument();
    expect(screen.getByTestId('pptx-blank-white')).toBeInTheDocument();

    // First Esc restores slide (leaves presenting active).
    fireEvent.keyDown(window, { key: 'Escape', cancelable: true });
    expect(screen.queryByTestId('pptx-blank-white')).not.toBeInTheDocument();
    expect(screen.getByTestId('pptx-presentation-overlay')).toBeInTheDocument();

    // L + pointermove shows laser dot; exiting clears overlay & laser.
    fireEvent.keyDown(window, { key: 'l', cancelable: true });
    fireEvent.pointerMove(overlay, { clientX: 200, clientY: 150 });
    expect(screen.getByTestId('pptx-laser-pointer')).toBeInTheDocument();

    fireEvent.keyDown(window, { key: 'Escape', cancelable: true });
    expect(screen.queryByTestId('pptx-presentation-overlay')).not.toBeInTheDocument();
    expect(screen.queryByTestId('pptx-laser-pointer')).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId('pptx-present-btn'));
    expect(screen.getByTestId('pptx-present-laser-btn')).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(screen.getByTestId('pptx-present-black-btn'));
    expect(screen.getByTestId('pptx-blank-black')).toBeVisible();
    fireEvent.click(screen.getByTestId('pptx-present-white-btn'));
    expect(screen.getByTestId('pptx-blank-white')).toBeVisible();
    fireEvent.keyDown(window, { key: ' ' });
    expect(screen.queryByTestId('pptx-blank-white')).toBeNull();
    expect(nextSlide).not.toHaveBeenCalled();
    fireEvent.keyDown(window, { key: ' ' });
    expect(nextSlide).toHaveBeenCalledTimes(1);
  });
});
