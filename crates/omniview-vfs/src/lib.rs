pub mod local_fs;
mod local_fs_write;
pub mod memory;
pub mod router;

pub use local_fs::{
    entry_uri_from_local_path, uri_from_local_path, uri_to_local_path, FileIdentityProbe,
    LocalFsProvider,
};
pub use local_fs_write::create_file_streamed;
pub use memory::{
    MemoryVfsProvider, MAX_MEMORY_IMAGE_BYTES, MAX_MEMORY_TEXT_BYTES, MAX_MEMORY_TOTAL_BYTES,
    MEMORY_SCHEME,
};
pub use router::VfsRouter;
