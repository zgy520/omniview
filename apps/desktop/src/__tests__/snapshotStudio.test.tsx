import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { SettingsModal } from '../components/SettingsModal';
import type { SnapshotFrame, StageWindow } from '../components/snapshot/model/frame';
import { TOOL_SETTINGS_PREF_KEY } from '../components/snapshot/model/toolSettings';
import { SnapshotOverlayApp } from '../components/snapshot/SnapshotOverlayApp';
import { SnapshotStudio } from '../components/snapshot/SnapshotStudio';
import { forgetToolSettings } from '../components/snapshot/useToolSettings';
import { defaultManifest, initI18nWithManifest } from '../i18n';
import { engineClient } from '../services/engineClient';
import { useAppStore } from '../store/appStore';

type Color = [number, number, number];

interface SolidCapture {
  width: number;
  height: number;
  rgba: Uint8ClampedArray;
}

function makeSolidWithContentBox(
  width: number,
  height: number,
  bg: Color,
  fg: Color,
  box: { x: number; y: number; w: number; h: number },
): SolidCapture {
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const inside =
        x >= box.x && x < box.x + box.w && y >= box.y && y < box.y + box.h;
      const [r, g, b] = inside ? fg : bg;
      const idx = (y * width + x) * 4;
      rgba[idx] = r;
      rgba[idx + 1] = g;
      rgba[idx + 2] = b;
      rgba[idx + 3] = 255;
    }
  }
  return { width, height, rgba };
}

/** One 1000x600 monitor at 100 % with a dark 220x140 block on a light background. */
function singleMonitorFrame(): SnapshotFrame {
  const capture = makeSolidWithContentBox(1000, 600, [250, 250, 250], [20, 20, 20], {
    x: 200,
    y: 150,
    w: 220,
    h: 140,
  });
  return {
    ...capture,
    origin: { x: 0, y: 0 },
    monitors: [{ rect: { left: 0, top: 0, right: 1000, bottom: 600 }, scale: 1, primary: true }],
    windows: [],
    cursor: null,
  };
}

const WINDOW_A: StageWindow = {
  rect: { left: 700, top: 100, right: 1100, bottom: 420 },
  children: [
    { rect: { left: 760, top: 200, right: 880, bottom: 260 }, children: [] },
    { rect: { left: 900, top: 180, right: 1090, bottom: 400 }, children: [] },
  ],
};

/**
 * A 600x400 monitor at 150 % to the left of an 800x600 monitor at 100 %; the left one is not
 * the primary monitor, so the desktop starts at x = -600. One window with two child windows
 * lies on the right monitor, in front of the desktop. The pixel at stage (650, 50) is orange.
 */
function dualMonitorFrame(): SnapshotFrame {
  const capture = makeSolidWithContentBox(1400, 600, [255, 255, 255], [255, 127, 0], {
    x: 650,
    y: 50,
    w: 1,
    h: 1,
  });
  return {
    ...capture,
    origin: { x: -600, y: 0 },
    monitors: [
      { rect: { left: 0, top: 0, right: 600, bottom: 400 }, scale: 1.5, primary: false },
      { rect: { left: 600, top: 0, right: 1400, bottom: 600 }, scale: 1, primary: true },
    ],
    windows: [WINDOW_A, { rect: { left: 0, top: 0, right: 1400, bottom: 600 }, children: [] }],
    cursor: { x: 650, y: 300 },
  };
}

async function pointer(
  type: 'pointerdown' | 'pointermove' | 'pointerup' | 'pointerover' | 'pointerout',
  target: EventTarget,
  x: number,
  y: number,
  init: MouseEventInit = {},
) {
  await act(async () => {
    target.dispatchEvent(
      new MouseEvent(type, { bubbles: true, button: 0, clientX: x, clientY: y, ...init }),
    );
  });
}

async function drag(
  from: EventTarget,
  start: [number, number],
  end: [number, number],
  init: MouseEventInit = {},
) {
  await pointer('pointerdown', from, start[0], start[1], init);
  await pointer('pointermove', window, end[0], end[1], init);
  await pointer('pointerup', window, end[0], end[1], init);
}

function fieldText(testId: string): string {
  const el = screen.getByTestId(testId);
  return el instanceof HTMLInputElement ? el.value : (el.textContent ?? '');
}

/** The size the label shows, as `width x height`. */
function shownSize(): string {
  return `${fieldText('snapshot-size-width')} x ${fieldText('snapshot-size-height')}`;
}

/** The outlined rectangle in stage pixels, read back from the border drawn around it. */
function outlinedRect(): [number, number, number, number] {
  const style = screen.getByTestId('snapshot-selection-border').style;
  const left = Number.parseFloat(style.left) + 2;
  const top = Number.parseFloat(style.top) + 2;
  return [
    left,
    top,
    left + Number.parseFloat(style.width) - 4,
    top + Number.parseFloat(style.height) - 4,
  ];
}

function widgetBox(testId: string): { left: number; top: number; scale: string | null } {
  const el = screen.getByTestId(testId);
  return {
    left: Number.parseFloat(el.style.left),
    top: Number.parseFloat(el.style.top),
    scale: el.getAttribute('data-scale'),
  };
}

/** Top-left pixel of a handle's dot: 10 px wide in the middle of its 16 px pointer target. */
function handleDot(handle: string): [number, number] {
  const style = screen.getByTestId(`snapshot-handle-${handle}`).style;
  return [Number.parseFloat(style.left) + 3, Number.parseFloat(style.top) + 3];
}

async function renderStudio(frame: SnapshotFrame) {
  const i18n = await initI18nWithManifest(defaultManifest, undefined, 'en');
  const handlers = { onClose: vi.fn(), onCopied: vi.fn(), onSaved: vi.fn(), onError: vi.fn() };
  const view = render(
    <I18nextProvider i18n={i18n}>
      <SnapshotStudio frame={frame} {...handlers} />
    </I18nextProvider>,
  );
  /** Puts another frame on screen, as a second capture in the same window does. */
  const showFrame = (next: SnapshotFrame) =>
    view.rerender(
      <I18nextProvider i18n={i18n}>
        <SnapshotStudio frame={next} {...handlers} />
      </I18nextProvider>,
    );
  return { overlay: screen.getByTestId('snapshot-studio-overlay'), showFrame, ...handlers };
}

/** The drawn element of a kind, by its position among the elements of that kind. */
function drawn(kind: string, index = 0): SVGGElement {
  return screen.getAllByTestId(`snapshot-element-${kind}`)[index] as unknown as SVGGElement;
}

function pathsOf(el: Element): string[] {
  return Array.from(el.querySelectorAll('path'), (path) => path.getAttribute('d') ?? '');
}

/** A click that does not travel: press and release at the same place. */
async function click(target: EventTarget, x: number, y: number, init: MouseEventInit = {}) {
  await pointer('pointerdown', target, x, y, init);
  await pointer('pointerup', window, x, y, init);
}

describe('Snapshot capture UI', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    forgetToolSettings();
    useAppStore.setState({
      tabs: [],
      activeDocId: null,
      recentFiles: [],
      lastError: null,
      shellErrors: [],
      wakeErrors: {},
      zenMode: false,
      snapshotTriggerSeq: 0,
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('offers the window, the control or the monitor under the pointer and dims the rest', async () => {
    await renderStudio(dualMonitorFrame());

    // Opens with the pointer over the bare desktop of the right monitor: the whole monitor.
    expect(screen.getByTestId('snapshot-studio-overlay')).toHaveAttribute('data-phase', 'framing');
    expect(outlinedRect()).toEqual([600, 0, 1400, 600]);
    expect(shownSize()).toBe('800 x 600');
    // A rectangle touching the top of its monitor carries the label inside, 6 px in.
    expect(widgetBox('snapshot-size-label')).toEqual({ left: 606, top: 6, scale: '1' });
    expect(screen.getByTestId('snapshot-handle-se')).toBeInTheDocument();

    // Over the window, outside its child windows: the window, label 6 px above it.
    await pointer('pointermove', window, 710, 110);
    expect(outlinedRect()).toEqual([700, 100, 1100, 420]);
    expect(shownSize()).toBe('400 x 320');
    expect(widgetBox('snapshot-size-label')).toEqual({ left: 700, top: 68, scale: '1' });
    // Everything around it is dimmed, the window itself is not.
    expect(screen.getByTestId('snapshot-dim-top').style.height).toBe('100px');
    expect(screen.getByTestId('snapshot-dim-left').style.width).toBe('700px');
    expect(screen.getByTestId('snapshot-dim-right').style.left).toBe('1100px');
    expect(screen.getByTestId('snapshot-dim-bottom').style.top).toBe('420px');
    expect(screen.getByTestId('snapshot-dim-top').style.backgroundColor).toBe('rgba(0, 0, 0, 0.5)');
    // The border is 2 px, outside the window's pixels.
    const border = screen.getByTestId('snapshot-selection-border').style;
    expect(border.border).toContain('2px solid');
    expect([border.left, border.top, border.width, border.height]).toEqual([
      '698px',
      '98px',
      '404px',
      '324px',
    ]);

    // A small child control is outlined without handles; a larger one gets them.
    await pointer('pointermove', window, 770, 210);
    expect(outlinedRect()).toEqual([760, 200, 880, 260]);
    expect(shownSize()).toBe('120 x 60');
    expect(screen.queryByTestId('snapshot-handle-se')).toBeNull();
    await pointer('pointermove', window, 910, 190);
    expect(outlinedRect()).toEqual([900, 180, 1090, 400]);
    expect(screen.getByTestId('snapshot-handle-se')).toBeInTheDocument();
    // A handle is a 10 px dot around the corner of the pixel it stands for: the left and top
    // ones straddle the edge, the right and bottom ones sit one pixel further in.
    expect(handleDot('nw')).toEqual([895, 175]);
    expect(handleDot('n')).toEqual([989, 175]);
    expect(handleDot('se')).toEqual([1084, 394]);

    // On the 150 % monitor the label is 1.5 times as large; border and handles stay as they are.
    await pointer('pointermove', window, 100, 100);
    expect(outlinedRect()).toEqual([0, 0, 600, 400]);
    expect(widgetBox('snapshot-size-label')).toEqual({ left: 9, top: 9, scale: '1.5' });
    expect(screen.getByTestId('snapshot-selection-border').style.border).toContain('2px solid');
    expect(screen.getByTestId('snapshot-handle-se').style.width).toBe('16px');
  });

  it('shows the magnifier with position and color, toggled by Alt, Shift and C', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    const originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    try {
      const { overlay } = await renderStudio(dualMonitorFrame());

      // 20 px below and right of the pointer; the position is in desktop coordinates.
      await pointer('pointermove', window, 650, 50);
      expect(widgetBox('snapshot-magnifier')).toEqual({ left: 670, top: 70, scale: '1' });
      expect(screen.getByTestId('snapshot-magnifier-position')).toHaveTextContent(
        'Position: 50, 50',
      );
      expect(screen.getByTestId('snapshot-magnifier-color')).toHaveTextContent('255, 127, 0');
      expect(screen.getByTestId('snapshot-magnifier-swatch').style.backgroundColor).toBe(
        'rgb(255, 127, 0)',
      );
      expect(screen.getByTestId('snapshot-magnifier-frame')).toHaveAttribute('data-tone', 'dark');

      // Shift switches to HEX and back; a held key does not flip it again.
      fireEvent.keyDown(window, { key: 'Shift' });
      expect(screen.getByTestId('snapshot-magnifier-color')).toHaveTextContent('#ff7f00');
      fireEvent.keyDown(window, { key: 'Shift', repeat: true });
      expect(screen.getByTestId('snapshot-magnifier-color')).toHaveTextContent('#ff7f00');

      // C copies the value in the shown format and says so.
      expect(screen.getByTestId('snapshot-magnifier-copy')).toHaveTextContent(
        'Press C to copy color',
      );
      fireEvent.keyDown(window, { key: 'c' });
      expect(writeText).toHaveBeenCalledWith('#ff7f00');
      expect(await screen.findByText('Copied #ff7f00')).toBeInTheDocument();
      fireEvent.keyDown(window, { key: 'Shift' });
      expect(screen.getByTestId('snapshot-magnifier-color')).toHaveTextContent('255, 127, 0');

      // A light pixel gets the gray frame.
      await pointer('pointermove', window, 651, 50);
      expect(screen.getByTestId('snapshot-magnifier-color')).toHaveTextContent('255, 255, 255');
      expect(screen.getByTestId('snapshot-magnifier-frame')).toHaveAttribute('data-tone', 'light');

      // At the right and bottom edges it flips to the other side of the pointer.
      await pointer('pointermove', window, 1390, 590);
      expect(widgetBox('snapshot-magnifier')).toEqual({ left: 1210, top: 340, scale: '1' });
      // On the 150 % monitor: 1.5 times as large and 30 px away.
      await pointer('pointermove', window, 100, 20);
      expect(widgetBox('snapshot-magnifier')).toEqual({ left: 130, top: 50, scale: '1.5' });

      // Alt hides and shows it.
      fireEvent.keyDown(window, { key: 'Alt' });
      expect(screen.queryByTestId('snapshot-magnifier')).toBeNull();
      fireEvent.keyDown(window, { key: 'Alt', repeat: true });
      expect(screen.queryByTestId('snapshot-magnifier')).toBeNull();
      fireEvent.keyDown(window, { key: 'Alt' });
      expect(screen.getByTestId('snapshot-magnifier')).toBeInTheDocument();

      // It follows a drag and leaves once the selection stands.
      await pointer('pointerdown', overlay, 700, 200);
      await pointer('pointermove', window, 800, 300);
      expect(overlay).toHaveAttribute('data-phase', 'selecting');
      expect(widgetBox('snapshot-magnifier')).toEqual({ left: 820, top: 320, scale: '1' });
      await pointer('pointerup', window, 800, 300);
      expect(overlay).toHaveAttribute('data-phase', 'selected');
      expect(screen.queryByTestId('snapshot-magnifier')).toBeNull();
    } finally {
      if (originalClipboard) {
        Object.defineProperty(navigator, 'clipboard', originalClipboard);
      } else {
        Reflect.deleteProperty(navigator, 'clipboard');
      }
    }
  });

  it('takes the detected window on a click and leaves on right-click or Esc while aiming', async () => {
    const { overlay, onClose } = await renderStudio(dualMonitorFrame());

    // Right-click and Esc back out while nothing is selected.
    await pointer('pointerdown', overlay, 710, 110, { button: 2 });
    expect(onClose).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(2);

    // A click that does not travel takes the window under the pointer.
    await pointer('pointermove', window, 710, 110);
    await pointer('pointerdown', overlay, 710, 110);
    await pointer('pointermove', window, 711, 111);
    expect(overlay).toHaveAttribute('data-phase', 'framing');
    await pointer('pointerup', window, 711, 111);
    expect(overlay).toHaveAttribute('data-phase', 'selected');
    expect(outlinedRect()).toEqual([700, 100, 1100, 420]);
    expect(screen.getByTestId('snapshot-toolbar')).toBeInTheDocument();
    // The numbers of the label can now be edited.
    expect(screen.getByTestId('snapshot-size-width')).toBeInstanceOf(HTMLInputElement);

    // With a selection, right-click no longer leaves; Esc still does, in one press.
    await pointer('pointerdown', overlay, 300, 300, { button: 2 });
    expect(onClose).toHaveBeenCalledTimes(2);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(3);
  });

  it('drags, squares, moves, resizes, nudges and types the selection', async () => {
    const { overlay, onClose } = await renderStudio(singleMonitorFrame());

    // Both end pixels belong to the selection: 100..499 is 400 wide.
    await drag(overlay, [100, 100], [499, 399]);
    expect(outlinedRect()).toEqual([100, 100, 500, 400]);
    expect(shownSize()).toBe('400 x 300');
    expect(widgetBox('snapshot-size-label')).toEqual({ left: 100, top: 68, scale: '1' });

    // Dragging elsewhere starts over; with Shift the longer side makes a square.
    await drag(overlay, [600, 100], [700, 150], { shiftKey: true });
    expect(outlinedRect()).toEqual([600, 100, 701, 201]);
    expect(shownSize()).toBe('101 x 101');

    // Pressing inside moves it, without changing its size.
    await drag(screen.getByTestId('snapshot-selection-box'), [650, 150], [660, 155]);
    expect(outlinedRect()).toEqual([610, 105, 711, 206]);

    // A handle drags its corner; the grab point within the handle is kept.
    await drag(screen.getByTestId('snapshot-handle-se'), [711, 206], [761, 226]);
    expect(outlinedRect()).toEqual([610, 105, 761, 226]);
    await drag(screen.getByTestId('snapshot-handle-w'), [609, 165], [599, 400]);
    expect(outlinedRect()).toEqual([600, 105, 761, 226]);

    // Arrow keys move it by one pixel, by ten with Shift.
    fireEvent.keyDown(window, { key: 'ArrowLeft' });
    fireEvent.keyDown(window, { key: 'ArrowDown' });
    expect(outlinedRect()).toEqual([599, 106, 760, 227]);
    fireEvent.keyDown(window, { key: 'ArrowRight', shiftKey: true });
    expect(outlinedRect()).toEqual([609, 106, 770, 227]);
    expect(shownSize()).toBe('161 x 121');

    // A typed size applies with Enter, from the top-left corner.
    const widthInput = screen.getByTestId('snapshot-size-width') as HTMLInputElement;
    fireEvent.focus(widthInput);
    fireEvent.change(widthInput, { target: { value: '25x0' } });
    expect(widthInput.value).toBe('250');
    fireEvent.keyDown(widthInput, { key: 'Enter' });
    expect(outlinedRect()).toEqual([609, 106, 859, 227]);

    // Esc inside the label drops the edit and does not leave the capture.
    const heightInput = screen.getByTestId('snapshot-size-height') as HTMLInputElement;
    fireEvent.focus(heightInput);
    fireEvent.change(heightInput, { target: { value: '9' } });
    fireEvent.keyDown(heightInput, { key: 'Escape' });
    expect(heightInput.value).toBe('121');
    expect(outlinedRect()).toEqual([609, 106, 859, 227]);
    expect(onClose).not.toHaveBeenCalled();

    // A size larger than the frame stops at its edge.
    fireEvent.focus(heightInput);
    fireEvent.change(heightInput, { target: { value: '9999' } });
    fireEvent.keyDown(heightInput, { key: 'Enter' });
    expect(outlinedRect()).toEqual([609, 106, 859, 600]);
  });

  it('moves the mouse pointer with W A S D and hides the mode bar and shortcut panel', async () => {
    const nudgeSpy = vi.spyOn(engineClient, 'nudgeSnapshotCursor').mockResolvedValue();
    const { overlay } = await renderStudio(dualMonitorFrame());

    fireEvent.keyDown(window, { key: 'w' });
    fireEvent.keyDown(window, { key: 'A', shiftKey: true });
    fireEvent.keyDown(window, { key: 's' });
    fireEvent.keyDown(window, { key: 'd' });
    expect(nudgeSpy.mock.calls).toEqual([
      [0, -1],
      [-1, 0],
      [0, 1],
      [1, 0],
    ]);
    // The snapshot hotkey itself, pressed again, moves nothing.
    fireEvent.keyDown(window, { key: 'S', altKey: true, shiftKey: true });
    expect(nudgeSpy).toHaveBeenCalledTimes(4);

    expect(screen.queryByTestId('snapshot-mode-bar')).toBeNull();
    expect(screen.queryByTestId('snapshot-shortcut-panel')).toBeNull();

    // With a selection W A S D keep working and the panels stay absent.
    await drag(overlay, [700, 200], [800, 300]);
    expect(screen.queryByTestId('snapshot-mode-bar')).toBeNull();
    expect(screen.queryByTestId('snapshot-shortcut-panel')).toBeNull();
    fireEvent.keyDown(window, { key: 'd' });
    expect(nudgeSpy).toHaveBeenLastCalledWith(1, 0);
    expect(nudgeSpy).toHaveBeenCalledTimes(5);
  });

  it('copies or saves the detected window straight from the keyboard', async () => {
    const copySpy = vi.spyOn(engineClient, 'copySnapshotToClipboard').mockResolvedValue(true);
    const saveSpy = vi.spyOn(engineClient, 'saveSnapshotPng').mockResolvedValue(true);
    const first = await renderStudio(dualMonitorFrame());

    await pointer('pointermove', window, 710, 110);
    fireEvent.keyDown(window, { key: 'c', ctrlKey: true });
    await waitFor(() => {
      expect(copySpy).toHaveBeenCalledWith(400, 320, expect.any(Uint8ClampedArray));
      expect(first.onCopied).toHaveBeenCalledTimes(1);
      expect(first.onClose).toHaveBeenCalledTimes(1);
    });

    fireEvent.keyDown(window, { key: 's', ctrlKey: true });
    await waitFor(() => {
      expect(saveSpy).toHaveBeenCalledTimes(1);
      expect(first.onSaved).toHaveBeenCalledTimes(1);
    });
  });

  it('draws, grabs, moves, resizes and deletes shapes, with undo and redo', async () => {
    const { overlay, onClose } = await renderStudio(singleMonitorFrame());
    await drag(overlay, [100, 100], [499, 399]);
    expect(outlinedRect()).toEqual([100, 100, 500, 400]);

    // The toolbar hangs below the selection; narrower than it, the selection lets it start at
    // the monitor's edge. No tool is active, nothing can be undone; all eight tools can be
    // picked, the actions of later stages are greyed out.
    expect(widgetBox('snapshot-toolbar')).toEqual({ left: 0, top: 405, scale: '1' });
    expect(screen.queryByTestId('snapshot-settings-bar')).toBeNull();
    const tool = (id: string) => screen.getByTestId(`snapshot-tool-${id}`);
    const action = (id: string) => screen.getByTestId(`snapshot-action-${id}`);
    expect(tool('rect')).toHaveAttribute('aria-pressed', 'false');
    expect(action('undo')).toHaveAttribute('aria-disabled', 'true');
    for (const id of ['rect', 'ellipse', 'arrow', 'pen', 'mosaic', 'text', 'highlight', 'watermark']) {
      expect(tool(id)).toHaveAttribute('aria-disabled', 'false');
    }
    expect(action('pin')).toHaveAttribute('aria-disabled', 'false');
    expect(action('scroll')).toHaveAttribute('aria-disabled', 'false');
    expect(screen.getByTestId('snapshot-studio-overlay')).toHaveAttribute('data-phase', 'selected');

    // Picking a tool shows its settings under the toolbar; the shortcut hint panel stays hidden.
    fireEvent.click(tool('rect'));
    expect(tool('rect')).toHaveAttribute('aria-pressed', 'true');
    expect(widgetBox('snapshot-settings-bar')).toEqual({ left: 0, top: 451, scale: '1' });
    expect(screen.getByTestId('snapshot-thickness')).toHaveAttribute('aria-valuenow', '4');
    expect(screen.getByTestId('snapshot-color-0')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.queryByTestId('snapshot-shortcut-panel')).toBeNull();

    // A drag draws a rectangle over the pixels it covers, both end pixels included.
    const selBox = screen.getByTestId('snapshot-selection-box');
    await drag(selBox, [200, 150], [299, 229]);
    const shape = () => drawn('rect').querySelector('path') as SVGPathElement;
    expect(shape().getAttribute('d')?.startsWith('M205 150L295 150')).toBe(true);
    expect(shape()).toHaveAttribute('stroke', '#EB4025');
    expect(shape()).toHaveAttribute('stroke-width', '4');
    expect(action('undo')).toHaveAttribute('aria-disabled', 'false');
    // A mere click draws nothing, and the area around the selection is inert.
    await click(selBox, 400, 350);
    await drag(overlay, [600, 450], [700, 550]);
    expect(screen.getAllByTestId('snapshot-element-rect')).toHaveLength(1);
    expect(outlinedRect()).toEqual([100, 100, 500, 400]);

    // A press on its line selects the rectangle: eight handles. Its inside stays free.
    await click(selBox, 250, 150);
    expect(screen.getAllByTestId(/^snapshot-element-handle-/)).toHaveLength(8);
    await click(selBox, 250, 190);
    expect(screen.queryByTestId('snapshot-element-selection')).toBeNull();

    // Dragging the line moves it; dragging a handle resizes it, past the other side flips it.
    // The middle of a side is a handle's place, so the line is taken a little beside it.
    await drag(selBox, [230, 150], [250, 180]);
    expect(shape().getAttribute('d')?.startsWith('M225 180L315 180')).toBe(true);
    await drag(selBox, [320, 260], [340, 300]);
    expect(shape().getAttribute('d')?.startsWith('M225 180L335 180')).toBe(true);
    await drag(selBox, [340, 240], [200, 240]);
    expect(shape().getAttribute('d')?.startsWith('M205 180L215 180')).toBe(true);

    // The wheel sets the width of the selected line and of the tool; a run of notches is one step.
    fireEvent.wheel(window, { deltaY: -100 });
    fireEvent.wheel(window, { deltaY: -100 });
    expect(shape()).toHaveAttribute('stroke-width', '6');
    expect(screen.getByTestId('snapshot-thickness')).toHaveAttribute('aria-valuenow', '6');
    fireEvent.keyDown(window, { key: 'z', ctrlKey: true });
    expect(shape()).toHaveAttribute('stroke-width', '4');
    fireEvent.keyDown(window, { key: 'y', ctrlKey: true });
    expect(shape()).toHaveAttribute('stroke-width', '6');

    // Arrow keys move the selected element, not the selection.
    fireEvent.keyDown(window, { key: 'ArrowDown' });
    expect(shape().getAttribute('d')?.startsWith('M205 181L215 181')).toBe(true);
    expect(outlinedRect()).toEqual([100, 100, 500, 400]);

    // With Ctrl a drag that starts on an element draws a new one instead of grabbing it.
    await drag(selBox, [200, 200], [260, 260], { ctrlKey: true });
    expect(screen.getAllByTestId('snapshot-element-rect')).toHaveLength(2);
    expect(screen.queryByTestId('snapshot-element-selection')).toBeNull();

    // Delete removes the selected element; undo and redo walk through the steps.
    await click(selBox, 200, 230);
    expect(screen.getByTestId('snapshot-element-selection')).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'Delete' });
    expect(screen.getAllByTestId('snapshot-element-rect')).toHaveLength(1);
    fireEvent.click(action('undo'));
    expect(screen.getAllByTestId('snapshot-element-rect')).toHaveLength(2);
    fireEvent.keyDown(window, { key: 'z', ctrlKey: true });
    fireEvent.keyDown(window, { key: 'z', ctrlKey: true });
    fireEvent.keyDown(window, { key: 'z', ctrlKey: true, shiftKey: true });
    expect(screen.getAllByTestId('snapshot-element-rect')).toHaveLength(1);

    // Picking the active tool again puts it away: the selection can be moved once more.
    fireEvent.click(tool('rect'));
    expect(tool('rect')).toHaveAttribute('aria-pressed', 'false');
    expect(screen.queryByTestId('snapshot-settings-bar')).toBeNull();
    await drag(selBox, [300, 300], [310, 300]);
    expect(outlinedRect()).toEqual([110, 100, 510, 400]);

    // Esc leaves at once, whatever has been drawn.
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('shows the values of a selected element in the settings bar and switches to its tool', async () => {
    const { overlay } = await renderStudio(singleMonitorFrame());
    await drag(overlay, [100, 100], [499, 399]);
    const selBox = screen.getByTestId('snapshot-selection-box');
    const tool = (id: string) => screen.getByTestId(`snapshot-tool-${id}`);
    const width = () => screen.getByTestId('snapshot-thickness').getAttribute('aria-valuenow');
    const color = (idx: number) => screen.getByTestId(`snapshot-color-${idx}`);
    const shape = () => drawn('rect').querySelector('path') as SVGPathElement;

    // A thin red rectangle; afterwards the tool is set to thick and green.
    fireEvent.click(tool('rect'));
    await drag(selBox, [150, 150], [249, 219]);
    fireEvent.click(color(3));
    fireEvent.keyDown(screen.getByTestId('snapshot-thickness'), { key: 'End' });
    expect(width()).toBe('24');
    expect(shape()).toHaveAttribute('stroke', '#EB4025');
    expect(shape()).toHaveAttribute('stroke-width', '4');

    // Selected, the rectangle shows its own values; let go, the bar shows the tool's again.
    await click(selBox, 180, 150);
    expect(width()).toBe('4');
    expect(color(0)).toHaveAttribute('aria-pressed', 'true');
    await click(selBox, 400, 350);
    expect(width()).toBe('24');
    expect(color(3)).toHaveAttribute('aria-pressed', 'true');

    // A value set while it is selected goes to the element and to the tool.
    await click(selBox, 180, 150);
    fireEvent.click(color(2));
    expect(shape()).toHaveAttribute('stroke', '#4099F7');
    expect(shape()).toHaveAttribute('stroke-width', '4');
    await click(selBox, 400, 350);
    expect(color(2)).toHaveAttribute('aria-pressed', 'true');
    expect(width()).toBe('24');

    // Grabbing an element of another kind brings up the tool that drew it.
    fireEvent.click(tool('arrow'));
    await drag(selBox, [150, 300], [300, 300]);
    fireEvent.click(tool('rect'));
    await click(selBox, 220, 300);
    expect(tool('arrow')).toHaveAttribute('aria-pressed', 'true');
    expect(tool('rect')).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByTestId('snapshot-arrow-style')).toBeInTheDocument();
    expect(screen.getAllByTestId(/^snapshot-element-handle-/)).toHaveLength(2);
  });

  it('draws ellipses, arrows of four styles, freehand lines and pixelated regions, and copies them', async () => {
    const copySpy = vi.spyOn(engineClient, 'copySnapshotToClipboard').mockResolvedValue(true);
    const { overlay, onClose, onCopied } = await renderStudio(singleMonitorFrame());
    await drag(overlay, [100, 100], [499, 399]);
    const selBox = screen.getByTestId('snapshot-selection-box');
    const tool = (id: string) => screen.getByTestId(`snapshot-tool-${id}`);

    // Ctrl+2 picks the ellipse, as Ctrl+1 to Ctrl+8 pick the tools in toolbar order.
    fireEvent.keyDown(window, { key: '7', code: 'Digit7', ctrlKey: true });
    expect(tool('highlight')).toHaveAttribute('aria-pressed', 'true');
    fireEvent.keyDown(window, { key: '2', code: 'Digit2', ctrlKey: true });
    expect(tool('ellipse')).toHaveAttribute('aria-pressed', 'true');
    expect(tool('highlight')).toHaveAttribute('aria-pressed', 'false');
    fireEvent.keyDown(window, { key: '9', code: 'Digit9', ctrlKey: true });
    expect(tool('ellipse')).toHaveAttribute('aria-pressed', 'true');
    await drag(selBox, [120, 120], [219, 169], { shiftKey: true });
    // Shift: a circle of the longer side, through the middles of its box.
    expect(pathsOf(drawn('ellipse'))[0].startsWith('M220 170C')).toBe(true);

    // The arrow has a settings bar with a list of styles; the default has a line and a head.
    fireEvent.click(tool('arrow'));
    const bar = screen.getByTestId('snapshot-settings-bar');
    expect(bar.querySelector('[data-tool="arrow"]')).not.toBeNull();
    await drag(selBox, [150, 300], [250, 300]);
    expect(pathsOf(drawn('arrow'))).toEqual(['M150 300L236.67 300', 'M250 300L234 308L236.67 302L236.67 298L234 292Z']);

    const styleField = screen.getByTestId('snapshot-arrow-style');
    expect(screen.queryByTestId('snapshot-arrow-style-list')).toBeNull();
    fireEvent.click(styleField);
    const list = screen.getByTestId('snapshot-arrow-style-list');
    expect(within(list).getAllByRole('option').map((o) => o.getAttribute('aria-label'))).toEqual([
      'Line',
      'Wavy line',
      'Arrow',
      'Bold arrow',
    ]);
    expect(within(list).getByRole('option', { name: 'Arrow' })).toHaveAttribute('aria-selected', 'true');
    // Esc closes the list first; the capture stays open.
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('snapshot-arrow-style-list')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(styleField);
    fireEvent.click(screen.getByTestId('snapshot-arrow-style-option-line'));
    expect(screen.queryByTestId('snapshot-arrow-style-list')).toBeNull();
    // Shift keeps the line on a multiple of 45 degrees.
    await drag(selBox, [150, 330], [250, 336], { shiftKey: true });
    expect(pathsOf(drawn('arrow', 1))).toEqual(['M150 330L250 330']);

    // A style picked while an arrow is selected changes that arrow as well.
    await click(selBox, 200, 330);
    fireEvent.click(styleField);
    fireEvent.click(screen.getByTestId('snapshot-arrow-style-option-bold'));
    expect(pathsOf(drawn('arrow', 1))).toHaveLength(1);
    expect(pathsOf(drawn('arrow', 1))[0].endsWith('Z')).toBe(true);
    expect(screen.getAllByTestId(/^snapshot-element-handle-/).map((h) => h.getAttribute('data-testid'))).toEqual([
      'snapshot-element-handle-start',
      'snapshot-element-handle-end',
    ]);

    // The pen: a color and a width set in its bar, then a freehand line.
    fireEvent.click(tool('pen'));
    fireEvent.click(screen.getByTestId('snapshot-color-2'));
    const slider = screen.getByTestId('snapshot-thickness');
    slider.focus();
    fireEvent.keyDown(slider, { key: 'ArrowRight' });
    fireEvent.keyDown(slider, { key: 'End' });
    fireEvent.keyDown(slider, { key: 'ArrowLeft' });
    expect(slider).toHaveAttribute('aria-valuenow', '23');
    // The arrow keys went to the slider, not to the selection.
    expect(outlinedRect()).toEqual([100, 100, 500, 400]);
    slider.blur();
    await pointer('pointerdown', selBox, 300, 120);
    await pointer('pointermove', window, 320, 140);
    await pointer('pointermove', window, 340, 120);
    await pointer('pointerup', window, 340, 120);
    const stroke = drawn('pen').querySelector('path') as SVGPathElement;
    expect(stroke).toHaveAttribute('d', 'M300 120L320 140L340 120');
    expect(stroke).toHaveAttribute('stroke', '#4099F7');
    expect(stroke).toHaveAttribute('stroke-width', '23');
    // The wheel without anything selected changes the tool's width.
    fireEvent.wheel(window, { deltaY: 100 });
    expect(screen.getByTestId('snapshot-thickness')).toHaveAttribute('aria-valuenow', '22');

    // Pixelation draws no shape: it changes the picture itself. It starts out boxing, 16 a block.
    fireEvent.click(tool('mosaic'));
    expect(screen.getByTestId('snapshot-mosaic-block')).toHaveAttribute('aria-valuenow', '16');
    expect(screen.getByTestId('snapshot-mosaic-box')).toHaveAttribute('aria-pressed', 'true');
    await drag(selBox, [192, 142], [223, 173]);
    expect(screen.queryByTestId('snapshot-element-mosaic')).toBeNull();

    // Enter copies the selection: 400 x 300 with the pixelated corner of the dark block.
    fireEvent.keyDown(window, { key: 'Enter' });
    await waitFor(() => {
      expect(copySpy).toHaveBeenCalledWith(400, 300, expect.any(Uint8ClampedArray));
      expect(onCopied).toHaveBeenCalledTimes(1);
      expect(onClose).toHaveBeenCalledTimes(1);
    });
    const copied = copySpy.mock.calls[0][2];
    const gray = (x: number, y: number) => copied[((y - 100) * 400 + (x - 100)) * 4];
    // Block 192..207: half background (250), half block (20) in each direction -> 3/4 background.
    expect(gray(193, 143)).toBe(193);
    expect(gray(207, 157)).toBe(193);
    // Block 208..223 lies inside the dark block; outside the region nothing changed.
    expect(gray(210, 160)).toBe(20);
    expect(gray(150, 120)).toBe(250);
    expect(gray(230, 180)).toBe(20);
  });

  it('writes text in place: fill, size, rewriting, moving and deleting', async () => {
    const copySpy = vi.spyOn(engineClient, 'copySnapshotToClipboard').mockResolvedValue(true);
    const saveSpy = vi.spyOn(engineClient, 'saveSnapshotPng').mockResolvedValue(true);
    const nudgeSpy = vi.spyOn(engineClient, 'nudgeSnapshotCursor').mockResolvedValue();
    const { overlay, onClose, onSaved } = await renderStudio(singleMonitorFrame());
    await drag(overlay, [100, 100], [499, 399]);
    const selBox = screen.getByTestId('snapshot-selection-box');

    // Picking the tool opens nothing; a click opens a box whose text starts at the click.
    fireEvent.click(screen.getByTestId('snapshot-tool-text'));
    expect(screen.queryByTestId('snapshot-text-editor')).toBeNull();
    await click(selBox, 230, 200);
    const editor = screen.getByTestId('snapshot-text-editor');
    expect([editor.style.left, editor.style.top]).toEqual(['224px', '180px']);
    const input = screen.getByTestId('snapshot-text-input') as HTMLTextAreaElement;
    expect(document.activeElement).toBe(input);
    expect(input.style.fontSize).toBe('21.33px');
    expect(input.style.lineHeight).toBe('28px');

    // Keys typed into the box are text: W does not move the pointer, Enter does not copy.
    fireEvent.change(input, { target: { value: 'Key formula' } });
    fireEvent.keyDown(input, { key: 'w' });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(nudgeSpy).not.toHaveBeenCalled();
    expect(copySpy).not.toHaveBeenCalled();

    // Filling and size are set in the bar without taking the keyboard from the text.
    const box = screen.getByTestId('snapshot-text-box');
    expect(box).toHaveAttribute('data-fill', 'false');
    fireEvent.click(screen.getByTestId('snapshot-text-fill'));
    expect(box).toHaveAttribute('data-fill', 'true');
    expect(input.style.color).toBe('rgb(255, 255, 255)');
    fireEvent.click(screen.getByTestId('snapshot-font-size'));
    expect(within(screen.getByTestId('snapshot-font-size-list')).getAllByRole('option')).toHaveLength(8);
    fireEvent.click(screen.getByTestId('snapshot-font-size-option-24'));
    expect(input.style.fontSize).toBe('32px');
    expect(document.activeElement).toBe(input);

    // Ctrl+Enter finishes: the text stands where it was written, on its block.
    fireEvent.keyDown(input, { key: 'Enter', ctrlKey: true });
    expect(screen.queryByTestId('snapshot-text-editor')).toBeNull();
    const textOf = () => drawn('text').querySelector('text') as SVGTextElement;
    expect(textOf()).toHaveTextContent('Key formula');
    expect(textOf()).toHaveAttribute('x', '230');
    expect(textOf()).toHaveAttribute('font-size', '32');
    expect(textOf()).toHaveAttribute('fill', '#FFFFFF');
    expect(drawn('text').querySelector('path')).toHaveAttribute('fill', '#EB4025');

    // A double click reopens it; a press elsewhere finishes and does nothing else.
    fireEvent.doubleClick(selBox, { clientX: 240, clientY: 200 });
    const again = screen.getByTestId('snapshot-text-input') as HTMLTextAreaElement;
    expect(again.value).toBe('Key formula');
    expect(screen.queryByTestId('snapshot-element-text')).toBeNull();
    fireEvent.change(again, { target: { value: 'Updated formula\nsecond line' } });
    await click(selBox, 450, 350);
    expect(screen.queryByTestId('snapshot-text-editor')).toBeNull();
    expect(screen.getAllByTestId('snapshot-element-text')).toHaveLength(1);
    expect(Array.from(drawn('text').querySelectorAll('text'), (line) => line.textContent)).toEqual([
      'Updated formula',
      'second line',
    ]);

    // A press on the text selects it; the bar then changes it, the arrow keys and a drag move it.
    await click(selBox, 240, 200);
    expect(screen.getByTestId('snapshot-element-selection')).toBeInTheDocument();
    expect(screen.queryAllByTestId(/^snapshot-element-handle-/)).toHaveLength(0);
    fireEvent.click(screen.getByTestId('snapshot-text-fill'));
    expect(drawn('text').querySelector('path')).toBeNull();
    expect(textOf()).toHaveAttribute('fill', '#EB4025');
    fireEvent.click(screen.getByTestId('snapshot-color-3'));
    expect(textOf()).toHaveAttribute('fill', '#34C759');
    fireEvent.keyDown(window, { key: 'ArrowRight', shiftKey: true });
    expect(textOf()).toHaveAttribute('x', '240');
    expect(outlinedRect()).toEqual([100, 100, 500, 400]);
    await drag(selBox, [250, 200], [260, 230]);
    expect(textOf()).toHaveAttribute('x', '250');
    // Dragged far off, it stays within reach at the edge of the selection.
    await drag(selBox, [260, 230], [990, 590]);
    expect(textOf()).toHaveAttribute('x', '498');

    // Delete removes it, the undo button brings it back.
    fireEvent.keyDown(window, { key: 'Delete' });
    expect(screen.queryByTestId('snapshot-element-text')).toBeNull();
    fireEvent.click(screen.getByTestId('snapshot-action-undo'));
    expect(textOf()).toHaveTextContent('Updated formula');

    // Esc in a box gives that text up and leaves the capture open; so does an empty box.
    await click(selBox, 150, 350);
    fireEvent.change(screen.getByTestId('snapshot-text-input'), { target: { value: 'dropped' } });
    fireEvent.keyDown(screen.getByTestId('snapshot-text-input'), { key: 'Escape' });
    expect(screen.queryByTestId('snapshot-text-editor')).toBeNull();
    await click(selBox, 150, 350);
    await click(selBox, 450, 350);
    expect(screen.getAllByTestId('snapshot-element-text')).toHaveLength(1);
    expect(onClose).not.toHaveBeenCalled();

    // Saving while a text is still being written takes that text along.
    await click(selBox, 150, 350);
    fireEvent.change(screen.getByTestId('snapshot-text-input'), { target: { value: 'last words' } });
    fireEvent.click(screen.getByTestId('snapshot-action-save'));
    await waitFor(() => {
      expect(saveSpy).toHaveBeenCalledTimes(1);
      expect(onSaved).toHaveBeenCalledTimes(1);
      expect(onClose).toHaveBeenCalledTimes(1);
    });
  });

  it('pixelates by boxing or smearing, in blocks sized by the slider and the wheel', async () => {
    const copySpy = vi.spyOn(engineClient, 'copySnapshotToClipboard').mockResolvedValue(true);
    const { overlay } = await renderStudio(singleMonitorFrame());
    await drag(overlay, [100, 100], [499, 399]);
    const selBox = screen.getByTestId('snapshot-selection-box');
    const slider = () => screen.getByTestId('snapshot-mosaic-block');
    const block = () => slider().getAttribute('aria-valuenow');

    // The bar of the tool: the block size and the two ways to apply it; no colors.
    fireEvent.click(screen.getByTestId('snapshot-tool-mosaic'));
    expect(screen.getByTestId('snapshot-settings-bar').querySelector('[data-tool="mosaic"]')).not.toBeNull();
    expect(screen.queryByTestId('snapshot-color-0')).toBeNull();
    expect(slider()).toHaveAccessibleName('Block size');

    // The wheel and the keys of the slider set the block size, from 6 to 36.
    fireEvent.wheel(window, { deltaY: 100 });
    expect(block()).toBe('15');
    fireEvent.keyDown(slider(), { key: 'Home' });
    expect(block()).toBe('6');
    fireEvent.wheel(window, { deltaY: 100 });
    expect(block()).toBe('6');
    fireEvent.keyDown(slider(), { key: 'End' });
    expect(block()).toBe('36');
    for (let i = 0; i < 16; i += 1) fireEvent.keyDown(slider(), { key: 'ArrowLeft' });
    expect(block()).toBe('20');
    expect(outlinedRect()).toEqual([100, 100, 500, 400]);

    // Smearing pixelates a line two and a half blocks wide along the pointer; a click, a dot.
    fireEvent.click(screen.getByTestId('snapshot-mosaic-smear'));
    expect(screen.getByTestId('snapshot-mosaic-smear')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('snapshot-mosaic-box')).toHaveAttribute('aria-pressed', 'false');
    await drag(selBox, [190, 300], [260, 300]);
    await click(selBox, 410, 280);
    expect(screen.queryByTestId('snapshot-element-mosaic')).toBeNull();

    // A press on the smeared line selects it: outlined around what it pixelates (25 to every
    // side of its middle), without handles. The bar then shows and sets its block size; a run
    // of wheel notches is one step for undo.
    await click(selBox, 225, 310);
    expect(screen.getByTestId('snapshot-element-selection').querySelector('path')).toHaveAttribute(
      'd',
      'M165.5 275.5L284.5 275.5L284.5 324.5L165.5 324.5Z',
    );
    expect(screen.queryAllByTestId(/^snapshot-element-handle-/)).toHaveLength(0);
    fireEvent.wheel(window, { deltaY: -100 });
    fireEvent.wheel(window, { deltaY: -100 });
    expect(block()).toBe('22');
    fireEvent.keyDown(window, { key: 'z', ctrlKey: true });
    expect(block()).toBe('20');
    // Let go, the bar shows the tool's size again: the wheel set that as well.
    await click(overlay, 50, 50);
    expect(screen.queryByTestId('snapshot-element-selection')).toBeNull();
    expect(block()).toBe('22');

    // What was smeared is in the copy. The dark block of the picture ends at x 419 and y 289.
    fireEvent.keyDown(window, { key: 'c', ctrlKey: true });
    await waitFor(() => {
      expect(copySpy).toHaveBeenCalledWith(400, 300, expect.any(Uint8ClampedArray));
    });
    const copied = copySpy.mock.calls[0][2];
    const gray = (x: number, y: number) => copied[((y - 100) * 400 + (x - 100)) * 4];
    // The line: blocks of 20 counted from (190, 300), where the drag began; those whose middle
    // is within 25 of the line reach from x 170 to 289 and from y 280 to 319.
    expect([gray(175, 285), gray(195, 285), gray(205, 295), gray(215, 285), gray(215, 295)]).toEqual([
      250, 193, 193, 135, 135,
    ]);
    expect([gray(215, 305), gray(275, 285), gray(295, 285), gray(295, 295)]).toEqual([250, 135, 20, 250]);
    // The dot: the four blocks around (410, 280).
    expect([gray(395, 270), gray(425, 270), gray(395, 295), gray(415, 295)]).toEqual([20, 135, 135, 193]);
    expect([gray(435, 270), gray(385, 285)]).toEqual([250, 20]);
  });

  it('puts a spotlight on a box or an ellipse and darkens the rest of the selection', async () => {
    const copySpy = vi.spyOn(engineClient, 'copySnapshotToClipboard').mockResolvedValue(true);
    const { overlay } = await renderStudio(singleMonitorFrame());
    await drag(overlay, [100, 100], [499, 399]);
    const selBox = screen.getByTestId('snapshot-selection-box');
    const opacity = () => screen.getByTestId('snapshot-opacity');
    const layer = () => screen.getByTestId('snapshot-dim-layer');
    const holes = () =>
      Array.from(screen.getByTestId('snapshot-elements').querySelectorAll('mask path'), (hole) =>
        hole.getAttribute('d') ?? '',
      );

    // The bar: the two shapes and how dark the surroundings get; no colors.
    fireEvent.click(screen.getByTestId('snapshot-tool-highlight'));
    expect(screen.getByTestId('snapshot-highlight-rect')).toHaveAttribute('aria-pressed', 'true');
    expect(opacity()).toHaveAttribute('aria-valuenow', '0.5');
    expect(opacity()).toHaveAttribute('aria-valuetext', '50%');
    expect(screen.getByTestId('snapshot-settings-bar')).toHaveTextContent('Opacity');
    expect(screen.queryByTestId('snapshot-color-0')).toBeNull();
    expect(screen.queryByTestId('snapshot-dim-layer')).toBeNull();

    // A drag lights its box: one dark layer over the selection with a hole in it.
    await drag(selBox, [150, 120], [249, 199]);
    expect(layer()).toHaveAttribute('fill-opacity', '0.5');
    expect(['x', 'y', 'width', 'height'].map((name) => layer().getAttribute(name))).toEqual([
      '100', '100', '400', '300',
    ]);
    expect(holes()).toEqual(['M150 120L250 120L250 200L150 200Z']);
    expect(screen.queryByTestId('snapshot-element-highlight')).toBeNull();

    // The other shape is an ellipse; it lights its area in the same layer.
    fireEvent.click(screen.getByTestId('snapshot-highlight-ellipse'));
    await drag(selBox, [300, 250], [399, 349]);
    expect(screen.getAllByTestId('snapshot-dim-layer')).toHaveLength(1);
    expect(holes()).toHaveLength(2);
    expect(holes()[1].startsWith('M400 300C')).toBe(true);

    // The slider and the wheel set the darkness of the layer, whichever highlight is selected:
    // a step of the slider and a notch of the wheel are one percent.
    for (let i = 0; i < 10; i += 1) fireEvent.keyDown(opacity(), { key: 'ArrowRight' });
    expect(opacity()).toHaveAttribute('aria-valuetext', '60%');
    expect(layer()).toHaveAttribute('fill-opacity', '0.6');
    for (let i = 0; i < 3; i += 1) fireEvent.wheel(window, { deltaY: 100 });
    expect(layer()).toHaveAttribute('fill-opacity', '0.57');
    // The notches of the wheel were one step.
    fireEvent.keyDown(window, { key: 'z', ctrlKey: true });
    expect(layer()).toHaveAttribute('fill-opacity', '0.6');
    expect(opacity()).toHaveAttribute('aria-valuetext', '60%');
    // The slider reaches from no darkening at all to black.
    fireEvent.keyDown(opacity(), { key: 'Home' });
    expect(layer()).toHaveAttribute('fill-opacity', '0');
    fireEvent.keyDown(opacity(), { key: 'End' });
    expect(layer()).toHaveAttribute('fill-opacity', '1');
    fireEvent.keyDown(window, { key: 'z', ctrlKey: true });
    fireEvent.keyDown(window, { key: 'z', ctrlKey: true });
    expect(layer()).toHaveAttribute('fill-opacity', '0.6');

    // What is drawn lies above the dark layer and keeps its colors.
    fireEvent.click(screen.getByTestId('snapshot-tool-rect'));
    await drag(selBox, [420, 120], [479, 179]);
    expect(
      layer().compareDocumentPosition(drawn('rect')) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    // A press on the edge of a highlight selects it and brings its tool back: eight handles,
    // and the bar shows its shape, which can still be changed.
    await click(selBox, 180, 120);
    expect(screen.getByTestId('snapshot-tool-highlight')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getAllByTestId(/^snapshot-element-handle-/)).toHaveLength(8);
    expect(screen.getByTestId('snapshot-highlight-rect')).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(screen.getByTestId('snapshot-highlight-ellipse'));
    expect(holes()[0].startsWith('M250 160C')).toBe(true);
    fireEvent.keyDown(window, { key: 'z', ctrlKey: true });
    expect(holes()[0]).toBe('M150 120L250 120L250 200L150 200Z');
    // Delete takes it away; without any highlight nothing is darkened.
    fireEvent.keyDown(window, { key: 'Delete' });
    expect(holes()).toHaveLength(1);
    await click(selBox, 350, 250);
    fireEvent.keyDown(window, { key: 'Delete' });
    expect(screen.queryByTestId('snapshot-dim-layer')).toBeNull();
    fireEvent.keyDown(window, { key: 'z', ctrlKey: true });
    fireEvent.keyDown(window, { key: 'z', ctrlKey: true });
    expect(holes()).toHaveLength(2);

    // A new highlight joins the layer as dark as it is: the darkness the wheel had set and
    // undo took back does not return with it.
    await drag(selBox, [420, 300], [470, 350]);
    expect(holes()).toHaveLength(3);
    expect(layer()).toHaveAttribute('fill-opacity', '0.6');
    fireEvent.keyDown(window, { key: 'z', ctrlKey: true });
    expect(holes()).toHaveLength(2);

    // In the copy the surroundings are darkened to 40 %, the highlighted areas are untouched.
    fireEvent.keyDown(window, { key: 'c', ctrlKey: true });
    await waitFor(() => {
      expect(copySpy).toHaveBeenCalledWith(400, 300, expect.any(Uint8ClampedArray));
    });
    const copied = copySpy.mock.calls[0][2];
    const gray = (x: number, y: number) => copied[((y - 100) * 400 + (x - 100)) * 4];
    // Inside the box: light and dark pixels as they were. Around it: 250 -> 100 and 20 -> 8.
    expect([gray(160, 130), gray(220, 170), gray(249, 199)]).toEqual([250, 20, 20]);
    expect([gray(120, 110), gray(250, 199), gray(220, 200), gray(450, 380)]).toEqual([100, 8, 8, 100]);
    // Inside the ellipse, and in the corner of its box, which the ellipse leaves dark.
    expect([gray(350, 300), gray(350, 270), gray(302, 252)]).toEqual([250, 20, 8]);
  });

  it('tiles a watermark over the selection while its tool has words to show', async () => {
    const prefsSet = vi.spyOn(engineClient, 'prefsSet').mockResolvedValue();
    const { overlay, onClose, showFrame } = await renderStudio(singleMonitorFrame());
    await drag(overlay, [100, 100], [499, 399]);
    const selBox = screen.getByTestId('snapshot-selection-box');
    const tool = (id: string) => screen.getByTestId(`snapshot-tool-${id}`);
    const undo = () => screen.getByTestId('snapshot-action-undo');
    const field = () => screen.getByTestId('snapshot-watermark-text') as HTMLInputElement;
    const mark = () => screen.getByTestId('snapshot-element-watermark');
    const copies = () => Array.from(mark().querySelectorAll('text'));

    // Without words there is nothing to lay out: the bar waits for them.
    fireEvent.click(tool('watermark'));
    expect(field().value).toBe('');
    expect(field()).toHaveAttribute('placeholder', 'Watermark text');
    expect(screen.queryByTestId('snapshot-element-watermark')).toBeNull();
    expect(screen.queryByTestId('snapshot-watermark-clear')).toBeNull();
    expect(undo()).toHaveAttribute('aria-disabled', 'true');

    // Words typed and taken back leave no trace, not even a step for undo.
    fireEvent.change(field(), { target: { value: 'D' } });
    expect(copies()[0]).toHaveTextContent('D');
    expect(undo()).toHaveAttribute('aria-disabled', 'false');
    fireEvent.change(field(), { target: { value: '' } });
    expect(screen.queryByTestId('snapshot-element-watermark')).toBeNull();
    expect(undo()).toHaveAttribute('aria-disabled', 'true');

    // Typing lays the words out at once: half transparent, in the tool's color, rising to the
    // right by 30 degrees. Every copy sits at the bottom of a square as wide as its box, the
    // first one 20 in and 10.5 down from the corner of the selection; "Draft" repeats every
    // 232 across and every 219 down.
    fireEvent.change(field(), { target: { value: 'Draft' } });
    expect(mark()).toHaveAttribute('opacity', '0.5');
    expect(mark()).toHaveAttribute('fill', '#EB4025');
    expect(mark()).toHaveAttribute('font-size', '24');
    expect(mark()).toHaveAttribute('font-weight', '700');
    expect(copies()).toHaveLength(4);
    expect(copies().every((copy) => copy.textContent === 'Draft')).toBe(true);
    const placed = copies().map((copy) => {
      const numbers = (copy.getAttribute('transform') ?? '').match(/-?\d+(\.\d+)?/g) ?? [];
      return numbers.map(Number);
    });
    expect(placed.map(([x, y]) => [Math.round(x * 100) / 100, Math.round(y * 100) / 100])).toEqual([
      [156.08, 153.17],
      [388.08, 153.17],
      [156.08, 372.17],
      [388.08, 372.17],
    ]);
    expect(placed.every(([, , degrees]) => Math.abs(degrees + 30) < 1e-9)).toBe(true);

    // It holds sixteen characters at most; an input method may compose beyond that.
    fireEvent.change(field(), { target: { value: 'ConfidentialDoNotShare' } });
    expect(field().value).toBe('ConfidentialDoNo');
    expect(copies()[0]).toHaveTextContent('ConfidentialDoNo');
    fireEvent.change(field(), { target: { value: 'AB' } });
    fireEvent.compositionStart(field());
    fireEvent.change(field(), { target: { value: 'ABzhongwenshurufashiyongzhong' } });
    expect(field().value).toBe('ABzhongwenshurufashiyongzhong');
    expect(copies()[0]).toHaveTextContent(/^AB$/);
    fireEvent.change(field(), { target: { value: 'AB中文' } });
    fireEvent.compositionEnd(field());
    expect(field().value).toBe('AB中文');
    expect(copies()[0]).toHaveTextContent('AB中文');
    expect(screen.getByTestId('snapshot-watermark-clear')).toBeInTheDocument();

    // Enter and Esc in the field only leave the field.
    field().focus();
    fireEvent.keyDown(field(), { key: 'Escape' });
    expect(document.activeElement).not.toBe(field());
    expect(onClose).not.toHaveBeenCalled();

    // All of the typing was one step: undo takes the watermark away, redo brings it back.
    fireEvent.click(undo());
    expect(screen.queryByTestId('snapshot-element-watermark')).toBeNull();
    expect(undo()).toHaveAttribute('aria-disabled', 'true');
    expect(field().value).toBe('AB中文');
    fireEvent.keyDown(window, { key: 'y', ctrlKey: true });
    expect(copies()[0]).toHaveTextContent('AB中文');

    // Color and opacity are set in the bar, the opacity by the wheel as well: from invisible
    // to solid, a notch of the wheel is one percent.
    fireEvent.click(screen.getByTestId('snapshot-color-2'));
    expect(mark()).toHaveAttribute('fill', '#4099F7');
    fireEvent.keyDown(screen.getByTestId('snapshot-opacity'), { key: 'Home' });
    expect(mark()).toHaveAttribute('opacity', '0');
    fireEvent.keyDown(screen.getByTestId('snapshot-opacity'), { key: 'End' });
    expect(mark()).toHaveAttribute('opacity', '1');
    fireEvent.wheel(window, { deltaY: 100 });
    fireEvent.wheel(window, { deltaY: 100 });
    expect(mark()).toHaveAttribute('opacity', '0.98');
    expect(screen.getByTestId('snapshot-opacity')).toHaveAttribute('aria-valuetext', '98%');

    // It stays when another tool is picked, is stamped over what is drawn, and cannot be grabbed.
    fireEvent.click(tool('rect'));
    await drag(selBox, [150, 150], [249, 219]);
    expect(
      mark().compareDocumentPosition(drawn('rect')) & Node.DOCUMENT_POSITION_PRECEDING,
    ).toBeTruthy();
    fireEvent.click(tool('watermark'));
    await drag(selBox, [300, 300], [350, 350]);
    expect(screen.getAllByTestId('snapshot-element-rect')).toHaveLength(1);
    expect(screen.queryByTestId('snapshot-element-selection')).toBeNull();
    expect(screen.getAllByTestId('snapshot-element-watermark')).toHaveLength(1);
    expect(mark()).toHaveAttribute('opacity', '0.98');

    // The button in the field empties it, and with the words the watermark goes. Undo brings
    // both back.
    fireEvent.click(screen.getByTestId('snapshot-watermark-clear'));
    expect(screen.queryByTestId('snapshot-element-watermark')).toBeNull();
    expect(field().value).toBe('');
    fireEvent.click(undo());
    expect(copies()[0]).toHaveTextContent('AB中文');
    expect(field().value).toBe('AB中文');

    // The words, their color and opacity are remembered: in the next capture, picking the tool
    // lays the watermark out at once.
    fireEvent.change(field(), { target: { value: 'Internal' } });
    await waitFor(() => {
      expect(prefsSet).toHaveBeenCalledWith(
        TOOL_SETTINGS_PREF_KEY,
        expect.objectContaining({ watermark: { text: 'Internal', color: '#4099F7', opacity: 0.98 } }),
      );
    });
    showFrame(singleMonitorFrame());
    await waitFor(() => {
      expect(screen.getByTestId('snapshot-studio-overlay')).toHaveAttribute('data-phase', 'framing');
    });
    await drag(screen.getByTestId('snapshot-studio-overlay'), [100, 100], [499, 399]);
    expect(screen.queryByTestId('snapshot-element-watermark')).toBeNull();
    fireEvent.click(tool('watermark'));
    expect(copies()[0]).toHaveTextContent('Internal');
    expect(mark()).toHaveAttribute('fill', '#4099F7');
    expect(mark()).toHaveAttribute('opacity', '0.98');
    expect(undo()).toHaveAttribute('aria-disabled', 'false');
    // Picking the tool again changes nothing.
    fireEvent.click(tool('watermark'));
    fireEvent.click(tool('watermark'));
    expect(screen.getAllByTestId('snapshot-element-watermark')).toHaveLength(1);
    fireEvent.click(undo());
    expect(screen.queryByTestId('snapshot-element-watermark')).toBeNull();
    expect(undo()).toHaveAttribute('aria-disabled', 'true');
  });

  it('opens a menu on a right-click inside the selection', async () => {
    const copySpy = vi.spyOn(engineClient, 'copySnapshotToClipboard').mockResolvedValue(true);
    const saveSpy = vi.spyOn(engineClient, 'saveSnapshotPng').mockResolvedValue(true);
    const { overlay, onClose, onCopied, onSaved } = await renderStudio(dualMonitorFrame());
    const menu = () => screen.queryByTestId('snapshot-context-menu');

    // While aiming there is no menu.
    fireEvent.contextMenu(overlay, { clientX: 800, clientY: 200 });
    expect(menu()).toBeNull();

    // A selection on the right monitor, down to its bottom right corner.
    await drag(overlay, [700, 100], [1399, 599]);
    const selBox = screen.getByTestId('snapshot-selection-box');
    // Around the selection the right button does nothing.
    fireEvent.contextMenu(overlay, { clientX: 650, clientY: 50 });
    expect(menu()).toBeNull();

    // Inside, the menu opens with the corner of its box at the pointer: four entries. The box
    // is as wide as its longest entry needs (148 with the short Chinese ones); the white
    // surface is 6 smaller on every side, which leaves room for its shadow.
    fireEvent.contextMenu(selBox, { clientX: 800, clientY: 200 });
    expect(widgetBox('snapshot-context-menu')).toEqual({ left: 800, top: 200, scale: '1' });
    const list = screen.getByRole('menu', { name: 'Capture menu' });
    expect(within(list).getAllByRole('menuitem').map((item) => item.textContent)).toEqual([
      'Copy',
      'Save as...',
      'Pin to screen',
      'Exit',
    ]);
    const box = list.parentElement as HTMLElement;
    expect(box.style.width).toBe('151px');
    expect(box.style.padding).toBe('6px');
    for (const id of ['copy', 'save', 'pin', 'exit']) {
      expect(screen.getByTestId(`snapshot-menu-${id}`)).toHaveAttribute('aria-disabled', 'false');
    }

    // Another right-click moves it; near the edges of the monitor it stays on the monitor.
    fireEvent.contextMenu(selBox, { clientX: 1000, clientY: 300 });
    expect(widgetBox('snapshot-context-menu')).toEqual({ left: 1000, top: 300, scale: '1' });
    fireEvent.contextMenu(selBox, { clientX: 1390, clientY: 590 });
    expect(widgetBox('snapshot-context-menu')).toEqual({ left: 1249, top: 452, scale: '1' });

    // A press anywhere else closes the menu and does nothing else: no rectangle is drawn.
    fireEvent.click(screen.getByTestId('snapshot-tool-rect'));
    fireEvent.contextMenu(selBox, { clientX: 800, clientY: 200 });
    await drag(selBox, [750, 150], [850, 250]);
    expect(menu()).toBeNull();
    expect(screen.queryByTestId('snapshot-element-rect')).toBeNull();
    await drag(selBox, [750, 150], [850, 250]);
    expect(screen.getAllByTestId('snapshot-element-rect')).toHaveLength(1);

    // The entries do what the toolbar does: copy, save and leave.
    fireEvent.contextMenu(selBox, { clientX: 900, clientY: 300 });
    fireEvent.click(screen.getByTestId('snapshot-menu-copy'));
    expect(menu()).toBeNull();
    await waitFor(() => {
      expect(copySpy).toHaveBeenCalledWith(700, 500, expect.any(Uint8ClampedArray));
      expect(onCopied).toHaveBeenCalledTimes(1);
      expect(onClose).toHaveBeenCalledTimes(1);
    });
    fireEvent.contextMenu(selBox, { clientX: 900, clientY: 300 });
    fireEvent.click(screen.getByTestId('snapshot-menu-save'));
    await waitFor(() => {
      expect(saveSpy).toHaveBeenCalledTimes(1);
      expect(onSaved).toHaveBeenCalledTimes(1);
      expect(onClose).toHaveBeenCalledTimes(2);
    });
    fireEvent.contextMenu(selBox, { clientX: 900, clientY: 300 });
    fireEvent.click(screen.getByTestId('snapshot-menu-exit'));
    expect(onClose).toHaveBeenCalledTimes(3);
    expect(menu()).toBeNull();

    // The menu goes when the selection moves under it or another tool is picked.
    fireEvent.contextMenu(selBox, { clientX: 900, clientY: 300 });
    fireEvent.keyDown(window, { key: 'ArrowLeft' });
    expect(outlinedRect()).toEqual([699, 100, 1399, 600]);
    expect(menu()).toBeNull();
    fireEvent.contextMenu(selBox, { clientX: 900, clientY: 300 });
    fireEvent.keyDown(window, { key: '2', code: 'Digit2', ctrlKey: true });
    expect(menu()).toBeNull();

    // With the menu open, Esc still leaves in one press.
    fireEvent.contextMenu(selBox, { clientX: 900, clientY: 300 });
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(4);
  });

  it('pins the selection to the screen where it was cut, without touching the clipboard', async () => {
    const pinSpy = vi.spyOn(engineClient, 'pinSnapshot').mockResolvedValue(true);
    const copySpy = vi.spyOn(engineClient, 'copySnapshotToClipboard').mockResolvedValue(true);
    const { overlay, onClose, onCopied, onSaved, onError } = await renderStudio(dualMonitorFrame());
    const labels = {
      copy: 'Copy',
      saveAs: 'Save as...',
      close: 'Close',
      closeAll: 'Close all',
      restoreSize: 'Restore original size',
    };

    // While aiming, Ctrl+T pins the window under the pointer. The frame starts at desktop
    // x = -600, so the window at stage (700, 100) lies at desktop (100, 100).
    await pointer('pointermove', window, 710, 110);
    fireEvent.keyDown(window, { key: 't', ctrlKey: true });
    await waitFor(() => {
      expect(pinSpy).toHaveBeenCalledWith(400, 320, expect.any(Uint8ClampedArray), {
        x: 100,
        y: 100,
        labels,
      });
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    // With a selection: the toolbar button, Ctrl+T and the menu entry all pin the selection
    // with what is drawn on it, and close the capture.
    await drag(overlay, [650, 50], [1149, 349]);
    const selBox = screen.getByTestId('snapshot-selection-box');
    fireEvent.click(screen.getByTestId('snapshot-action-pin'));
    await waitFor(() => {
      expect(pinSpy).toHaveBeenLastCalledWith(500, 300, expect.any(Uint8ClampedArray), {
        x: 50,
        y: 50,
        labels,
      });
      expect(onClose).toHaveBeenCalledTimes(2);
    });
    // The pinned picture is the selection: its first pixel is the orange one at stage (650, 50).
    const pinned = pinSpy.mock.calls[1][2];
    expect(Array.from(pinned.slice(0, 8))).toEqual([255, 127, 0, 255, 255, 255, 255, 255]);

    fireEvent.keyDown(window, { key: 'T', ctrlKey: true });
    await waitFor(() => {
      expect(pinSpy).toHaveBeenCalledTimes(3);
      expect(onClose).toHaveBeenCalledTimes(3);
    });
    fireEvent.contextMenu(selBox, { clientX: 900, clientY: 300 });
    fireEvent.click(screen.getByTestId('snapshot-menu-pin'));
    await waitFor(() => {
      expect(pinSpy).toHaveBeenCalledTimes(4);
      expect(onClose).toHaveBeenCalledTimes(4);
    });
    // Pinning is neither copying nor saving.
    expect(copySpy).not.toHaveBeenCalled();
    expect(onCopied).not.toHaveBeenCalled();
    expect(onSaved).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();

    // Where the picture cannot be pinned, the capture stays open and says so.
    pinSpy.mockResolvedValue(false);
    fireEvent.click(screen.getByTestId('snapshot-action-pin'));
    await waitFor(() => {
      expect(onError).toHaveBeenCalledTimes(1);
    });
    expect(onClose).toHaveBeenCalledTimes(4);
  });

  it('keeps the menu on the monitor and scales it like every widget', async () => {
    const { overlay } = await renderStudio(dualMonitorFrame());
    // On the 150 % monitor the box of the menu is one and a half times 151 by 148.
    await drag(overlay, [20, 20], [599, 399]);
    const selBox = screen.getByTestId('snapshot-selection-box');
    fireEvent.contextMenu(selBox, { clientX: 100, clientY: 60 });
    expect(widgetBox('snapshot-context-menu')).toEqual({ left: 100, top: 60, scale: '1.5' });
    fireEvent.contextMenu(selBox, { clientX: 590, clientY: 390 });
    expect(widgetBox('snapshot-context-menu')).toEqual({ left: 373.5, top: 178, scale: '1.5' });
  });

  it('enters scrolling capture from the toolbar, waits for the notice, previews growth and keeps a cancelled save', async () => {
    const paused = {state:'paused' as const, manual:false, width:200, height:0, revision:0};
    const start = vi.spyOn(engineClient,'startScroll').mockResolvedValue(paused);
    const notice = vi.spyOn(engineClient,'scrollNotice').mockResolvedValue();
    const run = vi.spyOn(engineClient,'runScroll').mockImplementation(async running => ({ ...paused, state:running?'running':'paused', height:running?100:300, revision:running?1:4 }));
    let report: Parameters<typeof engineClient.onScrollProgress>[0] = () => {};
    vi.spyOn(engineClient,'onScrollProgress').mockImplementation(async fn => {report=fn; return () => {};});
    vi.spyOn(engineClient,'scrollPreview').mockResolvedValue({ width:2,height:3,rgba:new Uint8ClampedArray(24),meta:null });
    const finish = vi.spyOn(engineClient,'finishScroll').mockImplementation(async action => action === 'copy');
    const {overlay,onClose,onCopied} = await renderStudio(dualMonitorFrame());
    expect(screen.queryByTestId('snapshot-mode-bar')).toBeNull();
    await drag(overlay,[100,90],[299,189]);
    fireEvent.click(screen.getByTestId('snapshot-action-scroll'));
    expect(overlay).toHaveAttribute('data-phase','scroll');
    expect(screen.queryByTestId('snapshot-shortcut-panel')).toBeNull();
    expect(start).not.toHaveBeenCalled();
    vi.useFakeTimers();
    try {
      await act(async () => fireEvent.click(screen.getByText('Start scrolling')));
      expect(start).toHaveBeenCalledWith([-500,90,-300,190],null);
      expect(screen.getByRole('status')).toHaveTextContent('Move the pointer');
      expect(screen.queryByTestId('snapshot-handle-ne')).toBeNull();
      await act(async () => vi.advanceTimersByTimeAsync(1999));
      expect(run).not.toHaveBeenCalled();
      await act(async () => vi.advanceTimersByTimeAsync(1));
      expect(run).toHaveBeenCalledWith(true);
      expect(screen.queryByRole('status')).toBeNull();
      await act(async () => report({...paused, state:'at_end',height:300,revision:3}));
      expect(screen.getByTestId('scroll-preview')).toHaveStyle({top:'187px'});
      expect(screen.getByRole('status')).toHaveTextContent('Reached the end');
      expect(notice).toHaveBeenCalled();
      await act(async () => fireEvent.click(screen.getByRole('button',{name:'Save'})));
      expect(finish).toHaveBeenCalledWith('save');
      expect(onClose).not.toHaveBeenCalled();
      expect(screen.getByText('Continue scrolling')).toBeInTheDocument();
      await act(async () => fireEvent.click(screen.getByLabelText('Finish and copy')));
      expect(finish).toHaveBeenCalledWith('copy');
      expect(onCopied).toHaveBeenCalledOnce();
      expect(onClose).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  });

  it('can stop a manual-mode start notice before any scrolling is requested', async () => {
    vi.spyOn(engineClient,'startScroll').mockResolvedValue({ state:'paused', manual:true, width:400,height:0,revision:0 });
    const notice = vi.spyOn(engineClient,'scrollNotice').mockResolvedValue();
    const run = vi.spyOn(engineClient,'runScroll');
    const {overlay} = await renderStudio(singleMonitorFrame());
    await drag(overlay,[100,90],[499,389]);
    fireEvent.click(screen.getByTestId('snapshot-action-scroll'));
    vi.useFakeTimers();
    try {
      await act(async () => fireEvent.click(screen.getByText('Start scrolling')));
      expect(screen.getByRole('status')).toHaveTextContent('by hand');
      await act(async () => fireEvent.click(screen.getByText('Stop scrolling')));
      await act(async () => vi.advanceTimersByTimeAsync(2200));
      expect(run).not.toHaveBeenCalled();
      expect(notice).toHaveBeenLastCalledWith(null);
      expect(screen.getByText('Continue scrolling')).toBeInTheDocument();
    } finally { vi.useRealTimers(); }
  });

  it('names a toolbar button after a moment of hovering and lets the toolbar be dragged', async () => {
    const { overlay } = await renderStudio(singleMonitorFrame());
    await drag(overlay, [100, 100], [499, 399]);
    const rectButton = screen.getByTestId('snapshot-tool-rect');
    const ellipseButton = screen.getByTestId('snapshot-tool-ellipse');
    const scrollButton = screen.getByTestId('snapshot-action-scroll');

    // Nothing at first; after the delay the name and the shortcut, below right of the pointer.
    await pointer('pointerover', rectButton, 46, 425);
    expect(screen.queryByTestId('snapshot-toolbar-tip')).toBeNull();
    const tip = await screen.findByTestId('snapshot-toolbar-tip');
    expect(tip).toHaveTextContent('Rectangle (Ctrl+1)');
    expect([tip.style.left, tip.style.top]).toEqual(['48px', '436px']);

    // Moving on to the next button shows its tooltip at once.
    await pointer('pointerout', rectButton, 60, 425);
    expect(screen.queryByTestId('snapshot-toolbar-tip')).toBeNull();
    await pointer('pointerover', ellipseButton, 86, 425);
    expect(screen.getByTestId('snapshot-toolbar-tip')).toHaveTextContent('Ellipse (Ctrl+2)');
    // A button without a shortcut is named without brackets, also while it cannot be used.
    await pointer('pointerout', ellipseButton, 100, 425);
    await pointer('pointerover', scrollButton, 420, 425);
    expect(screen.getByTestId('snapshot-toolbar-tip')).toHaveTextContent(/^Scrolling capture$/);
    // Pressing a button takes the tooltip away.
    fireEvent.click(ellipseButton);
    expect(screen.queryByTestId('snapshot-toolbar-tip')).toBeNull();
    fireEvent.click(ellipseButton);

    // The handle at its left end drags the toolbar; moving the selection brings it back.
    await drag(screen.getByTestId('snapshot-toolbar-grip'), [15, 425], [115, 475]);
    expect(widgetBox('snapshot-toolbar')).toEqual({ left: 100, top: 455, scale: '1' });
    expect(outlinedRect()).toEqual([100, 100, 500, 400]);
    await drag(screen.getByTestId('snapshot-selection-box'), [300, 300], [300, 310]);
    expect(widgetBox('snapshot-toolbar')).toEqual({ left: 0, top: 415, scale: '1' });
  });

  it('places the bars by the selection and moves the size label out of their way', async () => {
    const { overlay } = await renderStudio(dualMonitorFrame());

    // On the right monitor (100 %), reaching its bottom: the toolbar goes above the selection,
    // the settings above the toolbar. The label has room beside them.
    await drag(overlay, [610, 200], [1399, 599]);
    expect(widgetBox('snapshot-toolbar')).toEqual({ left: 779, top: 154, scale: '1' });
    expect(widgetBox('snapshot-size-label')).toEqual({ left: 610, top: 168, scale: '1' });
    fireEvent.click(screen.getByTestId('snapshot-tool-rect'));
    expect(widgetBox('snapshot-settings-bar')).toEqual({ left: 779, top: 108, scale: '1' });
    // A narrower selection: the toolbar now lies over where the label would be, and the
    // label moves into the selection.
    await drag(screen.getByTestId('snapshot-handle-nw'), [610, 200], [720, 200]);
    expect(widgetBox('snapshot-toolbar')).toEqual({ left: 779, top: 154, scale: '1' });
    expect(widgetBox('snapshot-size-label')).toEqual({ left: 726, top: 206, scale: '1' });
    fireEvent.click(screen.getByTestId('snapshot-tool-rect'));

    // On the 150 % monitor the bars are one and a half times as large.
    await drag(overlay, [20, 20], [599, 199]);
    expect(widgetBox('snapshot-toolbar')).toEqual({ left: 0, top: 207, scale: '1.5' });
    fireEvent.click(screen.getByTestId('snapshot-tool-text'));
    expect(widgetBox('snapshot-settings-bar')).toEqual({ left: 0, top: 276, scale: '1.5' });
  });

  it('keeps the tool settings from one capture to the next and starts without a tool', async () => {
    const stored = { rect: { color: '#34C759', width: 9 }, text: { fontPt: 36 } };
    const prefsGet = vi
      .spyOn(engineClient, 'prefsGet')
      .mockImplementation(async (key: string) => (key === TOOL_SETTINGS_PREF_KEY ? stored : null) as never);
    const prefsSet = vi.spyOn(engineClient, 'prefsSet').mockResolvedValue();
    const { overlay, showFrame } = await renderStudio(singleMonitorFrame());
    await drag(overlay, [100, 100], [499, 399]);
    await waitFor(() => expect(prefsGet).toHaveBeenCalledWith(TOOL_SETTINGS_PREF_KEY));

    // The stored values come back; what was not stored keeps its default.
    fireEvent.click(screen.getByTestId('snapshot-tool-rect'));
    await waitFor(() => {
      expect(screen.getByTestId('snapshot-thickness')).toHaveAttribute('aria-valuenow', '9');
    });
    expect(screen.getByTestId('snapshot-color-3')).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(screen.getByTestId('snapshot-tool-ellipse'));
    expect(screen.getByTestId('snapshot-thickness')).toHaveAttribute('aria-valuenow', '4');

    // A change is stored shortly afterwards, all tools in one value.
    fireEvent.wheel(window, { deltaY: -100 });
    await waitFor(() => {
      expect(prefsSet).toHaveBeenCalledWith(
        TOOL_SETTINGS_PREF_KEY,
        expect.objectContaining({
          rect: { color: '#34C759', width: 9 },
          ellipse: { color: '#EB4025', width: 5 },
          text: { color: '#EB4025', fontPt: 36, fill: false },
        }),
      );
    });

    // The next capture starts with no tool picked and with the settings as they were left.
    showFrame(singleMonitorFrame());
    await waitFor(() => {
      expect(screen.getByTestId('snapshot-studio-overlay')).toHaveAttribute('data-phase', 'framing');
    });
    await drag(screen.getByTestId('snapshot-studio-overlay'), [100, 100], [499, 399]);
    expect(screen.queryByTestId('snapshot-element-rect')).toBeNull();
    expect(screen.getByTestId('snapshot-tool-ellipse')).toHaveAttribute('aria-pressed', 'false');
    expect(screen.queryByTestId('snapshot-settings-bar')).toBeNull();
    fireEvent.click(screen.getByTestId('snapshot-tool-ellipse'));
    expect(screen.getByTestId('snapshot-thickness')).toHaveAttribute('aria-valuenow', '5');
    expect(prefsGet).toHaveBeenCalledTimes(1);
  });

  it('starts the system capture from the shell button and the default in-app shortcut', async () => {
    const i18n = await initI18nWithManifest(defaultManifest, undefined, 'en');
    const triggerSpy = vi.spyOn(engineClient, 'triggerSystemSnapshot').mockResolvedValue(true);

    render(
      <I18nextProvider i18n={i18n}>
        <App />
      </I18nextProvider>,
    );

    const snapshotBtn = await screen.findByTestId('shell-snapshot-btn');
    expect(snapshotBtn).toHaveAttribute('title', 'Capture & Annotate Snapshot (Alt+Shift+S)');
    fireEvent.click(snapshotBtn);
    await waitFor(() => {
      expect(triggerSpy).toHaveBeenCalledTimes(1);
    });
    // The capture UI lives in the shell's overlay window, never inside the main window.
    expect(screen.queryByTestId('snapshot-studio-overlay')).toBeNull();
    expect(screen.queryByTestId('shell-toast')).toBeNull();

    // The former default is left to the apps that register it system-wide.
    fireEvent.keyDown(window, { key: 'A', ctrlKey: true, shiftKey: true });
    await new Promise((resolve) => window.setTimeout(resolve, 80));
    expect(triggerSpy).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(window, { key: 'S', altKey: true, shiftKey: true });
    await waitFor(() => {
      expect(triggerSpy).toHaveBeenCalledTimes(2);
    });

    // Where the screen cannot be captured, the shell says so.
    triggerSpy.mockResolvedValue(false);
    fireEvent.click(snapshotBtn);
    expect(await screen.findByTestId('shell-toast')).toHaveTextContent(
      'Could not capture the screen',
    );
  });

  it('follows the configured hotkey in the in-app shortcut, the button tooltip and the palette entry', async () => {
    const i18n = await initI18nWithManifest(defaultManifest, undefined, 'en');
    const triggerSpy = vi.spyOn(engineClient, 'triggerSystemSnapshot').mockResolvedValue(true);
    vi.spyOn(engineClient, 'getSnapshotHotkeyStatus').mockResolvedValue({
      shortcut: 'Ctrl+Alt+A',
      enabled: true,
      registered: false,
      conflict: false,
      supported: false,
    });

    render(
      <I18nextProvider i18n={i18n}>
        <App />
      </I18nextProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('shell-snapshot-btn')).toHaveAttribute(
        'title',
        'Capture & Annotate Snapshot (Ctrl+Alt+A)',
      );
    });
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
    expect(await screen.findByText('Capture & Annotate Snapshot (Ctrl+Alt+A)')).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => {
      expect(screen.queryByTestId('command-palette')).toBeNull();
    });

    // The default no longer applies once another shortcut is configured.
    fireEvent.keyDown(window, { key: 'S', altKey: true, shiftKey: true });
    await new Promise((resolve) => window.setTimeout(resolve, 80));
    expect(triggerSpy).not.toHaveBeenCalled();

    fireEvent.keyDown(window, { key: 'a', ctrlKey: true, altKey: true });
    await waitFor(() => {
      expect(triggerSpy).toHaveBeenCalledTimes(1);
    });
  });

  it('disables the in-app shortcut too while the system-wide hotkey is switched off', async () => {
    const i18n = await initI18nWithManifest(defaultManifest, undefined, 'en');
    const triggerSpy = vi.spyOn(engineClient, 'triggerSystemSnapshot').mockResolvedValue(true);
    const statusSpy = vi.spyOn(engineClient, 'getSnapshotHotkeyStatus').mockResolvedValue({
      shortcut: '',
      enabled: false,
      registered: false,
      conflict: false,
      supported: true,
    });

    render(
      <I18nextProvider i18n={i18n}>
        <App />
      </I18nextProvider>,
    );

    await waitFor(() => {
      expect(statusSpy).toHaveBeenCalled();
    });
    // Off means off everywhere: no shortcut in the label, none in-app.
    await waitFor(() => {
      expect(screen.getByTestId('shell-snapshot-btn')).toHaveAttribute(
        'title',
        'Capture Snapshot',
      );
    });
    fireEvent.keyDown(window, { key: 'S', altKey: true, shiftKey: true });
    await act(async () => {});
    expect(triggerSpy).not.toHaveBeenCalled();
    // The toolbar button still captures.
    fireEvent.click(screen.getByTestId('shell-snapshot-btn'));
    await waitFor(() => {
      expect(triggerSpy).toHaveBeenCalledTimes(1);
    });
  });

  it('loads the pending frame in the overlay window and manages hotkey presets in Settings', async () => {
    const i18n = await initI18nWithManifest(defaultManifest, undefined, 'en');
    const mockFrame = makeSolidWithContentBox(1280, 720, [250, 250, 250], [20, 40, 80], {
      x: 100,
      y: 80,
      w: 300,
      h: 200,
    });
    const takeSpy = vi.spyOn(engineClient, 'takePendingScreenSnapshot').mockResolvedValue({
      ...mockFrame,
      meta: {
        origin: [1920, 0],
        monitors: [{ rect: [1920, 0, 3200, 720], scale: 1, primary: false }],
        cursor: [2020, 100],
        windows: [{ r: [2000, 60, 2400, 300] }],
      },
    });
    const showSpy = vi
      .spyOn(engineClient, 'showSnapshotOverlay')
      .mockResolvedValue(undefined);
    const closeSpy = vi
      .spyOn(engineClient, 'closeSnapshotOverlay')
      .mockResolvedValue(undefined);
    vi.spyOn(engineClient, 'onScreenSnapshotReady').mockResolvedValue(() => {});

    const { unmount } = render(
      <I18nextProvider i18n={i18n}>
        <SnapshotOverlayApp />
      </I18nextProvider>,
    );

    // The window is revealed only after the frame is on the canvas.
    expect(showSpy).not.toHaveBeenCalled();
    expect(await screen.findByTestId('snapshot-studio-overlay')).toBeInTheDocument();
    expect(takeSpy).toHaveBeenCalledTimes(1);
    await waitFor(() => {
      expect(showSpy).toHaveBeenCalledTimes(1);
    });
    // The window under the pointer at capture time is offered at once, in stage pixels.
    expect(outlinedRect()).toEqual([80, 60, 480, 300]);
    expect(screen.getByTestId('snapshot-magnifier-position')).toHaveTextContent(
      'Position: 2020, 100',
    );

    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => {
      expect(closeSpy).toHaveBeenCalledTimes(1);
    });
    expect(screen.queryByTestId('snapshot-studio-overlay')).toBeNull();
    unmount();

    // Settings modal shows active/conflict state and dispatches hotkey rebinding
    const onChangeHotkey = vi.fn().mockResolvedValue(undefined);
    render(
      <I18nextProvider i18n={i18n}>
        <SettingsModal
          open={true}
          onClose={vi.fn()}
          entitlement={{
            tier: 'free',
            offline_grace_active: false,
          }}
          adPrivacyConsent={true}
          onToggleAdPrivacy={vi.fn().mockResolvedValue(undefined)}
          onApplyToken={vi.fn().mockResolvedValue(undefined)}
          onClearToken={vi.fn().mockResolvedValue(undefined)}
          snapshotHotkey={{
            shortcut: 'Ctrl+Shift+A',
            enabled: true,
            registered: false,
            conflict: true,
            supported: true,
          }}
          onChangeSnapshotHotkey={onChangeHotkey}
        />
      </I18nextProvider>,
    );

    const modal = screen.getByTestId('settings-modal');
    expect(within(modal).getByTestId('snapshot-hotkey-status')).toHaveTextContent(
      'Ctrl+Shift+A is already used by another app',
    );
    // The new default leads the presets; a previously saved shortcut stays selected and offered.
    const hotkeySelect = within(modal).getByTestId<HTMLSelectElement>('snapshot-hotkey-select');
    // High-conflict F1 / Alt+A are no longer offered as presets.
    expect(Array.from(hotkeySelect.options, (option) => option.value)).toEqual([
      'Alt+Shift+S',
      'Ctrl+Shift+A',
      'Ctrl+Alt+A',
      'Ctrl+Shift+S',
      'off',
    ]);
    expect(hotkeySelect.value).toBe('Ctrl+Shift+A');
    fireEvent.change(hotkeySelect, {
      target: { value: 'Ctrl+Alt+A' },
    });
    expect(onChangeHotkey).toHaveBeenCalledWith('Ctrl+Alt+A');
  });

  it('keeps edge selections, size labels, and dead-zone clamping accurate across mixed-DPI monitors', async () => {
    const { overlay } = await renderStudio(dualMonitorFrame());

    // Drag a narrow selection against the right seam of the 150% left monitor [0, 0, 600, 400]:
    // SizeLabel width = (50 + 7 * 5) * 1.5 = 127.5, so it clamps to left = 600 - 127.5 = 472.5
    // instead of spilling onto the 100% right monitor [600, 0, 1400, 600].
    await drag(overlay, [560, 100], [599, 249]);
    expect(outlinedRect()).toEqual([560, 100, 600, 250]);
    expect(widgetBox('snapshot-size-label')).toEqual({ left: 472.5, top: 52, scale: '1.5' });

    // Dragging downward into the dead zone [0..600, 400..600] below the shorter 150% monitor
    // clamps the selection to y = 400 instead of selecting invisible off-screen space.
    await drag(overlay, [100, 350], [249, 550]);
    expect(outlinedRect()).toEqual([100, 350, 250, 400]);

    // ArrowDown while touching the bottom of the 150% monitor stays at bottom = 400.
    fireEvent.keyDown(window, { key: 'ArrowDown', shiftKey: true });
    expect(outlinedRect()).toEqual([100, 350, 250, 400]);

    // Typing a huge height in SizeLabel on the 150% monitor stops at its bottom edge (400).
    const heightInput = screen.getByTestId('snapshot-size-height') as HTMLInputElement;
    fireEvent.focus(heightInput);
    fireEvent.change(heightInput, { target: { value: '9999' } });
    fireEvent.keyDown(heightInput, { key: 'Enter' });
    expect(outlinedRect()).toEqual([100, 350, 250, 400]);

    // Shift-square drag near the bottom of the 150% monitor also stops at y = 400.
    await drag(overlay, [200, 300], [450, 399], { shiftKey: true });
    expect(outlinedRect()).toEqual([200, 300, 300, 400]);

    // Cross-monitor drag from the 150% monitor across the seam into the 100% monitor works cleanly.
    await drag(overlay, [500, 100], [700, 300]);
    expect(outlinedRect()).toEqual([500, 100, 701, 301]);
  });
});
