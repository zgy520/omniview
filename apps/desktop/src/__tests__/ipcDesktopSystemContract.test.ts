import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { emit } from '@tauri-apps/api/event';
import { clearMocks, mockIPC } from '@tauri-apps/api/mocks';
import { DESKTOP_EVENTS } from '../generated/desktop/system';
import { systemClient } from '../services/systemClient';
import type { EngineEventPayload, TrayLabels } from '../types/core';
import { startRustContractBridge, type RustContractBridge } from './support/rustContractBridge.mjs';

interface ShellInspection {
  external_urls_opened: string[];
  revealed_targets: Array<{ kind: string; name: string | null }>;
  default_app_opened: string[];
  directory_watches: string[];
  window_minimized: boolean;
  window_maximized: boolean;
  window_always_on_top: boolean;
  window_closed: boolean;
  tray_active: boolean;
  window_hidden: boolean;
  tray_labels: TrayLabels | null;
}

describe('desktop system platform commands & shell events through Rust sandbox bridge', () => {
  let bridge: RustContractBridge;
  const requests: Array<{ command: string; args: unknown }> = [];
  const inspectShell = () => invoke<ShellInspection>('contract.inspect_shell');

  beforeAll(async () => {
    bridge = await startRustContractBridge('desktop');
  }, 180_000);

  beforeEach(() => {
    mockIPC(
      (command, args) => {
        requests.push({ command, args });
        return bridge.request(command, args);
      },
      { shouldMockEvents: true },
    );
    requests.length = 0;
  });

  afterEach(() => {
    clearMocks();
  });

  afterAll(async () => {
    await bridge?.close();
  });

  it('picks single or multiple file URIs, handles cancellation/errors, and consumes launch URI once', async () => {
    await invoke('contract.set_file_picker', { single: 'picked', multi: 'picked' });
    expect(await systemClient.pickFileUri()).toBe(bridge.fixtures.logs);
    expect(requests.at(-1)?.command).toBe('pick_file_uri');

    expect(await systemClient.pickFileUris()).toEqual([
      bridge.fixtures.logs,
      bridge.fixtures.pdfAttachment,
    ]);
    expect(requests.at(-1)?.command).toBe('pick_file_uris');

    await invoke('contract.set_file_picker', { single: 'cancel', multi: 'cancel' });
    expect(await systemClient.pickFileUri()).toBeNull();
    expect(await systemClient.pickFileUris()).toEqual([]);

    await invoke('contract.set_file_picker', { single: 'error' });
    await expect(systemClient.pickFileUri()).rejects.toMatchObject({
      code: 'INTERNAL_ERROR',
    });

    expect(await systemClient.takeLaunchFileUri()).toBeNull();
    await invoke('contract.set_launch_uri', { uri: bridge.fixtures.logs });
    expect(await systemClient.takeLaunchFileUri()).toBe(bridge.fixtures.logs);
    expect(await systemClient.takeLaunchFileUri()).toBeNull();
  });

  it('validates external URL schemes and resolves reveal targets in the OS sandbox', async () => {
    await systemClient.openExternalUrl('  https://omniview.dev/guide?lang=zh  ');
    await systemClient.openExternalUrl('mailto:support@omniview.dev');
    expect(requests.at(-1)).toEqual({
      command: 'open_external_url',
      args: { url: 'mailto:support@omniview.dev' },
    });

    await expect(systemClient.openExternalUrl('javascript:alert(1)')).rejects.toMatchObject({
      code: 'UNSUPPORTED_URI_SCHEME',
    });
    await expect(systemClient.openExternalUrl(bridge.fixtures.logs)).rejects.toMatchObject({
      code: 'UNSUPPORTED_URI_SCHEME',
    });
    await expect(systemClient.openExternalUrl('not a url')).rejects.toMatchObject({
      code: 'INVALID_RESOURCE_URI',
    });

    await systemClient.revealInFileManager(bridge.fixtures.logs);
    await systemClient.revealInFileManager(bridge.fixtures.directory);
    await systemClient.revealInFileManager(bridge.fixtures.missingInsideDirectory);
    await expect(
      systemClient.revealInFileManager(bridge.fixtures.missingRoot),
    ).rejects.toMatchObject({ code: 'FILE_NOT_FOUND' });
    await expect(
      systemClient.revealInFileManager('https://omniview.dev/not-local'),
    ).rejects.toMatchObject({ code: 'UNSUPPORTED_URI_SCHEME' });

    const inspected = await inspectShell();
    expect(inspected.external_urls_opened).toEqual([
      'https://omniview.dev/guide?lang=zh',
      'mailto:support@omniview.dev',
    ]);
    expect(inspected.revealed_targets).toEqual([
      { kind: 'select_file', name: 'source.log' },
      { kind: 'open_directory', name: 'directory' },
      { kind: 'open_directory', name: 'directory' },
    ]);

    await systemClient.openWithDefaultApp(bridge.fixtures.logs);
    expect(requests.at(-1)).toEqual({
      command: 'open_with_default_app',
      args: { uri: bridge.fixtures.logs },
    });
    await expect(
      systemClient.openWithDefaultApp(bridge.fixtures.missingInsideDirectory),
    ).rejects.toMatchObject({ code: 'FILE_NOT_FOUND' });
    await expect(
      systemClient.openWithDefaultApp(bridge.fixtures.directory),
    ).rejects.toMatchObject({ code: 'FILE_NOT_FOUND' });
    await expect(
      systemClient.openWithDefaultApp(bridge.fixtures.blockedExe),
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    await expect(
      systemClient.openWithDefaultApp('https://omniview.dev/not-local.docx'),
    ).rejects.toMatchObject({ code: 'UNSUPPORTED_URI_SCHEME' });

    const afterDefaultOpen = await inspectShell();
    expect(afterDefaultOpen.default_app_opened).toEqual(['source.log']);

    expect(await systemClient.watchDirectory('watch-1', bridge.fixtures.directory)).toBe(true);
    expect((await inspectShell()).directory_watches).toEqual(['watch-1']);
    await systemClient.unwatchDirectory('watch-1');
    expect((await inspectShell()).directory_watches).toEqual([]);
    await expect(
      systemClient.watchDirectory('watch-1', bridge.fixtures.missingRoot),
    ).rejects.toMatchObject({ code: 'FILE_NOT_FOUND' });
    // A quoted system path on the clipboard comes back as a URI only.
    expect(await systemClient.pastedLocation()).toBe(bridge.fixtures.logs);
  });

  it('tracks tray labels, hide-to-tray gating, minimize/maximize toggles, and window close', async () => {
    await invoke('contract.set_shell_state', {
      trayActive: false,
      hasMainWindow: true,
      maximized: false,
    });
    expect(await systemClient.windowSetAlwaysOnTop(true)).toBe(true);
    expect(requests.at(-1)).toEqual({ command: 'window_set_always_on_top', args: { enabled: true } });
    await expect(invoke('window_set_always_on_top', { enabled: 'yes' })).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    expect(await systemClient.windowHideToTray()).toBe(false);
    expect((await inspectShell()).window_always_on_top).toBe(true);
    expect(await systemClient.windowSetAlwaysOnTop(false)).toBe(false);
    expect(await systemClient.windowSetAlwaysOnTop(true)).toBe(true);

    const labels: TrayLabels = {
      tooltip: 'OmniView Reader',
      open: 'Open & Restore',
      snapshot: 'Capture Screenshot',
      quit: 'Quit OmniView',
    };
    await systemClient.traySetLabels(labels);
    expect(requests.at(-1)).toEqual({
      command: 'tray_set_labels',
      args: { labels },
    });
    expect(await systemClient.windowHideToTray()).toBe(true);

    expect(await systemClient.windowToggleMaximize()).toBe(true);
    expect(await systemClient.windowToggleMaximize()).toBe(false);
    await systemClient.windowMinimize();
    await systemClient.windowClose();

    const inspected = await inspectShell();
    expect(inspected).toMatchObject({
      tray_active: true,
      window_hidden: true,
      window_always_on_top: false,
      window_minimized: true,
      window_maximized: false,
      window_closed: true,
      tray_labels: labels,
    });
  });

  it('delivers all Rust-owned shell events with typed payloads and honors unlisten', async () => {
    const engineEvents: EngineEventPayload[] = [];
    const openedUris: string[] = [];
    const dragStates: boolean[] = [];
    let closeCount = 0;
    let quitCount = 0;

    const u1 = await systemClient.onEngineEvent((evt) => engineEvents.push(evt));
    const u2 = await systemClient.onOpenExternalUri((uri) => openedUris.push(uri));
    const u3 = await systemClient.onDragState((dragging) => dragStates.push(dragging));
    const u4 = await systemClient.onCloseRequested(() => {
      closeCount += 1;
    });
    const u5 = await systemClient.onQuitRequested(() => {
      quitCount += 1;
    });
    let cancelCount = 0;
    await systemClient.onQuitCancelled(() => {
      cancelCount += 1;
    });
    const changed: string[] = [];
    const u6 = await systemClient.onDirectoryChanged((id) => changed.push(id));

    const batch = await invoke<{ events: Array<{ channel: string; payload: unknown }> }>(
      'contract.emit_desktop_events',
    );
    for (const item of batch.events) {
      await emit(item.channel, item.payload);
    }

    expect(engineEvents).toEqual([
      {
        event: 'plugin_download_progress',
        plugin_id: 'omniview.viewer.ocr',
        received_bytes: 640,
        total_bytes: 1000,
      },
    ]);
    expect(openedUris).toEqual([bridge.fixtures.logs]);
    expect(dragStates).toEqual([true]);
    expect(closeCount).toBe(1);
    expect(quitCount).toBe(1);
    expect(cancelCount).toBe(1);

    u1();
    u2();
    u3();
    u4();
    u5();
    u6();

    await emit(DESKTOP_EVENTS.directoryChanged, 'watch-2');
    expect(changed).toEqual(['watch-1']);
    await emit(DESKTOP_EVENTS.openExternalUri, 'file:///ignored');
    await emit(DESKTOP_EVENTS.dragState, false);
    await emit(DESKTOP_EVENTS.closeRequested, null);
    await emit(DESKTOP_EVENTS.quitRequested, null);

    expect(openedUris).toEqual([bridge.fixtures.logs]);
    expect(dragStates).toEqual([true]);
    expect(closeCount).toBe(1);
    expect(quitCount).toBe(1);
  });

  it('checks GitHub Releases update status through the desktop IPC contract bridge', async () => {
    await invoke('contract.set_update_check', { mode: 'update_available' });
    const available = await systemClient.appCheckUpdate();
    expect(available.status).toBe('update_available');
    expect(available.latest_version).toBe('9.9.9');
    expect(available.release_url).toBe('https://github.com/zgy520/omniview/releases/tag/v9.9.9');
    expect(requests.at(-1)?.command).toBe('app_check_update');

    await invoke('contract.set_update_check', { mode: 'up_to_date' });
    expect((await systemClient.appCheckUpdate()).status).toBe('up_to_date');

    await invoke('contract.set_update_check', { mode: 'unsupported' });
    expect((await systemClient.appCheckUpdate()).status).toBe('unsupported');

    await invoke('contract.set_update_check', { mode: 'error' });
    await expect(systemClient.appCheckUpdate()).rejects.toMatchObject({
      code: 'INTERNAL_ERROR',
    });
  });

  it('falls back safely outside Tauri runtime', async () => {
    clearMocks();
    const win = window as unknown as { __TAURI_INTERNALS__?: unknown };
    const prevTauri = win.__TAURI_INTERNALS__;
    delete win.__TAURI_INTERNALS__;
    try {
      expect(await systemClient.takeLaunchFileUri()).toBeNull();
      expect(await systemClient.pickFileUri()).toBeNull();
      expect(await systemClient.pickFileUris()).toEqual([]);
      await expect(systemClient.openExternalUrl('https://omniview.dev')).resolves.toBeUndefined();
      await expect(systemClient.revealInFileManager('file:///C:/a.txt')).resolves.toBeUndefined();
      await expect(systemClient.openWithDefaultApp('file:///C:/a.docx')).resolves.toBeUndefined();
      await expect(systemClient.windowMinimize()).resolves.toBeUndefined();
      expect(await systemClient.windowToggleMaximize()).toBe(false);
      await expect(systemClient.windowClose()).resolves.toBeUndefined();
      expect(await systemClient.windowHideToTray()).toBe(false);
      await expect(
        systemClient.traySetLabels({ tooltip: 't', open: 'o', snapshot: 's', quit: 'q' }),
      ).resolves.toBeUndefined();
      expect((await systemClient.appCheckUpdate()).status).toBe('unsupported');

      const listeners = await Promise.all([
        systemClient.onOpenExternalUri(() => {}),
        systemClient.onDragState(() => {}),
        systemClient.onEngineEvent(() => {}),
        systemClient.onCloseRequested(() => {}),
        systemClient.onQuitRequested(() => {}),
      ]);
      for (const unlisten of listeners) {
        expect(() => unlisten()).not.toThrow();
      }
    } finally {
      if (prevTauri !== undefined) {
        win.__TAURI_INTERNALS__ = prevTauri;
      }
    }
  });
});
