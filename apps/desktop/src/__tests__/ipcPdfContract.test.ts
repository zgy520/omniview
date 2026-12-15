import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { waitFor } from '@testing-library/react';
import { invoke } from '@tauri-apps/api/core';
import { emit } from '@tauri-apps/api/event';
import { clearMocks, mockIPC } from '@tauri-apps/api/mocks';
import { docClient } from '../services/docClient';
import { decodePdfSearchProgress, pdfClient } from '../services/pdfClient';
import { systemClient } from '../services/systemClient';
import { invokeDocumentAction } from '../services/contractClient';
import type { EngineEvent, JsonValue } from '../generated/core';
import { samples } from '../generated/fixtures';
import { startRustContractBridge, type RustContractBridge } from './support/rustContractBridge.mjs';

describe('Rust-owned PDF IPC contracts (M1 + M2) through pdfClient and real PDFium', () => {
  let bridge: RustContractBridge;
  let fixtures: Record<string, string>;
  const requests: Array<{ command: string; args: unknown }> = [];

  beforeAll(async () => {
    bridge = await startRustContractBridge();
    fixtures = bridge.fixtures;
  }, 180_000);

  beforeEach(() => {
    requests.length = 0;
    mockIPC((command, args) => {
      requests.push({ command, args });
      return bridge.request(command, args);
    }, { shouldMockEvents: true });
  });
  afterEach(() => clearMocks());
  afterAll(async () => {
    await bridge?.close();
  });

  async function drainEvents(): Promise<number> {
    const batch = await invoke<{ active_requests: number; events: EngineEvent[] }>('contract.take_events');
    for (const event of batch.events) await emit('omniview://engine-event', event);
    return batch.active_requests;
  }

  it('opens a rich PDF with real PDFium and returns normalized metadata, labels, outlines and attachments', async () => {
    const doc = await docClient.docOpen(fixtures.pdfRich);
    expect(doc.viewer_kind).toBe('pdf');
    const info = await pdfClient.pdfGetInfo(doc.doc_id);
    expect(requests.at(-1)).toEqual({
      command: 'doc_invoke',
      args: { docId: doc.doc_id, action: 'pdf.get_info', payload: null, requestId: 0 },
    });
    expect(info.plugin_installed).toBe(true);
    expect(info.password_required).toBe(false);
    expect(info.page_count).toBe(3);
    expect(info.pages.map((p) => p.label)).toEqual(['i', 'ii', '1']);
    expect(info.outline).toHaveLength(2);
    expect(info.outline[0]).toEqual({
      title: 'No Destination',
      level: 1,
      page_index: null,
      target_y: null,
    });
    expect(info.outline[1]).toMatchObject({
      title: 'Page 2 Target',
      level: 1,
      page_index: 1,
    });
    expect(info.outline[1].target_y).not.toBeNull();
    expect(info.metadata).toMatchObject({
      title: 'Contract Rich PDF',
      author: 'OmniView QA',
      subject: 'M1 Contract',
      creator: 'OmniView',
      encrypted: false,
    });
    expect(info.attachments).toEqual([
      { index: 0, name: 'note.txt', size_bytes: 5, modified_date: null },
    ]);
    await docClient.docClose(doc.doc_id);
  });

  it('enforces password gate and unlocks encrypted PDFs cleanly', async () => {
    const doc = await docClient.docOpen(fixtures.pdfEncrypted);
    const locked = await pdfClient.pdfGetInfo(doc.doc_id);
    expect(locked.plugin_installed).toBe(true);
    expect(locked.password_required).toBe(true);
    expect(locked.page_count).toBe(0);
    expect(locked.pages).toEqual([]);
    expect(locked.outline).toEqual([]);

    await expect(pdfClient.pdfUnlock(doc.doc_id, 'wrong-password')).rejects.toMatchObject({
      code: 'PERMISSION_DENIED',
      params: { uri: 'pdf_password_incorrect' },
    });
    expect(requests.at(-1)).toEqual({
      command: 'doc_invoke',
      args: { docId: doc.doc_id, action: 'pdf.unlock', payload: { password: 'wrong-password' }, requestId: 0 },
    });

    const unlocked = await pdfClient.pdfUnlock(doc.doc_id, 'omniview');
    expect(unlocked.password_required).toBe(false);
    expect(unlocked.page_count).toBe(1);
    const spans = await pdfClient.pdfGetPageText(doc.doc_id, 0);
    expect(spans.map((s) => s.text).join(' ')).toContain('Unlocked OmniView Encrypted PDF Page 1');
    await docClient.docClose(doc.doc_id);
  });

  it('reads page text (rotated and blank), content box, links and annotations accurately', async () => {
    const doc = await docClient.docOpen(fixtures.pdfRich);

    const p0Spans = await pdfClient.pdfGetPageText(doc.doc_id, 0);
    expect(requests.at(-1)).toEqual({
      command: 'doc_invoke',
      args: { docId: doc.doc_id, action: 'pdf.get_page_text', payload: { page_index: 0 }, requestId: 0 },
    });
    expect(p0Spans.map((s) => s.text).join(' ')).toContain('Page One Link');
    expect(p0Spans.every((s) => s.angle_deg === 0)).toBe(true);

    const p1Spans = await pdfClient.pdfGetPageText(doc.doc_id, 1);
    expect(p1Spans.map((s) => s.text).join(' ')).toContain('Rotated Page Two');
    expect(p1Spans.some((s) => s.angle_deg === 90)).toBe(true);

    expect(await pdfClient.pdfGetPageText(doc.doc_id, 2)).toEqual([]);
    await expect(pdfClient.pdfGetPageText(doc.doc_id, 99)).rejects.toMatchObject({
      code: 'INVALID_RESOURCE_URI',
    });

    const box1 = await pdfClient.pdfGetPageContentBox(doc.doc_id, 1);
    expect(requests.at(-1)).toEqual({
      command: 'doc_invoke',
      args: { docId: doc.doc_id, action: 'pdf.get_page_content_box', payload: { page_index: 1 }, requestId: 0 },
    });
    expect(box1.w).toBeLessThan(0.95);
    expect(box1.h).toBeLessThan(0.95);
    expect(await pdfClient.pdfGetPageContentBox(doc.doc_id, 2)).toEqual({ x: 0, y: 0, w: 1, h: 1 });
    await expect(pdfClient.pdfGetPageContentBox(doc.doc_id, 99)).rejects.toMatchObject({
      code: 'INVALID_RESOURCE_URI',
    });

    const links0 = await pdfClient.pdfGetPageLinks(doc.doc_id, 0);
    expect(requests.at(-1)).toEqual({
      command: 'doc_invoke',
      args: { docId: doc.doc_id, action: 'pdf.get_page_links', payload: { page_index: 0 }, requestId: 0 },
    });
    expect(links0).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          target: expect.objectContaining({ target_kind: 'internal_page', page_index: 1 }),
        }),
        expect.objectContaining({
          target: { target_kind: 'external_uri', uri: 'https://example.com/omniview' },
        }),
      ]),
    );
    expect(await pdfClient.pdfGetPageLinks(doc.doc_id, 2)).toEqual([]);

    const annots0 = await pdfClient.pdfGetPageAnnotations(doc.doc_id, 0);
    expect(requests.at(-1)).toEqual({
      command: 'doc_invoke',
      args: { docId: doc.doc_id, action: 'pdf.get_page_annotations', payload: { page_index: 0 }, requestId: 0 },
    });
    expect(annots0).toEqual([
      expect.objectContaining({
        kind: 'note',
        contents: 'Check proof',
        author: 'Alice',
        modified_date: 'D:20260501120000Z',
      }),
    ]);
    expect(await pdfClient.pdfGetPageAnnotations(doc.doc_id, 2)).toEqual([]);

    const allAnnots = await pdfClient.pdfListAllAnnotations(doc.doc_id, 4201);
    expect(requests.at(-1)).toEqual({
      command: 'doc_invoke',
      args: { docId: doc.doc_id, action: 'pdf.list_all_annotations', payload: null, requestId: 4201 },
    });
    expect(allAnnots).toEqual([
      expect.objectContaining({
        page_index: 0,
        annot_index: 0,
        kind: 'note',
        contents: 'Check proof',
        author: 'Alice',
        modified_date: 'D:20260501120000Z',
      }),
    ]);

    // Pre-cancelled request ID short-circuits list_all_annotations without scanning pages.
    await docClient.requestCancel(4202);
    expect(await pdfClient.pdfListAllAnnotations(doc.doc_id, 4202)).toEqual([]);
    await docClient.docClose(doc.doc_id);
  });

  it('handles prefetch short-circuit, serde defaults, malformed requests and Rust fixtures', async () => {
    const doc = await docClient.docOpen(fixtures.pdfRich);

    const beforeCount = requests.length;
    await pdfClient.pdfPrefetchPages(doc.doc_id, [], 1.5);
    expect(requests.length).toBe(beforeCount);

    await pdfClient.pdfPrefetchPages(doc.doc_id, [0, 1], 1.5, 90);
    expect(requests.at(-1)).toEqual({
      command: 'doc_invoke',
      args: {
        docId: doc.doc_id,
        action: 'pdf.prefetch_pages',
        payload: { page_indices: [0, 1], scale: 1.5, rotation_deg: 90 },
        requestId: 0,
      },
    });

    await pdfClient.pdfPrefetchPages(doc.doc_id, [1], 2.0, 0, true);
    expect(requests.at(-1)).toEqual({
      command: 'doc_invoke',
      args: {
        docId: doc.doc_id,
        action: 'pdf.prefetch_pages',
        payload: { page_indices: [1], scale: 2.0, rotation_deg: 0, lossless: true },
        requestId: 0,
      },
    });

    // Omitted rotation_deg defaults to 0 on the Rust side.
    expect(
      await invokeDocumentAction(doc.doc_id, 'pdf.prefetch_pages', {
        page_indices: [0],
        scale: 1.0,
      }),
    ).toBeNull();

    for (const [action, payload] of [
      ['pdf.unlock', {}],
      ['pdf.unlock', { password: null }],
      ['pdf.prefetch_pages', { page_indices: [0], scale: 1.0, rotation_deg: null }],
      ['pdf.get_page_text', { pageIndex: 0 }],
      ['pdf.get_page_content_box', { page_index: -1 }],
      ['pdf.get_page_links', { page_index: '0' }],
      ['pdf.get_page_annotations', {}],
    ] as const) {
      await expect(
        invoke('doc_invoke', { docId: doc.doc_id, action, payload }),
      ).rejects.toMatchObject({ code: 'INTERNAL_ERROR', recoverable: false });
    }

    expect(samples.pdfInfo.outline[0]).toEqual({
      title: '封面',
      level: 0,
      page_index: null,
      target_y: null,
    });
    expect(samples.pdfLinks[0]).not.toHaveProperty('label');
    expect(samples.pdfLinks[1].label).toBe('外链');
    expect(samples.pdfAnnotations[0].modified_date).toBeNull();
    expect(samples.pdfTextSpans[0].angle_deg).toBe(0);

    await docClient.docClose(doc.doc_id);
  });

  it('retains browser-only fallbacks without invoking Tauri commands', async () => {
    clearMocks();
    const marker = Object.getOwnPropertyDescriptor(window, '__TAURI_INTERNALS__');
    Reflect.deleteProperty(window, '__TAURI_INTERNALS__');
    try {
      expect(await pdfClient.pdfPrefetchPages(1, [0, 1], 1.5)).toBeUndefined();
      expect(await pdfClient.pdfGetPageContentBox(1, 0)).toEqual({ x: 0, y: 0, w: 1, h: 1 });
      expect(await pdfClient.pdfGetPageLinks(1, 0)).toEqual([]);
      expect(await pdfClient.pdfGetPageAnnotations(1, 0)).toEqual([]);
      expect(await pdfClient.pdfListAllAnnotations(1, 10)).toEqual([]);
      expect(await pdfClient.pdfSearchDetailed(1, 'needle', false, false, 10)).toEqual({
        total_matches: 0,
        truncated: false,
        matches: [],
        scanned_no_text: false,
      });
      expect(requests).toEqual([]);
    } finally {
      if (marker) Object.defineProperty(window, '__TAURI_INTERNALS__', marker);
    }
  });

  it('streams PDF search_progress batches, preserves case/whole-word/scanned semantics, and isolates cancellation (M2)', async () => {
    const events: EngineEvent[] = [];
    const unlisten = await systemClient.onEngineEvent((event) => events.push(event));
    const streamDoc = await docClient.docOpen(fixtures.pdfSearchStream);
    const scannedDoc = await docClient.docOpen(fixtures.pdfScanned);

    // 1) Streaming detailed search across 18 pages emits intermediate done=false + final done=true batches.
    const streamRes = await pdfClient.pdfSearchDetailed(
      streamDoc.doc_id,
      'StreamNeedle',
      false,
      false,
      5101,
    );
    expect(requests.at(-1)).toEqual({
      command: 'doc_invoke',
      args: {
        docId: streamDoc.doc_id,
        action: 'pdf.search_detailed',
        payload: { query: 'StreamNeedle', case_sensitive: false, whole_word: false },
        requestId: 5101,
      },
    });
    expect(streamRes.total_matches).toBe(2);
    expect(streamRes.truncated).toBe(false);
    expect(streamRes.scanned_no_text).toBe(false);
    expect(streamRes.matches.map((m) => m.page_index)).toEqual([2, 17]);
    expect(streamRes.matches[0].rects.length).toBeGreaterThan(0);
    expect(streamRes.matches[0].snippet_match).toBe('StreamNeedle');

    await drainEvents();
    const progressEvents = events
      .map(decodePdfSearchProgress)
      .filter((p): p is NonNullable<ReturnType<typeof decodePdfSearchProgress>> => p !== null)
      .filter((p) => p.doc_id === streamDoc.doc_id && p.request_id === 5101);
    expect(progressEvents.length).toBeGreaterThanOrEqual(2);
    expect(progressEvents.some((e) => !e.progress.done && e.progress.scanned_pages === 16)).toBe(true);
    expect(progressEvents.at(-1)?.progress).toMatchObject({
      scanned_pages: 18,
      total_pages: 18,
      truncated: false,
      done: true,
    });
    expect(progressEvents.flatMap((e) => e.progress.matches)).toHaveLength(2);

    // 2) Case-sensitive & whole-word flags filter hits accurately.
    const ciAll = await pdfClient.pdfSearchDetailed(streamDoc.doc_id, 'AlphaNeedle', false, false, 5102);
    expect(ciAll.total_matches).toBe(3);
    const csOnly = await pdfClient.pdfSearchDetailed(streamDoc.doc_id, 'AlphaNeedle', true, false, 5103);
    expect(csOnly.total_matches).toBe(2);
    const csWhole = await pdfClient.pdfSearchDetailed(streamDoc.doc_id, 'AlphaNeedle', true, true, 5104);
    expect(csWhole.total_matches).toBe(1);
    expect(csWhole.matches[0].snippet_match).toBe('AlphaNeedle');

    // 3) Scanned 0-character PDF sets scanned_no_text=true.
    const scannedRes = await pdfClient.pdfSearchDetailed(scannedDoc.doc_id, 'anything', false, false, 5105);
    expect(scannedRes).toEqual({
      total_matches: 0,
      truncated: false,
      matches: [],
      scanned_no_text: true,
    });

    // 4) Pre-cancelled search rejects with cancelled error and emits zero search_progress events.
    await drainEvents();
    events.length = 0;
    await docClient.requestCancel(5106);
    await expect(
      pdfClient.pdfSearchDetailed(streamDoc.doc_id, 'StreamNeedle', false, false, 5106),
    ).rejects.toMatchObject({
      code: 'INTERNAL_ERROR',
      params: { detail: 'cancelled' },
    });
    await drainEvents();
    expect(
      events
        .map(decodePdfSearchProgress)
        .filter((p): p is NonNullable<ReturnType<typeof decodePdfSearchProgress>> => p !== null)
        .filter((p) => p.request_id === 5106),
    ).toEqual([]);

    // 5) Legacy pdf.search acknowledges null and emits SearchHitBatch anchors correlated by doc_id/request_id.
    events.length = 0;
    await pdfClient.pdfSearch(streamDoc.doc_id, 'StreamNeedle', true, 5107);
    expect(requests.at(-1)).toEqual({
      command: 'doc_invoke',
      args: {
        docId: streamDoc.doc_id,
        action: 'pdf.search',
        payload: { query: 'StreamNeedle', case_sensitive: true },
        requestId: 5107,
      },
    });
    await waitFor(async () => {
      await drainEvents();
      expect(
        events.some(
          (e) => e.event === 'search_hit_batch' && e.doc_id === streamDoc.doc_id && e.request_id === 5107,
        ),
      ).toBe(true);
    });
    const legacyHits = events
      .filter((e) => e.event === 'search_hit_batch' && e.doc_id === streamDoc.doc_id && e.request_id === 5107)
      .flatMap((e) => (e.event === 'search_hit_batch' ? e.anchors : []));
    expect(legacyHits).toHaveLength(2);
    expect(legacyHits.every((a) => a.kind === 'pdf_page_rect')).toBe(true);

    // 6) Serde defaults & malformed request/event payload rejection.
    expect(
      await invokeDocumentAction(scannedDoc.doc_id, 'pdf.search_detailed', { query: 'x' }, 5108),
    ).toMatchObject({ total_matches: 0, scanned_no_text: true });
    for (const [action, payload] of [
      ['pdf.search', {}],
      ['pdf.search', { query: 'x', case_sensitive: null }],
      ['pdf.search_detailed', {}],
      ['pdf.search_detailed', { query: 'x', whole_word: null }],
    ] as const) {
      await expect(
        invoke('doc_invoke', { docId: streamDoc.doc_id, action, payload }),
      ).rejects.toMatchObject({ code: 'INTERNAL_ERROR', recoverable: false });
    }

    const decodedSample = decodePdfSearchProgress(samples.pdfSearchProgressEvent);
    expect(decodedSample).toEqual({
      doc_id: 4,
      request_id: 8,
      progress: samples.pdfSearchProgress,
    });
    const badPayloads: JsonValue[] = [
      null,
      [],
      {},
      { scanned_pages: -1, total_pages: 1, matches: [], truncated: false, done: false },
      { scanned_pages: 1, total_pages: 1, matches: [{ page_index: '0' }], truncated: false, done: false },
    ];
    for (const payload of badPayloads) {
      expect(
        decodePdfSearchProgress({
          event: 'viewer_event',
          viewer_kind: 'pdf',
          topic: 'search_progress',
          doc_id: 4,
          request_id: 8,
          payload,
        }),
      ).toBeNull();
    }

    unlisten();
    await docClient.docClose(streamDoc.doc_id);
    await docClient.docClose(scannedDoc.doc_id);
  });
});
