import { type UnlistenFn } from '@tauri-apps/api/event';
import { CORE_COMMANDS, type JsonValue } from '../generated/core';
import {
  DESKTOP_EVENTS,
  DESKTOP_SYSTEM_COMMANDS,
  type AggregatedDemand,
  type OsFileClipboardPayload,
  type PendingHandoff,
  type UpdateCheckResult,
} from '../generated/desktop/system';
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

export const systemClient = {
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

  async pickDirectoryUri(): Promise<string | null> {
    if (!isTauriRuntime()) return null;
    return invokeDesktopCommand(DESKTOP_SYSTEM_COMMANDS.pickDirectoryUri);
  },

  async openExternalUrl(url: string): Promise<void> {
    if (!isTauriRuntime()) return;
    await invokeDesktopCommand(DESKTOP_SYSTEM_COMMANDS.openExternalUrl, { url });
  },

  async revealInFileManager(uri: string): Promise<void> {
    if (!isTauriRuntime()) return;
    await invokeDesktopCommand(DESKTOP_SYSTEM_COMMANDS.revealInFileManager, { uri });
  },

  /** EXP-14: host-boundary copy; bare path never returns to frontend. */
  async copySystemPath(uri: string): Promise<void> {
    if (!isTauriRuntime()) return;
    await invokeDesktopCommand(DESKTOP_SYSTEM_COMMANDS.explorerCopySystemPath, { uri });
  },

  /** EXP-35: false means the folder cannot be watched and must be polled. */
  async watchDirectory(watchId: string, uri: string): Promise<boolean> {
    if (!isTauriRuntime()) return false;
    return invokeDesktopCommand(DESKTOP_SYSTEM_COMMANDS.explorerWatchDirectory, { watchId, uri });
  },

  async unwatchDirectory(watchId: string): Promise<void> {
    if (!isTauriRuntime()) return;
    await invokeDesktopCommand(DESKTOP_SYSTEM_COMMANDS.explorerUnwatchDirectory, { watchId });
  },

  async onDirectoryChanged(handler: (watchId: string) => void): Promise<UnlistenFn> {
    if (!isTauriRuntime()) return () => {};
    return listenDesktopEvent(DESKTOP_EVENTS.directoryChanged, handler);
  },

  /** EXP-36: the folder or file whose system path is on the clipboard. */
  async pastedLocation(): Promise<string | null> {
    if (!isTauriRuntime()) return null;
    return invokeDesktopCommand(DESKTOP_SYSTEM_COMMANDS.explorerPastedLocation);
  },

  async writeOsFileClipboard(uris: string[], isCut: boolean): Promise<void> {
    if (!isTauriRuntime()) return;
    await invokeDesktopCommand(DESKTOP_SYSTEM_COMMANDS.explorerWriteOsFileClipboard, {
      uris,
      isCut,
    });
  },

  async readOsFileClipboard(): Promise<OsFileClipboardPayload | null> {
    if (!isTauriRuntime()) return null;
    return invokeDesktopCommand(DESKTOP_SYSTEM_COMMANDS.explorerReadOsFileClipboard);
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

  async windowClaimTab(windowId: string, tabKey: string): Promise<number> {
    if (!isTauriRuntime()) return 1;
    return invokeDesktopCommand(DESKTOP_SYSTEM_COMMANDS.windowClaimTab, { windowId, tabKey });
  },

  async windowDetachTab(
    sourceWindowId: string,
    tabKey: string,
    docId: number,
    screenX: number | null = null,
    screenY: number | null = null,
    payloadJson: string | null = null,
  ): Promise<PendingHandoff> {
    return invokeDesktopCommand(DESKTOP_SYSTEM_COMMANDS.windowDetachTab, {
      sourceWindowId,
      tabKey,
      docId,
      screenX,
      screenY,
      payloadJson,
    });
  },

  async windowAcceptHandoff(token: string, targetWindowId: string): Promise<PendingHandoff> {
    return invokeDesktopCommand(DESKTOP_SYSTEM_COMMANDS.windowAcceptHandoff, {
      token,
      targetWindowId,
    });
  },

  async windowTakeHandoffPayload(token: string): Promise<string | null> {
    if (!isTauriRuntime()) return null;
    return invokeDesktopCommand(DESKTOP_SYSTEM_COMMANDS.windowTakeHandoffPayload, { token });
  },

  async windowRollbackHandoff(token: string): Promise<PendingHandoff | null> {
    if (!isTauriRuntime()) return null;
    return invokeDesktopCommand(DESKTOP_SYSTEM_COMMANDS.windowRollbackHandoff, { token });
  },

  async windowCheckWriteGuard(
    windowId: string,
    tabKey: string,
    epoch: number,
    seq: number,
  ): Promise<boolean> {
    if (!isTauriRuntime()) return true;
    return invokeDesktopCommand(DESKTOP_SYSTEM_COMMANDS.windowCheckWriteGuard, {
      windowId,
      tabKey,
      epoch,
      seq,
    });
  },

  async windowUpdateDemand(
    windowId: string,
    focusedDocId: number | null,
    visibleDocIds: number[],
  ): Promise<AggregatedDemand> {
    if (!isTauriRuntime()) {
      return { focused_doc_id: focusedDocId, visible_doc_ids: visibleDocIds };
    }
    return invokeDesktopCommand(DESKTOP_SYSTEM_COMMANDS.windowUpdateDemand, {
      windowId,
      focusedDocId,
      visibleDocIds,
    });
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

  async trayDeferQuit(): Promise<void> {
    if (!isTauriRuntime()) return;
    await invokeDesktopCommand(DESKTOP_SYSTEM_COMMANDS.trayDeferQuit);
  },

  async windowRequestQuit(): Promise<boolean> {
    if (!isTauriRuntime()) return false;
    return invokeDesktopCommand(DESKTOP_SYSTEM_COMMANDS.windowRequestQuit);
  },

  async windowReportQuitReady(accepted: boolean): Promise<boolean> {
    if (!isTauriRuntime()) return false;
    return invokeDesktopCommand(DESKTOP_SYSTEM_COMMANDS.windowReportQuitReady, { accepted });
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

  async onOsFileDrop(
    handler: (payload: { uris: string[]; x: number; y: number }) => void,
  ): Promise<UnlistenFn> {
    if (!isTauriRuntime()) {
      return () => {};
    }
    return listenDesktopEvent(DESKTOP_EVENTS.osFileDrop, (payload) => {
      handler(payload);
    });
  },

  async onExplorerPreviewUri(handler: (uri: string) => void): Promise<UnlistenFn> {
    if (!isTauriRuntime()) {
      return () => {};
    }
    return listenDesktopEvent(DESKTOP_EVENTS.explorerPreviewUri, (uri) => {
      handler(uri);
    });
  },

  /** Restores focus to the Explorer window that triggered the preview. */
  async explorerPreviewRestoreFocus(): Promise<boolean> {
    if (!isTauriRuntime()) return false;
    return invokeDesktopCommand(DESKTOP_SYSTEM_COMMANDS.explorerPreviewRestoreFocus);
  },

  async appCheckUpdate(): Promise<UpdateCheckResult> {
    if (!isTauriRuntime()) {
      const currentVersion = typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : '0.0.0';
      return {
        status: 'unsupported',
        current_version: currentVersion,
        latest_version: null,
        release_url: null,
        published_at: null,
        notes_excerpt: null,
      };
    }
    return invokeDesktopCommand(DESKTOP_SYSTEM_COMMANDS.appCheckUpdate);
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

  /** Fires in every window when one of them calls a coordinated quit off. */
  async onQuitCancelled(handler: () => void): Promise<UnlistenFn> {
    if (!isTauriRuntime()) {
      return () => {};
    }
    return listenDesktopEvent(DESKTOP_EVENTS.quitCancelled, () => {
      handler();
    });
  },

  /** Fires on the source window when a detached secondary window confirms handoff (ADR-016). */
  async onHandoffCommitted(handler: (handoff: PendingHandoff) => void): Promise<UnlistenFn> {
    if (!isTauriRuntime()) {
      return () => {};
    }
    return listenDesktopEvent(DESKTOP_EVENTS.handoffCommitted, (handoff) => {
      handler(handoff);
    });
  },
};
