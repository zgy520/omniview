import { describe, expect, it, vi } from 'vitest';
import { paintSpreadsheetGrid } from '../components/office/paintSpreadsheetCanvas';

function createMockContext() {
  const fillTexts: Array<{ text: string; x: number; y: number }> = [];
  const strokeRects: Array<[number, number, number, number]> = [];
  const fillRects: Array<[number, number, number, number]> = [];
  const lineMoves: Array<[number, number]> = [];
  const ctx = {
    fillStyle: '#000',
    strokeStyle: '#000',
    lineWidth: 1,
    font: '',
    textAlign: 'left',
    textBaseline: 'alphabetic',
    setTransform: vi.fn(),
    fillRect: vi.fn((x: number, y: number, w: number, h: number) => {
      fillRects.push([x, y, w, h]);
    }),
    strokeRect: vi.fn((x: number, y: number, w: number, h: number) => {
      strokeRects.push([x, y, w, h]);
    }),
    clearRect: vi.fn(),
    beginPath: vi.fn(),
    rect: vi.fn(),
    clip: vi.fn(),
    save: vi.fn(),
    restore: vi.fn(),
    moveTo: vi.fn((x: number, y: number) => {
      lineMoves.push([x, y]);
    }),
    lineTo: vi.fn(),
    stroke: vi.fn(),
    fillText: vi.fn((text: string, x: number, y: number) => {
      fillTexts.push({ text, x, y });
    }),
    measureText: vi.fn((text: string) => ({ width: text.length * 7 })),
  };
  return { ctx, fillTexts, strokeRects, fillRects, lineMoves };
}

describe('paintSpreadsheetGrid', () => {
  it('paints filtered physical row numbers, headers, active hit, selection and freeze dividers', () => {
    const { ctx, fillTexts, strokeRects, fillRects, lineMoves } = createMockContext();
    const canvas = {
      width: 0,
      height: 0,
      getContext: vi.fn(() => ctx),
    } as unknown as HTMLCanvasElement;

    paintSpreadsheetGrid({
      docId: 42,
      canvas,
      container: null,
      viewportSize: { w: 480, h: 260 },
      headerH: 24,
      rowGutter: 44,
      zoom: 1,
      visCols: [
        { col: 0, x: 44, w: 100, frozen: true },
        { col: 1, x: 144, w: 120, frozen: false },
      ],
      visRows: [
        { row: 0, y: 24, h: 24, frozen: true },
        { row: 1, y: 48, h: 24, frozen: false },
      ],
      activeMergeList: [],
      normSel: { r0: 1, c0: 1, r1: 1, c1: 1 },
      selectedRow: 1,
      selectedCol: 1,
      freezeRows: 1,
      freezeCols: 1,
      // Filtered row 1 maps to physical row 9; search hit carries physical row coordinates.
      activeHit: { row: 9, col: 0 },
      sheetMetaPresent: true,
      textWidthCache: new Map(),
      physicalRow: (row) => (row === 1 ? 9 : row),
      getColWidth: (col) => (col === 0 ? 100 : 120),
      getRowHeight: () => 24,
      lookupCell: (row, col) => {
        if (row === 0 && col === 0) return { text: 'Service', cellType: 1 };
        if (row === 1 && col === 0) return { text: 'auth', cellType: 1 };
        if (row === 1 && col === 1) return { text: '125', cellType: 2 };
        return { text: '', cellType: 0 };
      },
    });

    const drawnStrings = fillTexts.map((entry) => entry.text);
    expect(drawnStrings).toContain('A');
    expect(drawnStrings).toContain('B');
    // Filtered physical row 9 is displayed as 1-indexed "10" in the row gutter.
    expect(drawnStrings).toContain('1');
    expect(drawnStrings).toContain('10');
    expect(drawnStrings).toContain('Service');
    expect(drawnStrings).toContain('auth');
    expect(drawnStrings).toContain('125');

    // Active search hit fillRect on physical row 9 (visual row 1, col 0 -> x=44, y=48, w=100, h=24)
    expect(fillRects).toContainEqual([44, 48, 100, 24]);
    // Primary selection outline strokeRect on visual row 1, col 1 (x=144, y=48, w=120, h=24)
    expect(strokeRects).toContainEqual([145, 49, 118, 22]);
    // Freeze row y=48 and freeze col x=144 divider strokes
    expect(lineMoves).toContainEqual([0, 48]);
    expect(lineMoves).toContainEqual([144, 0]);
  });
});
