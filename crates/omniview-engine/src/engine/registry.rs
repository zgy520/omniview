use crate::sniff::{extract_extension, read_probe, DetectedFormat, PROBE_BYTES};
use omniview_core::{AppError, DocumentProvider, ResourceHandle};
use std::sync::Arc;

/// Pure microkernel provider registry with zero compile-time dependency on concrete viewers.
#[derive(Default)]
pub struct ProviderRegistry {
    providers: Vec<Arc<dyn DocumentProvider>>,
}

impl ProviderRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn register(&mut self, provider: Arc<dyn DocumentProvider>) {
        self.providers.push(provider);
    }

    pub fn get_by_kind(&self, viewer_kind: &str) -> Option<Arc<dyn DocumentProvider>> {
        self.providers
            .iter()
            .find(|p| p.viewer_kind() == viewer_kind)
            .map(Arc::clone)
    }

    pub fn iter(&self) -> impl Iterator<Item = &Arc<dyn DocumentProvider>> {
        self.providers.iter()
    }

    /// Four-stage format detection across all registered providers:
    /// 1. Magic Bytes > 2. Extension > 3. Heuristic (e.g. text/encoding) > 4. UnsupportedFormat.
    pub fn detect(
        &self,
        handle: &dyn ResourceHandle,
    ) -> Result<(DetectedFormat, Arc<dyn DocumentProvider>), AppError> {
        let mut reader = handle.open_reader()?;
        let mut probe = vec![0u8; PROBE_BYTES];
        let n = read_probe(&mut *reader, &mut probe)?;
        let header = &probe[..n];
        let ext = extract_extension(handle.uri().as_str());
        self.detect_from_probe(header, ext.as_deref())
    }

    pub fn detect_from_probe(
        &self,
        header: &[u8],
        ext: Option<&str>,
    ) -> Result<(DetectedFormat, Arc<dyn DocumentProvider>), AppError> {
        // 1. Magic bytes sniffing
        for provider in &self.providers {
            if let Some(mime_or_ext) = provider.sniff_magic(header, ext) {
                return Ok((
                    DetectedFormat {
                        viewer_kind: provider.viewer_kind(),
                        mime_or_ext,
                    },
                    Arc::clone(provider),
                ));
            }
        }

        // 2. Extension matching for formats without unique binary headers
        if let Some(ext_str) = ext {
            for provider in &self.providers {
                if let Some(mime_or_ext) = provider.match_extension(ext_str) {
                    return Ok((
                        DetectedFormat {
                            viewer_kind: provider.viewer_kind(),
                            mime_or_ext,
                        },
                        Arc::clone(provider),
                    ));
                }
            }
        }

        // 3. Content heuristic sampling
        for provider in &self.providers {
            if let Some(mime_or_ext) = provider.sniff_heuristic(header, ext) {
                return Ok((
                    DetectedFormat {
                        viewer_kind: provider.viewer_kind(),
                        mime_or_ext,
                    },
                    Arc::clone(provider),
                ));
            }
        }

        // 4. Reject unknown binary safely to avoid OOM
        Err(AppError::unsupported_format())
    }
}
