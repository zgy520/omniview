pub mod local_fs;
mod local_fs_write;
pub mod memory;
pub mod router;

pub use local_fs::{uri_from_local_path, uri_to_local_path, FileIdentityProbe, LocalFsProvider};
pub use memory::{
    MemoryVfsProvider, MAX_MEMORY_IMAGE_BYTES, MAX_MEMORY_TEXT_BYTES, MAX_MEMORY_TOTAL_BYTES,
    MEMORY_SCHEME,
};
pub use router::VfsRouter;
