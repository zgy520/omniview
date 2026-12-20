pub mod csv;
pub mod diff;
pub mod encoding;
pub mod index;
pub mod insights_port;
pub mod markdown;
pub mod matcher;
pub mod provider;
pub mod search;
pub mod session;
mod source;
pub use source::GzipStatus;

pub use encoding::SUPPORTED_ENCODINGS;
pub use index::{TextLineEnding, TextLineSlice};
pub use insights_port::{TextInsightsFactory, TextInsightsPort, TextSessionBridge};
pub use markdown::chunk::{
    MdAnchorTarget, MdBlockDescriptor, MdChunkRenderResult, MdDocumentIndexResponse,
    MdHeadingIndex, MdSearchHit, MdSearchResponse,
};
pub use matcher::{FilterCombineMode, SearchMatcher};
pub use provider::TextViewerProvider;
pub use search::{SearchOutcome, TextSearchCompleted};
pub use session::{
    FindNextArgs, MdIndexArgs, MdRenderChunkArgs, MdSearchArgs, ReadContextLinesArgs,
    ReadFullLineArgs, ReadLinesArgs, ReadViewportArgs, SetEncodingArgs, TailPollKind,
    TextDocumentInfo, TextIndexCompleted, TextSearchArgs, TextTailPollResponse, TextViewerSession,
    TextViewportResponse, GET_INFO_ACTION, POLL_TAIL_ACTION,
};
