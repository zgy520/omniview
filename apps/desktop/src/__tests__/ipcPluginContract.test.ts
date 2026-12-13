import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { waitFor } from '@testing-library/react';
import { invoke } from '@tauri-apps/api/core';
import { emit } from '@tauri-apps/api/event';
import { clearMocks, mockIPC } from '@tauri-apps/api/mocks';
import { PDFIUM_PLUGIN_ID } from '../components/pdf/usePdfDocumentActions';
import type { EngineEvent } from '../generated/core';
import { samples } from '../generated/fixtures';
import { systemClient } from '../services/systemClient';
import { startRustContractBridge, type RustContractBridge } from './support/rustContractBridge.mjs';

const EXPECTED_PDFIUM_SHA256 =
  'c77f05e64e9f096bf2f1259cb0223510463c895232e4aa4eca210a4f5c972341';

describe('Rust-owned Plugin Status & Install IPC contracts (M8)', () => {
  let bridge: RustContractBridge;
  let fixtures: Record<string, string>;
  const requests: Array<{ command: string; args: unknown }> = [];

  beforeAll(async () => {
    bridge = await startRustContractBridge();
    fixtures = bridge.fixtures;
  }, 180_000);

  beforeEach(() => {
    requests.length = 0;
    mockIPC(
      (command, args) => {
        requests.push({ command, args });
        return bridge.request(command, args);
      },
      { shouldMockEvents: true },
    );
  });

  afterEach(() => clearMocks());
  afterAll(async () => {
    await bridge?.close();
  });

  it('reports installed and uninstalled plugin statuses with nullable metadata', async () => {
    const pdfium = await systemClient.pluginStatus(PDFIUM_PLUGIN_ID);
    expect(requests.at(-1)).toEqual({
      command: 'plugin_status',
      args: { pluginId: PDFIUM_PLUGIN_ID },
    });
    expect(pdfium).toEqual({
      plugin_id: PDFIUM_PLUGIN_ID,
      installed: true,
      version: 'bundled',
      abi_version: 1,
      policy: 'dynamic_download',
      entry_ready: true,
      sha256: EXPECTED_PDFIUM_SHA256,
    });

    const missing = await systemClient.pluginStatus('omniview.viewer.uninstalled');
    expect(missing).toEqual({
      plugin_id: 'omniview.viewer.uninstalled',
      installed: false,
      version: null,
      abi_version: null,
      policy: 'dynamic_download',
      entry_ready: false,
      sha256: null,
    });
  });

  it('installs verified local packages, enforces SHA pins, and preserves valid installs on failure', async () => {
    // Omitted vs explicit null localSourceUri under DynamicDownload without a host
    // network downloader cleanly rejects offline (UNSUPPORTED_URI_SCHEME on Win64
    // where download_url is configured, or PLUGIN_NOT_INSTALLED elsewhere).
    const offlineReject = {
      code: expect.stringMatching(/^(UNSUPPORTED_URI_SCHEME|PLUGIN_NOT_INSTALLED)$/),
    };
    await expect(
      invoke('plugin_install', { pluginId: PDFIUM_PLUGIN_ID }),
    ).rejects.toMatchObject(offlineReject);
    await expect(systemClient.pluginInstall(PDFIUM_PLUGIN_ID, null)).rejects.toMatchObject(
      offlineReject,
    );

    // Install verified local pdfium.dll fixture
    expect(fixtures.pdfiumDllUri).toBeTruthy();
    const installed = await systemClient.pluginInstall(PDFIUM_PLUGIN_ID, fixtures.pdfiumDllUri);
    expect(requests.at(-1)).toEqual({
      command: 'plugin_install',
      args: { pluginId: PDFIUM_PLUGIN_ID, localSourceUri: fixtures.pdfiumDllUri },
    });
    expect(installed).toEqual({
      plugin_id: PDFIUM_PLUGIN_ID,
      installed: true,
      version: 'chromium-8193',
      abi_version: 1,
      policy: 'dynamic_download',
      entry_ready: true,
      sha256: EXPECTED_PDFIUM_SHA256,
    });

    // Corrupted binary fails SHA verification and preserves prior valid installation
    await expect(
      systemClient.pluginInstall(PDFIUM_PLUGIN_ID, fixtures.pluginBadSourceUri),
    ).rejects.toMatchObject({ code: 'PLUGIN_VERIFICATION_FAILED' });
    const afterFailure = await systemClient.pluginStatus(PDFIUM_PLUGIN_ID);
    expect(afterFailure.installed).toBe(true);
    expect(afterFailure.sha256).toBe(EXPECTED_PDFIUM_SHA256);

    // Unknown plugin rejects cleanly
    await expect(
      systemClient.pluginInstall('omniview.viewer.unknown', fixtures.pluginBadSourceUri),
    ).rejects.toMatchObject({ code: 'PLUGIN_NOT_INSTALLED' });
  });

  it('delivers plugin_download_progress and plugin_crashed engine events and validates fixture samples', async () => {
    const received: EngineEvent[] = [];
    const unlisten = await systemClient.onEngineEvent((evt) => {
      received.push(evt);
    });

    try {
      await invoke('contract.emit_plugin_events');
      const batch = await invoke<{ events: EngineEvent[] }>('contract.take_events');
      for (const evt of batch.events) {
        await emit('omniview://engine-event', evt);
      }

      await waitFor(() => {
        expect(received).toHaveLength(2);
      });
      expect(received).toEqual([
        {
          event: 'plugin_download_progress',
          plugin_id: PDFIUM_PLUGIN_ID,
          received_bytes: 512,
          total_bytes: 1024,
        },
        {
          event: 'plugin_crashed',
          plugin_id: PDFIUM_PLUGIN_ID,
          doc_id: 9,
        },
      ]);
    } finally {
      unlisten();
    }

    expect(samples.pluginStatuses).toHaveLength(2);
    expect(samples.pluginStatuses[0].policy).toBe('dynamic_download');
    expect(samples.pluginStatuses[1].sha256).toBeNull();
  });
});
