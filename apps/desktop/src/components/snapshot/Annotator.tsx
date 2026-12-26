import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { useTranslation } from 'react-i18next';
import { ContextMenu, type ContextMenuAction } from './chrome/ContextMenu';
import { ElementLayer } from './chrome/ElementLayer';
import { SecondaryBar, type SettingsMenu } from './chrome/SecondaryBar';
import { HANDLE_CURSORS } from './chrome/SelectionFrame';
import { TextEditor } from './chrome/TextEditor';
import { Toolbar } from './chrome/Toolbar';
import {
  copySnapshot,
  pinMenuLabels,
  pinSnapshot,
  saveSnapshot,
  saveSnapshotToDir,
  sendSnapshotToCanvas,
} from './exportActions';
import { getActiveExplorerDirUri } from '../../services/notesBridge';
import {
  ARROW_STYLES,
  keepReachable,
  moveElement,
  nextElementId,
  removeElement,
  replaceElement,
  resizeElement,
  type ElementHandleId,
  type SnapshotElement,
} from './model/elements';
import { monitorAt, type SnapshotFrame, type StageMonitor } from './model/frame';
import { clampPoint, type PxPoint, type PxRect } from './model/geometry';
import { hitTestElements, type ElementHit } from './model/hitTest';
import {
  canUndo,
  createHistory,
  pushHistory,
  redoHistory,
  undoHistory,
  type History,
} from './model/history';
import type { WidgetBox } from './model/placement';
import {
  toolForDigit,
  type SecondaryBarLayout,
  type ToolbarActionId,
  type ToolId,
} from './model/toolbar';
import {
  changeToolSettings,
  clampMosaicBlock,
  clampOpacity,
  clampStrokeWidth,
  type SettingsChange,
  type ToolSettings,
} from './model/toolSettings';
import { dimLayer } from './render/dim';
import { mosaicRegions, type MosaicRegion } from './render/raster';
import {
  BAR,
  DRAG_THRESHOLD,
  ELEMENT_HANDLE,
  OPACITY,
  SECONDARY_BAR,
  SELECTION_NUDGE_FAST,
  TEXT_SIZES_PT,
} from './tokens';
import { drawingTool, restyleElement, type DrawingTool } from './tools';
import {
  draftFromElement,
  startTextDraft,
  textElementFromDraft,
  type TextDraft,
} from './tools/text';
import { applyWatermark, findWatermark, sameWatermark } from './tools/watermark';
import { useToolSettings } from './useToolSettings';

export interface AnnotatorHandle {
  /** Offers a key press to the tools; `true` when it was theirs and is dealt with. */
  handleKeyDown: (e: KeyboardEvent) => boolean;
  /** Offers a turn of the wheel to the tools; `true` when it changed a setting of theirs. */
  handleWheel: (e: WheelEvent) => boolean;
  /** Tells the tools about a press outside the selection; `true` when it only ended a text edit. */
  handleOutsidePress: () => boolean;
}

export interface AnnotatorProps {
  frame: SnapshotFrame;
  /** The selected part of the frame, in stage pixels. */
  selection: PxRect;
  /** The active drawing tool; without one, a drag inside the selection moves the selection. */
  tool: ToolId | null;
  onToolChange: (tool: ToolId | null) => void;
  /** `false` while the selection itself is being dragged: tools and bars step back. */
  interactive: boolean;
  /** Where the toolbar and the settings bar go, and the monitor they are laid out on. */
  toolbarBox: WidgetBox;
  secondaryBox: WidgetBox | null;
  /** The controls of the settings bar, laid out for the active tool. */
  secondaryLayout: SecondaryBarLayout | null;
  barMonitor: StageMonitor;
  /** CSS cursor of the tools that aim with the cross hairs. */
  aimCursor: string;
  clientToStage: (clientX: number, clientY: number) => PxPoint;
  /** A press inside the selection while no tool is active. */
  onMoveRequest: (e: ReactPointerEvent<HTMLDivElement>) => void;
  onScroll: () => void;
  /** The pixelated regions changed; the host repaints the frame. */
  onMosaicChange: (regions: MosaicRegion[]) => void;
  onToolbarGripPointerDown: (e: ReactPointerEvent<HTMLDivElement>) => void;
  onClose: () => void;
  onCopied: () => void;
  onSaved: () => void;
  onError?: () => void;
}

type Gesture =
  | { kind: 'draw'; tool: DrawingTool; start: PxPoint }
  | { kind: 'move'; start: PxPoint; origin: SnapshotElement; moved: boolean }
  | { kind: 'resize'; handle: ElementHandleId; origin: SnapshotElement }
  | { kind: 'move-text'; start: PxPoint; origin: PxPoint };

/**
 * How a change of a setting enters the undo history. `preview`: a slider is still being
 * dragged, nothing is kept yet. `step`: the value stands. `wheel` and `typing`: one of a
 * series of wheel notches or typed characters, which together are a single step.
 */
type ChangeMode = 'preview' | 'step' | 'wheel' | 'typing';

/** A series of changes that count as one step for undo. */
interface ChangeRun {
  mode: 'wheel' | 'typing';
  /** What is being changed: an element's id, or the watermark. */
  target: string;
  at: number;
  /** The elements before the series began and as its latest change left them. */
  base: SnapshotElement[];
  result: SnapshotElement[];
}

/** Wheel notches further apart than this are separate steps for undo. */
const WHEEL_RUN_MS = 800;

function sameText(a: SnapshotElement, b: SnapshotElement): boolean {
  return (
    a.kind === 'text' &&
    b.kind === 'text' &&
    a.text === b.text &&
    a.x === b.x &&
    a.y === b.y &&
    a.color === b.color &&
    a.fontPt === b.fontPt &&
    a.fill === b.fill
  );
}

/** The settings with one tool's values replaced by those of an element that tool drew. */
function withElementStyle(settings: ToolSettings, el: SnapshotElement): ToolSettings {
  switch (el.kind) {
    case 'rect':
    case 'ellipse':
    case 'pen':
      return { ...settings, [el.kind]: { color: el.color, width: el.width } };
    case 'arrow':
      return { ...settings, arrow: { color: el.color, width: el.width, style: el.style } };
    case 'text':
      return { ...settings, text: { color: el.color, fontPt: el.fontPt, fill: el.fill } };
    case 'mosaic':
      // Boxing or smearing is a choice for what is drawn next, not a trait of an element.
      return { ...settings, mosaic: { ...settings.mosaic, block: el.block } };
    case 'highlight':
      return { ...settings, highlight: { shape: el.shape, dim: el.dim } };
    case 'watermark':
      return {
        ...settings,
        watermark: { text: el.text, color: el.color, opacity: el.opacity },
      };
  }
}

/**
 * What the settings bar of `tool` shows: the tool's settings, or the values of what they would
 * change. That is the selected element when the tool drew it, the dark layer all highlights
 * share, and the watermark.
 */
function shownSettings(
  settings: ToolSettings,
  tool: ToolId | null,
  elements: readonly SnapshotElement[],
  selected: SnapshotElement | undefined,
): ToolSettings {
  let shown = selected && selected.kind === tool ? withElementStyle(settings, selected) : settings;
  if (tool === 'highlight') {
    const layer = dimLayer(elements);
    if (layer) shown = { ...shown, highlight: { ...shown.highlight, dim: layer.dim } };
  } else if (tool === 'watermark') {
    const mark = findWatermark(elements);
    if (mark) shown = withElementStyle(shown, mark);
  }
  return shown;
}

/** What one notch of the wheel changes for a tool: `step` is +1 or -1. */
function wheelChange(tool: ToolId, shown: ToolSettings, step: number): SettingsChange | null {
  switch (tool) {
    case 'rect':
    case 'ellipse':
    case 'arrow':
    case 'pen':
      return { width: clampStrokeWidth(shown[tool].width + step) };
    case 'mosaic':
      return { block: clampMosaicBlock(shown.mosaic.block + step) };
    case 'highlight':
      return { dim: clampOpacity(shown.highlight.dim + step * OPACITY.step) };
    case 'watermark':
      return { opacity: clampOpacity(shown.watermark.opacity + step * OPACITY.step) };
    case 'text':
      return null;
  }
}

/** The elements with every highlight as dark as `dim`; `elements` itself when they all are. */
function withDim(elements: SnapshotElement[], dim: number): SnapshotElement[] {
  let changed = false;
  const next = elements.map((el) => {
    if (el.kind !== 'highlight') return el;
    const restyled = restyleElement(el, { dim });
    if (restyled !== el) changed = true;
    return restyled;
  });
  return changed ? next : elements;
}

/** The cursor over a part of an element that can be grabbed. */
function cursorForHit(elements: readonly SnapshotElement[], hit: ElementHit): string {
  if (hit.part === 'body') return 'move';
  if (hit.part !== 'start' && hit.part !== 'end') return HANDLE_CURSORS[hit.part];
  const el = elements.find((candidate) => candidate.id === hit.id);
  if (!el || el.kind !== 'arrow') return 'move';
  const dx = el.x2 - el.x1;
  const dy = el.y2 - el.y1;
  if (Math.abs(dx) > Math.abs(dy) * 2.5) return 'ew-resize';
  if (Math.abs(dy) > Math.abs(dx) * 2.5) return 'ns-resize';
  return dx * dy > 0 ? 'nwse-resize' : 'nesw-resize';
}

/**
 * Everything drawn onto a selection: the elements with their undo history, the tool that
 * draws them, the toolbar and its settings bar. Works in stage pixels.
 */
export const Annotator = forwardRef<AnnotatorHandle, AnnotatorProps>(function Annotator(
  {
    frame,
    selection,
    tool,
    onToolChange,
    interactive,
    toolbarBox,
    secondaryBox,
    secondaryLayout,
    barMonitor,
    aimCursor,
    clientToStage,
    onMoveRequest,
    onScroll,
    onMosaicChange,
    onToolbarGripPointerDown,
    onClose,
    onCopied,
    onSaved,
    onError,
  },
  ref,
) {
  const { t } = useTranslation();
  const [settings, changeSettings] = useToolSettings();
  const [history, setHistory] = useState<History<SnapshotElement[]>>(() => createHistory([]));
  /** The elements while a drag or a slider changes one of them; not yet a step for undo. */
  const [working, setWorking] = useState<SnapshotElement[] | null>(null);
  /** The element being drawn. */
  const [draft, setDraft] = useState<SnapshotElement | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [textDraft, setTextDraft] = useState<TextDraft | null>(null);
  const [openMenu, setOpenMenu] = useState<SettingsMenu | null>(null);
  /** Where the right button opened the menu, in stage pixels. */
  const [menuAt, setMenuAt] = useState<PxPoint | null>(null);
  const [hoverCursor, setHoverCursor] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const gestureRef = useRef<Gesture | null>(null);
  const draftRef = useRef<SnapshotElement | null>(null);
  const workingRef = useRef<SnapshotElement[] | null>(null);
  const busyRef = useRef(false);
  const runRef = useRef<ChangeRun | null>(null);
  // What the window-level listeners need of the latest render.
  const latest = useRef({ history, textDraft, selection, selectedId, settings });
  latest.current = { history, textDraft, selection, selectedId, settings };

  const elements = working ?? history.present;
  const shown = draft ? [...elements, draft] : elements;
  const activeTool = drawingTool(tool);
  const selectedElement = selectedId ? elements.find((el) => el.id === selectedId) : undefined;
  const barSettings = shownSettings(settings, tool, elements, selectedElement);

  const commit = useCallback((next: SnapshotElement[]) => {
    workingRef.current = null;
    setWorking(null);
    setHistory((current) => pushHistory(current, next));
  }, []);

  // The host paints the frozen frame; it needs to know which parts are pixelated.
  const onMosaicChangeRef = useRef(onMosaicChange);
  onMosaicChangeRef.current = onMosaicChange;
  useEffect(() => {
    onMosaicChangeRef.current(mosaicRegions(draft ? [...elements, draft] : elements));
  }, [elements, draft]);

  // An undo may take the selected element away.
  useEffect(() => {
    if (selectedId && !elements.some((el) => el.id === selectedId)) setSelectedId(null);
  }, [elements, selectedId]);

  // The menu belongs to where it was opened: it goes when the selection moves or the tool changes.
  const { left, top, right, bottom } = selection;
  useEffect(() => {
    setMenuAt(null);
  }, [left, top, right, bottom, tool]);

  /** The elements with the text being written, if any, taken as finished. */
  const withTextDraft = useCallback((): SnapshotElement[] => {
    const { history: current, textDraft: writing } = latest.current;
    const present = current.present;
    if (!writing) return present;
    const el = textElementFromDraft(writing, nextElementId);
    if (writing.id) {
      // A text emptied while rewriting it is removed.
      if (!el) return removeElement(present, writing.id);
      const before = present.find((candidate) => candidate.id === writing.id);
      return before && sameText(before, el) ? present : replaceElement(present, el);
    }
    return el ? [...present, el] : present;
  }, []);

  const commitTextDraft = useCallback(() => {
    if (!latest.current.textDraft) return;
    const next = withTextDraft();
    setTextDraft(null);
    commit(next);
  }, [commit, withTextDraft]);

  const exportAs = useCallback(
    async (kind: 'copy' | 'save' | 'save_to_dir' | 'pin' | 'send_to_canvas') => {
      if (busyRef.current) return;
      busyRef.current = true;
      setBusy(true);
      const crop = latest.current.selection;
      const final = withTextDraft();
      const activeDir = kind === 'save_to_dir' ? getActiveExplorerDirUri() : null;
      const outcome =
        kind === 'copy'
          ? await copySnapshot(frame, crop, final)
          : kind === 'save'
            ? await saveSnapshot(frame, crop, final)
            : kind === 'save_to_dir' && activeDir
              ? await saveSnapshotToDir(frame, crop, final, activeDir)
              : kind === 'send_to_canvas'
                ? await sendSnapshotToCanvas(frame, crop, final, {
                    defaultNotebookTitle: t('notes.default_notebook'),
                    defaultSectionTitle: t('notes.default_section'),
                    defaultPageTitle: t('notes.default_page'),
                  })
                : await pinSnapshot(frame, crop, final, pinMenuLabels(t));
      busyRef.current = false;
      setBusy(false);
      if (outcome === 'done') {
        if (kind === 'copy') onCopied();
        else if (kind === 'save' || kind === 'save_to_dir') onSaved();
        onClose();
      } else if (outcome === 'failed') {
        onError?.();
      }
    },
    [frame, onClose, onCopied, onError, onSaved, t, withTextDraft],
  );

  const undo = useCallback(() => {
    // While a text is being written, undo gives that text up.
    if (latest.current.textDraft) {
      setTextDraft(null);
      return;
    }
    runRef.current = null;
    setHistory((current) => undoHistory(current));
  }, []);

  const redo = useCallback(() => {
    runRef.current = null;
    setHistory((current) => redoHistory(current));
  }, []);

  const selectTool = useCallback(
    (next: ToolId | null) => {
      const { textDraft: writing, settings: current } = latest.current;
      // A text still being written is finished first.
      let present = withTextDraft();
      if (writing) setTextDraft(null);
      // A watermark is not drawn: with words to show, picking its tool lays it out.
      if (next === 'watermark' && !findWatermark(present)) {
        present = applyWatermark(present, current.watermark, nextElementId);
      }
      commit(present);
      setSelectedId(null);
      setOpenMenu(null);
      setMenuAt(null);
      setHoverCursor(null);
      onToolChange(next);
    },
    [commit, onToolChange, withTextDraft],
  );

  // Drags are followed on the window: they may leave the selection.
  useEffect(() => {
    const onPointerMove = (e: PointerEvent) => {
      const gesture = gestureRef.current;
      if (!gesture || !Number.isFinite(e.clientX) || !Number.isFinite(e.clientY)) return;
      const p = clientToStage(e.clientX, e.clientY);
      const { history: current, selection: area } = latest.current;
      if (gesture.kind === 'draw') {
        if (!draftRef.current) return;
        const next = gesture.tool.drag(draftRef.current, gesture.start, clampPoint(p, area), e.shiftKey);
        draftRef.current = next;
        setDraft(next);
        return;
      }
      if (gesture.kind === 'resize') {
        const next = replaceElement(
          current.present,
          resizeElement(gesture.origin, gesture.handle, p),
        );
        workingRef.current = next;
        setWorking(next);
        return;
      }
      const dx = p.x - gesture.start.x;
      const dy = p.y - gesture.start.y;
      if (gesture.kind === 'move') {
        if (!gesture.moved && Math.max(Math.abs(dx), Math.abs(dy)) < DRAG_THRESHOLD) return;
        gesture.moved = true;
        const moved = keepReachable(
          moveElement(gesture.origin, dx, dy),
          area,
          ELEMENT_HANDLE.grabRadius,
        );
        const next = replaceElement(current.present, moved);
        workingRef.current = next;
        setWorking(next);
      } else {
        setTextDraft((writing) =>
          writing ? { ...writing, x: gesture.origin.x + dx, y: gesture.origin.y + dy } : writing,
        );
      }
    };

    const onPointerUp = () => {
      const gesture = gestureRef.current;
      if (!gesture) return;
      gestureRef.current = null;
      if (gesture.kind === 'draw') {
        const drawn = draftRef.current;
        draftRef.current = null;
        setDraft(null);
        if (drawn && gesture.tool.keep(drawn)) {
          commit([...latest.current.history.present, drawn]);
        }
      } else if (gesture.kind !== 'move-text' && workingRef.current) {
        commit(workingRef.current);
      }
    };

    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
    return () => {
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
    };
  }, [clientToStage, commit]);

  const hitAt = (p: PxPoint): ElementHit | null =>
    hitTestElements(elements, p, {
      tolerance: ELEMENT_HANDLE.lineTolerance,
      handleRadius: ELEMENT_HANDLE.grabRadius,
      selectedId,
    });

  const handleSurfacePointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || !Number.isFinite(e.clientX) || !Number.isFinite(e.clientY)) return;
    e.stopPropagation();
    setOpenMenu(null);
    // A press beside the text being written finishes it and does nothing else.
    if (textDraft) {
      commitTextDraft();
      return;
    }
    if (!activeTool) {
      setSelectedId(null);
      onMoveRequest(e);
      return;
    }

    const p = clientToStage(e.clientX, e.clientY);
    // Ctrl draws over existing elements instead of grabbing them.
    const hit = e.ctrlKey ? null : hitAt(p);
    const grabbed = hit ? elements.find((el) => el.id === hit.id) : undefined;
    if (hit && grabbed) {
      // The keyboard stays with the capture; a browser would move it to the pressed element.
      e.preventDefault();
      setSelectedId(hit.id);
      // The tool that draws such an element takes over, and with it its settings bar.
      if (grabbed.kind !== tool) onToolChange(grabbed.kind);
      gestureRef.current =
        hit.part === 'body'
          ? { kind: 'move', start: p, origin: grabbed, moved: false }
          : { kind: 'resize', handle: hit.part, origin: grabbed };
      return;
    }

    setSelectedId(null);
    const start = clampPoint(p, selection);
    if (activeTool.id === 'text') {
      // Keeps the press from taking the keyboard away from the box that opens now.
      e.preventDefault();
      setTextDraft(startTextDraft(start, settings.text));
      return;
    }
    // A new highlight joins the dark layer as dark as it is now. After an undo that differs
    // from the tool's setting, which must not come back with the next highlight.
    const layer = activeTool.id === 'highlight' ? dimLayer(elements) : null;
    const drawWith = layer
      ? { ...settings, highlight: { ...settings.highlight, dim: layer.dim } }
      : settings;
    const begun = activeTool.begin(start, drawWith, nextElementId());
    if (!begun) return;
    gestureRef.current = { kind: 'draw', tool: activeTool, start };
    draftRef.current = begun;
    setDraft(begun);
  };

  const handleSurfacePointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (gestureRef.current || !activeTool || textDraft) return;
    if (!Number.isFinite(e.clientX) || !Number.isFinite(e.clientY)) return;
    const hit = e.ctrlKey ? null : hitAt(clientToStage(e.clientX, e.clientY));
    const next = hit ? cursorForHit(elements, hit) : null;
    setHoverCursor((current) => (current === next ? current : next));
  };

  // A double click on a text opens it for rewriting.
  const handleSurfaceDoubleClick = (e: ReactMouseEvent<HTMLDivElement>) => {
    if (!activeTool || textDraft || !Number.isFinite(e.clientX)) return;
    const hit = hitAt(clientToStage(e.clientX, e.clientY));
    const el = hit ? elements.find((candidate) => candidate.id === hit.id) : undefined;
    if (!el || el.kind !== 'text') return;
    e.stopPropagation();
    gestureRef.current = null;
    setSelectedId(null);
    setTextDraft(draftFromElement(el));
  };

  // The right button opens the menu where it was pressed.
  const handleSurfaceContextMenu = (e: ReactMouseEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    if (!Number.isFinite(e.clientX) || !Number.isFinite(e.clientY)) return;
    setOpenMenu(null);
    setMenuAt(clientToStage(e.clientX, e.clientY));
  };

  /**
   * Changes a setting of the active tool, and with it what the settings bar stands for: the
   * text being written, the selected element, the dark layer of the highlights, the watermark.
   */
  const applyChange = (change: SettingsChange, mode: ChangeMode) => {
    if (!tool) return;
    if (textDraft) {
      changeSettings(tool, change);
      setTextDraft((writing) =>
        writing
          ? {
              ...writing,
              color: change.color ?? writing.color,
              fontPt: change.fontPt ?? writing.fontPt,
              fill: change.fill ?? writing.fill,
            }
          : writing,
      );
      return;
    }

    const present = history.present;
    let next = present;
    let target = selectedId ?? '';
    if (tool === 'watermark') {
      // The watermark follows its bar: the change starts from what the bar shows.
      const style = changeToolSettings(barSettings, 'watermark', change).watermark;
      changeSettings('watermark', style);
      next = applyWatermark(present, style, nextElementId);
      target = 'watermark';
    } else {
      changeSettings(tool, change);
      const selected = selectedId ? present.find((el) => el.id === selectedId) : undefined;
      const restyled = selected ? restyleElement(selected, change) : selected;
      if (restyled && restyled !== selected) next = replaceElement(present, restyled);
      if (tool === 'highlight' && change.dim !== undefined) {
        // All highlights share one dark layer: it gets lighter or darker for all of them.
        next = withDim(next, change.dim);
        target = 'highlight';
      }
    }

    if (mode === 'preview') {
      const preview = next === present ? null : next;
      workingRef.current = preview;
      setWorking(preview);
      return;
    }
    if (mode === 'step') {
      runRef.current = null;
      // Also ends a preview; a slider let go where it started leaves no step behind.
      commit(next);
      return;
    }
    if (next === present) return;

    const now = Date.now();
    const run = runRef.current;
    if (
      !run ||
      run.mode !== mode ||
      run.target !== target ||
      run.result !== present ||
      (mode === 'wheel' && now - run.at >= WHEEL_RUN_MS)
    ) {
      commit(next);
      runRef.current = { mode, target, at: now, base: present, result: next };
      return;
    }
    const { base, result } = run;
    if (mode === 'typing' && sameWatermark(base, next)) {
      // Typed back to where the series began: the step it made goes away.
      runRef.current = null;
      setHistory((current) =>
        current.present === result && current.past[current.past.length - 1] === base
          ? { past: current.past.slice(0, -1), present: base, future: current.future }
          : pushHistory(current, next),
      );
      return;
    }
    runRef.current = { ...run, at: now, result: next };
    setHistory((current) =>
      current.present === result ? { ...current, present: next } : pushHistory(current, next),
    );
  };

  /** A change made in the settings bar; `final` is false while a slider is being dragged. */
  const handleSettingsChange = (change: SettingsChange, final: boolean) => {
    // The words of the watermark are one step, however many characters are typed.
    applyChange(change, !final ? 'preview' : change.text !== undefined ? 'typing' : 'step');
  };

  const handleKeyDown = (e: KeyboardEvent): boolean => {
    // While a text is being written the keys belong to it.
    if (textDraft) {
      if (e.isComposing || e.keyCode === 229) return true;
      if (e.key === 'Escape') {
        e.preventDefault();
        setTextDraft(null);
      }
      return true;
    }
    if (e.key === 'Escape') {
      if (!openMenu) return false;
      e.preventDefault();
      setOpenMenu(null);
      return true;
    }

    if ((e.ctrlKey || e.metaKey) && !e.altKey) {
      const key = e.key.toLowerCase();
      const digit = /^(?:Digit|Numpad)([1-8])$/.exec(e.code)?.[1] ?? (/^[1-8]$/.test(key) ? key : null);
      if (key === 'z' && !e.shiftKey) undo();
      else if (key === 'y' || (key === 'z' && e.shiftKey)) redo();
      else if (key === 's') void exportAs('save');
      else if (key === 'c') void exportAs('copy');
      else if (key === 't') void exportAs('pin');
      else if (digit) {
        const picked = toolForDigit(Number(digit));
        if (picked) selectTool(picked);
      } else return false;
      e.preventDefault();
      return true;
    }
    if (e.altKey) return false;

    if (e.key === 'Enter') {
      e.preventDefault();
      void exportAs('copy');
      return true;
    }
    const selected = selectedId ? history.present.find((el) => el.id === selectedId) : undefined;
    if (!selected) return false;
    if (e.key === 'Delete' || e.key === 'Backspace') {
      e.preventDefault();
      setSelectedId(null);
      commit(removeElement(history.present, selected.id));
      return true;
    }
    const dx = e.key === 'ArrowLeft' ? -1 : e.key === 'ArrowRight' ? 1 : 0;
    const dy = e.key === 'ArrowUp' ? -1 : e.key === 'ArrowDown' ? 1 : 0;
    if (dx !== 0 || dy !== 0) {
      e.preventDefault();
      const distance = e.shiftKey ? SELECTION_NUDGE_FAST : 1;
      const moved = keepReachable(
        moveElement(selected, dx * distance, dy * distance),
        selection,
        ELEMENT_HANDLE.grabRadius,
      );
      commit(replaceElement(history.present, moved));
      return true;
    }
    return false;
  };

  // The wheel turns what the tool's slider sets: a line width, a block size, an opacity.
  const handleWheel = (e: WheelEvent): boolean => {
    if (!interactive || textDraft || !tool || e.deltaY === 0) return false;
    const change = wheelChange(tool, barSettings, e.deltaY < 0 ? 1 : -1);
    if (!change) return false;
    applyChange(change, 'wheel');
    return true;
  };

  useImperativeHandle(ref, () => ({
    handleKeyDown,
    handleWheel,
    handleOutsidePress: () => {
      setOpenMenu(null);
      if (textDraft) {
        commitTextDraft();
        return true;
      }
      if (selectedId) setSelectedId(null);
      return false;
    },
  }));

  const handleAction = (action: ToolbarActionId) => {
    if (action === 'undo') undo();
    else if (action === 'save') void exportAs('save');
    else if (action === 'copy') void exportAs('copy');
    else if (action === 'pin') void exportAs('pin');
    else if (action === 'scroll') onScroll();
    else if (action === 'exit') onClose();
  };

  const handleMenuAction = (action: ContextMenuAction) => {
    setMenuAt(null);
    if (action === 'copy') void exportAs('copy');
    else if (action === 'save') void exportAs('save');
    else if (action === 'save_to_dir') void exportAs('save_to_dir');
    else if (action === 'pin') void exportAs('pin');
    else if (action === 'send_to_canvas') void exportAs('send_to_canvas');
    else if (action === 'exit') onClose();
  };

  const toolCursor = !activeTool
    ? 'move'
    : activeTool.cursor === 'aim'
      ? aimCursor
      : activeTool.cursor;
  const listHeight =
    tool === 'text'
      ? TEXT_SIZES_PT.length * SECONDARY_BAR.textItemHeight
      : tool === 'arrow'
        ? ARROW_STYLES.length * SECONDARY_BAR.arrowItemHeight
        : 0;
  const dropUp =
    secondaryBox !== null &&
    secondaryBox.top + (BAR.height + listHeight) * barMonitor.scale > barMonitor.rect.bottom;

  return (
    <>
      <ElementLayer
        width={frame.width}
        height={frame.height}
        clip={selection}
        elements={shown}
        selectedId={selectedId}
        hiddenId={textDraft?.id ?? null}
      />
      <div
        data-testid="snapshot-selection-box"
        data-tool={tool ?? 'none'}
        className="absolute"
        style={{
          left: selection.left,
          top: selection.top,
          width: selection.right - selection.left,
          height: selection.bottom - selection.top,
          cursor: hoverCursor ?? toolCursor,
          pointerEvents: interactive ? 'auto' : 'none',
        }}
        onPointerDown={handleSurfacePointerDown}
        onPointerMove={handleSurfacePointerMove}
        onPointerLeave={() => setHoverCursor(null)}
        onDoubleClick={handleSurfaceDoubleClick}
        onContextMenu={handleSurfaceContextMenu}
      />

      {textDraft && (
        <TextEditor
          draft={textDraft}
          label={t('snapshot.tool_text')}
          onChange={(text) => setTextDraft((writing) => (writing ? { ...writing, text } : writing))}
          onCommit={commitTextDraft}
          onCancel={() => setTextDraft(null)}
          onMovePointerDown={(e) => {
            gestureRef.current = {
              kind: 'move-text',
              start: clientToStage(e.clientX, e.clientY),
              origin: { x: textDraft.x, y: textDraft.y },
            };
          }}
        />
      )}

      {interactive && (
        <Toolbar
          box={toolbarBox}
          scale={barMonitor.scale}
          activeTool={tool}
          canUndo={canUndo(history) || textDraft !== null}
          busy={busy}
          onSelectTool={(next) => selectTool(next === tool ? null : next)}
          onAction={handleAction}
          onGripPointerDown={onToolbarGripPointerDown}
        />
      )}
      {interactive && secondaryBox && secondaryLayout && tool && (
        <SecondaryBar
          tool={tool}
          settings={barSettings}
          layout={secondaryLayout}
          box={secondaryBox}
          scale={barMonitor.scale}
          dropUp={dropUp}
          openMenu={openMenu}
          onOpenMenu={setOpenMenu}
          onChange={handleSettingsChange}
        />
      )}
      {interactive && menuAt && (
        <ContextMenu
          at={menuAt}
          monitor={monitorAt(frame.monitors, menuAt)}
          onAction={handleMenuAction}
          onDismiss={() => setMenuAt(null)}
        />
      )}
    </>
  );
});
