pub mod local_fs;
pub mod router;

pub use local_fs::{uri_from_local_path, uri_to_local_path, FileIdentityProbe, LocalFsProvider};
pub use router::VfsRouter;
