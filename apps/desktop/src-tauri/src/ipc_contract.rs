//! Development-only desktop contract export and sandbox transport. Not compiled in releases.
use crate::commands::editor::{EditorPickSaveUriArgs, EDITOR_PICK_SAVE_URI_COMMAND};
use crate::commands::notes::{NotesPickExportOvnoteUriArgs, NOTES_PICK_EXPORT_OVNOTE_URI_COMMAND};
use crate::commands::pdf::{
    open_attachment_in_dir, print_document_with, record_attachment_temp_dir, save_attachment_with,
    PdfAttachmentArgs, PdfPrintDocumentArgs,
};
use crate::commands::snapshot::{
    desktop_rect, extract_binary_request_body, SnapshotNudgeCursorArgs, SnapshotScrollFinishArgs,
    SnapshotScrollNoticeArgs, SnapshotScrollPreviewArgs, SnapshotScrollRunArgs,
    SnapshotScrollStartArgs, SnapshotSetHotkeyArgs, CLOSE_SNAPSHOT_OVERLAY_COMMAND,
    COPY_SNAPSHOT_TO_CLIPBOARD_COMMAND, PIN_SNAPSHOT_COMMAND, SAVE_SNAPSHOT_PNG_COMMAND,
    SHOW_SNAPSHOT_OVERLAY_COMMAND, SNAPSHOT_HOTKEY_STATUS_COMMAND,
    TAKE_PENDING_SCREEN_SNAPSHOT_COMMAND, TRIGGER_SYSTEM_SNAPSHOT_COMMAND,
};
use crate::commands::system::{
    picked_path_to_uri, picked_paths_to_uris, take_launch_uri_slot, take_launch_uri_slots,
    ExplorerCopySystemPathArgs, ExplorerUnwatchDirectoryArgs, ExplorerWatchDirectoryArgs,
    ExplorerWriteOsFileClipboardArgs, OpenExternalUrlArgs, OpenWithDefaultAppArgs,
    RemoteImageAllowHostArgs, RemoteImageRevokeDocArgs, RevealInFileManagerArgs, TraySetLabelsArgs,
    WindowAcceptHandoffArgs, WindowCheckWriteGuardArgs, WindowClaimTabArgs, WindowDetachTabArgs,
    WindowReportQuitReadyArgs, WindowRollbackHandoffArgs, WindowSetAlwaysOnTopArgs,
    WindowTakeHandoffPayloadArgs, WindowUpdateDemandArgs, APP_CHECK_UPDATE_COMMAND,
    EXPLORER_PASTED_LOCATION_COMMAND, EXPLORER_PREVIEW_RESTORE_FOCUS_COMMAND,
    EXPLORER_READ_OS_FILE_CLIPBOARD_COMMAND, PICK_DIRECTORY_URI_COMMAND, PICK_FILE_URIS_COMMAND,
    PICK_FILE_URI_COMMAND, TAKE_LAUNCH_FILE_URIS_COMMAND, TAKE_LAUNCH_FILE_URI_COMMAND,
    TRAY_DEFER_QUIT_COMMAND, TRAY_DESTROY_COMMAND, WINDOW_CLOSE_COMMAND,
    WINDOW_HIDE_TO_TRAY_COMMAND, WINDOW_MINIMIZE_COMMAND, WINDOW_REQUEST_QUIT_COMMAND,
    WINDOW_TOGGLE_MAXIMIZE_COMMAND,
};
use crate::commands::text_excerpt::{
    prepare_excerpt, PreparedExcerpt, TextSaveExcerptArgs, TextSaveExcerptResponse,
};
use crate::hotkey::{parse_hotkey, GlobalHotkeyStatus, DEFAULT_SNAPSHOT_HOTKEY};
use crate::print::PdfPrintResult;
use crate::remote_image::RemoteImageAllowlist;
use crate::shell::{
    resolve_default_open_target, resolve_pasted_location, resolve_reveal_target,
    validate_external_url, OsFileClipboardPayload, RevealTarget,
};
use crate::snapshot::{
    nudged_position, parse_pin_request, CaptureMeta, DesktopRect, Monitor, PinLabels, PinRequest,
    ScrollDesk, ScrollPhase, ScrollProgress, ScrollSession, WindowNode, SCROLL_PROGRESS_EVENT,
};
use crate::state::{
    remove_attachment_temp_dirs, OsFileDropPayload, EVENT_CLOSE_REQUESTED, EVENT_DIRECTORY_CHANGED,
    EVENT_DRAG_STATE, EVENT_ENGINE_EVENT, EVENT_EXPLORER_PREVIEW_URI, EVENT_HANDOFF_COMMITTED,
    EVENT_OPEN_EXTERNAL_URI, EVENT_OS_FILE_DROP, EVENT_QUIT_CANCELLED, EVENT_QUIT_REQUESTED,
    EVENT_SCREEN_SNAPSHOT_READY, SNAPSHOT_HOTKEY_PREF_KEY,
};
use crate::tray::TrayLabels;
use crate::update_check::{UpdateCheckResult, UpdateCheckStatus};
use crate::window_registry::{AggregatedDemand, PendingHandoff, WindowRegistry};
use omniview_core::{
    AppError, CancelToken, EngineEvent, EventSink, FormFactor, PlatformHost, PlatformKind,
    PluginPolicy, ResourceUri, VfsProvider,
};
use omniview_engine::{DocOpenArgs, OmniViewEngine};
use omniview_snapshot::payload::{
    decode_bitmap_payload, frame_pixels_mut, new_frame_payload, split_frame_payload,
};
use omniview_vfs::uri_from_local_path;
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap};
use std::error::Error;
use std::fs;
use std::io::{self, BufRead, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use ts_rs::{Config, TS};

fn declaration<T: TS>(cfg: &Config) -> String {
    format!(
        "export {}\n\n",
        T::decl(cfg)
            .lines()
            .map(str::trim_end)
            .collect::<Vec<_>>()
            .join("\n")
    )
}

fn command_entry<P: TS, R: TS>(
    cfg: &Config,
    command: &str,
    _prepare: fn(&OmniViewEngine, P) -> Result<PreparedExcerpt, AppError>,
    _save: fn(PreparedExcerpt) -> Result<R, AppError>,
) -> String {
    format!(
        "  {command:?}: {{ request: {}; response: {} }};\n",
        P::name(cfg),
        R::name(cfg)
    )
}

type PdfSavePicker = fn(&str) -> Result<Option<PathBuf>, AppError>;
type PdfPrintRender<'a> =
    &'a mut dyn FnMut(u32, u32, &CancelToken) -> Result<crate::print::PrintRasterPage, AppError>;
type PdfPrintRunner = fn(&str, u32, u32, PdfPrintRender<'_>) -> Result<PdfPrintResult, AppError>;

fn pdf_save_command_entry(
    cfg: &Config,
    command: &str,
    _handler: fn(&OmniViewEngine, PdfAttachmentArgs, PdfSavePicker) -> Result<bool, AppError>,
) -> String {
    format!(
        "  {command:?}: {{ request: {}; response: {} }};\n",
        PdfAttachmentArgs::name(cfg),
        bool::name(cfg)
    )
}

type PdfOpenResult = Result<(PathBuf, String), AppError>;

fn pdf_open_command_entry(
    cfg: &Config,
    command: &str,
    _handler: fn(&OmniViewEngine, PdfAttachmentArgs, &Path) -> PdfOpenResult,
) -> String {
    format!(
        "  {command:?}: {{ request: {}; response: {} }};\n",
        PdfAttachmentArgs::name(cfg),
        String::name(cfg)
    )
}

fn pdf_print_command_entry(
    cfg: &Config,
    command: &str,
    _handler: fn(
        &OmniViewEngine,
        PdfPrintDocumentArgs,
        PdfPrintRunner,
    ) -> Result<PdfPrintResult, AppError>,
) -> String {
    format!(
        "  {command:?}: {{ request: {}; response: {} }};\n",
        PdfPrintDocumentArgs::name(cfg),
        PdfPrintResult::name(cfg)
    )
}

fn outputs() -> BTreeMap<&'static str, String> {
    let cfg = Config::new().with_large_int("number");
    let entry = command_entry(
        &cfg,
        TextSaveExcerptArgs::COMMAND,
        prepare_excerpt,
        |prepared| prepared.save_with(|_, _| Ok(None)),
    );
    let types = format!(
        "// Generated by omniview-desktop ipc_desktop_contract. DO NOT EDIT.\n\nimport type {{ JsonValue }} from '../core';\n\n{}{}export type DesktopTextCommandMap = {{\n{entry}}};\nexport const DESKTOP_COMMANDS = {{ textSaveExcerpt: {:?} }} as const;\n",
        declaration::<TextSaveExcerptArgs>(&cfg), declaration::<TextSaveExcerptResponse>(&cfg), TextSaveExcerptArgs::COMMAND,
    );
    let pdf_entries = [
        pdf_save_command_entry(&cfg, PdfAttachmentArgs::SAVE_COMMAND, save_attachment_with),
        pdf_open_command_entry(
            &cfg,
            PdfAttachmentArgs::OPEN_COMMAND,
            open_attachment_in_dir,
        ),
        pdf_print_command_entry(&cfg, PdfPrintDocumentArgs::COMMAND, print_document_with),
    ]
    .concat();
    let pdf_types = format!(
        "// Generated by omniview-desktop ipc_desktop_contract. DO NOT EDIT.\n\n{}{}{}export type DesktopPdfCommandMap = {{\n{pdf_entries}}};\nexport const DESKTOP_PDF_COMMANDS = {{ saveAttachment: {:?}, openAttachment: {:?}, printDocument: {:?} }} as const;\n",
        declaration::<PdfAttachmentArgs>(&cfg),
        declaration::<PdfPrintDocumentArgs>(&cfg),
        declaration::<PdfPrintResult>(&cfg),
        PdfAttachmentArgs::SAVE_COMMAND,
        PdfAttachmentArgs::OPEN_COMMAND,
        PdfPrintDocumentArgs::COMMAND,
    );
    let system_entries = [
        format!(
            "  {:?}: {{ request: undefined; response: {} }};\n",
            PICK_FILE_URI_COMMAND,
            Option::<String>::name(&cfg)
        ),
        format!(
            "  {:?}: {{ request: undefined; response: {} }};\n",
            PICK_FILE_URIS_COMMAND,
            Vec::<String>::name(&cfg)
        ),
        format!(
            "  {:?}: {{ request: undefined; response: {} }};\n",
            PICK_DIRECTORY_URI_COMMAND,
            Option::<String>::name(&cfg)
        ),
        format!(
            "  {:?}: {{ request: undefined; response: {} }};\n",
            TAKE_LAUNCH_FILE_URI_COMMAND,
            Option::<String>::name(&cfg)
        ),
        format!(
            "  {:?}: {{ request: undefined; response: {} }};\n",
            TAKE_LAUNCH_FILE_URIS_COMMAND,
            Vec::<String>::name(&cfg)
        ),
        format!(
            "  {:?}: {{ request: {}; response: {} }};\n",
            OpenExternalUrlArgs::COMMAND,
            OpenExternalUrlArgs::name(&cfg),
            <()>::name(&cfg)
        ),
        format!(
            "  {:?}: {{ request: {}; response: {} }};\n",
            RevealInFileManagerArgs::COMMAND,
            RevealInFileManagerArgs::name(&cfg),
            <()>::name(&cfg)
        ),
        format!(
            "  {:?}: {{ request: {}; response: {} }};\n",
            ExplorerCopySystemPathArgs::COMMAND,
            ExplorerCopySystemPathArgs::name(&cfg),
            <()>::name(&cfg)
        ),
        format!(
            "  {:?}: {{ request: {}; response: {} }};\n",
            ExplorerWatchDirectoryArgs::COMMAND,
            ExplorerWatchDirectoryArgs::name(&cfg),
            bool::name(&cfg)
        ),
        format!(
            "  {:?}: {{ request: {}; response: {} }};\n",
            ExplorerUnwatchDirectoryArgs::COMMAND,
            ExplorerUnwatchDirectoryArgs::name(&cfg),
            <()>::name(&cfg)
        ),
        format!(
            "  {:?}: {{ request: undefined; response: {} }};\n",
            EXPLORER_PASTED_LOCATION_COMMAND,
            Option::<String>::name(&cfg)
        ),
        format!(
            "  {:?}: {{ request: {}; response: {} }};\n",
            ExplorerWriteOsFileClipboardArgs::COMMAND,
            ExplorerWriteOsFileClipboardArgs::name(&cfg),
            <()>::name(&cfg)
        ),
        format!(
            "  {:?}: {{ request: undefined; response: {} }};\n",
            EXPLORER_READ_OS_FILE_CLIPBOARD_COMMAND,
            Option::<OsFileClipboardPayload>::name(&cfg)
        ),
        format!(
            "  {:?}: {{ request: {}; response: {} }};\n",
            OpenWithDefaultAppArgs::COMMAND,
            OpenWithDefaultAppArgs::name(&cfg),
            <()>::name(&cfg)
        ),
        format!(
            "  {:?}: {{ request: undefined; response: {} }};\n",
            WINDOW_MINIMIZE_COMMAND,
            <()>::name(&cfg)
        ),
        format!(
            "  {:?}: {{ request: undefined; response: {} }};\n",
            WINDOW_TOGGLE_MAXIMIZE_COMMAND,
            bool::name(&cfg)
        ),
        format!(
            "  {:?}: {{ request: {}; response: {} }};\n",
            WindowSetAlwaysOnTopArgs::COMMAND,
            WindowSetAlwaysOnTopArgs::name(&cfg),
            bool::name(&cfg)
        ),
        format!(
            "  {:?}: {{ request: undefined; response: {} }};\n",
            WINDOW_CLOSE_COMMAND,
            <()>::name(&cfg)
        ),
        format!(
            "  {:?}: {{ request: undefined; response: {} }};\n",
            WINDOW_HIDE_TO_TRAY_COMMAND,
            bool::name(&cfg)
        ),
        format!(
            "  {:?}: {{ request: {}; response: {} }};\n",
            WindowClaimTabArgs::COMMAND,
            WindowClaimTabArgs::name(&cfg),
            u64::name(&cfg)
        ),
        format!(
            "  {:?}: {{ request: {}; response: {} }};\n",
            WindowDetachTabArgs::COMMAND,
            WindowDetachTabArgs::name(&cfg),
            PendingHandoff::name(&cfg)
        ),
        format!(
            "  {:?}: {{ request: {}; response: {} }};\n",
            WindowAcceptHandoffArgs::COMMAND,
            WindowAcceptHandoffArgs::name(&cfg),
            PendingHandoff::name(&cfg)
        ),
        format!(
            "  {:?}: {{ request: {}; response: {} }};\n",
            WindowRollbackHandoffArgs::COMMAND,
            WindowRollbackHandoffArgs::name(&cfg),
            Option::<PendingHandoff>::name(&cfg)
        ),
        format!(
            "  {:?}: {{ request: {}; response: {} }};\n",
            WindowTakeHandoffPayloadArgs::COMMAND,
            WindowTakeHandoffPayloadArgs::name(&cfg),
            Option::<String>::name(&cfg)
        ),
        format!(
            "  {:?}: {{ request: {}; response: {} }};\n",
            WindowCheckWriteGuardArgs::COMMAND,
            WindowCheckWriteGuardArgs::name(&cfg),
            bool::name(&cfg)
        ),
        format!(
            "  {:?}: {{ request: {}; response: {} }};\n",
            WindowUpdateDemandArgs::COMMAND,
            WindowUpdateDemandArgs::name(&cfg),
            AggregatedDemand::name(&cfg)
        ),
        format!(
            "  {:?}: {{ request: {}; response: {} }};\n",
            TraySetLabelsArgs::COMMAND,
            TraySetLabelsArgs::name(&cfg),
            <()>::name(&cfg)
        ),
        format!(
            "  {:?}: {{ request: undefined; response: {} }};\n",
            TRAY_DESTROY_COMMAND,
            <()>::name(&cfg)
        ),
        format!(
            "  {:?}: {{ request: undefined; response: {} }};\n",
            TRAY_DEFER_QUIT_COMMAND,
            <()>::name(&cfg)
        ),
        format!(
            "  {:?}: {{ request: undefined; response: {} }};\n",
            WINDOW_REQUEST_QUIT_COMMAND,
            bool::name(&cfg)
        ),
        format!(
            "  {:?}: {{ request: {}; response: {} }};\n",
            WindowReportQuitReadyArgs::COMMAND,
            WindowReportQuitReadyArgs::name(&cfg),
            bool::name(&cfg)
        ),
        format!(
            "  {:?}: {{ request: {}; response: {} }};\n",
            RemoteImageAllowHostArgs::COMMAND,
            RemoteImageAllowHostArgs::name(&cfg),
            <()>::name(&cfg)
        ),
        format!(
            "  {:?}: {{ request: undefined; response: {} }};\n",
            EXPLORER_PREVIEW_RESTORE_FOCUS_COMMAND,
            bool::name(&cfg)
        ),
        format!(
            "  {:?}: {{ request: {}; response: {} }};\n",
            RemoteImageRevokeDocArgs::COMMAND,
            RemoteImageRevokeDocArgs::name(&cfg),
            <()>::name(&cfg)
        ),
        format!(
            "  {:?}: {{ request: undefined; response: {} }};\n",
            APP_CHECK_UPDATE_COMMAND,
            UpdateCheckResult::name(&cfg)
        ),
        format!(
            "  {:?}: {{ request: {}; response: {} }};\n",
            EDITOR_PICK_SAVE_URI_COMMAND,
            EditorPickSaveUriArgs::name(&cfg),
            Option::<String>::name(&cfg)
        ),
        format!(
            "  {:?}: {{ request: {}; response: {} }};\n",
            NOTES_PICK_EXPORT_OVNOTE_URI_COMMAND,
            NotesPickExportOvnoteUriArgs::name(&cfg),
            Option::<String>::name(&cfg)
        ),
    ]
    .concat();
    let system_commands = format!(
        "export const DESKTOP_SYSTEM_COMMANDS = {{\n  pickFileUri: {:?},\n  pickFileUris: {:?},\n  pickDirectoryUri: {:?},\n  takeLaunchFileUri: {:?},\n  takeLaunchFileUris: {:?},\n  openExternalUrl: {:?},\n  revealInFileManager: {:?},\n  explorerCopySystemPath: {:?},\n  explorerWatchDirectory: {:?},\n  explorerUnwatchDirectory: {:?},\n  explorerPastedLocation: {:?},\n  explorerWriteOsFileClipboard: {:?},\n  explorerReadOsFileClipboard: {:?},\n  openWithDefaultApp: {:?},\n  windowMinimize: {:?},\n  windowToggleMaximize: {:?},\n  windowSetAlwaysOnTop: {:?},\n  windowClose: {:?},\n  windowHideToTray: {:?},\n  windowClaimTab: {:?},\n  windowDetachTab: {:?},\n  windowAcceptHandoff: {:?},\n  windowTakeHandoffPayload: {:?},\n  windowRollbackHandoff: {:?},\n  windowCheckWriteGuard: {:?},\n  windowUpdateDemand: {:?},\n  traySetLabels: {:?},\n  trayDestroy: {:?},\n  trayDeferQuit: {:?},\n  windowRequestQuit: {:?},\n  windowReportQuitReady: {:?},\n  remoteImageAllowHost: {:?},\n  remoteImageRevokeDoc: {:?},\n  explorerPreviewRestoreFocus: {:?},\n  appCheckUpdate: {:?},\n  editorPickSaveUri: {:?},\n  notesPickExportOvnoteUri: {:?},\n}} as const;\n",
        PICK_FILE_URI_COMMAND,
        PICK_FILE_URIS_COMMAND,
        PICK_DIRECTORY_URI_COMMAND,
        TAKE_LAUNCH_FILE_URI_COMMAND,
        TAKE_LAUNCH_FILE_URIS_COMMAND,
        OpenExternalUrlArgs::COMMAND,
        RevealInFileManagerArgs::COMMAND,
        ExplorerCopySystemPathArgs::COMMAND,
        ExplorerWatchDirectoryArgs::COMMAND,
        ExplorerUnwatchDirectoryArgs::COMMAND,
        EXPLORER_PASTED_LOCATION_COMMAND,
        ExplorerWriteOsFileClipboardArgs::COMMAND,
        EXPLORER_READ_OS_FILE_CLIPBOARD_COMMAND,
        OpenWithDefaultAppArgs::COMMAND,
        WINDOW_MINIMIZE_COMMAND,
        WINDOW_TOGGLE_MAXIMIZE_COMMAND,
        WindowSetAlwaysOnTopArgs::COMMAND,
        WINDOW_CLOSE_COMMAND,
        WINDOW_HIDE_TO_TRAY_COMMAND,
        WindowClaimTabArgs::COMMAND,
        WindowDetachTabArgs::COMMAND,
        WindowAcceptHandoffArgs::COMMAND,
        WindowTakeHandoffPayloadArgs::COMMAND,
        WindowRollbackHandoffArgs::COMMAND,
        WindowCheckWriteGuardArgs::COMMAND,
        WindowUpdateDemandArgs::COMMAND,
        TraySetLabelsArgs::COMMAND,
        TRAY_DESTROY_COMMAND,
        TRAY_DEFER_QUIT_COMMAND,
        WINDOW_REQUEST_QUIT_COMMAND,
        WindowReportQuitReadyArgs::COMMAND,
        RemoteImageAllowHostArgs::COMMAND,
        RemoteImageRevokeDocArgs::COMMAND,
        EXPLORER_PREVIEW_RESTORE_FOCUS_COMMAND,
        APP_CHECK_UPDATE_COMMAND,
        EDITOR_PICK_SAVE_URI_COMMAND,
        NOTES_PICK_EXPORT_OVNOTE_URI_COMMAND,
    );
    let system_events = format!(
        "export const DESKTOP_EVENTS = {{\n  engineEvent: {:?},\n  openExternalUri: {:?},\n  osFileDrop: {:?},\n  explorerPreviewUri: {:?},\n  directoryChanged: {:?},\n  dragState: {:?},\n  closeRequested: {:?},\n  quitRequested: {:?},\n  quitCancelled: {:?},\n  handoffCommitted: {:?},\n}} as const;\n\nexport type DesktopEventPayloadMap = {{\n  {:?}: {};\n  {:?}: {};\n  {:?}: {};\n  {:?}: {};\n  {:?}: {};\n  {:?}: {};\n  {:?}: {};\n  {:?}: {};\n  {:?}: {};\n  {:?}: {};\n}};\n",
        EVENT_ENGINE_EVENT,
        EVENT_OPEN_EXTERNAL_URI,
        EVENT_OS_FILE_DROP,
        EVENT_EXPLORER_PREVIEW_URI,
        EVENT_DIRECTORY_CHANGED,
        EVENT_DRAG_STATE,
        EVENT_CLOSE_REQUESTED,
        EVENT_QUIT_REQUESTED,
        EVENT_QUIT_CANCELLED,
        EVENT_HANDOFF_COMMITTED,
        EVENT_ENGINE_EVENT,
        "EngineEvent",
        EVENT_OPEN_EXTERNAL_URI,
        String::name(&cfg),
        EVENT_OS_FILE_DROP,
        OsFileDropPayload::name(&cfg),
        EVENT_EXPLORER_PREVIEW_URI,
        String::name(&cfg),
        EVENT_DIRECTORY_CHANGED,
        String::name(&cfg),
        EVENT_DRAG_STATE,
        bool::name(&cfg),
        EVENT_CLOSE_REQUESTED,
        <()>::name(&cfg),
        EVENT_QUIT_REQUESTED,
        <()>::name(&cfg),
        EVENT_QUIT_CANCELLED,
        <()>::name(&cfg),
        EVENT_HANDOFF_COMMITTED,
        PendingHandoff::name(&cfg),
    );
    let system_types = format!(
        "// Generated by omniview-desktop ipc_desktop_contract. DO NOT EDIT.\n\nimport type {{ EngineEvent }} from '../core';\n\n{}{}{}{}{}{}{}{}{}{}{}{}{}{}{}{}{}{}{}{}{}{}{}{}{}{}{}{}export type DesktopSystemCommandMap = {{\n{system_entries}}};\n{system_commands}\n{system_events}",
        declaration::<OsFileDropPayload>(&cfg),
        declaration::<OsFileClipboardPayload>(&cfg),
        declaration::<ExplorerWriteOsFileClipboardArgs>(&cfg),
        declaration::<TrayLabels>(&cfg),
        declaration::<OpenExternalUrlArgs>(&cfg),
        declaration::<RevealInFileManagerArgs>(&cfg),
        declaration::<ExplorerCopySystemPathArgs>(&cfg),
        declaration::<ExplorerWatchDirectoryArgs>(&cfg),
        declaration::<ExplorerUnwatchDirectoryArgs>(&cfg),
        declaration::<OpenWithDefaultAppArgs>(&cfg),
        declaration::<WindowSetAlwaysOnTopArgs>(&cfg),
        declaration::<WindowClaimTabArgs>(&cfg),
        declaration::<WindowDetachTabArgs>(&cfg),
        declaration::<WindowAcceptHandoffArgs>(&cfg),
        declaration::<WindowTakeHandoffPayloadArgs>(&cfg),
        declaration::<WindowRollbackHandoffArgs>(&cfg),
        declaration::<WindowCheckWriteGuardArgs>(&cfg),
        declaration::<WindowUpdateDemandArgs>(&cfg),
        declaration::<WindowReportQuitReadyArgs>(&cfg),
        declaration::<PendingHandoff>(&cfg),
        declaration::<AggregatedDemand>(&cfg),
        declaration::<TraySetLabelsArgs>(&cfg),
        declaration::<RemoteImageAllowHostArgs>(&cfg),
        declaration::<RemoteImageRevokeDocArgs>(&cfg),
        declaration::<EditorPickSaveUriArgs>(&cfg),
        declaration::<NotesPickExportOvnoteUriArgs>(&cfg),
        declaration::<UpdateCheckStatus>(&cfg),
        declaration::<UpdateCheckResult>(&cfg),
    );
    let snapshot_entries = [
        format!(
            "  {:?}: {{ request: undefined; response: {} }};\n",
            TRIGGER_SYSTEM_SNAPSHOT_COMMAND,
            <()>::name(&cfg)
        ),
        format!(
            "  {:?}: {{ request: undefined; response: {} }};\n",
            SHOW_SNAPSHOT_OVERLAY_COMMAND,
            <()>::name(&cfg)
        ),
        format!(
            "  {:?}: {{ request: undefined; response: {} }};\n",
            CLOSE_SNAPSHOT_OVERLAY_COMMAND,
            <()>::name(&cfg)
        ),
        format!(
            "  {:?}: {{ request: {}; response: {} }};\n",
            SnapshotNudgeCursorArgs::COMMAND,
            SnapshotNudgeCursorArgs::name(&cfg),
            <()>::name(&cfg)
        ),
        format!(
            "  {:?}: {{ request: undefined; response: {} }};\n",
            SNAPSHOT_HOTKEY_STATUS_COMMAND,
            GlobalHotkeyStatus::name(&cfg)
        ),
        format!(
            "  {:?}: {{ request: {}; response: {} }};\n",
            SnapshotSetHotkeyArgs::COMMAND,
            SnapshotSetHotkeyArgs::name(&cfg),
            GlobalHotkeyStatus::name(&cfg)
        ),
        format!(
            "  {:?}: {{ request: {}; response: {} }};\n",
            SnapshotScrollStartArgs::COMMAND,
            SnapshotScrollStartArgs::name(&cfg),
            ScrollProgress::name(&cfg)
        ),
        format!(
            "  {:?}: {{ request: {}; response: {} }};\n",
            SnapshotScrollNoticeArgs::COMMAND,
            SnapshotScrollNoticeArgs::name(&cfg),
            <()>::name(&cfg)
        ),
        format!(
            "  {:?}: {{ request: {}; response: {} }};\n",
            SnapshotScrollRunArgs::COMMAND,
            SnapshotScrollRunArgs::name(&cfg),
            ScrollProgress::name(&cfg)
        ),
        format!(
            "  {:?}: {{ request: {}; response: {} }};\n",
            SnapshotScrollFinishArgs::COMMAND,
            SnapshotScrollFinishArgs::name(&cfg),
            bool::name(&cfg)
        ),
    ]
    .concat();
    let snapshot_commands = format!(
        "export const DESKTOP_SNAPSHOT_COMMANDS = {{\n  triggerSystemSnapshot: {:?},\n  showSnapshotOverlay: {:?},\n  closeSnapshotOverlay: {:?},\n  nudgeCursor: {:?},\n  hotkeyStatus: {:?},\n  setHotkey: {:?},\n  scrollStart: {:?},\n  scrollNotice: {:?},\n  scrollRun: {:?},\n  scrollFinish: {:?},\n}} as const;\n",
        TRIGGER_SYSTEM_SNAPSHOT_COMMAND,
        SHOW_SNAPSHOT_OVERLAY_COMMAND,
        CLOSE_SNAPSHOT_OVERLAY_COMMAND,
        SnapshotNudgeCursorArgs::COMMAND,
        SNAPSHOT_HOTKEY_STATUS_COMMAND,
        SnapshotSetHotkeyArgs::COMMAND,
        SnapshotScrollStartArgs::COMMAND,
        SnapshotScrollNoticeArgs::COMMAND,
        SnapshotScrollRunArgs::COMMAND,
        SnapshotScrollFinishArgs::COMMAND,
    );
    let snapshot_events = format!(
        "export const SNAPSHOT_EVENTS = {{\n  screenSnapshotReady: {:?},\n  scrollProgress: {:?},\n}} as const;\n\nexport type SnapshotEventPayloadMap = {{\n  {:?}: {};\n  {:?}: {};\n}};\n",
        EVENT_SCREEN_SNAPSHOT_READY,
        SCROLL_PROGRESS_EVENT,
        EVENT_SCREEN_SNAPSHOT_READY,
        u64::name(&cfg),
        SCROLL_PROGRESS_EVENT,
        ScrollProgress::name(&cfg),
    );
    let binary_entries = [
        format!(
            "  {:?}: {{ request: undefined; response: ArrayBuffer | Uint8Array | Array<number> }};\n",
            TAKE_PENDING_SCREEN_SNAPSHOT_COMMAND,
        ),
        format!(
            "  {:?}: {{ request: {}; response: ArrayBuffer | Uint8Array | Array<number> }};\n",
            SnapshotScrollPreviewArgs::COMMAND,
            SnapshotScrollPreviewArgs::name(&cfg),
        ),
        format!(
            "  {:?}: {{ request: Uint8Array | Array<number>; response: {} }};\n",
            COPY_SNAPSHOT_TO_CLIPBOARD_COMMAND,
            <()>::name(&cfg),
        ),
        format!(
            "  {:?}: {{ request: Uint8Array | Array<number>; response: {} }};\n",
            SAVE_SNAPSHOT_PNG_COMMAND,
            bool::name(&cfg),
        ),
        format!(
            "  {:?}: {{ request: Uint8Array | Array<number>; response: {} }};\n",
            PIN_SNAPSHOT_COMMAND,
            <()>::name(&cfg),
        ),
    ]
    .concat();
    let binary_commands = format!(
        "export const DESKTOP_SNAPSHOT_BINARY_COMMANDS = {{\n  takePendingScreenSnapshot: {:?},\n  scrollPreview: {:?},\n  copyToClipboard: {:?},\n  savePng: {:?},\n  pinSnapshot: {:?},\n}} as const;\n",
        TAKE_PENDING_SCREEN_SNAPSHOT_COMMAND,
        SnapshotScrollPreviewArgs::COMMAND,
        COPY_SNAPSHOT_TO_CLIPBOARD_COMMAND,
        SAVE_SNAPSHOT_PNG_COMMAND,
        PIN_SNAPSHOT_COMMAND,
    );
    let snapshot_types = format!(
        "// Generated by omniview-desktop ipc_desktop_contract. DO NOT EDIT.\n\n{}{}{}{}{}{}{}{}{}{}{}{}{}{}{}export type DesktopSnapshotCommandMap = {{\n{snapshot_entries}}};\n{snapshot_commands}\n{snapshot_events}\nexport type DesktopSnapshotBinaryCommandMap = {{\n{binary_entries}}};\n{binary_commands}",
        declaration::<GlobalHotkeyStatus>(&cfg),
        declaration::<ScrollPhase>(&cfg),
        declaration::<ScrollProgress>(&cfg),
        declaration::<SnapshotNudgeCursorArgs>(&cfg),
        declaration::<SnapshotSetHotkeyArgs>(&cfg),
        declaration::<SnapshotScrollStartArgs>(&cfg),
        declaration::<SnapshotScrollNoticeArgs>(&cfg),
        declaration::<SnapshotScrollRunArgs>(&cfg),
        declaration::<SnapshotScrollFinishArgs>(&cfg),
        declaration::<Monitor>(&cfg),
        declaration::<WindowNode>(&cfg),
        declaration::<CaptureMeta>(&cfg),
        declaration::<PinLabels>(&cfg),
        declaration::<PinRequest>(&cfg),
        declaration::<SnapshotScrollPreviewArgs>(&cfg),
    );
    BTreeMap::from([
        ("text.ts", types),
        ("pdf.ts", pdf_types),
        ("system.ts", system_types),
        ("snapshot.ts", snapshot_types),
    ])
}

fn export_at(check: bool, root: &Path) -> Result<(), Box<dyn Error>> {
    let files = outputs();
    let mut stale = Vec::new();
    for (name, text) in &files {
        let path = root.join(name);
        if check {
            if fs::read_to_string(&path)
                .ok()
                .map(|s| s.replace("\r\n", "\n"))
                .as_deref()
                != Some(text.as_str())
            {
                stale.push(name.to_string());
            }
        } else {
            fs::create_dir_all(root)?;
            fs::write(path, text)?;
        }
    }
    if check && root.is_dir() {
        for file in fs::read_dir(root)? {
            let name = file?.file_name().to_string_lossy().into_owned();
            if name.ends_with(".ts") && !files.contains_key(name.as_str()) {
                stale.push(name);
            }
        }
    }
    if !stale.is_empty() {
        return Err(format!(
            "Desktop IPC generated files differ: {}. Run pnpm ipc:generate.",
            stale.join(", ")
        )
        .into());
    }
    println!(
        "Desktop IPC type generation {} ({} files).",
        if check { "verified" } else { "updated" },
        files.len()
    );
    Ok(())
}

struct Sandbox(PathBuf);
impl Sandbox {
    fn new() -> io::Result<Self> {
        let root = std::env::temp_dir().join(format!(
            "omniview-desktop-ipc-{}",
            omniview_core::new_device_id()
        ));
        fs::create_dir(&root)?;
        Ok(Self(root))
    }
}
impl Drop for Sandbox {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

struct Host {
    root: PathBuf,
    secrets: Mutex<HashMap<String, String>>,
}
impl PlatformHost for Host {
    fn platform_kind(&self) -> PlatformKind {
        PlatformKind::Other("desktop-ipc-contract".into())
    }
    fn form_factor(&self) -> FormFactor {
        FormFactor::Desktop
    }
    fn plugin_policy(&self) -> PluginPolicy {
        PluginPolicy::StaticBundled
    }
    fn device_id(&self) -> &str {
        "desktop-ipc-contract"
    }
    fn app_data_dir_uri(&self) -> Result<ResourceUri, AppError> {
        uri_from_local_path(&self.root.join("data"))
    }
    fn cache_dir_uri(&self) -> Result<ResourceUri, AppError> {
        uri_from_local_path(&self.root.join("cache"))
    }
    fn plugin_dir_uri(&self) -> Result<ResourceUri, AppError> {
        uri_from_local_path(&self.root.join("plugins"))
    }
    fn log_dir_uri(&self) -> Result<ResourceUri, AppError> {
        uri_from_local_path(&self.root.join("logs"))
    }
    fn system_locale(&self) -> Option<String> {
        None
    }
    fn text_collator(&self, locale: &str) -> Option<Arc<dyn omniview_core::TextCollator>> {
        // The contract bridge orders text exactly as the desktop shell does.
        crate::collation::platform_collator(locale)
    }
    fn secure_store_get(&self, key: &str) -> Result<Option<String>, AppError> {
        Ok(self.secrets.lock().unwrap().get(key).cloned())
    }
    fn secure_store_set(&self, key: &str, value: &str) -> Result<(), AppError> {
        self.secrets
            .lock()
            .unwrap()
            .insert(key.into(), value.into());
        Ok(())
    }
    fn register_platform_vfs_providers(&self) -> Vec<Box<dyn VfsProvider>> {
        Vec::new()
    }
    fn bundled_resource_dir_uri(&self) -> Result<Option<ResourceUri>, AppError> {
        let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("resources");
        if dir.is_dir() {
            Ok(Some(uri_from_local_path(&dir)?))
        } else {
            Ok(None)
        }
    }
}
struct Sink;
impl EventSink for Sink {
    fn emit(&self, _: EngineEvent) {}
}

const SOURCE: &str = "2026-12-11T10:00:00Z INFO 中文🙂\n2026-12-11T10:00:01Z ERROR password=abc12345 failed\n2026-12-11T10:00:02Z WARN retry";

#[derive(Default)]
enum Pick {
    #[default]
    Save,
    Cancel,
    Source,
    WriteError,
    PickerError,
}

#[derive(Default)]
enum PrintPick {
    #[default]
    Print,
    Cancel,
    PrintError,
}

struct SandboxScrollDesk {
    notches: AtomicUsize,
}

impl SandboxScrollDesk {
    fn new() -> Self {
        Self {
            notches: AtomicUsize::new(0),
        }
    }
}

impl ScrollDesk for SandboxScrollDesk {
    fn look(&self, area: DesktopRect, pixels: &mut [u8]) -> Result<(), AppError> {
        let w = area.width().max(0) as usize;
        let h = area.height().max(0) as usize;
        let step = self.notches.load(Ordering::SeqCst).min(2);
        let shift = step * 24;
        for y in 0..h {
            let world_y = y + shift;
            for x in 0..w {
                let idx = (y * w + x) * 4;
                if idx + 4 > pixels.len() {
                    return Ok(());
                }
                pixels[idx] = ((world_y * 7) ^ (x * 3)) as u8;
                pixels[idx + 1] = ((world_y * 13) + (x & 7)) as u8;
                pixels[idx + 2] = ((world_y * 29) ^ (x * 5)) as u8;
                pixels[idx + 3] = 255;
            }
        }
        Ok(())
    }

    fn pointer_inside(&self, _area: DesktopRect) -> bool {
        true
    }

    fn wheel_down(&self) {
        self.notches.fetch_add(1, Ordering::SeqCst);
    }
}

#[derive(Default)]
enum FilePickMode {
    #[default]
    Picked,
    Cancel,
    PickerError,
}

struct SaveProbe {
    next: Pick,
    dialog: Value,
    att_next: Pick,
    att_dialog: Value,
    print_next: PrintPick,
    print_dialog: Value,
    attachment_temp_dirs: Mutex<HashMap<u64, Vec<PathBuf>>>,
    file_pick_next: FilePickMode,
    file_picks_next: FilePickMode,
    launch_uris: Mutex<Vec<String>>,
    remote_image_allowlist: Arc<RemoteImageAllowlist>,
    external_urls_opened: Vec<String>,
    revealed_targets: Vec<Value>,
    default_app_opened: Vec<String>,
    directory_watches: Vec<String>,
    window_minimized: bool,
    window_maximized: bool,
    window_always_on_top: bool,
    window_closed: bool,
    tray_active: bool,
    has_main_window: bool,
    window_hidden: bool,
    window_registry: WindowRegistry,
    handoff_payloads: HashMap<String, String>,
    tray_labels: Option<TrayLabels>,
    snapshot_overlay_active: bool,
    snapshot_overlay_visible: bool,
    snapshot_bounds: DesktopRect,
    snapshot_cursor: [i32; 2],
    snapshot_seq: u64,
    hotkey_status: GlobalHotkeyStatus,
    hotkey_conflict_next: bool,
    scroll_session: Option<ScrollSession>,
    scroll_controls: Option<DesktopRect>,
    scroll_notice: Option<DesktopRect>,
    scroll_save_cancel_next: bool,
    snapshot_events: Arc<Mutex<Vec<Value>>>,
    pending_snapshot_payload: Option<Vec<u8>>,
    clipboard_bitmap: Option<(u32, u32, usize)>,
    saved_png_bytes: Option<Vec<u8>>,
    png_save_cancel_next: bool,
    pinned_snapshots: Vec<Value>,
    update_check_next: Option<Result<UpdateCheckResult, AppError>>,
}

fn build_sandbox_frozen_frame(bounds: DesktopRect, cursor: [i32; 2]) -> Result<Vec<u8>, AppError> {
    let meta = CaptureMeta {
        origin: [bounds.left, bounds.top],
        monitors: vec![
            Monitor {
                rect: DesktopRect {
                    left: -1920,
                    top: 0,
                    right: 0,
                    bottom: 1080,
                },
                scale: 1.5,
                primary: false,
            },
            Monitor {
                rect: DesktopRect {
                    left: 0,
                    top: 0,
                    right: 1920,
                    bottom: 1080,
                },
                scale: 1.0,
                primary: true,
            },
        ],
        cursor,
        windows: vec![
            WindowNode {
                rect: DesktopRect {
                    left: -1800,
                    top: 40,
                    right: -100,
                    bottom: 900,
                },
                children: vec![WindowNode {
                    rect: DesktopRect {
                        left: -1780,
                        top: 80,
                        right: -200,
                        bottom: 300,
                    },
                    children: Vec::new(),
                }],
            },
            WindowNode {
                rect: DesktopRect {
                    left: 100,
                    top: 100,
                    right: 900,
                    bottom: 700,
                },
                children: Vec::new(),
            },
        ],
    };
    let meta_json = serde_json::to_vec(&meta).map_err(|e| AppError::internal(e.to_string()))?;
    let mut payload = new_frame_payload(4, 3, &meta_json)?;
    let pixels = frame_pixels_mut(&mut payload)?;
    for (idx, chunk) in pixels.as_chunks_mut::<4>().0.iter_mut().enumerate() {
        chunk[0] = ((idx * 23 + 11) & 0xff) as u8;
        chunk[1] = ((idx * 41 + 7) & 0xff) as u8;
        chunk[2] = ((idx * 59 + 3) & 0xff) as u8;
        chunk[3] = 255;
    }
    Ok(payload)
}

fn bytes_to_json_array(bytes: &[u8]) -> Value {
    Value::Array(bytes.iter().copied().map(Value::from).collect())
}

fn assemble_pdf(objects: &[Vec<u8>], extra_trailer: &str) -> Vec<u8> {
    let mut out = Vec::from(&b"%PDF-1.4\n%\xe2\xe3\xcf\xd3\n"[..]);
    let mut offsets = vec![0usize; objects.len() + 1];
    for (idx, body) in objects.iter().enumerate() {
        let id = idx + 1;
        offsets[id] = out.len();
        out.extend_from_slice(format!("{id} 0 obj\n").as_bytes());
        out.extend_from_slice(body);
        out.extend_from_slice(b"\nendobj\n");
    }
    let xref_pos = out.len();
    out.extend_from_slice(
        format!("xref\n0 {}\n0000000000 65535 f \n", objects.len() + 1).as_bytes(),
    );
    for &off in &offsets[1..] {
        out.extend_from_slice(format!("{off:010} 00000 n \n").as_bytes());
    }
    out.extend_from_slice(
        format!(
            "trailer\n<< /Size {} /Root 1 0 R{extra_trailer} >>\nstartxref\n{xref_pos}\n%%EOF\n",
            objects.len() + 1
        )
        .as_bytes(),
    );
    out
}

fn build_attachment_pdf() -> Vec<u8> {
    let payload = "invoice,amount\n中文-001,199.00\n";
    let page_stream = b"BT /F1 14 Tf 64 700 Td (Printable Contract PDF) Tj ET\n";
    let objects: Vec<Vec<u8>> = vec![
        b"<< /Type /Catalog /Pages 2 0 R /Names << /EmbeddedFiles 6 0 R >> >>".to_vec(),
        b"<< /Type /Pages /Count 1 /Kids [4 0 R] >>".to_vec(),
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>".to_vec(),
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents 5 0 R >>".to_vec(),
        [
            format!("<< /Length {} >>\nstream\n", page_stream.len()).as_bytes(),
            page_stream,
            b"\nendstream",
        ]
        .concat(),
        b"<< /Names [(invoice.csv) 7 0 R] >>".to_vec(),
        b"<< /Type /Filespec /F (../invoice.csv) /UF (../invoice.csv) /EF << /F 8 0 R >> >>".to_vec(),
        format!(
            "<< /Type /EmbeddedFile /Length {} >>\nstream\n{}\nendstream",
            payload.len(),
            payload
        )
        .into_bytes(),
        b"<< /Title (Attachment Print PDF) >>".to_vec(),
    ];
    assemble_pdf(&objects, " /Info 9 0 R")
}

// Deterministic RC4-40 PDF with empty user password and print bit cleared (P = -8).
const PRINT_RESTRICTED_PDF: &[u8] = b"%PDF-1.4\n%\xe2\xe3\xcf\xd3\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Count 1 /Kids [4 0 R] >>\nendobj\n3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n4 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents 5 0 R >>\nendobj\n5 0 obj\n<< /Length 79 >>\nstream\n\\6&\x11c\xe1|\x9cO8DZ\x08\xe7Dj.\xe2\xb1\xdc\x18\xf1f\\\x93\xda\xf6\xa2\x16\x9fY\xa8T:a\x0b\xb3\xe1~\xd7\xbf9)\x98\x05s\xce\xe9\xeat\"\xe6\xd9\xf9l\x86O\xd6\x94\x15\x06T\xe8\xcdW\x17N\xd6,\x8f\x84SSze\xb7o/\x96\nendstream\nendobj\n6 0 obj\n<< /Filter /Standard /V 1 /R 2 /O <C92422687FACEE686E373F10B5C7D04738053152F7E2EE30E11C69EC442576AB> /U <1BA5BB1A4D670A3032747DE776F2AA5DB896AA6FEFAE246FC869DB3D11803301> /P -8 >>\nendobj\nxref\n0 7\n0000000000 65535 f \n0000000015 00000 n \n0000000064 00000 n \n0000000121 00000 n \n0000000191 00000 n \n0000000317 00000 n \n0000000446 00000 n \ntrailer\n<< /Size 7 /Root 1 0 R /Encrypt 6 0 R /ID [<31DE3CBB7191B955547362DE70752F82> <31DE3CBB7191B955547362DE70752F82>] >>\nstartxref\n641\n%%EOF\n";

fn dispatch(
    engine: &OmniViewEngine,
    request: &Value,
    root: &Path,
    probe: &mut SaveProbe,
) -> Result<Value, AppError> {
    let args = request.get("args").cloned().unwrap_or(Value::Null);
    let invalid = |e| AppError::internal(format!("desktop_ipc_contract_args: {e}"));
    match request["command"].as_str().unwrap_or_default() {
        TextSaveExcerptArgs::COMMAND => {
            let args: TextSaveExcerptArgs = serde_json::from_value(args).map_err(invalid)?;
            let prepared = prepare_excerpt(engine, args)?;
            let response = prepared.save_with(|name, markdown| {
                probe.dialog = json!({ "default_name": name, "markdown": markdown });
                match std::mem::take(&mut probe.next) {
                    Pick::Save => Ok(Some(root.join("saved.txt"))),
                    Pick::Cancel => Ok(None),
                    Pick::Source => Ok(Some(root.join("source.log"))),
                    Pick::WriteError => Ok(Some(root.join("directory"))),
                    Pick::PickerError => Err(AppError::internal(
                        "save excerpt path: contract picker error",
                    )),
                }
            })?;
            serde_json::to_value(response).map_err(invalid)
        }
        // Test-only choices are fixed sandbox targets; no command accepts an output path.
        "contract.pick_save_target" => {
            probe.next = match args["choice"].as_str() {
                Some("save") => Pick::Save,
                Some("cancel") => Pick::Cancel,
                Some("source") => Pick::Source,
                Some("write_error") => Pick::WriteError,
                Some("picker_error") => Pick::PickerError,
                _ => return Err(AppError::internal("desktop_ipc_contract_target")),
            };
            probe.dialog = Value::Null;
            if root.join("saved.txt").exists() {
                fs::remove_file(root.join("saved.txt"))
                    .map_err(|e| AppError::internal(e.to_string()))?;
            }
            Ok(Value::Null)
        }
        "contract.inspect_save" => Ok(json!({
            "output": fs::read_to_string(root.join("saved.txt")).ok(),
            "source_unchanged": fs::read_to_string(root.join("source.log")).ok().as_deref() == Some(SOURCE),
            "dialog": probe.dialog,
        })),
        PdfAttachmentArgs::SAVE_COMMAND => {
            let args: PdfAttachmentArgs = serde_json::from_value(args).map_err(invalid)?;
            let next = std::mem::take(&mut probe.att_next);
            let saved = save_attachment_with(engine, args, |safe_name| {
                probe.att_dialog = json!({ "safe_name": safe_name });
                match next {
                    Pick::Save => Ok(Some(root.join("saved-attachment.bin"))),
                    Pick::Cancel => Ok(None),
                    Pick::Source => Ok(Some(root.join("attachment.pdf"))),
                    Pick::WriteError => Ok(Some(root.join("directory"))),
                    Pick::PickerError => Err(AppError::internal(
                        "save attachment path: contract picker error",
                    )),
                }
            })?;
            serde_json::to_value(saved).map_err(invalid)
        }
        PdfAttachmentArgs::OPEN_COMMAND => {
            let args: PdfAttachmentArgs = serde_json::from_value(args).map_err(invalid)?;
            let doc_id = args.doc_id;
            let (dir, uri) = open_attachment_in_dir(engine, args, &root.join("att-temp"))?;
            record_attachment_temp_dir(&probe.attachment_temp_dirs, doc_id, dir);
            serde_json::to_value(uri).map_err(invalid)
        }
        PdfPrintDocumentArgs::COMMAND => {
            let args: PdfPrintDocumentArgs = serde_json::from_value(args).map_err(invalid)?;
            let next = std::mem::take(&mut probe.print_next);
            let result = print_document_with(engine, args, |title, page_count, cur, render| {
                probe.print_dialog = json!({
                    "title": title,
                    "page_count": page_count,
                    "current_page": cur,
                });
                match next {
                    PrintPick::Cancel => Ok(PdfPrintResult {
                        printed: false,
                        pages_printed: 0,
                        restricted: false,
                    }),
                    PrintPick::PrintError => Err(AppError::internal("StartDocW failed")),
                    PrintPick::Print => {
                        let page_idx = cur.min(page_count.saturating_sub(1));
                        let raster = render(page_idx, 1200, &CancelToken::new())?;
                        probe.print_dialog["rendered"] = json!({
                            "width": raster.width,
                            "height": raster.height,
                            "bgra_len": raster.bgra.len(),
                        });
                        Ok(PdfPrintResult {
                            printed: true,
                            pages_printed: 1,
                            restricted: false,
                        })
                    }
                }
            })?;
            serde_json::to_value(result).map_err(invalid)
        }
        "contract.pick_attachment_target" => {
            probe.att_next = match args["choice"].as_str() {
                Some("save") => Pick::Save,
                Some("cancel") => Pick::Cancel,
                Some("write_error") => Pick::WriteError,
                Some("picker_error") => Pick::PickerError,
                _ => return Err(AppError::internal("desktop_ipc_contract_att_target")),
            };
            probe.att_dialog = Value::Null;
            if root.join("saved-attachment.bin").exists() {
                fs::remove_file(root.join("saved-attachment.bin"))
                    .map_err(|e| AppError::internal(e.to_string()))?;
            }
            Ok(Value::Null)
        }
        "contract.inspect_attachment" => {
            let temp_root = root.join("att-temp");
            let temp_entries = fs::read_dir(&temp_root)
                .ok()
                .map(|entries| {
                    entries
                        .filter_map(Result::ok)
                        .map(|e| e.file_name().to_string_lossy().into_owned())
                        .collect::<Vec<_>>()
                })
                .unwrap_or_default();
            Ok(json!({
                "output": fs::read_to_string(root.join("saved-attachment.bin")).ok(),
                "dialog": probe.att_dialog,
                "temp_entries": temp_entries,
            }))
        }
        "contract.pick_print_mode" => {
            probe.print_next = match args["choice"].as_str() {
                Some("print") => PrintPick::Print,
                Some("cancel") => PrintPick::Cancel,
                Some("print_error") => PrintPick::PrintError,
                _ => return Err(AppError::internal("desktop_ipc_contract_print_mode")),
            };
            probe.print_dialog = Value::Null;
            Ok(Value::Null)
        }
        "contract.inspect_print" => Ok(probe.print_dialog.clone()),
        omniview_engine::HISTORY_GET_COMMAND => {
            serde_json::to_value(engine.history_get()?).map_err(invalid)
        }
        omniview_engine::DocGetIdentityArgs::COMMAND => serde_json::to_value(
            engine.doc_get_identity_args(serde_json::from_value(args).map_err(invalid)?)?,
        )
        .map_err(invalid),
        DocOpenArgs::COMMAND => serde_json::to_value(
            engine.doc_open_args(serde_json::from_value(args).map_err(invalid)?)?,
        )
        .map_err(invalid),
        "doc_close" => {
            let doc_id = args["docId"]
                .as_u64()
                .ok_or_else(|| AppError::internal("desktop_ipc_contract_doc_id"))?;
            remove_attachment_temp_dirs(&probe.attachment_temp_dirs, Some(doc_id));
            engine.doc_close(doc_id)?;
            Ok(Value::Null)
        }
        PICK_FILE_URI_COMMAND => {
            let picked = match std::mem::take(&mut probe.file_pick_next) {
                FilePickMode::Picked => Some(root.join("source.log")),
                FilePickMode::Cancel => None,
                FilePickMode::PickerError => {
                    return Err(AppError::internal("dialog path: contract picker error"));
                }
            };
            serde_json::to_value(picked_path_to_uri(picked)?).map_err(invalid)
        }
        PICK_FILE_URIS_COMMAND => {
            let picked = match std::mem::take(&mut probe.file_picks_next) {
                FilePickMode::Picked => {
                    Some(vec![root.join("source.log"), root.join("attachment.pdf")])
                }
                FilePickMode::Cancel | FilePickMode::PickerError => None,
            };
            serde_json::to_value(picked_paths_to_uris(picked)).map_err(invalid)
        }
        PICK_DIRECTORY_URI_COMMAND => {
            serde_json::to_value(picked_path_to_uri(Some(root.to_path_buf()))?).map_err(invalid)
        }
        EDITOR_PICK_SAVE_URI_COMMAND => {
            let parsed: EditorPickSaveUriArgs = serde_json::from_value(args).map_err(invalid)?;
            serde_json::to_value(picked_path_to_uri(Some(root.join(parsed.default_name)))?)
                .map_err(invalid)
        }
        NOTES_PICK_EXPORT_OVNOTE_URI_COMMAND => {
            let parsed: NotesPickExportOvnoteUriArgs =
                serde_json::from_value(args).map_err(invalid)?;
            let name = parsed
                .default_name
                .unwrap_or_else(|| "canvas.ovnote".to_string());
            serde_json::to_value(picked_path_to_uri(Some(root.join(name)))?).map_err(invalid)
        }
        TAKE_LAUNCH_FILE_URI_COMMAND => {
            serde_json::to_value(take_launch_uri_slot(&probe.launch_uris)).map_err(invalid)
        }
        TAKE_LAUNCH_FILE_URIS_COMMAND => {
            serde_json::to_value(take_launch_uri_slots(&probe.launch_uris)).map_err(invalid)
        }
        OpenExternalUrlArgs::COMMAND => {
            let args: OpenExternalUrlArgs = serde_json::from_value(args).map_err(invalid)?;
            let safe_url = validate_external_url(&args.url)?;
            probe.external_urls_opened.push(safe_url);
            Ok(Value::Null)
        }
        RevealInFileManagerArgs::COMMAND => {
            let args: RevealInFileManagerArgs = serde_json::from_value(args).map_err(invalid)?;
            let target = match resolve_reveal_target(&args.uri)? {
                RevealTarget::SelectFile(path) => json!({
                    "kind": "select_file",
                    "name": path.file_name().and_then(|s| s.to_str()),
                }),
                RevealTarget::OpenDirectory(path) => json!({
                    "kind": "open_directory",
                    "name": path.file_name().and_then(|s| s.to_str()),
                }),
            };
            probe.revealed_targets.push(target);
            Ok(Value::Null)
        }
        ExplorerCopySystemPathArgs::COMMAND => {
            let args: ExplorerCopySystemPathArgs = serde_json::from_value(args).map_err(invalid)?;
            // Probe validates the host-boundary resolution without
            // touching the real clipboard or recording a bare path.
            let target = resolve_reveal_target(&args.uri)?;
            let name = match &target {
                RevealTarget::SelectFile(path) | RevealTarget::OpenDirectory(path) => path
                    .file_name()
                    .and_then(|s| s.to_str())
                    .map(str::to_string),
            };
            probe.revealed_targets.push(json!({
                "kind": "copy_system_path",
                "name": name,
            }));
            Ok(Value::Null)
        }
        ExplorerWatchDirectoryArgs::COMMAND => {
            let args: ExplorerWatchDirectoryArgs = serde_json::from_value(args).map_err(invalid)?;
            // Only the decision is checked here; dir_watch tests cover the notifications.
            let watchable = !args.watch_id.is_empty()
                && matches!(
                    resolve_reveal_target(&args.uri)?,
                    RevealTarget::OpenDirectory(_)
                );
            if watchable {
                probe.directory_watches.push(args.watch_id);
            }
            Ok(json!(watchable))
        }
        ExplorerUnwatchDirectoryArgs::COMMAND => {
            let args: ExplorerUnwatchDirectoryArgs =
                serde_json::from_value(args).map_err(invalid)?;
            probe.directory_watches.retain(|id| *id != args.watch_id);
            Ok(Value::Null)
        }
        EXPLORER_PASTED_LOCATION_COMMAND => {
            // The sandbox never reads the real clipboard.
            let text = format!("\"{}\"\r\n", root.join("source.log").display());
            Ok(json!(resolve_pasted_location(&text)?))
        }
        ExplorerWriteOsFileClipboardArgs::COMMAND => {
            let args: ExplorerWriteOsFileClipboardArgs =
                serde_json::from_value(args).map_err(invalid)?;
            let _ = (args.uris, args.is_cut);
            Ok(Value::Null)
        }
        EXPLORER_READ_OS_FILE_CLIPBOARD_COMMAND => Ok(Value::Null),
        OpenWithDefaultAppArgs::COMMAND => {
            let args: OpenWithDefaultAppArgs = serde_json::from_value(args).map_err(invalid)?;
            let path = resolve_default_open_target(&args.uri)?;
            let name = path
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or_default()
                .to_string();
            probe.default_app_opened.push(name);
            Ok(Value::Null)
        }
        WINDOW_MINIMIZE_COMMAND => {
            probe.window_minimized = true;
            Ok(Value::Null)
        }
        WINDOW_TOGGLE_MAXIMIZE_COMMAND => {
            probe.window_maximized = !probe.window_maximized;
            Ok(Value::Bool(probe.window_maximized))
        }
        WindowSetAlwaysOnTopArgs::COMMAND => {
            let args: WindowSetAlwaysOnTopArgs = serde_json::from_value(args).map_err(invalid)?;
            if !probe.has_main_window {
                return Err(AppError::internal("main_window_unavailable"));
            }
            probe.window_always_on_top = args.enabled;
            Ok(Value::Bool(probe.window_always_on_top))
        }
        WINDOW_CLOSE_COMMAND => {
            remove_attachment_temp_dirs(&probe.attachment_temp_dirs, None);
            probe.window_closed = true;
            Ok(Value::Null)
        }
        WINDOW_HIDE_TO_TRAY_COMMAND => {
            if !probe.tray_active || !probe.has_main_window {
                return Ok(Value::Bool(false));
            }
            probe.window_always_on_top = false;
            probe.window_hidden = true;
            Ok(Value::Bool(true))
        }
        // Browser journeys share a separate headless Engine. Use the same registry as the
        // shell for binding, merging and destroy, without constructing any native windows.
        "contract.bind_window_doc" => {
            let id = args["windowId"].as_str().unwrap_or_default();
            let doc_id = args["docId"]
                .as_u64()
                .ok_or_else(|| AppError::internal("missing docId"))?;
            Ok(json!(probe.window_registry.track_doc(id, doc_id)))
        }
        "contract.save_window" => {
            let id = args["windowId"].as_str().unwrap_or_default();
            let save = serde_json::from_value(args["save"].clone()).map_err(invalid)?;
            let merged = probe.window_registry.save_window(id, save)?;
            serde_json::to_value(merged).map_err(|e| AppError::internal(e.to_string()))
        }
        "contract.destroy_window" => {
            let id = args["windowId"].as_str().unwrap_or_default();
            let registry = &mut probe.window_registry;
            let docs = registry.docs_for_window(id);
            registry.unregister_window(id);
            Ok(json!({"docs": docs, "save": registry.merged_workspace()?}))
        }
        WindowClaimTabArgs::COMMAND => {
            let args: WindowClaimTabArgs = serde_json::from_value(args).map_err(invalid)?;
            let epoch = probe
                .window_registry
                .claim_tab(&args.window_id, &args.tab_key);
            Ok(json!(epoch))
        }
        WindowDetachTabArgs::COMMAND => {
            let args: WindowDetachTabArgs = serde_json::from_value(args).map_err(invalid)?;
            if args.screen_x.is_some_and(|x| !x.is_finite())
                || args.screen_y.is_some_and(|y| !y.is_finite())
            {
                return Err(AppError::internal("invalid_window_position"));
            }
            let handoff = probe
                .window_registry
                .begin_detach(&args.source_window_id, &args.tab_key, args.doc_id)
                .map_err(AppError::internal)?;
            if let Some(payload) = args.payload_json {
                probe
                    .handoff_payloads
                    .insert(handoff.token.clone(), payload);
            }
            serde_json::to_value(handoff).map_err(|e| AppError::internal(e.to_string()))
        }
        WindowAcceptHandoffArgs::COMMAND => {
            let args: WindowAcceptHandoffArgs = serde_json::from_value(args).map_err(invalid)?;
            let handoff = probe
                .window_registry
                .accept_handoff(&args.token, &args.target_window_id)
                .map_err(AppError::internal)?;
            serde_json::to_value(handoff).map_err(|e| AppError::internal(e.to_string()))
        }
        WindowTakeHandoffPayloadArgs::COMMAND => {
            let args: WindowTakeHandoffPayloadArgs =
                serde_json::from_value(args).map_err(invalid)?;
            let payload = probe.handoff_payloads.remove(&args.token);
            serde_json::to_value(payload).map_err(|e| AppError::internal(e.to_string()))
        }
        WindowRollbackHandoffArgs::COMMAND => {
            let args: WindowRollbackHandoffArgs = serde_json::from_value(args).map_err(invalid)?;
            probe.handoff_payloads.remove(&args.token);
            let handoff = probe.window_registry.rollback_handoff(&args.token);
            serde_json::to_value(handoff).map_err(|e| AppError::internal(e.to_string()))
        }
        WindowCheckWriteGuardArgs::COMMAND => {
            let args: WindowCheckWriteGuardArgs = serde_json::from_value(args).map_err(invalid)?;
            Ok(Value::Bool(probe.window_registry.check_write_guard(
                &args.window_id,
                &args.tab_key,
                args.epoch,
                args.seq,
            )))
        }
        WindowUpdateDemandArgs::COMMAND => {
            let args: WindowUpdateDemandArgs = serde_json::from_value(args).map_err(invalid)?;
            let demand = probe.window_registry.update_window_demand(
                &args.window_id,
                args.focused_doc_id,
                args.visible_doc_ids,
            );
            serde_json::to_value(demand).map_err(|e| AppError::internal(e.to_string()))
        }
        TraySetLabelsArgs::COMMAND => {
            let args: TraySetLabelsArgs = serde_json::from_value(args).map_err(invalid)?;
            probe.tray_active = true;
            probe.tray_labels = Some(args.labels);
            Ok(Value::Null)
        }
        TRAY_DESTROY_COMMAND => {
            probe.tray_active = false;
            Ok(Value::Null)
        }
        TRAY_DEFER_QUIT_COMMAND => Ok(Value::Null),
        WINDOW_REQUEST_QUIT_COMMAND => Ok(json!(false)),
        WindowReportQuitReadyArgs::COMMAND => {
            let args: WindowReportQuitReadyArgs = serde_json::from_value(args).map_err(invalid)?;
            let _ = args.accepted;
            Ok(json!(false))
        }
        RemoteImageAllowHostArgs::COMMAND => {
            let args: RemoteImageAllowHostArgs = serde_json::from_value(args).map_err(invalid)?;
            probe
                .remote_image_allowlist
                .allow(args.doc_id, &args.host)?;
            Ok(Value::Null)
        }
        RemoteImageRevokeDocArgs::COMMAND => {
            let args: RemoteImageRevokeDocArgs = serde_json::from_value(args).map_err(invalid)?;
            probe.remote_image_allowlist.revoke_doc(args.doc_id);
            Ok(Value::Null)
        }
        APP_CHECK_UPDATE_COMMAND => {
            let result = probe.update_check_next.take().unwrap_or_else(|| {
                Ok(UpdateCheckResult {
                    status: UpdateCheckStatus::UpToDate,
                    current_version: env!("CARGO_PKG_VERSION").to_string(),
                    latest_version: Some(env!("CARGO_PKG_VERSION").to_string()),
                    release_url: Some(
                        "https://github.com/zgy520/omniview/releases/latest".to_string(),
                    ),
                    published_at: None,
                    notes_excerpt: None,
                })
            })?;
            serde_json::to_value(result).map_err(invalid)
        }
        "contract.set_update_check" => {
            let mode = args
                .get("mode")
                .and_then(Value::as_str)
                .unwrap_or("up_to_date");
            probe.update_check_next = Some(match mode {
                "update_available" => Ok(UpdateCheckResult {
                    status: UpdateCheckStatus::UpdateAvailable,
                    current_version: env!("CARGO_PKG_VERSION").to_string(),
                    latest_version: Some("9.9.9".to_string()),
                    release_url: Some(
                        "https://github.com/zgy520/omniview/releases/tag/v9.9.9".to_string(),
                    ),
                    published_at: Some("2026-12-20T10:00:00Z".to_string()),
                    notes_excerpt: Some("Contract test release notes.".to_string()),
                }),
                "up_to_date" => Ok(UpdateCheckResult {
                    status: UpdateCheckStatus::UpToDate,
                    current_version: env!("CARGO_PKG_VERSION").to_string(),
                    latest_version: Some(env!("CARGO_PKG_VERSION").to_string()),
                    release_url: Some(
                        "https://github.com/zgy520/omniview/releases/latest".to_string(),
                    ),
                    published_at: None,
                    notes_excerpt: None,
                }),
                "unsupported" => Ok(UpdateCheckResult {
                    status: UpdateCheckStatus::Unsupported,
                    current_version: env!("CARGO_PKG_VERSION").to_string(),
                    latest_version: None,
                    release_url: None,
                    published_at: None,
                    notes_excerpt: None,
                }),
                "error" => Err(AppError::internal("update_check_network_failed")),
                _ => return Err(AppError::internal("desktop_ipc_contract_update_mode")),
            });
            Ok(Value::Null)
        }
        "contract.set_launch_uri" => {
            let uri = match args.get("uri") {
                Some(Value::String(s)) => vec![s.clone()],
                Some(Value::Null) | None => Vec::new(),
                _ => return Err(AppError::internal("desktop_ipc_contract_launch_uri")),
            };
            *probe.launch_uris.lock().unwrap() = uri;
            Ok(Value::Null)
        }
        "contract.set_file_picker" => {
            let parse = |key: &str| match args.get(key).and_then(Value::as_str) {
                Some("picked") | None => Ok(FilePickMode::Picked),
                Some("cancel") => Ok(FilePickMode::Cancel),
                Some("error") => Ok(FilePickMode::PickerError),
                _ => Err(AppError::internal("desktop_ipc_contract_picker_mode")),
            };
            if args.get("single").is_some() {
                probe.file_pick_next = parse("single")?;
            }
            if args.get("multi").is_some() {
                probe.file_picks_next = parse("multi")?;
            }
            Ok(Value::Null)
        }
        "contract.set_shell_state" => {
            if let Some(v) = args.get("trayActive").and_then(Value::as_bool) {
                probe.tray_active = v;
            }
            if let Some(v) = args.get("hasMainWindow").and_then(Value::as_bool) {
                probe.has_main_window = v;
            }
            if let Some(v) = args.get("maximized").and_then(Value::as_bool) {
                probe.window_maximized = v;
            }
            Ok(Value::Null)
        }
        "contract.inspect_shell" => Ok(json!({
            "external_urls_opened": probe.external_urls_opened,
            "revealed_targets": probe.revealed_targets,
            "default_app_opened": probe.default_app_opened,
            "directory_watches": probe.directory_watches,
            "window_minimized": probe.window_minimized,
            "window_maximized": probe.window_maximized,
            "window_always_on_top": probe.window_always_on_top,
            "window_closed": probe.window_closed,
            "tray_active": probe.tray_active,
            "window_hidden": probe.window_hidden,
            "tray_labels": probe.tray_labels,
        })),
        "contract.emit_desktop_events" => {
            let uri = uri_from_local_path(&root.join("source.log"))?
                .as_str()
                .to_string();
            Ok(json!({
                "events": [
                    {
                        "channel": EVENT_ENGINE_EVENT,
                        "payload": EngineEvent::PluginDownloadProgress {
                            plugin_id: "omniview.viewer.ocr".into(),
                            received_bytes: 640,
                            total_bytes: Some(1000),
                        },
                    },
                    {
                        "channel": EVENT_OPEN_EXTERNAL_URI,
                        "payload": uri,
                    },
                    {
                        "channel": EVENT_DIRECTORY_CHANGED,
                        "payload": "watch-1",
                    },
                    {
                        "channel": EVENT_DRAG_STATE,
                        "payload": true,
                    },
                    {
                        "channel": EVENT_CLOSE_REQUESTED,
                        "payload": Value::Null,
                    },
                    {
                        "channel": EVENT_QUIT_REQUESTED,
                        "payload": Value::Null,
                    },
                    {
                        "channel": EVENT_QUIT_CANCELLED,
                        "payload": Value::Null,
                    },
                ]
            }))
        }
        TRIGGER_SYSTEM_SNAPSHOT_COMMAND => {
            if probe.snapshot_overlay_active && probe.snapshot_overlay_visible {
                return Ok(Value::Null);
            }
            probe.snapshot_overlay_active = true;
            probe.snapshot_seq += 1;
            probe.pending_snapshot_payload = Some(build_sandbox_frozen_frame(
                probe.snapshot_bounds,
                probe.snapshot_cursor,
            )?);
            probe.snapshot_events.lock().unwrap().push(json!({
                "channel": EVENT_SCREEN_SNAPSHOT_READY,
                "payload": probe.snapshot_seq,
            }));
            Ok(Value::Null)
        }
        SHOW_SNAPSHOT_OVERLAY_COMMAND => {
            if probe.snapshot_overlay_active {
                probe.snapshot_overlay_visible = true;
            }
            Ok(Value::Null)
        }
        CLOSE_SNAPSHOT_OVERLAY_COMMAND => {
            probe.scroll_session = None;
            probe.snapshot_overlay_active = false;
            probe.snapshot_overlay_visible = false;
            probe.scroll_controls = None;
            probe.scroll_notice = None;
            probe.pending_snapshot_payload = None;
            Ok(Value::Null)
        }
        SnapshotNudgeCursorArgs::COMMAND => {
            let args: SnapshotNudgeCursorArgs = serde_json::from_value(args).map_err(invalid)?;
            if probe.snapshot_overlay_active {
                probe.snapshot_cursor = nudged_position(
                    probe.snapshot_cursor,
                    args.dx,
                    args.dy,
                    probe.snapshot_bounds,
                );
            }
            Ok(Value::Null)
        }
        SNAPSHOT_HOTKEY_STATUS_COMMAND => {
            serde_json::to_value(&probe.hotkey_status).map_err(invalid)
        }
        SnapshotSetHotkeyArgs::COMMAND => {
            let args: SnapshotSetHotkeyArgs = serde_json::from_value(args).map_err(invalid)?;
            let parsed = parse_hotkey(&args.shortcut).map_err(AppError::internal)?;
            let status = match parsed {
                Some(hotkey) => {
                    let conflict = probe.hotkey_conflict_next;
                    GlobalHotkeyStatus {
                        shortcut: hotkey.canonical,
                        enabled: true,
                        registered: !conflict,
                        conflict,
                        supported: true,
                    }
                }
                None => GlobalHotkeyStatus {
                    shortcut: String::new(),
                    enabled: false,
                    registered: false,
                    conflict: false,
                    supported: true,
                },
            };
            let stored = if status.enabled {
                status.shortcut.clone()
            } else {
                "off".to_string()
            };
            probe.hotkey_status = status.clone();
            let _ = engine.prefs_set(SNAPSHOT_HOTKEY_PREF_KEY, Value::String(stored));
            serde_json::to_value(status).map_err(invalid)
        }
        SnapshotScrollStartArgs::COMMAND => {
            let args: SnapshotScrollStartArgs = serde_json::from_value(args).map_err(invalid)?;
            if !probe.snapshot_overlay_active {
                return Err(AppError::internal("no capture is open"));
            }
            probe.scroll_session = None;
            probe.scroll_notice = None;
            probe.scroll_controls = args.controls.map(desktop_rect);
            let sink = Arc::clone(&probe.snapshot_events);
            let session = ScrollSession::start(
                desktop_rect(args.rect),
                false,
                Box::new(SandboxScrollDesk::new()),
                Box::new(move |progress| {
                    sink.lock().unwrap().push(json!({
                        "channel": SCROLL_PROGRESS_EVENT,
                        "payload": progress,
                    }));
                }),
            )?;
            let progress = session.progress()?;
            probe.scroll_session = Some(session);
            serde_json::to_value(progress).map_err(invalid)
        }
        SnapshotScrollNoticeArgs::COMMAND => {
            let args: SnapshotScrollNoticeArgs = serde_json::from_value(args).map_err(invalid)?;
            if probe.scroll_session.is_none() {
                return Err(AppError::internal("no scroll capture is under way"));
            }
            probe.scroll_notice = args.rect.map(desktop_rect);
            Ok(Value::Null)
        }
        SnapshotScrollRunArgs::COMMAND => {
            let args: SnapshotScrollRunArgs = serde_json::from_value(args).map_err(invalid)?;
            let session = probe
                .scroll_session
                .as_ref()
                .ok_or_else(|| AppError::internal("no scroll capture is under way"))?;
            let progress = session.set_running(args.running)?;
            serde_json::to_value(progress).map_err(invalid)
        }
        SnapshotScrollFinishArgs::COMMAND => {
            let args: SnapshotScrollFinishArgs = serde_json::from_value(args).map_err(invalid)?;
            match args.action.as_str() {
                "cancel" => {
                    probe.scroll_session = None;
                    Ok(Value::Bool(true))
                }
                "copy" => {
                    let session = probe
                        .scroll_session
                        .take()
                        .ok_or_else(|| AppError::internal("no scroll capture is under way"))?;
                    session.finish()?;
                    Ok(Value::Bool(true))
                }
                "save" => {
                    {
                        let session = probe
                            .scroll_session
                            .as_ref()
                            .ok_or_else(|| AppError::internal("no scroll capture is under way"))?;
                        session.set_running(false)?;
                    }
                    if probe.scroll_save_cancel_next {
                        probe.scroll_save_cancel_next = false;
                        return Ok(Value::Bool(false));
                    }
                    let session = probe.scroll_session.take().unwrap();
                    session.finish()?;
                    Ok(Value::Bool(true))
                }
                _ => Err(AppError::internal("unknown way to finish a scroll capture")),
            }
        }
        "contract.set_snapshot_state" => {
            if let Some(v) = args.get("hotkeyConflict").and_then(Value::as_bool) {
                probe.hotkey_conflict_next = v;
            }
            if let Some(v) = args.get("scrollSaveCancel").and_then(Value::as_bool) {
                probe.scroll_save_cancel_next = v;
            }
            if let Some(v) = args.get("pngSaveCancel").and_then(Value::as_bool) {
                probe.png_save_cancel_next = v;
            }
            if let Ok(cursor) = serde_json::from_value::<[i32; 2]>(args["cursor"].clone()) {
                probe.snapshot_cursor = cursor;
            }
            if let Ok(bounds) = serde_json::from_value::<[i32; 4]>(args["bounds"].clone()) {
                probe.snapshot_bounds = desktop_rect(bounds);
            }
            Ok(Value::Null)
        }
        "contract.take_snapshot_events" => {
            let events = std::mem::take(&mut *probe.snapshot_events.lock().unwrap());
            Ok(json!({ "events": events }))
        }
        "contract.inspect_snapshot" => Ok(json!({
            "overlay_active": probe.snapshot_overlay_active,
            "overlay_visible": probe.snapshot_overlay_visible,
            "cursor": probe.snapshot_cursor,
            "seq": probe.snapshot_seq,
            "scroll_active": probe.scroll_session.is_some(),
            "scroll_controls": probe.scroll_controls.map(|r| [r.left, r.top, r.right, r.bottom]),
            "scroll_notice": probe.scroll_notice.map(|r| [r.left, r.top, r.right, r.bottom]),
            "hotkey_pref": engine.prefs_get(SNAPSHOT_HOTKEY_PREF_KEY)?,
            "pending_snapshot_present": probe.pending_snapshot_payload.is_some(),
            "clipboard_bitmap": probe.clipboard_bitmap,
            "saved_png_len": probe.saved_png_bytes.as_ref().map(Vec::len),
            "pinned_snapshots": probe.pinned_snapshots,
        })),
        TAKE_PENDING_SCREEN_SNAPSHOT_COMMAND => {
            let payload = probe.pending_snapshot_payload.take().unwrap_or_default();
            Ok(bytes_to_json_array(&payload))
        }
        SnapshotScrollPreviewArgs::COMMAND => {
            let args: SnapshotScrollPreviewArgs = serde_json::from_value(args).map_err(invalid)?;
            let session = probe
                .scroll_session
                .as_ref()
                .ok_or_else(|| AppError::internal("no scroll capture is under way"))?;
            let preview = session.preview(args.max_width.min(1024), args.max_height.min(4096))?;
            let Some((width, height, rgba)) = preview else {
                return Ok(Value::Array(Vec::new()));
            };
            let mut payload = new_frame_payload(width, height, &[])?;
            frame_pixels_mut(&mut payload)?.copy_from_slice(&rgba);
            Ok(bytes_to_json_array(&payload))
        }
        COPY_SNAPSHOT_TO_CLIPBOARD_COMMAND => {
            let body = tauri::ipc::InvokeBody::Json(args);
            let bytes = extract_binary_request_body(&body)?;
            let (width, height, rgba) = decode_bitmap_payload(&bytes)?;
            probe.clipboard_bitmap = Some((width, height, rgba.len()));
            Ok(Value::Null)
        }
        SAVE_SNAPSHOT_PNG_COMMAND => {
            let body = tauri::ipc::InvokeBody::Json(args);
            let png_bytes = extract_binary_request_body(&body)?;
            if png_bytes.len() < 8 || &png_bytes[..4] != b"\x89PNG" {
                return Err(AppError::internal("invalid PNG payload"));
            }
            if probe.png_save_cancel_next {
                probe.png_save_cancel_next = false;
                return Ok(Value::Bool(false));
            }
            probe.saved_png_bytes = Some(png_bytes.into_owned());
            Ok(Value::Bool(true))
        }
        PIN_SNAPSHOT_COMMAND => {
            let body = tauri::ipc::InvokeBody::Json(args);
            let bytes = extract_binary_request_body(&body)?;
            let frame = split_frame_payload(&bytes)?;
            let placement = parse_pin_request(frame.meta)?;
            probe.pinned_snapshots.push(json!({
                "width": frame.width,
                "height": frame.height,
                "rgba_len": frame.rgba.len(),
                "placement": placement,
            }));
            Ok(Value::Null)
        }
        _ => Err(AppError::unsupported_action(
            "desktop-contract",
            "unknown-command",
        )),
    }
}

fn serve() -> Result<(), Box<dyn Error>> {
    let sandbox = Sandbox::new()?;
    for dir in ["data", "cache", "plugins", "logs", "directory"] {
        fs::create_dir(sandbox.0.join(dir))?;
    }
    fs::write(sandbox.0.join("source.log"), SOURCE)?;
    fs::write(sandbox.0.join("attachment.pdf"), build_attachment_pdf())?;
    fs::write(sandbox.0.join("restricted.pdf"), PRINT_RESTRICTED_PDF)?;
    fs::write(sandbox.0.join("evil.exe"), b"MZ-not-runnable")?;
    let engine = omniview_wiring::create_desktop_engine(
        Arc::new(Host {
            root: sandbox.0.clone(),
            secrets: Mutex::new(HashMap::new()),
        }),
        Arc::new(Sink),
    )?;
    let mut probe = SaveProbe {
        next: Pick::Save,
        dialog: Value::Null,
        att_next: Pick::Save,
        att_dialog: Value::Null,
        print_next: PrintPick::Print,
        print_dialog: Value::Null,
        attachment_temp_dirs: Mutex::new(HashMap::new()),
        file_pick_next: FilePickMode::Picked,
        file_picks_next: FilePickMode::Picked,
        launch_uris: Mutex::new(Vec::new()),
        remote_image_allowlist: Arc::new(RemoteImageAllowlist::new()),
        external_urls_opened: Vec::new(),
        revealed_targets: Vec::new(),
        default_app_opened: Vec::new(),
        directory_watches: Vec::new(),
        window_minimized: false,
        window_maximized: false,
        window_always_on_top: false,
        window_closed: false,
        tray_active: false,
        has_main_window: true,
        window_hidden: false,
        window_registry: WindowRegistry::new(),
        handoff_payloads: HashMap::new(),
        tray_labels: None,
        snapshot_overlay_active: false,
        snapshot_overlay_visible: false,
        snapshot_bounds: DesktopRect {
            left: -1920,
            top: 0,
            right: 1920,
            bottom: 1080,
        },
        snapshot_cursor: [-1900, 20],
        snapshot_seq: 0,
        hotkey_status: GlobalHotkeyStatus {
            shortcut: DEFAULT_SNAPSHOT_HOTKEY.to_string(),
            enabled: true,
            registered: true,
            conflict: false,
            supported: true,
        },
        hotkey_conflict_next: false,
        scroll_session: None,
        scroll_controls: None,
        scroll_notice: None,
        scroll_save_cancel_next: false,
        snapshot_events: Arc::new(Mutex::new(Vec::new())),
        pending_snapshot_payload: None,
        clipboard_bitmap: None,
        saved_png_bytes: None,
        png_save_cancel_next: false,
        pinned_snapshots: Vec::new(),
        update_check_next: None,
    };
    let stdout = io::stdout();
    let mut out = stdout.lock();
    writeln!(
        out,
        "{}",
        json!({
            "ready": true,
            "fixtures": {
                "logs": uri_from_local_path(&sandbox.0.join("source.log"))?,
                "directory": uri_from_local_path(&sandbox.0.join("directory"))?,
                "missingInsideDirectory": uri_from_local_path(&sandbox.0.join("directory").join("missing.txt"))?,
                "missingRoot": uri_from_local_path(&sandbox.0.join("missing-dir").join("missing.txt"))?,
                "pdfAttachment": uri_from_local_path(&sandbox.0.join("attachment.pdf"))?,
                "pdfPrintRestricted": uri_from_local_path(&sandbox.0.join("restricted.pdf"))?,
                "blockedExe": uri_from_local_path(&sandbox.0.join("evil.exe"))?,
            }
        })
    )?;
    out.flush()?;
    for line in io::stdin().lock().lines() {
        let request: Value = serde_json::from_str(&line?)?;
        let response = match dispatch(&engine, &request, &sandbox.0, &mut probe) {
            Ok(value) => json!({ "id": request["id"], "ok": true, "value": value }),
            Err(error) => json!({ "id": request["id"], "ok": false, "error": error }),
        };
        writeln!(out, "{response}")?;
        out.flush()?;
    }
    drop(engine);
    Ok(())
}

pub fn run() -> Result<(), Box<dyn Error>> {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../src/generated/desktop");
    match std::env::args().nth(1).as_deref() {
        Some("--write") => export_at(false, &root),
        Some("--check") => export_at(true, &root),
        Some("--serve") => serve(),
        _ => Err("usage: ipc_desktop_contract --write | --check | --serve".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detached_workspace_survives_reordered_commits_and_restart() {
        use omniview_engine::WorkspaceSaveArgs;
        let sandbox = Sandbox::new().unwrap();
        for dir in ["data", "cache", "plugins", "logs"] {
            fs::create_dir(sandbox.0.join(dir)).unwrap();
        }
        let start = || {
            omniview_wiring::create_desktop_engine(
                Arc::new(Host {
                    root: sandbox.0.clone(),
                    secrets: Mutex::new(HashMap::new()),
                }),
                Arc::new(Sink),
            )
            .unwrap()
        };
        let engine = start();
        let mut registry = WindowRegistry::new();
        let epoch = engine.history_get().unwrap().restore_epoch;
        let a = "file:///D:/first.txt";
        let b = "file:///D:/second.txt";
        let save = |seq, uris: &[&str]| WorkspaceSaveArgs {
            restore_epoch: epoch,
            seq,
            snapshot: json!({"open_uris":uris,"active_uri":uris.first(),"pinned_uris":[uris[0]]}),
        };
        let initial = registry
            .save_window("main", save(1, &[a, b]))
            .unwrap()
            .unwrap();
        assert!(engine.workspace_save(initial).unwrap());
        registry.register_window("win-1");
        let stale = registry
            .save_window("win-1", save(2, &[b]))
            .unwrap()
            .unwrap();
        let current = registry
            .save_window("main", save(2, &[a]))
            .unwrap()
            .unwrap();
        assert!(engine.workspace_save(current).unwrap());
        assert!(!engine.workspace_save(stale).unwrap());
        drop(engine);
        let reopened = start();
        let actual = reopened.prefs_get("workspace_session").unwrap().unwrap();
        assert_eq!(
            actual,
            json!({"open_uris":[a,b],"active_uri":b,"pinned_uris":[a,b]})
        );
        let folder = "file:///D:/notes/";
        let note = "note://019bab16-d9d6-7000-8000-000000000001";
        let draft = "draft://019bab16-d9d6-7000-8000-000000000002";
        let mixed = json!({
            "open_uris":[note,a,draft,note], "active_uri":folder, "pinned_uris":[note],
            "directory_tabs":[{"uri":folder,"index":1,"pinned":true}]
        });
        let mut registry = WindowRegistry::new();
        let saved = registry
            .save_window(
                "main",
                WorkspaceSaveArgs {
                    restore_epoch: reopened.history_get().unwrap().restore_epoch,
                    seq: 1,
                    snapshot: mixed.clone(),
                },
            )
            .unwrap()
            .unwrap();
        assert!(reopened.workspace_save(saved).unwrap());
        drop(reopened);
        assert_eq!(start().prefs_get("workspace_session").unwrap(), Some(mixed));
    }

    /// The collation of the operating system reaches the table sort through the host port.
    #[cfg(target_os = "windows")]
    #[test]
    fn csv_text_sort_uses_the_platform_collation_of_the_requested_locale() {
        let sandbox = Sandbox::new().unwrap();
        for dir in ["data", "cache", "plugins", "logs"] {
            fs::create_dir(sandbox.0.join(dir)).unwrap();
        }
        // By code point: 中 (U+4E2D) < 波 (U+6CE2) < 阿 (U+963F), and "Item1" < "item10" < "item2".
        let table = sandbox.0.join("names.csv");
        fs::write(
            &table,
            "id,name\n1,\u{4e2d}\n2,\u{963f}\n3,\u{6ce2}\n4,item10\n5,item2\n6,Item1\n",
        )
        .unwrap();
        let engine = omniview_wiring::create_desktop_engine(
            Arc::new(Host {
                root: sandbox.0.clone(),
                secrets: Mutex::new(HashMap::new()),
            }),
            Arc::new(Sink),
        )
        .unwrap();
        let uri = uri_from_local_path(&table).unwrap();
        let doc = engine.doc_open(uri.as_str()).unwrap();
        let sorted_ids = |locale: Value| {
            let meta = engine
                .doc_invoke(
                    doc.doc_id,
                    "text.csv_window",
                    json!({
                        "start": 0, "source_line": null, "count": 16, "delimiter": ",",
                        "filter": "", "sort_col": 1, "sort_dir": "asc", "has_header": true,
                        "collation_locale": locale,
                    }),
                    0,
                )
                .unwrap();
            assert_eq!(meta["sort_status"], "applied");
            let asset = engine
                .read_doc_asset(
                    doc.doc_id,
                    &format!("csv-window/{}", meta["asset_id"].as_str().unwrap()),
                    None,
                    0,
                )
                .unwrap();
            let body: Value = serde_json::from_slice(&asset.bytes).unwrap();
            let ids: Vec<String> = body["rows"]
                .as_array()
                .unwrap()
                .iter()
                .map(|row| row["cells"][0].as_str().unwrap().to_string())
                .collect();
            (ids, meta["collation"].clone())
        };

        // Latin before Han, digit runs by value, case ignored; Han by pinyin: 阿 波 中.
        let (ids, collation) = sorted_ids(json!("zh-CN"));
        assert_eq!(ids, ["6", "5", "4", "2", "3", "1"]);
        assert_eq!(collation, "platform");

        // A locale the system does not know falls back to the built-in order, and says so.
        let (ids, collation) = sorted_ids(json!("xx-not-a-locale-zz"));
        assert_eq!(collation, "fallback");
        assert_eq!(ids, ["6", "5", "4", "1", "3", "2"]);

        // A malformed locale is rejected rather than passed to the system.
        assert!(engine
            .doc_invoke(
                doc.doc_id,
                "text.csv_window",
                json!({
                    "start": 0, "source_line": null, "count": 16, "delimiter": ",",
                    "filter": "", "sort_col": 1, "sort_dir": "asc",
                    "collation_locale": "en_US.UTF-8",
                }),
                0,
            )
            .is_err());
        engine.doc_close(doc.doc_id).unwrap();
    }

    /// How long a text sort of a large table takes with the collation of the operating system,
    /// next to the built-in fallback, asked for the way the table view asks.
    ///
    /// `OV_BENCH_CSV_FILE` names a table with the columns `id,score,region,name,amount`, as
    /// written by `tests/bench/text_search_csv_bench.py`.
    #[cfg(target_os = "windows")]
    #[test]
    #[ignore = "manual benchmark; needs OV_BENCH_CSV_FILE"]
    fn bench_csv_text_sort_with_platform_collation() {
        use std::time::{Duration, Instant};
        let table = PathBuf::from(std::env::var("OV_BENCH_CSV_FILE").expect("OV_BENCH_CSV_FILE"));
        let sandbox = Sandbox::new().unwrap();
        for dir in ["data", "cache", "plugins", "logs"] {
            fs::create_dir(sandbox.0.join(dir)).unwrap();
        }
        let engine = omniview_wiring::create_desktop_engine(
            Arc::new(Host {
                root: sandbox.0.clone(),
                secrets: Mutex::new(HashMap::new()),
            }),
            Arc::new(Sink),
        )
        .unwrap();
        let uri = uri_from_local_path(&table).unwrap();
        let doc = engine.doc_open(uri.as_str()).unwrap();
        let request = |extra: Value| -> Value {
            let mut payload = json!({
                "start": 0, "source_line": null, "count": 64, "delimiter": ",", "filter": "",
                "has_header": true,
            });
            for (key, value) in extra.as_object().unwrap() {
                payload[key] = value.clone();
            }
            engine
                .doc_invoke(doc.doc_id, "text.csv_window", payload, 0)
                .unwrap()
        };
        while request(json!({}))["complete"] != true {}

        let mut report = serde_json::Map::new();
        for (label, locale) in [
            ("fallback", "xx-not-a-locale-zz"),
            ("en", "en"),
            ("zh_cn", "zh-CN"),
        ] {
            for (column, col) in [("repeated_text", 2), ("distinct_text", 3)] {
                let args =
                    json!({ "sort_col": col, "sort_dir": "asc", "collation_locale": locale });
                let started = Instant::now();
                let meta = loop {
                    let meta = request(args.clone());
                    if meta["sort_status"] != "pending" {
                        break meta;
                    }
                    assert!(started.elapsed() < Duration::from_secs(180));
                    std::thread::sleep(Duration::from_millis(2));
                };
                let ms = (started.elapsed().as_secs_f64() * 100_000.0).round() / 100.0;
                report.insert(format!("{label}_{column}_sort_ms"), json!(ms));
                report.insert(
                    format!("{label}_{column}_sort_status"),
                    meta["sort_status"].clone(),
                );
                report.insert(
                    format!("{label}_{column}_collation"),
                    meta["collation"].clone(),
                );
            }
        }
        engine.doc_close(doc.doc_id).unwrap();
        println!("OV_CSV_COLLATION_BENCH_JSON={}", Value::Object(report));
    }

    /// A 2x2 RGBA PNG.
    #[cfg(target_os = "windows")]
    const TINY_PNG: &[u8] = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x02\x00\x00\x00\x02\x08\x06\x00\x00\x00r\xb6\r$\x00\x00\x00\x12IDATx\x9cc\xf8\xcf\xc0\xd0\xc0\xf0\x1f\x0c!\x0c\x00<_\x06\xfbC\x98B>\x00\x00\x00\x00IEND\xaeB`\x82";

    /// The collation of the operating system reaches the order of an album through the host
    /// port.
    #[cfg(target_os = "windows")]
    #[test]
    fn image_sibling_order_uses_the_platform_collation_of_the_requested_locale() {
        let sandbox = Sandbox::new().unwrap();
        for dir in ["data", "cache", "plugins", "logs", "album"] {
            fs::create_dir(sandbox.0.join(dir)).unwrap();
        }
        let album = sandbox.0.join("album");
        // By code point: 中 (U+4E2D) < 波 (U+6CE2) < 阿 (U+963F), and "Item1" < "item10" < "item2".
        for name in [
            "\u{4e2d}.png",
            "\u{963f}.png",
            "\u{6ce2}.png",
            "item10.png",
            "item2.png",
            "Item1.png",
        ] {
            fs::write(album.join(name), TINY_PNG).unwrap();
        }
        let engine = omniview_wiring::create_desktop_engine(
            Arc::new(Host {
                root: sandbox.0.clone(),
                secrets: Mutex::new(HashMap::new()),
            }),
            Arc::new(Sink),
        )
        .unwrap();
        let uri = uri_from_local_path(&album.join("item2.png")).unwrap();
        let doc = engine.doc_open(uri.as_str()).unwrap();
        let window = |locale: &str| {
            engine.doc_invoke(
                doc.doc_id,
                "image.sibling_window",
                json!({ "sort": "name", "locale": locale, "radius": 10, "refresh": false }),
                0,
            )
        };
        let order = |locale: &str| {
            let window = window(locale).unwrap();
            let names: Vec<String> = window["items"]
                .as_array()
                .unwrap()
                .iter()
                .map(|item| item["display_name"].as_str().unwrap().to_string())
                .collect();
            assert_eq!(
                names[window["current"].as_u64().unwrap() as usize],
                "item2.png"
            );
            (names, window["collation"].clone())
        };

        // Latin before Han, digit runs by value, case ignored; Han by pinyin: 阿 波 中.
        let (names, collation) = order("zh-CN");
        assert_eq!(
            names,
            [
                "Item1.png",
                "item2.png",
                "item10.png",
                "\u{963f}.png",
                "\u{6ce2}.png",
                "\u{4e2d}.png"
            ]
        );
        assert_eq!(collation, "platform");

        // A locale the system does not know falls back to the built-in order, and says so.
        let (names, collation) = order("xx-not-a-locale-zz");
        assert_eq!(collation, "fallback");
        assert_eq!(
            names,
            [
                "Item1.png",
                "item2.png",
                "item10.png",
                "\u{4e2d}.png",
                "\u{6ce2}.png",
                "\u{963f}.png"
            ]
        );

        // A malformed locale is rejected rather than passed to the system.
        assert!(window("en_US.UTF-8").is_err());
        engine.doc_close(doc.doc_id).unwrap();
    }

    /// How long the first window of a large album takes with the collation of the operating
    /// system, and the order of its names in each language once the directory is listed.
    ///
    /// `OV_BENCH_ALBUM_DIR` names an album written by `tests/bench/image_sibling_bench.py`.
    #[cfg(target_os = "windows")]
    #[test]
    #[ignore = "manual benchmark; needs OV_BENCH_ALBUM_DIR"]
    fn bench_image_sibling_order_with_platform_collation() {
        use std::time::Instant;
        let album = PathBuf::from(std::env::var("OV_BENCH_ALBUM_DIR").expect("OV_BENCH_ALBUM_DIR"));
        let images = fs::read_dir(&album).unwrap().count();
        let sandbox = Sandbox::new().unwrap();
        for dir in ["data", "cache", "plugins", "logs"] {
            fs::create_dir(sandbox.0.join(dir)).unwrap();
        }
        let engine = omniview_wiring::create_desktop_engine(
            Arc::new(Host {
                root: sandbox.0.clone(),
                secrets: Mutex::new(HashMap::new()),
            }),
            Arc::new(Sink),
        )
        .unwrap();
        let middle = album.join(format!("IMG_{}.png", images / 2));
        let doc = engine
            .doc_open(uri_from_local_path(&middle).unwrap().as_str())
            .unwrap();
        let mut report = serde_json::Map::new();
        report.insert("images".into(), json!(images));
        // The first request scans the directory; the later ones only order its names.
        for (label, locale) in [
            ("first_window_en_ms", "en"),
            ("order_fallback_ms", "xx-not-a-locale-zz"),
            ("order_zh_cn_ms", "zh-CN"),
            ("order_de_ms", "de"),
        ] {
            let started = Instant::now();
            let window = engine
                .doc_invoke(
                    doc.doc_id,
                    "image.sibling_window",
                    json!({ "sort": "name", "locale": locale, "radius": 200, "refresh": false }),
                    0,
                )
                .unwrap();
            let ms = (started.elapsed().as_secs_f64() * 100_000.0).round() / 100.0;
            assert_eq!(window["total"], json!(images));
            assert_eq!(window["current"], json!(images / 2));
            report.insert(label.into(), json!(ms));
            report.insert(
                label.replace("_ms", "_collation"),
                window["collation"].clone(),
            );
        }
        engine.doc_close(doc.doc_id).unwrap();
        println!("OV_IMAGE_COLLATION_BENCH_JSON={}", Value::Object(report));
    }

    #[test]
    fn check_detects_missing_changed_and_obsolete_outputs_without_writing() {
        let sandbox = Sandbox::new().unwrap();
        let root = sandbox.0.join("generated");
        assert!(export_at(true, &root).is_err());
        assert!(!root.exists());
        export_at(false, &root).unwrap();
        export_at(true, &root).unwrap();
        let path = root.join("text.ts");
        let original = fs::read_to_string(&path).unwrap();
        let stale = original.replace("saved: boolean", "saved: string");
        assert_ne!(stale, original);
        fs::write(&path, &stale).unwrap();
        assert!(export_at(true, &root).is_err());
        assert_eq!(fs::read_to_string(&path).unwrap(), stale);
        fs::write(&path, original.replace('\n', "\r\n")).unwrap();
        export_at(true, &root).unwrap();
        fs::write(root.join("obsolete.ts"), "old").unwrap();
        assert!(export_at(true, &root).is_err());
        assert_eq!(fs::read_to_string(root.join("obsolete.ts")).unwrap(), "old");
    }

    #[test]
    fn shell_input_keeps_flat_names_required_fields_and_optional_json() {
        let base = json!({ "docId": 1, "source": "bookmarks", "bookmarkLines": [0], "sanitize": true, "maxLines": 10000, "defaultName": "sample.log" });
        let omitted: TextSaveExcerptArgs = serde_json::from_value(base.clone()).unwrap();
        assert!(omitted.options.is_none());
        let mut explicit = base.clone();
        explicit["options"] = Value::Null;
        assert!(serde_json::from_value::<TextSaveExcerptArgs>(explicit)
            .unwrap()
            .options
            .is_none());
        for field in [
            "docId",
            "bookmarkLines",
            "sanitize",
            "maxLines",
            "defaultName",
        ] {
            let mut missing = base.clone();
            missing.as_object_mut().unwrap().remove(field);
            assert!(
                serde_json::from_value::<TextSaveExcerptArgs>(missing).is_err(),
                "{field}"
            );
            let mut null = base.clone();
            null[field] = Value::Null;
            assert!(
                serde_json::from_value::<TextSaveExcerptArgs>(null).is_err(),
                "{field}"
            );
        }
        let mut wrong_case = base.clone();
        wrong_case.as_object_mut().unwrap().remove("docId");
        wrong_case["doc_id"] = json!(1);
        assert!(serde_json::from_value::<TextSaveExcerptArgs>(wrong_case).is_err());
        // The shell forwards arbitrary JSON; enum/default validation belongs to the extension.
        let mut opaque = base;
        opaque["source"] = json!([false]);
        opaque["options"] = json!({ "format": "invalid" });
        assert!(serde_json::from_value::<TextSaveExcerptArgs>(opaque).is_ok());
    }

    #[test]
    fn shell_pdf_commands_keep_camel_case_required_fields_and_non_null_results() {
        let att: PdfAttachmentArgs =
            serde_json::from_value(json!({ "docId": 7, "index": 0 })).unwrap();
        assert_eq!((att.doc_id, att.index), (7, 0));
        assert!(
            serde_json::from_value::<PdfAttachmentArgs>(json!({ "doc_id": 7, "index": 0 }))
                .is_err()
        );
        assert!(serde_json::from_value::<PdfAttachmentArgs>(json!({ "docId": 7 })).is_err());
        assert!(
            serde_json::from_value::<PdfAttachmentArgs>(json!({ "docId": 7, "index": -1 }))
                .is_err()
        );

        let print_args: PdfPrintDocumentArgs =
            serde_json::from_value(json!({ "docId": 7, "currentPage": 2 })).unwrap();
        assert_eq!((print_args.doc_id, print_args.current_page), (7, 2));
        assert!(serde_json::from_value::<PdfPrintDocumentArgs>(
            json!({ "docId": 7, "current_page": 2 })
        )
        .is_err());
        assert!(serde_json::from_value::<PdfPrintDocumentArgs>(json!({ "docId": 7 })).is_err());

        let print_res = serde_json::to_value(PdfPrintResult {
            printed: false,
            pages_printed: 0,
            restricted: true,
        })
        .unwrap();
        assert_eq!(
            print_res,
            json!({ "printed": false, "pages_printed": 0, "restricted": true })
        );
    }

    #[test]
    fn shell_system_commands_enforce_args_and_round_trip_tray_labels() {
        let ext: OpenExternalUrlArgs =
            serde_json::from_value(json!({ "url": "https://omniview.dev/docs" })).unwrap();
        assert_eq!(ext.url, "https://omniview.dev/docs");
        assert!(serde_json::from_value::<OpenExternalUrlArgs>(json!({})).is_err());

        let rev: RevealInFileManagerArgs =
            serde_json::from_value(json!({ "uri": "file:///C:/test/doc.pdf" })).unwrap();
        assert_eq!(rev.uri, "file:///C:/test/doc.pdf");
        assert!(serde_json::from_value::<RevealInFileManagerArgs>(json!({ "uri": null })).is_err());

        let def_open: OpenWithDefaultAppArgs =
            serde_json::from_value(json!({ "uri": "file:///C:/test/doc.docx" })).unwrap();
        assert_eq!(def_open.uri, "file:///C:/test/doc.docx");
        assert!(serde_json::from_value::<OpenWithDefaultAppArgs>(json!({ "uri": null })).is_err());

        let labels_args: TraySetLabelsArgs = serde_json::from_value(json!({
            "labels": {
                "tooltip": "OmniView",
                "open": "Open",
                "snapshot": "Snapshot",
                "quit": "Quit",
            }
        }))
        .unwrap();
        assert_eq!(labels_args.labels.quit, "Quit");
        assert!(serde_json::from_value::<TraySetLabelsArgs>(json!({
            "labels": { "tooltip": "OmniView" }
        }))
        .is_err());
    }

    #[test]
    fn shell_snapshot_control_commands_enforce_args_and_scroll_progress_shape() {
        let start_omitted: SnapshotScrollStartArgs =
            serde_json::from_value(json!({ "rect": [-1920, 10, -1000, 600] })).unwrap();
        assert_eq!(start_omitted.rect, [-1920, 10, -1000, 600]);
        assert!(start_omitted.controls.is_none());

        let start_null: SnapshotScrollStartArgs =
            serde_json::from_value(json!({ "rect": [0, 0, 400, 300], "controls": null })).unwrap();
        assert!(start_null.controls.is_none());

        let start_with_controls: SnapshotScrollStartArgs = serde_json::from_value(json!({
            "rect": [0, 0, 400, 300],
            "controls": [10, 20, 110, 50],
        }))
        .unwrap();
        assert_eq!(start_with_controls.controls, Some([10, 20, 110, 50]));
        assert!(serde_json::from_value::<SnapshotScrollStartArgs>(json!({})).is_err());

        let notice_omitted: SnapshotScrollNoticeArgs = serde_json::from_value(json!({})).unwrap();
        assert!(notice_omitted.rect.is_none());
        let notice_null: SnapshotScrollNoticeArgs =
            serde_json::from_value(json!({ "rect": null })).unwrap();
        assert!(notice_null.rect.is_none());
        let notice_rect: SnapshotScrollNoticeArgs =
            serde_json::from_value(json!({ "rect": [10, 20, 30, 40] })).unwrap();
        assert_eq!(notice_rect.rect, Some([10, 20, 30, 40]));

        let finish: SnapshotScrollFinishArgs =
            serde_json::from_value(json!({ "action": "copy" })).unwrap();
        assert_eq!(finish.action, "copy");
        assert!(serde_json::from_value::<SnapshotScrollFinishArgs>(json!({})).is_err());

        let hotkey = serde_json::to_value(GlobalHotkeyStatus {
            shortcut: DEFAULT_SNAPSHOT_HOTKEY.to_string(),
            enabled: true,
            registered: false,
            conflict: true,
            supported: true,
        })
        .unwrap();
        assert_eq!(
            hotkey,
            json!({
                "shortcut": "Alt+Shift+S",
                "enabled": true,
                "registered": false,
                "conflict": true,
                "supported": true,
            })
        );

        let progress = serde_json::to_value(ScrollProgress {
            state: ScrollPhase::AtEnd,
            manual: false,
            width: 320,
            height: 960,
            revision: 4,
        })
        .unwrap();
        assert_eq!(
            progress,
            json!({
                "state": "at_end",
                "manual": false,
                "width": 320,
                "height": 960,
                "revision": 4,
            })
        );
    }

    #[test]
    fn shell_snapshot_binary_metadata_matches_wire_contract() {
        let preview_args: SnapshotScrollPreviewArgs =
            serde_json::from_value(json!({ "maxWidth": 480, "maxHeight": 960 })).unwrap();
        assert_eq!(
            (preview_args.max_width, preview_args.max_height),
            (480, 960)
        );
        assert!(serde_json::from_value::<SnapshotScrollPreviewArgs>(json!({
            "max_width": 480,
            "max_height": 960,
        }))
        .is_err());

        let frame_bytes = build_sandbox_frozen_frame(
            DesktopRect {
                left: -1920,
                top: 0,
                right: 1920,
                bottom: 1080,
            },
            [-100, 50],
        )
        .unwrap();
        let parts = split_frame_payload(&frame_bytes).unwrap();
        assert_eq!((parts.width, parts.height, parts.rgba.len()), (4, 3, 48));
        let meta_val: Value = serde_json::from_slice(parts.meta).unwrap();
        assert_eq!(meta_val["origin"], json!([-1920, 0]));
        assert_eq!(meta_val["monitors"][0]["scale"], json!(1.5));
        assert_eq!(
            meta_val["windows"][0]["c"][0]["r"],
            json!([-1780, 80, -200, 300])
        );
        // Leaf window omits `c` due to `skip_serializing_if = "Vec::is_empty"`.
        assert!(meta_val["windows"][1].get("c").is_none());

        let placement: PinRequest = serde_json::from_value(json!({
            "x": -300,
            "y": 120,
            "labels": {
                "copy": "Copy",
                "saveAs": "Save As...",
                "close": "Close",
                "closeAll": "Close All",
                "restoreSize": "Restore 100%",
            }
        }))
        .unwrap();
        assert_eq!((placement.x, placement.y), (-300, 120));
        assert_eq!(placement.labels.save_as, "Save As...");
        assert!(serde_json::from_value::<PinRequest>(json!({
            "x": 0,
            "y": 0,
            "labels": { "copy": "Copy", "save_as": "Save As..." }
        }))
        .is_err());
    }
}
