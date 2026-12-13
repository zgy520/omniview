pub mod descriptor;
pub mod manager;
pub mod manifest;
pub mod verify;
pub mod worker;

pub use descriptor::{
    builtin_pdfium_descriptor, current_platform_tag, pdfium_entry_filename, PluginDescriptor,
};
pub use manager::PluginManager;
pub use manifest::{
    IsolationMode, PluginManifest, PluginStatus, CURRENT_ABI_VERSION, PDFIUM_PLUGIN_ID,
};
pub use verify::{
    extract_entry_from_tgz, read_plugin_manifest, sha256_file, sha256_file_bounded,
    verify_plugin_dir, MAX_PLUGIN_ARCHIVE_ENTRIES, MAX_PLUGIN_ARCHIVE_TOTAL_BYTES,
    MAX_PLUGIN_ENTRY_BYTES,
};
pub use worker::{
    decode_binary_asset_frame, encode_binary_asset_frame, read_frame, write_frame, FrameKind,
    WorkerDocumentProvider, WorkerDocumentSession, WorkerLaunchSpec, WorkerProcessSupervisor,
    WorkerRequest, WorkerResponse, MAX_WORKER_FRAME_BYTES, WORKER_FRAME_MAGIC,
};
