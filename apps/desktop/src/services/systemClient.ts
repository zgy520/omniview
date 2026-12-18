import { type UnlistenFn } from '@tauri-apps/api/event';
import { CORE_COMMANDS, type JsonValue } from '../generated/core';
import { DESKTOP_EVENTS, DESKTOP_SYSTEM_COMMANDS } from '../generated/desktop/system';
import type {
  AdSlotConfig,
  EngineEventPayload,
  EntitlementStatus,
  PluginStatus,
  TrayLabels,
} from '../types/core';
import { invokeDesktopCommand, listenDesktopEvent } from './contractClient';
import { invokeCoreCommand } from './coreContractClient';
import { isTauriRuntime } from './transport';
import type { PickerListArgs, PickerListing } from '../generated/desktop/system';

export const systemClient = {
  async pickerList(args: PickerListArgs): Promise<PickerListing> {
    if (!isTauriRuntime()) return { entries: [], truncated: false };
    return invokeDesktopCommand(DESKTOP_SYSTEM_COMMANDS.pickerList, args);
  },

  async takeLaunchFileUri(): Promise<string | null> {
    if (!isTauriRuntime()) return null;
    return invokeDesktopCommand(DESKTOP_SYSTEM_COMMANDS.takeLaunchFileUri);
  },

  async takeLaunchFileUris(): Promise<string[]> {
    if (!isTauriRuntime()) return [];
    return invokeDesktopCommand(DESKTOP_SYSTEM_COMMANDS.takeLaunchFileUris);
  },

  async pickFileUri(): Promise<string | null> {
    if (!isTauriRuntime()) return null;
    return invokeDesktopCommand(DESKTOP_SYSTEM_COMMANDS.pickFileUri);
  },

  async pickFileUris(): Promise<string[]> {
    if (!isTauriRuntime()) return [];
    return invokeDesktopCommand(DESKTOP_SYSTEM_COMMANDS.pickFileUris);
  },

  async openExternalUrl(url: string): Promise<void> {
    if (!isTauriRuntime()) return;
    await invokeDesktopCommand(DESKTOP_SYSTEM_COMMANDS.openExternalUrl, { url });
  },

  async revealInFileManager(uri: string): Promise<void> {
    if (!isTauriRuntime()) return;
    await invokeDesktopCommand(DESKTOP_SYSTEM_COMMANDS.revealInFileManager, { uri });
  },

  async openWithDefaultApp(uri: string): Promise<void> {
    if (!isTauriRuntime()) return;
    await invokeDesktopCommand(DESKTOP_SYSTEM_COMMANDS.openWithDefaultApp, { uri });
  },

  async windowMinimize(): Promise<void> {
    if (!isTauriRuntime()) return;
    await invokeDesktopCommand(DESKTOP_SYSTEM_COMMANDS.windowMinimize);
  },

  async windowToggleMaximize(): Promise<boolean> {
    if (!isTauriRuntime()) return false;
    return invokeDesktopCommand(DESKTOP_SYSTEM_COMMANDS.windowToggleMaximize);
  },

  async windowSetAlwaysOnTop(enabled: boolean): Promise<boolean> {
    if (!isTauriRuntime()) return false;
    return invokeDesktopCommand(DESKTOP_SYSTEM_COMMANDS.windowSetAlwaysOnTop, { enabled });
  },

  async windowClose(): Promise<void> {
    if (!isTauriRuntime()) return;
    await invokeDesktopCommand(DESKTOP_SYSTEM_COMMANDS.windowClose);
  },

  /** Hides the main window to the system tray. `false` means there is no tray to hide to. */
  async windowHideToTray(): Promise<boolean> {
    if (!isTauriRuntime()) return false;
    return invokeDesktopCommand(DESKTOP_SYSTEM_COMMANDS.windowHideToTray);
  },

  /** Creates the tray icon on the first call and sets its texts on every call. */
  async traySetLabels(labels: TrayLabels): Promise<void> {
    if (!isTauriRuntime()) return;
    await invokeDesktopCommand(DESKTOP_SYSTEM_COMMANDS.traySetLabels, { labels });
  },

  async trayDestroy(): Promise<void> {
    if (!isTauriRuntime()) return;
    await invokeDesktopCommand(DESKTOP_SYSTEM_COMMANDS.trayDestroy);
  },

  async remoteImageAllowHost(docId: number, host: string): Promise<void> {
    if (!isTauriRuntime()) return;
    await invokeDesktopCommand(DESKTOP_SYSTEM_COMMANDS.remoteImageAllowHost, { docId, host });
  },

  async remoteImageRevokeDoc(docId: number): Promise<void> {
    if (!isTauriRuntime()) return;
    await invokeDesktopCommand(DESKTOP_SYSTEM_COMMANDS.remoteImageRevokeDoc, { docId });
  },

  async pluginStatus(pluginId: string): Promise<PluginStatus> {
    return invokeCoreCommand(CORE_COMMANDS.pluginStatus, { pluginId });
  },

  async pluginInstall(
    pluginId: string,
    localSourceUri: string | null = null,
  ): Promise<PluginStatus> {
    return invokeCoreCommand(CORE_COMMANDS.pluginInstall, { pluginId, localSourceUri });
  },

  async entitlementStatus(): Promise<EntitlementStatus> {
    if (!isTauriRuntime()) {
      return { tier: 'free', offline_grace_active: false };
    }
    return invokeCoreCommand(CORE_COMMANDS.entitlementStatus);
  },

  async entitlementApplyToken(tokenJson: string): Promise<EntitlementStatus> {
    return invokeCoreCommand(CORE_COMMANDS.entitlementApplyToken, { tokenJson });
  },

  async entitlementClearToken(): Promise<EntitlementStatus> {
    return invokeCoreCommand(CORE_COMMANDS.entitlementClearToken);
  },

  async prefsGet(key: string): Promise<JsonValue | null> {
    if (!isTauriRuntime()) return null;
    return invokeCoreCommand(CORE_COMMANDS.prefsGet, { key });
  },

  async prefsSet(key: string, value: unknown): Promise<void> {
    if (!isTauriRuntime()) return;
    const normalized = JSON.parse(JSON.stringify({ value: value ?? null })) as { value: JsonValue };
    await invokeCoreCommand(CORE_COMMANDS.prefsSet, { key, value: normalized.value });
  },

  async adSlotConfig(): Promise<AdSlotConfig> {
    if (!isTauriRuntime()) {
      return { enabled: false, delay_ms: 1500, consent_required: true, payload_ready: false };
    }
    return invokeCoreCommand(CORE_COMMANDS.adSlotConfig);
  },

  async onOpenExternalUri(handler: (uri: string) => void): Promise<UnlistenFn> {
    if (!isTauriRuntime()) {
      return () => {};
    }
    return listenDesktopEvent(DESKTOP_EVENTS.openExternalUri, (uri) => {
      handler(uri);
    });
  },

  async onDragState(handler: (dragging: boolean) => void): Promise<UnlistenFn> {
    if (!isTauriRuntime()) {
      return () => {};
    }
    return listenDesktopEvent(DESKTOP_EVENTS.dragState, (dragging) => {
      handler(Boolean(dragging));
    });
  },

  async onEngineEvent(handler: (event: EngineEventPayload) => void): Promise<UnlistenFn> {
    if (!isTauriRuntime()) {
      return () => {};
    }
    return listenDesktopEvent(DESKTOP_EVENTS.engineEvent, (event) => {
      handler(event);
    });
  },

  async onCloseRequested(handler: () => void): Promise<UnlistenFn> {
    if (!isTauriRuntime()) {
      return () => {};
    }
    return listenDesktopEvent(DESKTOP_EVENTS.closeRequested, () => {
      handler();
    });
  },

  /** Fires when "Quit" is chosen from the tray menu. */
  async onQuitRequested(handler: () => void): Promise<UnlistenFn> {
    if (!isTauriRuntime()) {
      return () => {};
    }
    return listenDesktopEvent(DESKTOP_EVENTS.quitRequested, () => {
      handler();
    });
  },
};
