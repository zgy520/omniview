use super::{DocBookmarkItem, OmniViewEngine};
use omniview_core::{
    AnchorCoordinate, AppError, BookmarkRecord, DocumentSession, DomainEvent, ReadingOrder,
};
use std::sync::Arc;

impl OmniViewEngine {
    pub fn doc_begin_reading_epoch(&self) -> Result<u64, AppError> {
        self.storage.begin_reading_epoch(self.host.device_id())
    }

    pub fn doc_save_reading_state(
        &self,
        doc_id: u64,
        order: ReadingOrder,
        anchor: Option<AnchorCoordinate>,
        zoom_scale: f64,
        view_state: Option<serde_json::Value>,
    ) -> Result<(), AppError> {
        order.validate()?;
        let file_id = {
            let guard = self
                .sessions
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            guard.get(&doc_id).map(|s| s.file_id.clone())
        };
        let resolved_file_id = match file_id {
            Some(id) => id,
            None => {
                let closed_guard = self
                    .recent_closed_files
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                closed_guard
                    .iter()
                    .rev()
                    .find(|(id, _)| *id == doc_id)
                    .map(|(_, fid)| fid.clone())
                    .ok_or_else(|| AppError::internal(format!("unknown doc_id {doc_id}")))?
            }
        };
        if resolved_file_id.starts_with("mem-") {
            return Ok(());
        }
        let hlc_str = self.clock.now().to_canonical();
        if let Some(file_id) = self.storage.save_reading_state(
            &resolved_file_id,
            self.host.device_id(),
            order,
            anchor.as_ref(),
            zoom_scale,
            view_state.as_ref(),
            &hlc_str,
        )? {
            self.event_bus.publish(&DomainEvent::ReadingStateSaved {
                file_id,
                device_id: self.host.device_id().to_string(),
            });
        }
        Ok(())
    }

    fn get_session_file_and_doc(
        &self,
        doc_id: u64,
    ) -> Result<(String, Arc<dyn DocumentSession>), AppError> {
        let guard = self
            .sessions
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let open = guard
            .get(&doc_id)
            .ok_or_else(|| AppError::internal(format!("unknown doc_id {doc_id}")))?;
        Ok((open.file_id.clone(), Arc::clone(&open.session)))
    }

    fn is_preview_doc(&self, doc_id: u64) -> bool {
        self.sessions
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .get(&doc_id)
            .is_some_and(|open| open.preview)
    }

    fn hydrate_bookmark_items(
        &self,
        session: &dyn DocumentSession,
        records: Vec<BookmarkRecord>,
    ) -> Result<Vec<DocBookmarkItem>, AppError> {
        let anchors: Vec<AnchorCoordinate> = records.iter().map(|r| r.anchor.clone()).collect();
        let previews = session.hydrate_bookmark_previews(&anchors)?;
        Ok(records
            .into_iter()
            .zip(previews)
            .map(|(rec, hydrated)| DocBookmarkItem {
                id: rec.id,
                title: rec.title,
                anchor: rec.anchor,
                preview: hydrated.preview,
                stale: hydrated.stale,
                created_at: rec.created_at,
            })
            .collect())
    }

    pub fn doc_list_bookmarks(&self, doc_id: u64) -> Result<Vec<DocBookmarkItem>, AppError> {
        if self.is_preview_doc(doc_id) {
            return Ok(Vec::new());
        }
        let (file_id, session) = self.get_session_file_and_doc(doc_id)?;
        let records = self.storage.list_bookmarks(&file_id)?;
        self.hydrate_bookmark_items(session.as_ref(), records)
    }

    pub fn doc_upsert_bookmark(
        &self,
        doc_id: u64,
        bookmark_id: Option<String>,
        title: String,
        anchor: AnchorCoordinate,
    ) -> Result<DocBookmarkItem, AppError> {
        if self.is_preview_doc(doc_id) {
            return Err(AppError::internal("preview_read_only"));
        }
        let (file_id, session) = self.get_session_file_and_doc(doc_id)?;
        let hlc_str = self.clock.now().to_canonical();
        let record = self.storage.upsert_bookmark(
            &file_id,
            self.host.device_id(),
            bookmark_id.as_deref(),
            &title,
            &anchor,
            &hlc_str,
        )?;
        let bookmark_id_saved = record.id.clone();
        let mut items = self.hydrate_bookmark_items(session.as_ref(), vec![record])?;
        let item = items
            .pop()
            .ok_or_else(|| AppError::internal("missing hydrated bookmark item"))?;
        self.event_bus.publish(&DomainEvent::BookmarkMutated {
            file_id,
            bookmark_id: Some(bookmark_id_saved),
            action: "upsert".to_string(),
        });
        Ok(item)
    }

    pub fn doc_delete_bookmark(&self, doc_id: u64, bookmark_id: String) -> Result<bool, AppError> {
        if self.is_preview_doc(doc_id) {
            return Ok(false);
        }
        let (file_id, _) = self.get_session_file_and_doc(doc_id)?;
        let hlc_str = self.clock.now().to_canonical();
        let deleted = self
            .storage
            .soft_delete_bookmark(&file_id, &bookmark_id, &hlc_str)?;
        if deleted {
            self.event_bus.publish(&DomainEvent::BookmarkMutated {
                file_id,
                bookmark_id: Some(bookmark_id),
                action: "delete".to_string(),
            });
        }
        Ok(deleted)
    }

    pub fn doc_clear_bookmarks(&self, doc_id: u64) -> Result<usize, AppError> {
        if self.is_preview_doc(doc_id) {
            return Ok(0);
        }
        let (file_id, _) = self.get_session_file_and_doc(doc_id)?;
        let hlc_str = self.clock.now().to_canonical();
        let count = self.storage.soft_delete_all_bookmarks(&file_id, &hlc_str)?;
        if count > 0 {
            self.event_bus.publish(&DomainEvent::BookmarkMutated {
                file_id,
                bookmark_id: None,
                action: "clear".to_string(),
            });
        }
        Ok(count)
    }
}
