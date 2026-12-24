//! Shared document command arguments. The shell and contract runner use the same thin adapters.
use super::{DocBookmarkItem, OmniViewEngine, ProviderInvokeArgs, SessionDemand};
use omniview_core::{
    AnchorCoordinate, AppError, EntitlementStatus, PluginStatus, RecentFileSummary, ResourceStatus,
};
use serde::{Deserialize, Serialize};

pub const HISTORY_GET_COMMAND: &str = "history_get";

#[derive(Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct DocGetIdentityArgs {
    pub doc_id: u64,
}
impl DocGetIdentityArgs {
    pub const COMMAND: &'static str = "doc_get_identity";
}

#[derive(Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct DocGetResourceStatusArgs {
    pub doc_id: u64,
    pub request_id: u64,
}
impl DocGetResourceStatusArgs {
    pub const COMMAND: &'static str = "doc_get_resource_status";
}

#[derive(Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct DocIdentity {
    pub doc_id: u64,
    pub file_id: String,
    pub canonical_key: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct HistoryState {
    pub record_recent_files: bool,
    pub restore_session: bool,
    pub recent_epoch: u64,
    pub restore_epoch: u64,
    pub workspace_seq: u64,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct OpenHistory {
    pub recent_epoch: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ipc-contract", ts(optional))]
    pub restore_epoch: Option<u64>,
    /// Explorer spacebar preview (OPEN-03): isolated open that never writes
    /// recent files, bindings, reading state or bookmarks.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ipc-contract", ts(optional))]
    pub preview: Option<bool>,
}

#[derive(Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct HistoryApplyArgs {
    pub expected_recent_epoch: u64,
    pub expected_restore_epoch: u64,
    pub change: omniview_core::HistoryChange,
}
impl HistoryApplyArgs {
    pub const COMMAND: &'static str = "history_apply";
}

#[derive(Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceSaveArgs {
    pub restore_epoch: u64,
    pub seq: u64,
    pub snapshot: serde_json::Value,
}
impl WorkspaceSaveArgs {
    pub const COMMAND: &'static str = "workspace_save";
}

#[derive(Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct DocSetActiveArgs {
    #[cfg_attr(feature = "ipc-contract", ts(optional = nullable))]
    pub doc_id: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ipc-contract", ts(optional = nullable))]
    pub visible_doc_ids: Option<Vec<u64>>,
    /// EXP-08 preview demand tier; absent keeps previous preview demand.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ipc-contract", ts(optional = nullable))]
    pub preview_doc_ids: Option<Vec<u64>>,
}
impl DocSetActiveArgs {
    pub const COMMAND: &'static str = "doc_set_active";
}

#[derive(Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct DocCloseArgs {
    pub doc_id: u64,
}
impl DocCloseArgs {
    pub const COMMAND: &'static str = "doc_close";
}

pub const DOC_BEGIN_READING_EPOCH_COMMAND: &str = "doc_begin_reading_epoch";

#[derive(Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct DocSaveReadingStateArgs {
    pub doc_id: u64,
    pub order: omniview_core::ReadingOrder,
    #[cfg_attr(feature = "ipc-contract", ts(optional = nullable))]
    pub anchor: Option<AnchorCoordinate>,
    pub zoom_scale: f64,
    #[cfg_attr(feature = "ipc-contract", ts(optional = nullable))]
    pub view_state: Option<serde_json::Value>,
}
impl DocSaveReadingStateArgs {
    pub const COMMAND: &'static str = "doc_save_reading_state";
}

#[derive(Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct DocListRecentArgs {
    #[cfg_attr(feature = "ipc-contract", ts(optional = nullable))]
    pub limit: Option<usize>,
}
impl DocListRecentArgs {
    pub const COMMAND: &'static str = "doc_list_recent";
}

#[derive(Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct DocRemoveRecentArgs {
    pub uri: String,
}
impl DocRemoveRecentArgs {
    pub const COMMAND: &'static str = "doc_remove_recent";
}

pub const DOC_CLEAR_RECENT_COMMAND: &str = "doc_clear_recent";

#[derive(Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct DocListBookmarksArgs {
    pub doc_id: u64,
}
impl DocListBookmarksArgs {
    pub const COMMAND: &'static str = "doc_list_bookmarks";
}

#[derive(Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct DocApplyBookmarkIntentArgs {
    pub doc_id: u64,
    pub expected_file_id: String,
    pub content_generation: u64,
    pub intent: omniview_core::BookmarkIntent,
}
impl DocApplyBookmarkIntentArgs {
    pub const COMMAND: &'static str = "doc_apply_bookmark_intent";
}

#[derive(Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct DocUpsertBookmarkArgs {
    pub doc_id: u64,
    #[cfg_attr(feature = "ipc-contract", ts(optional = nullable))]
    pub bookmark_id: Option<String>,
    pub title: String,
    pub anchor: AnchorCoordinate,
}
impl DocUpsertBookmarkArgs {
    pub const COMMAND: &'static str = "doc_upsert_bookmark";
}

#[derive(Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct DocDeleteBookmarkArgs {
    pub doc_id: u64,
    pub bookmark_id: String,
}
impl DocDeleteBookmarkArgs {
    pub const COMMAND: &'static str = "doc_delete_bookmark";
}

#[derive(Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct DocClearBookmarksArgs {
    pub doc_id: u64,
}
impl DocClearBookmarksArgs {
    pub const COMMAND: &'static str = "doc_clear_bookmarks";
}

#[derive(Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct RequestCancelArgs {
    pub request_id: u64,
}
impl RequestCancelArgs {
    pub const COMMAND: &'static str = "request_cancel";
}

#[derive(Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct PrefsGetArgs {
    pub key: String,
}
impl PrefsGetArgs {
    pub const COMMAND: &'static str = "prefs_get";
}

#[derive(Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct PrefsSetArgs {
    pub key: String,
    pub value: serde_json::Value,
}
impl PrefsSetArgs {
    pub const COMMAND: &'static str = "prefs_set";
}

#[derive(Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct EntitlementApplyTokenArgs {
    pub token_json: String,
}
impl EntitlementApplyTokenArgs {
    pub const COMMAND: &'static str = "entitlement_apply_token";
}

pub const ENTITLEMENT_STATUS_COMMAND: &str = "entitlement_status";
pub const ENTITLEMENT_CLEAR_TOKEN_COMMAND: &str = "entitlement_clear_token";
pub const AD_SLOT_CONFIG_COMMAND: &str = "ad_slot_config";

#[derive(Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct PluginStatusArgs {
    pub plugin_id: String,
}
impl PluginStatusArgs {
    pub const COMMAND: &'static str = "plugin_status";
}

#[derive(Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct PluginInstallArgs {
    pub plugin_id: String,
    #[cfg_attr(feature = "ipc-contract", ts(optional = nullable))]
    pub local_source_uri: Option<String>,
}
impl PluginInstallArgs {
    pub const COMMAND: &'static str = "plugin_install";
}

impl OmniViewEngine {
    pub fn doc_get_identity_args(
        &self,
        args: DocGetIdentityArgs,
    ) -> Result<Option<DocIdentity>, AppError> {
        self.doc_get_identity(args.doc_id)
    }

    pub fn doc_get_resource_status_args(
        &self,
        args: DocGetResourceStatusArgs,
    ) -> Result<ResourceStatus, AppError> {
        self.doc_get_resource_status(args.doc_id, args.request_id)
    }

    pub fn doc_set_active_args(&self, args: DocSetActiveArgs) {
        // Preview-only demand report (EXP-08): formal demand is kept
        // exactly as it was instead of being cleared by the null focus.
        if args.preview_doc_ids.is_some() && args.doc_id.is_none() && args.visible_doc_ids.is_none()
        {
            self.apply_session_demand(SessionDemand {
                focused_doc_id: self.active_doc_id(),
                visible_doc_ids: self.visible_doc_ids(),
                preview_doc_ids: args.preview_doc_ids,
            });
            return;
        }
        let visible_doc_ids = args
            .visible_doc_ids
            .unwrap_or_else(|| args.doc_id.into_iter().collect());
        self.apply_session_demand(SessionDemand {
            focused_doc_id: args.doc_id,
            visible_doc_ids,
            preview_doc_ids: args.preview_doc_ids,
        });
    }

    pub fn doc_close_args(&self, args: DocCloseArgs) -> Result<(), AppError> {
        self.doc_close(args.doc_id)
    }

    pub fn doc_save_reading_state_args(
        &self,
        args: DocSaveReadingStateArgs,
    ) -> Result<(), AppError> {
        self.doc_save_reading_state(
            args.doc_id,
            args.order,
            args.anchor,
            args.zoom_scale,
            args.view_state,
        )
    }

    pub fn doc_list_recent_args(
        &self,
        args: DocListRecentArgs,
    ) -> Result<Vec<RecentFileSummary>, AppError> {
        self.doc_list_recent(args.limit.unwrap_or(12))
    }

    pub fn doc_list_bookmarks_args(
        &self,
        args: DocListBookmarksArgs,
    ) -> Result<Vec<DocBookmarkItem>, AppError> {
        self.doc_list_bookmarks(args.doc_id)
    }

    pub fn doc_remove_recent_args(&self, args: DocRemoveRecentArgs) -> Result<(), AppError> {
        self.doc_remove_recent(&args.uri)
    }

    pub fn doc_upsert_bookmark_args(
        &self,
        args: DocUpsertBookmarkArgs,
    ) -> Result<DocBookmarkItem, AppError> {
        self.doc_upsert_bookmark(args.doc_id, args.bookmark_id, args.title, args.anchor)
    }

    pub fn doc_delete_bookmark_args(&self, args: DocDeleteBookmarkArgs) -> Result<bool, AppError> {
        self.doc_delete_bookmark(args.doc_id, args.bookmark_id)
    }

    pub fn doc_clear_bookmarks_args(&self, args: DocClearBookmarksArgs) -> Result<usize, AppError> {
        self.doc_clear_bookmarks(args.doc_id)
    }

    pub fn request_cancel_args(&self, args: RequestCancelArgs) {
        self.request_cancel(args.request_id);
    }

    pub fn provider_invoke_args(
        &self,
        args: ProviderInvokeArgs,
    ) -> Result<serde_json::Value, AppError> {
        self.provider_invoke(
            &args.viewer_kind,
            &args.action,
            args.payload.unwrap_or(serde_json::Value::Null),
            args.request_id.unwrap_or(0),
        )
    }

    pub fn prefs_get_args(
        &self,
        args: PrefsGetArgs,
    ) -> Result<Option<serde_json::Value>, AppError> {
        self.prefs_get(&args.key)
    }

    pub fn prefs_set_args(&self, args: PrefsSetArgs) -> Result<(), AppError> {
        self.prefs_set(&args.key, args.value)
    }

    pub fn entitlement_apply_token_args(
        &self,
        args: EntitlementApplyTokenArgs,
    ) -> Result<EntitlementStatus, AppError> {
        self.entitlement_apply_token(&args.token_json)
    }

    pub fn plugin_status_args(&self, args: PluginStatusArgs) -> PluginStatus {
        self.plugin_status(&args.plugin_id)
    }

    pub fn plugin_install_args(&self, args: PluginInstallArgs) -> Result<PluginStatus, AppError> {
        self.plugin_install(&args.plugin_id, args.local_source_uri.as_deref())
    }
}
