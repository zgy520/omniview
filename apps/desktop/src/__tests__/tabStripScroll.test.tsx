import { fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { useTabStripScroll } from '../hooks/useTabStripScroll';

const TAB_W = 100;
const VIEW_W = 400;

function rect(left: number, width: number): DOMRect {
  return {
    left, right: left + width, top: 0, bottom: 36, width, height: 36,
    x: left, y: 0, toJSON: () => ({}),
  } as DOMRect;
}

// 12 tabs of 100px in a 400px viewport, scrolled to 400. Closing the active
// 4th tab activates the far-away 12th (MRU), like the reported jump.
function Harness() {
  const [tabs, setTabs] = useState(() => Array.from({ length: 12 }, (_, i) => i + 1));
  const [active, setActive] = useState(4);
  const { stripRef, prepareClose, finishClose } = useTabStripScroll(String(active), tabs.length, false);
  return (
    <>
    <button data-testid="shortcut-switch" onClick={() => setActive(1)} />
    <div
      ref={stripRef}
      data-testid="strip"
      onMouseDownCapture={prepareClose}
      onMouseLeave={finishClose}
    >
      {tabs.map((id) => (
        <div key={id} className="ov-tab" data-active={id === active} data-testid={`tab-${id}`}>
          <button
            data-tab-no-drag="true"
            data-testid={`close-${id}`}
            onClick={() => {
              setTabs((prev) => prev.filter((t) => t !== id));
              if (id === active) setActive(12);
            }}
          />
        </div>
      ))}
    </div>
    </>
  );
}

function layout(strip: HTMLElement) {
  Object.defineProperty(strip, 'clientWidth', { value: VIEW_W, configurable: true });
  Object.defineProperty(strip, 'scrollWidth', { value: 1200, configurable: true });
  vi.spyOn(strip, 'getBoundingClientRect').mockImplementation(() => rect(0, VIEW_W));
  Array.from(strip.children).forEach((child, index) => {
    vi.spyOn(child as HTMLElement, 'getBoundingClientRect')
      .mockImplementation(() => rect(index * TAB_W - strip.scrollLeft, TAB_W));
  });
}

describe('UI-05 tab strip continuous close', () => {
  it('closing the active tab keeps scroll position until the close run ends', () => {
    render(<Harness />);
    const strip = screen.getByTestId('strip');
    layout(strip);
    strip.scrollLeft = 400;

    fireEvent.mouseDown(screen.getByTestId('close-4'), { button: 0 });
    fireEvent.click(screen.getByTestId('close-4'));

    // New active tab is far right, but the strip must not jump mid-run.
    expect(screen.getByTestId('tab-12')).toHaveAttribute('data-active', 'true');
    expect(strip.scrollLeft).toBe(400);

    // A second consecutive close also stays put.
    layout(strip);
    fireEvent.mouseDown(screen.getByTestId('close-5'), { button: 0 });
    fireEvent.click(screen.getByTestId('close-5'));
    expect(strip.scrollLeft).toBe(400);

    // Ending the run aligns the active tab (12th, now at slot 9: 900..1000).
    layout(strip);
    fireEvent.mouseLeave(strip);
    expect(strip.scrollLeft).toBe(600);
  });

  it('shortcut switch during a close run ends the run and reveals the target', () => {
    render(<Harness />);
    const strip = screen.getByTestId('strip');
    layout(strip);
    strip.scrollLeft = 400;

    // Passive switch from closing the active tab: position protected.
    fireEvent.mouseDown(screen.getByTestId('close-4'), { button: 0 });
    fireEvent.click(screen.getByTestId('close-4'));
    expect(strip.scrollLeft).toBe(400);

    // Mouse still over the strip, but the user actively switches (shortcut)
    // to off-screen tab 1: the strip must follow immediately.
    layout(strip);
    fireEvent.click(screen.getByTestId('shortcut-switch'));
    expect(screen.getByTestId('tab-1')).toHaveAttribute('data-active', 'true');
    expect(strip.scrollLeft).toBe(0);

    // Close run is over: leaving the strip does not jump back.
    layout(strip);
    fireEvent.mouseLeave(strip);
    expect(strip.scrollLeft).toBe(0);
  });

  it('normal active-tab switch still reveals the new tab', () => {
    function Switcher() {
      const [active, setActive] = useState(4);
      const { stripRef } = useTabStripScroll(String(active), 12, false);
      return (
        <>
          <button data-testid="switch" onClick={() => setActive(12)} />
          <div ref={stripRef} data-testid="strip">
            {Array.from({ length: 12 }, (_, i) => i + 1).map((id) => (
              <div key={id} className="ov-tab" data-active={id === active} data-testid={`tab-${id}`} />
            ))}
          </div>
        </>
      );
    }
    render(<Switcher />);
    const strip = screen.getByTestId('strip');
    layout(strip);
    strip.scrollLeft = 400;
    fireEvent.click(screen.getByTestId('switch'));
    // Tab 12 occupies 1100..1200; reveal scrolls so its right edge is visible.
    expect(strip.scrollLeft).toBe(800);
  });
});
