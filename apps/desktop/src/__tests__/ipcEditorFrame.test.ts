import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { mockIPC, clearMocks } from '@tauri-apps/api/mocks';
import { CORE_COMMANDS, EDITOR_FRAME } from '../generated/core';
import { editorClient } from '../services/editorClient';
import { decodeEditorReply } from '../services/editorFrame';
import { startRustContractBridge, type RustContractBridge } from './support/rustContractBridge.mjs';

describe('editor frames through the production Rust codec and sandbox engine', () => {
  let bridge: RustContractBridge;
  let maxHeader: number;
  beforeAll(async () => { bridge = await startRustContractBridge(); }, 180_000);
  afterAll(async () => { await bridge?.close(); });
  beforeEach(() => {
    maxHeader = 0;
    mockIPC(async (command, args) => {
      if (!EDITOR_FRAME.commands.some(name => name === command)) return bridge.request(command, args);
      if (!(args instanceof Uint8Array)) throw Error('expected_raw_editor_request');
      const size = new DataView(args.buffer, args.byteOffset).getUint32(4, true);
      const header = JSON.parse(new TextDecoder().decode(args.subarray(8, 8 + size)));
      expect(header).not.toHaveProperty('content');
      expect(header).not.toHaveProperty('initialText');
      const result = await bridge.editorFrame(command, args);
      maxHeader = Math.max(maxHeader, size, new DataView(result).getUint32(4, true));
      return result;
    });
  });
  afterEach(() => clearMocks());

  it('loads only the selected WAL after restart and retains the pre-crash conflict baseline', async () => {
    const uri = bridge.fixtures.unicode;
    const opened = await editorClient.openFile({ uri });
    expect(opened.content).toBe('alpha\n中文🙂\nend');
    const draftId = opened.draft_id;
    const content = '\uFEFF新稿🙂\t' + 'a'.repeat(1024 * 1024) + '\n末行';
    const format = { encoding: opened.encoding, lineEnding: opened.line_ending };
    await editorClient.writeRecovery({ draftId, content, title: opened.title, uri, ...format });
    expect(await editorClient.listRecoveries()).toEqual([]);
    await bridge.request('contract.restart_engine', {});
    const items = await editorClient.listRecoveries();
    expect(items).toEqual([{
      draft_id: draftId, title: opened.title, updated_at_ms: expect.any(Number),
      preview: '\uFEFF新稿🙂 ' + 'a'.repeat(58) + '…',
    }]);
    const other = await editorClient.openFile({ uri });
    await editorClient.save({ draftId: other.draft_id, content: 'changed outside', ...format });
    await editorClient.closeDraft(other.draft_id);
    const restored = await editorClient.createDraft({ recoveryDraftId: draftId });
    expect(restored.content === content).toBe(true);
    expect(restored.baseline).toEqual(opened.baseline);
    expect(restored.uri).toBe(uri);
    const diff = await editorClient.diffWithDisk({ draftId, content, ...format });
    expect(diff.rows.some(row => row.text === 'changed outside')).toBe(true);
    expect(diff.rows.some(row => row.text === content.split('\n')[0])).toBe(true);
    const conflict = await editorClient.save({ draftId, content, ...format });
    expect(conflict.status).toBe('conflict');
    expect(conflict.conflict_diff).toEqual(diff.rows);
    const targetUri = new URL('recovered.txt', uri).href;
    const save = await editorClient.saveAs({ draftId, targetUri, content, encoding: 'utf8_bom', lineEnding: 'crlf' });
    expect(save.size_bytes).toBe(new TextEncoder().encode(content).length + 4);
    await editorClient.closeDraft(draftId);
    expect(await editorClient.listRecoveries()).toEqual([]);
    const copy = await editorClient.openFile({ uri: targetUri });
    expect(copy.content === content).toBe(true);
    expect(copy.line_ending).toBe('crlf');
    expect(maxHeader).toBeLessThan(2048);
    await editorClient.closeDraft(copy.draft_id);
  }, 30_000);

  it('round trips draft creation, escaped JSON, diagnostic messages and Markdown HTML', async () => {
    const initialText = '中\r\n🙂\r\n';
    const draft = await editorClient.createDraft({ title: 'draft.txt', initialText });
    expect(draft.content).toBe('中\n🙂\n');
    await editorClient.closeDraft(draft.draft_id);
    const source = '{ "a": "中🙂\\n", "a": 1.10 }';
    expect((await editorClient.formatJson({ content: source, minify: true })).formatted)
      .toBe('{"a":"中🙂\\n","a":1.10}');
    const result = await editorClient.validateConfig({ kind: 'json', content: '{' });
    expect(result.valid).toBe(false);
    expect(result.diagnostics[0].message.length).toBeGreaterThan(0);
    expect((await editorClient.renderMarkdownPreview('# 文档')).html).toContain('文档');
    await expect(editorClient.createDraft({ initialText: '\ud800' })).rejects.toThrow('invalid_editor_frame');
    await expect(editorClient.formatJson({ content: ' '.repeat(16 * 1024 * 1024 + 1) }))
      .rejects.toMatchObject({ params: { reason: 'file_too_large' } });
  }, 30_000);

  it('rejects bad request UTF-8, partial replies, wrong versions and extra segments', async () => {
    const raw = new Uint8Array([79, 86, 69, 49, 2, 0, 0, 0, 123, 125, 1, 0, 0, 0, 255]);
    await expect(bridge.editorFrame(CORE_COMMANDS.editorCreateDraft, raw)).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    const frame = new Uint8Array([79, 86, 69, 49, 4, 0, 0, 0, 110, 117, 108, 108]);
    const decode = (bytes: Uint8Array) => decodeEditorReply(CORE_COMMANDS.editorWriteRecovery, bytes.slice().buffer);
    expect(decode(frame)).toBeNull();
    expect(() => decode(frame.subarray(0, 10))).toThrow();
    expect(() => decode(Uint8Array.of(...frame, 0))).toThrow();
    frame[3]++;
    expect(() => decode(frame)).toThrow();
  });
});
