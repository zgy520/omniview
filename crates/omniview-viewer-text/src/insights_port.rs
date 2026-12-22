use crate::{TextDocumentInfo, TextLineSlice, TextViewportResponse};
use omniview_core::{AppError, CancelToken, InvokeContext, ResourceHandle};
use std::sync::Arc;

/// Read-only bridge exposed by [`crate::TextViewerSession`] to pluggable text extensions
/// (such as `omniview-ext-text-insights`) without exposing private storage internals.
pub trait TextSessionBridge: Send + Sync {
    fn handle(&self) -> Arc<dyn ResourceHandle>;
    fn info(&self) -> TextDocumentInfo;
    fn mime_or_ext(&self) -> &str;
    /// Borrows small-file bytes zero-copy when the session is backed by in-memory small storage.
    /// Returns `true` if small storage was used, `false` if the document uses large streaming storage.
    fn with_small_bytes(&self, f: &mut dyn FnMut(&[u8], &str, u64)) -> bool;
    fn ensure_total_lines(&self, max_needed: Option<u64>) -> Result<u64, AppError>;
    /// Bounded, cancellable index advance (LOG-14 reverse first segment
    /// must not synchronously scan 32 MiB without a cancel channel).
    fn ensure_total_lines_cancellable(
        &self,
        _cancel: &CancelToken,
        _budget_bytes: u64,
    ) -> Result<u64, AppError> {
        self.ensure_total_lines(None)
    }
    fn line_start_offset(&self, line_number: u64) -> Result<u64, AppError>;
    fn read_lines_by_numbers(
        &self,
        line_numbers: &[u64],
        col_start: usize,
        max_cols: usize,
    ) -> Result<Vec<TextLineSlice>, AppError>;
    fn read_lines_at_offsets(
        &self,
        specs: &[(u64, u64)],
        col_start: usize,
        max_cols: usize,
    ) -> Result<Vec<TextLineSlice>, AppError>;
    fn read_viewport(
        &self,
        start_line: u64,
        line_count: usize,
        col_start: usize,
        max_cols: usize,
    ) -> Result<TextViewportResponse, AppError>;
}

/// Optional pluggable extension port for log filtering, histograms, minimap, JSON lazy tree, and excerpt reports.
/// `omniview-viewer-text` has zero dependency on any concrete implementation of this port.
pub trait TextInsightsPort: Send + Sync {
    fn on_encoding_changed(&self, bridge: &dyn TextSessionBridge) -> Result<(), AppError>;
    fn on_tail_reset(&self, bridge: &dyn TextSessionBridge) -> Result<(), AppError>;
    fn on_tail_appended(
        &self,
        bridge: &dyn TextSessionBridge,
        old_total_lines: u64,
    ) -> Result<(), AppError>;
    fn current_filtered_total(&self) -> Option<u64>;
    fn invoke(
        self: Arc<Self>,
        bridge: Arc<dyn TextSessionBridge>,
        action: &str,
        payload: serde_json::Value,
        ctx: &InvokeContext<'_>,
    ) -> Result<serde_json::Value, AppError>;
}

/// Factory injected into [`crate::TextViewerProvider`] by composition roots to instantiate per-session insights.
pub trait TextInsightsFactory: Send + Sync {
    fn create(&self) -> Arc<dyn TextInsightsPort>;
}
