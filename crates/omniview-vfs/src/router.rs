use omniview_core::{
    AppError, CancelToken, DirChild, DirScan, ResourceHandle, ResourceUri, VfsAccessor, VfsEntry,
    VfsFileOps, VfsProvider, VfsWriter,
};
use std::collections::HashMap;

/// Scheme-whitelisted VFS router dispatching `ResourceUri` to registered providers.
pub struct VfsRouter {
    providers: HashMap<String, Box<dyn VfsProvider>>,
}

impl VfsRouter {
    pub fn new() -> Self {
        Self {
            providers: HashMap::new(),
        }
    }

    pub fn register(&mut self, provider: Box<dyn VfsProvider>) {
        self.providers
            .insert(provider.scheme().to_ascii_lowercase(), provider);
    }

    fn provider_for(&self, uri: &ResourceUri) -> Result<&dyn VfsProvider, AppError> {
        let scheme = uri.scheme().to_ascii_lowercase();
        self.providers
            .get(&scheme)
            .map(|p| p.as_ref())
            .ok_or_else(|| AppError::unsupported_scheme(uri.scheme()))
    }

    pub fn stat(&self, uri: &ResourceUri) -> Result<VfsEntry, AppError> {
        self.provider_for(uri)?.stat(uri)
    }

    pub fn list_dir(&self, dir_uri: &ResourceUri) -> Result<Vec<VfsEntry>, AppError> {
        self.provider_for(dir_uri)?.list_dir(dir_uri)
    }

    pub fn lookup_child(
        &self,
        dir_uri: &ResourceUri,
        name: &str,
    ) -> Result<Option<VfsEntry>, AppError> {
        self.provider_for(dir_uri)?.lookup_child(dir_uri, name)
    }

    pub fn open_read(&self, uri: &ResourceUri) -> Result<Box<dyn ResourceHandle>, AppError> {
        self.provider_for(uri)?.open_read(uri)
    }

    pub fn open_read_within(
        &self,
        base_dir_uri: &ResourceUri,
        uri: &ResourceUri,
    ) -> Result<Box<dyn ResourceHandle>, AppError> {
        if base_dir_uri.scheme() != uri.scheme() {
            return Err(AppError::invalid_uri(uri.as_str()));
        }
        self.provider_for(uri)?.open_read_within(base_dir_uri, uri)
    }

    pub fn ensure_same_scheme(a: &ResourceUri, b: &ResourceUri) -> Result<(), AppError> {
        if !a.scheme().eq_ignore_ascii_case(b.scheme()) {
            return Err(AppError::unsupported_operation("cross_scheme_file_op"));
        }
        Ok(())
    }

    pub fn writer_for(&self, uri: &ResourceUri) -> Result<&dyn VfsWriter, AppError> {
        self.provider_for(uri)?
            .as_writer()
            .ok_or_else(|| AppError::unsupported_operation("vfs_write"))
    }

    pub fn file_ops_for(&self, uri: &ResourceUri) -> Result<&dyn VfsFileOps, AppError> {
        self.provider_for(uri)?
            .as_file_ops()
            .ok_or_else(|| AppError::unsupported_operation("vfs_file_ops"))
    }
}

impl Default for VfsRouter {
    fn default() -> Self {
        Self::new()
    }
}

impl VfsAccessor for VfsRouter {
    fn stat(&self, uri: &ResourceUri) -> Result<VfsEntry, AppError> {
        VfsRouter::stat(self, uri)
    }

    fn list_dir(&self, dir_uri: &ResourceUri) -> Result<Vec<VfsEntry>, AppError> {
        VfsRouter::list_dir(self, dir_uri)
    }

    fn scan_dir(
        &self,
        dir_uri: &ResourceUri,
        max_children: usize,
        cancel: &CancelToken,
        visit: &mut dyn FnMut(DirChild<'_>),
    ) -> Result<DirScan, AppError> {
        self.provider_for(dir_uri)?
            .scan_dir(dir_uri, max_children, cancel, visit)
    }

    fn child_uris(
        &self,
        dir_uri: &ResourceUri,
        children: &[DirChild<'_>],
    ) -> Result<Vec<Option<ResourceUri>>, AppError> {
        self.provider_for(dir_uri)?.child_uris(dir_uri, children)
    }

    fn lookup_child(
        &self,
        dir_uri: &ResourceUri,
        name: &str,
    ) -> Result<Option<VfsEntry>, AppError> {
        VfsRouter::lookup_child(self, dir_uri, name)
    }

    fn open_read(&self, uri: &ResourceUri) -> Result<Box<dyn ResourceHandle>, AppError> {
        VfsRouter::open_read(self, uri)
    }

    fn open_read_within(
        &self,
        base_dir_uri: &ResourceUri,
        uri: &ResourceUri,
    ) -> Result<Box<dyn ResourceHandle>, AppError> {
        VfsRouter::open_read_within(self, base_dir_uri, uri)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::LocalFsProvider;
    use omniview_core::ErrorCode;

    #[test]
    fn rejects_unregistered_uri_scheme() {
        let mut router = VfsRouter::new();
        router.register(Box::new(LocalFsProvider::default()));

        let unknown = ResourceUri::parse("ftp://example.com/a.txt").expect("valid uri syntax");
        let err = router
            .stat(&unknown)
            .expect_err("unsupported scheme must fail");
        assert_eq!(err.code, ErrorCode::UnsupportedUriScheme);
    }
}
