import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  clearPerfTraces,
  getPerfTraces,
  recordDocOpenReady,
  recordViewerFirstContentPaint,
  recordViewerFirstFrame,
  recordViewerMount,
} from '../utils/perfTrace';

describe('perfTrace local lifecycle markers', () => {
  afterEach(() => {
    clearPerfTraces();
    vi.restoreAllMocks();
  });

  it('records open -> mount -> first_frame durations without storing paths or URIs', () => {
    let now = 100;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const markSpy = vi.spyOn(performance, 'mark');
    const measureSpy = vi.spyOn(performance, 'measure');

    now = 118.5;
    recordDocOpenReady(42, 'pdf', 100, 12.25);

    now = 125;
    recordViewerMount(42, 'pdf');

    now = 141.2;
    recordViewerFirstFrame(42);
    // Repeated first-frame calls for the same doc are ignored
    now = 250;
    recordViewerFirstFrame(42);

    now = 188.75;
    recordViewerFirstContentPaint(42);
    // Repeated content-paint calls for the same doc are ignored
    now = 320;
    recordViewerFirstContentPaint(42);

    const snap = getPerfTraces();
    expect(snap).toHaveLength(1);
    expect(snap[0]).toEqual({
      docId: 42,
      viewerKind: 'pdf',
      startPerfMs: 100,
      docOpenIpcMs: 18.5,
      engineOpenMs: 12.25,
      mountMs: 25,
      firstFrameMs: 41.2,
      firstContentPaintMs: 88.75,
    });
    expect(Object.keys(snap[0])).not.toContain('uri');
    expect(Object.keys(snap[0])).not.toContain('path');
    expect(markSpy).toHaveBeenCalledWith('ov:open_ready:42');
    expect(markSpy).toHaveBeenCalledWith('ov:viewer_mount:42');
    expect(markSpy).toHaveBeenCalledWith('ov:first_frame:42');
    expect(markSpy).toHaveBeenCalledWith('ov:first_content_paint:42');
    expect(measureSpy).toHaveBeenCalledWith(
      'ov:mount_to_first_frame:42',
      'ov:viewer_mount:42',
      'ov:first_frame:42',
    );
    expect(measureSpy).toHaveBeenCalledWith(
      'ov:open_to_content:42',
      'ov:open_ready:42',
      'ov:first_content_paint:42',
    );
  });

  it('caps the trace ring buffer at 50 entries and exposes read-only DevTools helper', () => {
    for (let i = 1; i <= 65; i += 1) {
      recordDocOpenReady(i, 'text', i * 10, 2);
    }
    const snap = window.__OV_PERF__?.snapshot() ?? [];
    expect(snap).toHaveLength(50);
    expect(snap[0].docId).toBe(16);
    expect(snap[49].docId).toBe(65);
  });
});
