pub mod link_repair;
pub mod pdfium_ffi;
mod pdfium_guards;
pub mod precheck;
pub mod provider;
pub mod scheduler;
pub mod session;
pub mod signature;
pub mod worker;

pub use precheck::validate_pdf_structure;
pub use provider::PdfViewerProvider;
pub use scheduler::RenderPriority;
pub use session::{
    GlobalPdfRenderCache, PageIndexArgs, PdfAttachmentItem, PdfContentBox,
    PdfDocumentAnnotationItem, PdfDocumentDetails, PdfDocumentInfo, PdfDocumentMetadata,
    PdfInitialInfo, PdfLinkTarget, PdfOutlineItem, PdfPageAnnotation, PdfPageLink, PdfPageMetric,
    PdfRenderCrop, PdfRenderRequest, PdfRenderedPrintPage, PdfSearchArgs, PdfSearchDetailedArgs,
    PdfSearchMatch, PdfSearchMatchRect, PdfSearchProgress, PdfSearchResponse, PdfTextSpan,
    PdfViewerSession, PrefetchPagesArgs, UnlockArgs, GET_DOCUMENT_DETAILS_ACTION, GET_INFO_ACTION,
    GET_INITIAL_INFO_ACTION, GET_SIGNATURES_ACTION, LIST_ALL_ANNOTATIONS_ACTION,
};
pub use signature::{PdfSignatureInfo, PdfSignatureItem};
pub use worker::{run_pdf_worker_stdio, PdfWorkerConfig};
