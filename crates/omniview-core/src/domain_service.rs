use crate::{AppError, CancelToken};

/// Context passed to a [`DomainService`] action invocation.
pub struct DomainInvokeContext<'a> {
    pub request_id: u64,
    pub cancel: &'a CancelToken,
}

/// Polymorphic domain-service contract allowing microkernel extensions (File Management,
/// Lightweight Editing, Notes/Canvas, Knowledge Base, AI, Plugins) to dispatch commands
/// through the single `domain_invoke` / `domain_invoke_binary` outlet without growing
/// the desktop shell or C ABI surface for every new feature.
pub trait DomainService: Send + Sync {
    /// Unique lowercase identifier for this domain (e.g. `"knowledge"`, `"ai"`).
    fn domain_id(&self) -> &'static str;

    /// Optional list of supported action names for discovery and diagnostics.
    fn supported_actions(&self) -> &'static [&'static str] {
        &[]
    }

    /// Dispatches a JSON command belonging to this domain.
    fn invoke(
        &self,
        action: &str,
        payload: serde_json::Value,
        ctx: &DomainInvokeContext<'_>,
    ) -> Result<serde_json::Value, AppError>;

    /// Dispatches a zero-Base64 binary command belonging to this domain.
    fn invoke_binary(
        &self,
        action: &str,
        _header: serde_json::Value,
        _bytes: &[u8],
        _ctx: &DomainInvokeContext<'_>,
    ) -> Result<serde_json::Value, AppError> {
        Err(AppError::unsupported_operation(&format!(
            "{}.{action}",
            self.domain_id()
        )))
    }
}
