/**
 * Zero-dependency, zero-telemetry local performance trace markers for viewer open lifecycles.
 * Records only redacted structural timings (`docId`, `viewerKind`, millisecond durations) —
 * never URIs, filesystem paths, or document content.
 */

export interface ViewerPerfTrace {
  docId: number;
  viewerKind: string;
  /** `performance.now()` timestamp when the open request started. */
  startPerfMs: number;
  /** Wall-clock ms from open start until `doc_open` IPC resolved. */
  docOpenIpcMs: number | null;
  /** Rust engine reported `open_ms` from `DocOpenResponse`. */
  engineOpenMs: number | null;
  /** Wall-clock ms from open start until `ActiveViewerHost` mounted the viewer. */
  mountMs: number | null;
  /** Wall-clock ms from open start until the first `requestAnimationFrame` after mount (may be a skeleton). */
  firstFrameMs: number | null;
  /** Wall-clock ms from open start until the viewer painted real document content. */
  firstContentPaintMs: number | null;
}

const MAX_PERF_TRACES = 50;
const traces: ViewerPerfTrace[] = [];
const byDocId = new Map<number, ViewerPerfTrace>();

function safeMark(name: string): void {
  try {
    if (typeof performance !== 'undefined' && typeof performance.mark === 'function') {
      performance.mark(name);
    }
  } catch {
    // Ignore environments with restricted User Timing APIs.
  }
}

function safeMeasure(name: string, startMark: string, endMark: string): void {
  try {
    if (typeof performance !== 'undefined' && typeof performance.measure === 'function') {
      performance.measure(name, startMark, endMark);
    }
  } catch {
    // Ignore when the start mark was evicted or cleared.
  }
}

function roundMs(delta: number): number {
  return Math.max(0, Math.round(delta * 100) / 100);
}

function upsertTrace(docId: number, viewerKind: string, startPerfMs: number): ViewerPerfTrace {
  const existing = byDocId.get(docId);
  if (existing) {
    existing.viewerKind = viewerKind;
    return existing;
  }
  const entry: ViewerPerfTrace = {
    docId,
    viewerKind,
    startPerfMs,
    docOpenIpcMs: null,
    engineOpenMs: null,
    mountMs: null,
    firstFrameMs: null,
    firstContentPaintMs: null,
  };
  traces.push(entry);
  byDocId.set(docId, entry);
  while (traces.length > MAX_PERF_TRACES) {
    const evicted = traces.shift();
    if (evicted) byDocId.delete(evicted.docId);
  }
  return entry;
}

export function recordDocOpenReady(
  docId: number,
  viewerKind: string,
  startPerfMs: number,
  engineOpenMs?: number | null,
): void {
  const now = typeof performance !== 'undefined' ? performance.now() : startPerfMs;
  const entry = upsertTrace(docId, viewerKind, startPerfMs);
  entry.docOpenIpcMs = roundMs(now - startPerfMs);
  entry.engineOpenMs = typeof engineOpenMs === 'number' ? roundMs(engineOpenMs) : null;
  safeMark(`ov:open_ready:${docId}`);
}

export function recordViewerMount(docId: number, viewerKind: string): void {
  const now = typeof performance !== 'undefined' ? performance.now() : 0;
  const entry = byDocId.get(docId) ?? upsertTrace(docId, viewerKind, now);
  if (entry.mountMs === null) {
    entry.mountMs = roundMs(now - entry.startPerfMs);
    safeMark(`ov:viewer_mount:${docId}`);
    safeMeasure(`ov:open_to_mount:${docId}`, `ov:open_ready:${docId}`, `ov:viewer_mount:${docId}`);
  }
}

export function recordViewerFirstFrame(docId: number): void {
  const entry = byDocId.get(docId);
  if (!entry || entry.firstFrameMs !== null) return;
  const now = typeof performance !== 'undefined' ? performance.now() : entry.startPerfMs;
  entry.firstFrameMs = roundMs(now - entry.startPerfMs);
  safeMark(`ov:first_frame:${docId}`);
  safeMeasure(
    `ov:mount_to_first_frame:${docId}`,
    `ov:viewer_mount:${docId}`,
    `ov:first_frame:${docId}`,
  );
}

/**
 * Records when the viewer has painted real document content (text lines, decoded image,
 * PDF page bitmap, EPUB chapter HTML, or Office document/sheet/slide), distinguishing real
 * content readiness from the initial skeleton rAF captured by `recordViewerFirstFrame`.
 */
export function recordViewerFirstContentPaint(docId: number): void {
  const entry = byDocId.get(docId);
  if (!entry || entry.firstContentPaintMs !== null) return;
  const now = typeof performance !== 'undefined' ? performance.now() : entry.startPerfMs;
  entry.firstContentPaintMs = roundMs(now - entry.startPerfMs);
  safeMark(`ov:first_content_paint:${docId}`);
  safeMeasure(
    `ov:open_to_content:${docId}`,
    `ov:open_ready:${docId}`,
    `ov:first_content_paint:${docId}`,
  );
}

export function getPerfTraces(): ViewerPerfTrace[] {
  return traces.map((t) => ({ ...t }));
}

export function clearPerfTraces(): void {
  traces.length = 0;
  byDocId.clear();
}

/**
 * Startup stages of the shell, recorded once each as User Timing marks named `ov:boot:<stage>`:
 *
 * - `script_start`: the entry module began to run;
 * - `i18n_ready`: the dictionary of the start language is loaded;
 * - `app_module_ready`: the shell module is loaded;
 * - `first_render`: the first React render was requested;
 * - `keys_ready`: the shell keyboard handlers are registered;
 * - `interactive`: a frame has been presented with those handlers in place;
 * - `listeners_ready`: startup event subscriptions have settled;
 * - `launch_uris_known`: the shell knows which files it was started with;
 * - `session_ready`: launch and bounded session restoration have settled.
 *
 * A mark's wall-clock time is `performance.timeOrigin + startTime`, which a benchmark can compare
 * with the creation time of the process.
 */
export type BootStage =
  | 'script_start'
  | 'i18n_ready'
  | 'app_module_ready'
  | 'first_render'
  | 'keys_ready'
  | 'interactive'
  | 'listeners_ready'
  | 'launch_uris_known'
  | 'session_ready';

const markedBootStages = new Set<BootStage>();

export function markBootStage(stage: BootStage): void {
  if (markedBootStages.has(stage)) return;
  markedBootStages.add(stage);
  safeMark(`ov:boot:${stage}`);
}

/** Marks `interactive` once the frame that follows the current work has been presented. */
export function markInteractiveAfterNextFrame(): void {
  if (markedBootStages.has('interactive')) return;
  if (typeof window === 'undefined' || typeof window.requestAnimationFrame !== 'function') {
    markBootStage('interactive');
    return;
  }
  // The frame callback runs before that frame is painted; the task queued from it runs after.
  window.requestAnimationFrame(() => {
    window.setTimeout(() => markBootStage('interactive'), 0);
  });
}

declare global {
  interface Window {
    __OV_PERF__?: {
      snapshot: () => ViewerPerfTrace[];
      clear: () => void;
    };
  }
}

if (typeof window !== 'undefined' && !window.__OV_PERF__) {
  window.__OV_PERF__ = {
    snapshot: getPerfTraces,
    clear: clearPerfTraces,
  };
}
