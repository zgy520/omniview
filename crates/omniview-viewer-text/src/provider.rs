use crate::insights_port::TextInsightsFactory;
use crate::TextViewerSession;
use omniview_core::{
    AppError, CollationService, DocumentProvider, DocumentSession, OpenRequest, VfsAccessor,
    WorkScheduler,
};
use std::sync::Arc;

pub struct TextViewerProvider {
    vfs: Option<Arc<dyn VfsAccessor>>,
    insights_factory: Option<Arc<dyn TextInsightsFactory>>,
    scheduler: Option<Arc<WorkScheduler>>,
    collation: Option<Arc<CollationService>>,
}

impl TextViewerProvider {
    pub fn new(vfs: Option<Arc<dyn VfsAccessor>>) -> Self {
        Self {
            vfs,
            insights_factory: None,
            scheduler: None,
            collation: None,
        }
    }

    pub fn with_insights(mut self, factory: Arc<dyn TextInsightsFactory>) -> Self {
        self.insights_factory = Some(factory);
        self
    }

    pub fn with_scheduler(mut self, scheduler: Arc<WorkScheduler>) -> Self {
        self.scheduler = Some(scheduler);
        self
    }

    /// Sorts table text by the rules of a language where the platform knows them.
    pub fn with_collation(mut self, collation: Arc<CollationService>) -> Self {
        self.collation = Some(collation);
        self
    }
}

impl DocumentProvider for TextViewerProvider {
    fn id(&self) -> &'static str {
        "omniview.viewer.text"
    }

    fn viewer_kind(&self) -> &'static str {
        "text"
    }

    fn match_extension(&self, ext: &str) -> Option<String> {
        match ext {
            "gz" | "txt" | "log" | "md" | "markdown" | "json" | "jsonl" | "ndjson" | "jsonc"
            | "json5" | "csv" | "tsv" | "rs" | "ts" | "tsx" | "js" | "jsx" | "mjs" | "cjs"
            | "py" | "c" | "cpp" | "cc" | "cxx" | "h" | "hpp" | "hh" | "go" | "java" | "kt"
            | "kts" | "cs" | "sh" | "bash" | "zsh" | "ps1" | "bat" | "cmd" | "sql" | "toml"
            | "yaml" | "yml" | "xml" | "html" | "htm" | "css" | "scss" | "less" | "gitignore"
            | "dockerignore" | "npmignore" | "eslintignore" | "prettierignore" | "cursorignore"
            | "hgignore" | "ignore" | "gitattributes" | "diff" | "patch" | "ini" | "cfg"
            | "conf" | "env" | "properties" | "plist" | "csproj" | "xaml" | "pom" => {
                Some(ext.to_string())
            }
            _ => None,
        }
    }

    fn sniff_heuristic(&self, header: &[u8], ext: Option<&str>) -> Option<String> {
        if looks_like_text(header) {
            Some(ext.unwrap_or("txt").to_string())
        } else {
            None
        }
    }

    fn open(&self, req: &OpenRequest<'_>) -> Result<Arc<dyn DocumentSession>, AppError> {
        let mut session = TextViewerSession::open(Arc::clone(&req.handle), req.mime_or_ext)?;
        if let Some(vfs) = &self.vfs {
            session.set_vfs(Arc::clone(vfs));
        }
        if let Some(factory) = &self.insights_factory {
            session.set_insights(factory.create());
        }
        if let Some(scheduler) = &self.scheduler {
            session.set_scheduler(Arc::clone(scheduler));
        }
        if let Some(collation) = &self.collation {
            session.set_collation(Arc::clone(collation));
        }
        Ok(Arc::new(session))
    }
}

pub(crate) fn looks_like_text(sample: &[u8]) -> bool {
    if sample.is_empty() {
        return true;
    }
    if sample.starts_with(&[0xFF, 0xFE]) || sample.starts_with(&[0xFE, 0xFF]) {
        return true;
    }
    if sample.contains(&0u8) {
        return false;
    }
    let ctrl_count = sample
        .iter()
        .filter(|&&b| b < 0x20 && b != b'\n' && b != b'\r' && b != b'\t')
        .count();
    ctrl_count * 20 <= sample.len()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matches_common_source_and_log_extensions_in_stage_one() {
        let provider = TextViewerProvider::new(None);
        for ext in [
            "c", "cpp", "cc", "cxx", "h", "hpp", "go", "java", "kt", "cs", "jsx", "mjs", "cjs",
            "sh", "bash", "ps1", "bat", "sql", "jsonl", "ndjson", "jsonc", "json5", "scss", "less",
            "htm",
        ] {
            assert_eq!(
                provider.match_extension(ext),
                Some(ext.to_string()),
                "expected extension .{ext} to match TextViewerProvider"
            );
        }
        assert_eq!(provider.match_extension("pdf"), None);
    }
}
