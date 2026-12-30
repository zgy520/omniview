//! Thin Composition Root assembling the headless [`OmniViewEngine`] microkernel
//! with built-in format viewer providers.
//!
//! `omniview-engine` has zero compile-time dependency on any `omniview-viewer-*` crate;
//! all provider registration and dependency injection happens exclusively here.

use omniview_core::{AppError, EventSink, PlatformHost};
use omniview_editor_text::TextEditorService;
use omniview_engine::{EngineBuilder, OmniViewEngine, ProviderRegistry};
use omniview_ext_text_insights::TextInsightsExtensionFactory;
use omniview_notes::NotesService;
use omniview_viewer_epub::EpubViewerProvider;
use omniview_viewer_image::ImageViewerProvider;
use omniview_viewer_office::OfficeViewerProvider;
use omniview_viewer_pdf::PdfViewerProvider;
pub use omniview_viewer_pdf::{run_pdf_worker_stdio, PdfWorkerConfig};
use omniview_viewer_text::TextViewerProvider;
use std::sync::Arc;

/// Builds a headless [`EngineBuilder`] wired with all built-in Phase 1 viewers and pluggable extensions.
pub fn create_desktop_engine_builder(
    host: Arc<dyn PlatformHost>,
    sink: Arc<dyn EventSink>,
) -> Result<EngineBuilder, AppError> {
    create_desktop_engine_builder_with_pdf_worker(host, sink, None)
}

/// Builds a headless [`EngineBuilder`] with optional out-of-process PDFium worker isolation.
pub fn create_desktop_engine_builder_with_pdf_worker(
    host: Arc<dyn PlatformHost>,
    sink: Arc<dyn EventSink>,
    pdf_worker: Option<PdfWorkerConfig>,
) -> Result<EngineBuilder, AppError> {
    let builder = OmniViewEngine::builder(host, sink)?;
    let editor_fs = builder.editor_fs_port();
    let app_data_uri = builder.app_data_dir_uri()?;
    let text_editor = Arc::new(TextEditorService::new(editor_fs, app_data_uri.clone()));
    let notes = builder.notes_storage_port().map(|notes_storage| {
        Arc::new(NotesService::new(
            notes_storage,
            builder.notes_cas_port(),
            app_data_uri,
            builder.device_id(),
            builder.hlc_clock(),
        )) as Arc<dyn omniview_core::NotesPort>
    });
    let vfs = builder.vfs_accessor();
    let plugin_resolver = builder.plugin_resolver();
    let scheduler = builder.scheduler();
    let collation = builder.collation();
    let text_insights = Arc::new(TextInsightsExtensionFactory::new(Some(Arc::clone(
        &scheduler,
    ))));
    let pdf_provider = match pdf_worker {
        Some(cfg) => PdfViewerProvider::new(Some(plugin_resolver))
            .with_worker_config(cfg)
            .with_scheduler(Arc::clone(&scheduler)),
        None => {
            PdfViewerProvider::new(Some(plugin_resolver)).with_scheduler(Arc::clone(&scheduler))
        }
    };

    let builder = builder.with_text_editor(text_editor);
    let builder = if let Some(notes) = notes {
        builder.with_notes(notes)
    } else {
        builder
    };

    Ok(builder
        .register_provider(Arc::new(pdf_provider))
        .register_provider(Arc::new(
            ImageViewerProvider::new(Some(Arc::clone(&vfs)))
                .with_scheduler(Arc::clone(&scheduler))
                .with_collation(Arc::clone(&collation)),
        ))
        .register_provider(Arc::new(EpubViewerProvider))
        .register_provider(Arc::new(OfficeViewerProvider))
        .register_provider(Arc::new(
            TextViewerProvider::new(Some(vfs))
                .with_insights(text_insights)
                .with_scheduler(scheduler)
                .with_collation(collation),
        )))
}

/// Builds a headless [`OmniViewEngine`] wired with all built-in Phase 1 viewers and pluggable extensions.
pub fn create_desktop_engine(
    host: Arc<dyn PlatformHost>,
    sink: Arc<dyn EventSink>,
) -> Result<OmniViewEngine, AppError> {
    Ok(create_desktop_engine_builder(host, sink)?.build())
}

/// Builds a headless [`OmniViewEngine`] with optional out-of-process PDFium worker isolation.
pub fn create_desktop_engine_with_pdf_worker(
    host: Arc<dyn PlatformHost>,
    sink: Arc<dyn EventSink>,
    pdf_worker: Option<PdfWorkerConfig>,
) -> Result<OmniViewEngine, AppError> {
    Ok(create_desktop_engine_builder_with_pdf_worker(host, sink, pdf_worker)?.build())
}

/// Builds a standalone [`ProviderRegistry`] with built-in viewers for format-detection tests.
pub fn builtin_provider_registry() -> ProviderRegistry {
    let mut registry = ProviderRegistry::new();
    registry.register(Arc::new(PdfViewerProvider::new(None)));
    registry.register(Arc::new(ImageViewerProvider::new(None)));
    registry.register(Arc::new(EpubViewerProvider));
    registry.register(Arc::new(OfficeViewerProvider));
    registry.register(Arc::new(TextViewerProvider::new(None)));
    registry
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn provider_registry_preserves_four_stage_sniff_precedence() {
        let registry = builtin_provider_registry();

        // Stage 1: Magic beats mismatched extension
        let (pdf, _) = registry
            .detect_from_probe(b"%PDF-1.7\n...", Some("txt"))
            .expect("pdf magic");
        assert_eq!(pdf.viewer_kind, "pdf");
        assert_eq!(pdf.mime_or_ext, "pdf");

        let (png, _) = registry
            .detect_from_probe(
                &[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A],
                Some("bin"),
            )
            .expect("png magic");
        assert_eq!(png.viewer_kind, "image");
        assert_eq!(png.mime_or_ext, "png");

        // Stage 1: ZIP container disambiguates EPUB vs Office by extension
        let (epub, _) = registry
            .detect_from_probe(b"PK\x03\x04...", Some("epub"))
            .expect("epub zip");
        assert_eq!(epub.viewer_kind, "epub");

        let (docx, _) = registry
            .detect_from_probe(b"PK\x03\x04...", Some("docx"))
            .expect("docx zip");
        assert_eq!(docx.viewer_kind, "office");
        assert_eq!(docx.mime_or_ext, "docx");

        // Stage 2: Extension fallback when no binary magic
        let (svg, _) = registry
            .detect_from_probe(b"<svg xmlns='http://www.w3.org/2000/svg'/>", Some("svg"))
            .expect("svg ext");
        assert_eq!(svg.viewer_kind, "image");
        assert_eq!(svg.mime_or_ext, "svg");

        // Stage 3: Text heuristic for unknown extension & UTF-16 BOM
        let (txt, _) = registry
            .detect_from_probe(b"hello world\nline 2\n", Some("customext"))
            .expect("text heuristic");
        assert_eq!(txt.viewer_kind, "text");
        assert_eq!(txt.mime_or_ext, "customext");

        let (utf16, _) = registry
            .detect_from_probe(&[0xFF, 0xFE, b'h', 0x00, b'i', 0x00], None)
            .expect("utf16 bom");
        assert_eq!(utf16.viewer_kind, "text");
        assert_eq!(utf16.mime_or_ext, "txt");

        // Stage 4: Unknown binary rejected safely
        assert!(registry
            .detect_from_probe(&[0x00, 0xFF, 0x00, 0xAA, 0x55, 0x00], Some("bin"))
            .is_err());
    }
}
