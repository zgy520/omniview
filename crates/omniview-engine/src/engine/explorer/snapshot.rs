//! Snapshot storage, single-pass build, filter-only fast path, and lazy
//! `name_index` lookup (EXP-01/03/06/07).

use super::super::{OmniViewEngine, TaskCancelRegistry};
use super::dto::{
    ExplorerFilterKind, ExplorerItem, ExplorerLocateResult, ExplorerLookupArgs,
    ExplorerLookupResult, ExplorerRevalidateResult, ExplorerSnapshotCloseArgs,
    ExplorerSnapshotContinueArgs, ExplorerSnapshotLocateArgs, ExplorerSnapshotMeta,
    ExplorerSnapshotOpenArgs, ExplorerSnapshotResolveArgs, ExplorerSnapshotRevalidateArgs,
    ExplorerSnapshotStatus, ExplorerSnapshotWindow, ExplorerSnapshotWindowArgs, ExplorerSortKey,
    ExplorerSortState, EXPLORER_DEFAULT_MAX_EXAMINED, EXPLORER_MAX_EXAMINED, EXPLORER_MAX_WINDOW,
    EXPLORER_SORT_FIRST_FRAME_MAX, ITEM_OVERHEAD_BYTES,
};
use super::filter::CompiledFilter;
use super::sort::{compute_base_order, CollationArena};
use super::{canonical_dir_uri, ExplorerIoGate};
use omniview_core::{
    AppError, CancelToken, DirChild, ResourceKind, ResourceUri, TextCollator, VfsAccessor,
};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};

const VOLUMES_URI: &str = "disk://volumes/";

pub(super) struct Snapshot {
    pub(super) thumb_cancel: CancelToken,
    pub(super) uri: ResourceUri,
    pub(super) view_id: String,
    pub(super) generation: u64,
    pub(super) locale: String,
    pub(super) items: Vec<ExplorerItem>,
    /// Flat collation key buffer built lazily for stable sorting.
    arena: Option<CollationArena>,
    /// Full sorted order for `(sort_key, sort_desc)` (when `Stable`),
    /// enabling O(N) filter-only updates with zero re-sorting.
    base_order: Vec<u32>,
    view: QueryView,
    /// Lazy position-key -> item index map for O(1) `resolve`.
    name_index: Option<HashMap<String, u32>>,
    status: ExplorerSnapshotStatus,
    examined: u64,
    skipped: u64,
    max_examined: usize,
    pub(super) bytes_estimate: u64,
    pub(super) last_used_seq: u64,
    // Keep the logical URI for navigation; compare like-for-like VFS evidence on return.
    baseline: Option<DirectoryBaseline>,
}

/// One published view per snapshot. The sort arena and unfiltered order are
/// shared across changes to the filter; detached reads are never cached.
struct QueryView {
    revision: u64,
    order: Vec<u32>,
    sort_key: ExplorerSortKey,
    sort_desc: bool,
    sort_state: ExplorerSortState,
    filter_query: String,
    filter_kind: ExplorerFilterKind,
    show_hidden: bool,
}

/// What one pass over a directory found.
struct DirectoryListing {
    items: Vec<ExplorerItem>,
    status: ExplorerSnapshotStatus,
    examined: u64,
    skipped: u64,
    /// The budget this pass used. The maximum once the memory budget ended it, because
    /// examining more would list nothing more.
    max_examined: usize,
    bytes_estimate: u64,
    baseline: Option<DirectoryBaseline>,
}

#[derive(Clone)]
enum DirectoryBaseline {
    Directory(ResourceUri, Option<i64>),
    Volumes(u64),
}

impl Drop for Snapshot {
    fn drop(&mut self) {
        self.thumb_cancel.cancel();
    }
}

impl Snapshot {
    pub(super) fn meta(&self, snapshot_id: u64) -> ExplorerSnapshotMeta {
        ExplorerSnapshotMeta {
            snapshot_id,
            uri: self.uri.as_str().to_string(),
            status: self.status,
            total_known: self.items.len() as u64,
            examined: self.examined,
            skipped: self.skipped,
            can_continue: self.status == ExplorerSnapshotStatus::Truncated
                && self.max_examined < EXPLORER_MAX_EXAMINED,
            bytes_estimate: self.bytes_estimate,
            view_total: self.view.order.len() as u64,
            sort_state: self.view.sort_state,
            sort_key: self.view.sort_key,
            sort_desc: self.view.sort_desc,
        }
    }

    fn resolve_item(&mut self, name: &str) -> Option<ExplorerItem> {
        let index = self.name_index.get_or_insert_with(|| {
            self.items
                .iter()
                .enumerate()
                .map(|(i, item)| (item.name.clone(), i as u32))
                .collect()
        });
        index
            .get(name)
            .and_then(|&idx| self.items.get(idx as usize).cloned())
    }

    fn ensure_arena(&mut self, collator: &dyn TextCollator) -> &CollationArena {
        if self.arena.is_none() {
            self.arena = Some(CollationArena::build(&self.items, collator));
        }
        self.arena.as_ref().unwrap()
    }
}

/// Type-ahead reads the published order, including a large folder's temporary
/// order. Supplied view fields are preconditions, never changes to the snapshot.
fn locate_prefix(
    snapshot: &Snapshot,
    args: &ExplorerSnapshotLocateArgs,
    prefix: &str,
) -> Result<ExplorerLocateResult, AppError> {
    if args
        .sort_key
        .is_some_and(|key| key != snapshot.view.sort_key)
        || args
            .sort_desc
            .is_some_and(|desc| desc != snapshot.view.sort_desc)
        || args
            .filter_query
            .as_ref()
            .is_some_and(|query| query != &snapshot.view.filter_query)
        || args
            .filter_kind
            .is_some_and(|kind| kind != snapshot.view.filter_kind)
        || args
            .show_hidden
            .is_some_and(|visible| visible != snapshot.view.show_hidden)
    {
        return Err(AppError::internal("explorer_snapshot_expired"));
    }
    let folded: String = prefix.chars().flat_map(char::to_lowercase).collect();
    let matches = |name: &str| {
        if let Some(head) = name.as_bytes().get(..folded.len()) {
            if head.is_ascii() {
                return head.eq_ignore_ascii_case(folded.as_bytes());
            }
        }
        let mut chars = name.chars().flat_map(char::to_lowercase);
        folded.chars().all(|ch| chars.next() == Some(ch))
    };
    let mut first = None;
    let mut after_anchor = false;
    if !prefix.is_empty() {
        let cycle = matches(&args.name);
        for (pos, &idx) in snapshot.view.order.iter().enumerate() {
            let name = &snapshot.items[idx as usize].name;
            if !matches(name) {
                continue;
            }
            if after_anchor || !cycle {
                first = Some(pos as u64);
                break;
            }
            first.get_or_insert(pos as u64);
            after_anchor = *name == args.name;
        }
    }
    Ok(ExplorerLocateResult {
        index: first,
        view_total: snapshot.view.order.len() as u64,
        sort_state: snapshot.view.sort_state,
    })
}

pub(super) fn item_bytes(item: &ExplorerItem) -> u64 {
    // Only volume roots carry their URI eagerly.
    ITEM_OVERHEAD_BYTES
        + item.name.len() as u64
        + item.uri.as_ref().map_or(0, String::len) as u64
        + 4
}

fn filter_order(
    source: impl Iterator<Item = u32>,
    items: &[ExplorerItem],
    query: &str,
    kind: ExplorerFilterKind,
    show_hidden: bool,
) -> Vec<u32> {
    if query.is_empty() && kind == ExplorerFilterKind::All && show_hidden {
        return source.collect();
    }
    let compiled = CompiledFilter::compile(query, kind, show_hidden);
    source
        .filter(|&idx| compiled.matches(&items[idx as usize]))
        .collect()
}

/// Return a private view for a late or temporary read. A normal read publishes
/// under the snapshot lock and uses the cached view directly (None).
#[allow(clippy::too_many_arguments)]
fn prepare_view(
    snapshot: &mut Snapshot,
    revision: u64,
    collator: &dyn TextCollator,
    sort_key: Option<ExplorerSortKey>,
    sort_desc: Option<bool>,
    filter_query: Option<String>,
    filter_kind: Option<ExplorerFilterKind>,
    show_hidden: Option<bool>,
    apply_sort: bool,
) -> Option<QueryView> {
    let current = &snapshot.view;
    let sort_key = sort_key.unwrap_or(current.sort_key);
    let sort_desc = sort_desc.unwrap_or(current.sort_desc);
    let filter_kind = filter_kind.unwrap_or(current.filter_kind);
    let show_hidden = show_hidden.unwrap_or(current.show_hidden);
    let sort_changed = sort_key != current.sort_key || sort_desc != current.sort_desc;
    let filter_changed = filter_query
        .as_ref()
        .is_some_and(|q| q != &current.filter_query)
        || filter_kind != current.filter_kind
        || show_hidden != current.show_hidden;
    let needs_order = current.sort_state == ExplorerSortState::Temporary || sort_changed;
    let publish = apply_sort && revision >= current.revision;
    if !filter_changed && !sort_changed && !(apply_sort && needs_order) {
        if publish {
            snapshot.view.revision = revision;
        }
        return None;
    }
    let filter_query = filter_query.unwrap_or_else(|| current.filter_query.clone());
    let mut new_base = None;
    let order = if apply_sort {
        if needs_order {
            snapshot.ensure_arena(collator);
            new_base = Some(compute_base_order(
                &snapshot.items,
                snapshot.arena.as_ref().unwrap(),
                sort_key,
                sort_desc,
            ));
        }
        let base = new_base.as_ref().unwrap_or(&snapshot.base_order);
        filter_order(
            base.iter().copied(),
            &snapshot.items,
            &filter_query,
            filter_kind,
            show_hidden,
        )
    } else {
        filter_order(
            0..snapshot.items.len() as u32,
            &snapshot.items,
            &filter_query,
            filter_kind,
            show_hidden,
        )
    };
    let view = QueryView {
        revision,
        order,
        sort_key,
        sort_desc,
        filter_query,
        filter_kind,
        show_hidden,
        sort_state: if apply_sort {
            ExplorerSortState::Stable
        } else {
            ExplorerSortState::Temporary
        },
    };
    if !publish {
        return Some(view);
    }
    if let Some(base) = new_base {
        snapshot.base_order = base;
    }
    snapshot.view = view;
    None
}

impl OmniViewEngine {
    // Only this virtual root is enumerable. Navigation always uses the host's
    // canonical file URI, never a path reconstructed from the display label.
    fn volume_items(&self) -> Vec<ExplorerItem> {
        let mut names = std::collections::HashSet::new();
        self.host
            .volumes()
            .into_iter()
            .filter_map(|volume| {
                let uri = canonical_dir_uri(&volume.uri).ok()?;
                if uri.scheme() != "file" {
                    return None;
                }
                let root = uri.last_segment().unwrap_or_else(|| uri.as_str().into());
                let mut name = match volume.label {
                    Some(label) if !label.is_empty() && label != root => {
                        format!("{label} ({root})")
                    }
                    _ => root,
                };
                if !names.insert(name.clone()) {
                    name = uri.as_str().into();
                }
                Some(ExplorerItem {
                    name,
                    uri: Some(uri.as_str().into()),
                    kind: ResourceKind::Volume,
                    is_link: false,
                    size_bytes: volume.total_bytes,
                    modified_at: None,
                    attrs: Default::default(),
                    item_index: None,
                })
            })
            .collect()
    }

    fn get_snapshot_arc(&self, snapshot_id: u64) -> Result<(Arc<Mutex<Snapshot>>, u64), AppError> {
        let mut state = self.explorer.lock().unwrap_or_else(|p| p.into_inner());
        state.use_seq += 1;
        let seq = state.use_seq;
        let arc = state
            .snapshots
            .get(&snapshot_id)
            .cloned()
            .ok_or_else(|| AppError::internal("explorer_snapshot_expired"))?;
        if let Some(entry) = state.last_used.get_mut(&snapshot_id) {
            *entry = seq;
        } else {
            state.last_used.insert(snapshot_id, seq);
        }
        Ok((arc, seq))
    }

    /// Reads one directory. All of its I/O happens inside one bulkhead slot.
    fn scan_snapshot(
        &self,
        dir_uri: &ResourceUri,
        max_examined: usize,
        cancel: &CancelToken,
        folders_only: bool,
    ) -> Result<DirectoryListing, AppError> {
        let remote = self.host.is_remote_location(dir_uri);
        let _permit = ExplorerIoGate::acquire(&self.explorer_io, remote, cancel)?;
        // The probe can stall just like the scan, so it needs the slot as well.
        let baseline = self.directory_baseline(dir_uri);
        if dir_uri.as_str() == VOLUMES_URI {
            let mut items = self.volume_items();
            if cancel.is_cancelled() {
                return Err(AppError::internal("directory scan cancelled"));
            }
            let status = if items.len() > max_examined {
                items.truncate(max_examined);
                ExplorerSnapshotStatus::Truncated
            } else {
                ExplorerSnapshotStatus::Complete
            };
            let count = items.len() as u64;
            let bytes = items.iter().map(item_bytes).sum();
            return Ok(DirectoryListing {
                items,
                status,
                examined: count,
                skipped: 0,
                max_examined,
                bytes_estimate: bytes,
                baseline,
            });
        }
        // Child token triggers immediate stop of `vfs.scan_dir` when the
        // per-directory byte budget is exceeded, without cancelling caller.
        let scan_cancel = cancel.child();
        let mut items: Vec<ExplorerItem> = Vec::new();
        let mut bytes: u64 = 0;
        let mut over_budget = false;
        let mut examined_seen: u64 = 0;
        let scan_res = self
            .vfs
            .scan_dir(dir_uri, max_examined, &scan_cancel, &mut |child| {
                examined_seen += 1;
                if over_budget || cancel.is_cancelled() {
                    return;
                }
                if folders_only && child.kind != ResourceKind::Directory {
                    return;
                }
                bytes += ITEM_OVERHEAD_BYTES + child.name.len() as u64 + 4;
                if bytes > super::dto::EXPLORER_SNAPSHOT_PER_DIR_BYTES {
                    over_budget = true;
                    scan_cancel.cancel();
                    return;
                }
                items.push(ExplorerItem {
                    name: child.name.to_string(),
                    uri: None,
                    kind: child.kind,
                    is_link: child.is_link,
                    size_bytes: child.size_bytes,
                    modified_at: child.modified_at,
                    attrs: child.attrs,
                    item_index: None,
                });
            });
        let (outcome_truncated, outcome_examined, outcome_skipped) = match scan_res {
            Ok(outcome) => (outcome.truncated, outcome.examined, outcome.skipped),
            Err(_) if over_budget => (true, examined_seen, 0),
            Err(err) => return Err(err),
        };
        if cancel.is_cancelled() {
            return Err(AppError::internal("directory scan cancelled"));
        }
        let bytes_estimate = items.iter().map(item_bytes).sum();
        let status = if outcome_truncated || over_budget {
            ExplorerSnapshotStatus::Truncated
        } else if outcome_skipped > 0 {
            ExplorerSnapshotStatus::Partial
        } else {
            ExplorerSnapshotStatus::Complete
        };
        Ok(DirectoryListing {
            items,
            status,
            examined: outcome_examined,
            skipped: outcome_skipped,
            max_examined: if over_budget {
                EXPLORER_MAX_EXAMINED
            } else {
                max_examined
            },
            bytes_estimate,
            baseline,
        })
    }

    /// Builds a snapshot in a single pass with the target sort & filter.
    #[allow(clippy::too_many_arguments)]
    fn build_snapshot(
        &self,
        uri: ResourceUri,
        view_id: String,
        generation: u64,
        locale: String,
        items: Vec<ExplorerItem>,
        status: ExplorerSnapshotStatus,
        examined: u64,
        skipped: u64,
        max_examined: usize,
        bytes_estimate: u64,
        seq: u64,
        baseline: Option<DirectoryBaseline>,
        sort_key: ExplorerSortKey,
        sort_desc: bool,
        filter_query: String,
        filter_kind: ExplorerFilterKind,
        show_hidden: bool,
    ) -> Snapshot {
        let (arena, base_order, order, sort_state) = if items.len() <= EXPLORER_SORT_FIRST_FRAME_MAX
        {
            let collator = self.collation.collator(&locale);
            let arena = CollationArena::build(&items, collator.collator.as_ref());
            let base_order = compute_base_order(&items, &arena, sort_key, sort_desc);
            let order = filter_order(
                base_order.iter().copied(),
                &items,
                &filter_query,
                filter_kind,
                show_hidden,
            );
            (Some(arena), base_order, order, ExplorerSortState::Stable)
        } else {
            let order = filter_order(
                0..items.len() as u32,
                &items,
                &filter_query,
                filter_kind,
                show_hidden,
            );
            (None, Vec::new(), order, ExplorerSortState::Temporary)
        };
        Snapshot {
            thumb_cancel: CancelToken::new(),
            uri,
            view_id,
            generation,
            locale,
            items,
            arena,
            base_order,
            name_index: None,
            view: QueryView {
                revision: 0,
                order,
                sort_key,
                sort_desc,
                sort_state,
                filter_query,
                filter_kind,
                show_hidden,
            },
            status,
            examined,
            skipped,
            max_examined,
            bytes_estimate,
            last_used_seq: seq,
            baseline,
        }
    }

    fn directory_baseline(&self, uri: &ResourceUri) -> Option<DirectoryBaseline> {
        if uri.as_str() == VOLUMES_URI {
            return Some(DirectoryBaseline::Volumes(
                self.host.volume_change_generation(),
            ));
        }
        let entry = self.vfs.stat(uri).ok()?;
        if entry.kind != ResourceKind::Directory {
            return None;
        }
        Some(DirectoryBaseline::Directory(
            canonical_dir_uri(entry.uri.as_str()).ok()?,
            entry.modified_at,
        ))
    }

    pub fn explorer_snapshot_open_args(
        &self,
        args: ExplorerSnapshotOpenArgs,
    ) -> Result<ExplorerSnapshotMeta, AppError> {
        let dir_uri = canonical_dir_uri(&args.uri)?;
        let max_examined = args
            .max_examined
            .unwrap_or(EXPLORER_DEFAULT_MAX_EXAMINED)
            .clamp(1, EXPLORER_MAX_EXAMINED);
        let locale = args.locale.clone().unwrap_or_else(|| "en".to_string());
        let cancel = TaskCancelRegistry::register(&self.tasks, args.request_id);
        let ticket = {
            let mut state = self.explorer.lock().unwrap_or_else(|p| p.into_inner());
            if cancel.is_cancelled()
                || state
                    .pending_opens
                    .get(&args.view_id)
                    .is_some_and(|&(generation, _)| generation > args.generation)
                || state.view_ids.values().any(|(view, generation)| {
                    view == &args.view_id && *generation > args.generation
                })
            {
                return Err(AppError::internal("explorer_snapshot_expired"));
            }
            state.use_seq += 1;
            let ticket = (args.generation, state.use_seq);
            state.pending_opens.insert(args.view_id.clone(), ticket);
            ticket
        };
        // Neither directory I/O nor collation holds the registry lock.
        let built = self
            .scan_snapshot(
                &dir_uri,
                max_examined,
                &cancel,
                args.folders_only.unwrap_or(false),
            )
            .map(|listing| {
                self.build_snapshot(
                    dir_uri,
                    args.view_id.clone(),
                    args.generation,
                    locale,
                    listing.items,
                    listing.status,
                    listing.examined,
                    listing.skipped,
                    listing.max_examined,
                    listing.bytes_estimate,
                    0,
                    listing.baseline,
                    args.sort_key.unwrap_or_default(),
                    args.sort_desc.unwrap_or(false),
                    args.filter_query.unwrap_or_default(),
                    args.filter_kind.unwrap_or_default(),
                    args.show_hidden.unwrap_or(true),
                )
            });
        let mut state = self.explorer.lock().unwrap_or_else(|p| p.into_inner());
        if state.pending_opens.get(&args.view_id) != Some(&ticket) {
            return Err(AppError::internal("explorer_snapshot_expired"));
        }
        state.pending_opens.remove(&args.view_id);
        let snapshot = built?;
        if cancel.is_cancelled() {
            return Err(AppError::internal("directory scan cancelled"));
        }
        let meta_base = snapshot.meta(0);
        state.use_seq += 1;
        let seq = state.use_seq;
        // A view re-opening a directory replaces its previous snapshot.
        let stale: Vec<u64> = state
            .view_ids
            .iter()
            .filter(|(_, (vid, _))| vid == &args.view_id)
            .map(|(id, _)| *id)
            .collect();
        for id in stale {
            state.remove_snapshot(id);
        }
        let id = state.insert(snapshot, seq);
        Ok(ExplorerSnapshotMeta {
            snapshot_id: id,
            ..meta_base
        })
    }

    pub fn explorer_snapshot_window_args(
        &self,
        args: ExplorerSnapshotWindowArgs,
    ) -> Result<ExplorerSnapshotWindow, AppError> {
        let (snap_arc, revision) = self.get_snapshot_arc(args.snapshot_id)?;
        let mut snapshot = snap_arc.lock().unwrap_or_else(|p| p.into_inner());
        let collator = self.collation.collator(&snapshot.locale);
        let detached = prepare_view(
            &mut snapshot,
            revision,
            collator.collator.as_ref(),
            args.sort_key,
            args.sort_desc,
            args.filter_query,
            args.filter_kind,
            args.show_hidden,
            args.apply_sort.unwrap_or(true),
        );
        let view = detached.as_ref().unwrap_or(&snapshot.view);
        let limit = args.limit.clamp(1, EXPLORER_MAX_WINDOW);
        let start = args.offset.min(view.order.len());
        let end = (start + limit).min(view.order.len());
        let items = view.order[start..end]
            .iter()
            .map(|&idx| {
                let mut item = snapshot.items[idx as usize].clone();
                item.item_index = Some(idx);
                item
            })
            .collect();
        Ok(ExplorerSnapshotWindow {
            snapshot_id: args.snapshot_id,
            offset: start as u64,
            total_known: snapshot.items.len() as u64,
            view_total: view.order.len() as u64,
            status: snapshot.status,
            sort_state: view.sort_state,
            items,
        })
    }

    /// Lazily resolves one item's identity URI by position key in O(1) via
    /// the snapshot's lazy `name_index` (EXP-03).
    pub fn explorer_snapshot_resolve_args(
        &self,
        args: ExplorerSnapshotResolveArgs,
    ) -> Result<ExplorerLookupResult, AppError> {
        let (snap_arc, _) = self.get_snapshot_arc(args.snapshot_id)?;
        let (dir_uri, item) = {
            let mut snapshot = snap_arc.lock().unwrap_or_else(|p| p.into_inner());
            let item = snapshot.resolve_item(&args.name);
            (snapshot.uri.clone(), item)
        };
        let Some(mut item) = item else {
            return Ok(ExplorerLookupResult {
                found: false,
                item: None,
            });
        };
        if item.kind == ResourceKind::Volume {
            return Ok(ExplorerLookupResult {
                found: true,
                item: Some(item),
            });
        }
        let child = DirChild {
            name: &item.name,
            kind: item.kind,
            is_link: item.is_link,
            size_bytes: item.size_bytes,
            modified_at: item.modified_at,
            attrs: item.attrs,
        };
        let uris = self.vfs.child_uris(&dir_uri, &[child])?;
        item.uri = uris
            .into_iter()
            .next()
            .flatten()
            .map(|uri| uri.as_str().to_string());
        Ok(ExplorerLookupResult {
            found: true,
            item: Some(item),
        })
    }

    /// Finds a position key in the current view order so selection and
    /// viewport restore by identity across re-sorts, never by row number.
    pub fn explorer_snapshot_locate_args(
        &self,
        args: ExplorerSnapshotLocateArgs,
    ) -> Result<ExplorerLocateResult, AppError> {
        let (snap_arc, revision) = self.get_snapshot_arc(args.snapshot_id)?;
        let mut snapshot = snap_arc.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(prefix) = &args.prefix {
            return locate_prefix(&snapshot, &args, prefix);
        }
        let collator = self.collation.collator(&snapshot.locale);
        let detached = prepare_view(
            &mut snapshot,
            revision,
            collator.collator.as_ref(),
            args.sort_key,
            args.sort_desc,
            args.filter_query,
            args.filter_kind,
            args.show_hidden,
            true,
        );
        let view = detached.as_ref().unwrap_or(&snapshot.view);
        let index = view
            .order
            .iter()
            .position(|&idx| snapshot.items[idx as usize].name == args.name)
            .map(|pos| pos as u64);
        Ok(ExplorerLocateResult {
            index,
            view_total: view.order.len() as u64,
            sort_state: view.sort_state,
        })
    }

    /// Revalidates a cached snapshot against current authorization (EXP-06a).
    pub fn explorer_snapshot_revalidate_args(
        &self,
        args: ExplorerSnapshotRevalidateArgs,
    ) -> Result<ExplorerRevalidateResult, AppError> {
        let snapshot_info = {
            let arc = {
                let state = self.explorer.lock().unwrap_or_else(|p| p.into_inner());
                state.snapshots.get(&args.snapshot_id).cloned()
            };
            arc.map(|snap_arc| {
                let snap = snap_arc.lock().unwrap_or_else(|p| p.into_inner());
                (snap.uri.clone(), snap.baseline.clone())
            })
        };
        let changed = snapshot_info.and_then(|(uri, baseline)| {
            use DirectoryBaseline::{Directory, Volumes};
            match (baseline?, self.directory_baseline(&uri)?) {
                (Volumes(old), Volumes(new)) => Some(old != new),
                (Directory(target, old), Directory(now, new)) if target == now => {
                    Some(matches!((old, new), (Some(a), Some(b)) if a != b))
                }
                _ => None,
            }
        });
        Ok(ExplorerRevalidateResult {
            valid: changed.is_some(),
            volume_generation: self.host.volume_change_generation(),
            changed: changed.unwrap_or(false),
        })
    }

    pub fn explorer_snapshot_close_args(
        &self,
        args: ExplorerSnapshotCloseArgs,
    ) -> Result<(), AppError> {
        let mut state = self.explorer.lock().unwrap_or_else(|p| p.into_inner());
        state.remove_snapshot(args.snapshot_id);
        Ok(())
    }

    /// Continue a truncated snapshot with a larger examined budget (single-pass sort).
    pub fn explorer_snapshot_continue_args(
        &self,
        args: ExplorerSnapshotContinueArgs,
    ) -> Result<ExplorerSnapshotMeta, AppError> {
        let (
            dir_uri,
            view_id,
            generation,
            locale,
            previous_max,
            prev_sort,
            prev_desc,
            prev_query,
            prev_kind,
            prev_hidden,
        ) = {
            let arc = {
                let state = self.explorer.lock().unwrap_or_else(|p| p.into_inner());
                state
                    .snapshots
                    .get(&args.snapshot_id)
                    .cloned()
                    .ok_or_else(|| AppError::internal("explorer_snapshot_expired"))?
            };
            let snap = arc.lock().unwrap_or_else(|p| p.into_inner());
            (
                snap.uri.clone(),
                snap.view_id.clone(),
                snap.generation,
                snap.locale.clone(),
                snap.max_examined,
                snap.view.sort_key,
                snap.view.sort_desc,
                snap.view.filter_query.clone(),
                snap.view.filter_kind,
                snap.view.show_hidden,
            )
        };
        if previous_max >= EXPLORER_MAX_EXAMINED {
            return Err(AppError::internal("explorer_snapshot_expired"));
        }
        let max_examined = args
            .max_examined
            .unwrap_or_else(|| previous_max.saturating_mul(4))
            .clamp(previous_max + 1, EXPLORER_MAX_EXAMINED);
        let cancel = TaskCancelRegistry::register(&self.tasks, args.request_id);
        let listing = self.scan_snapshot(&dir_uri, max_examined, &cancel, false)?;
        let snapshot = self.build_snapshot(
            dir_uri,
            view_id,
            generation,
            locale,
            listing.items,
            listing.status,
            listing.examined,
            listing.skipped,
            listing.max_examined,
            listing.bytes_estimate,
            0,
            listing.baseline,
            prev_sort,
            prev_desc,
            prev_query,
            prev_kind,
            prev_hidden,
        );
        let meta_base = snapshot.meta(0);
        let mut state = self.explorer.lock().unwrap_or_else(|p| p.into_inner());
        // Close, eviction, another continue or a replacement may have won the race.
        if cancel.is_cancelled() || !state.snapshots.contains_key(&args.snapshot_id) {
            return Err(AppError::internal("explorer_snapshot_expired"));
        }
        state.remove_snapshot(args.snapshot_id);
        state.use_seq += 1;
        let seq = state.use_seq;
        let id = state.insert(snapshot, seq);
        Ok(ExplorerSnapshotMeta {
            snapshot_id: id,
            ..meta_base
        })
    }

    pub fn explorer_lookup_args(
        &self,
        args: ExplorerLookupArgs,
    ) -> Result<ExplorerLookupResult, AppError> {
        let dir_uri = canonical_dir_uri(&args.uri)?;
        if dir_uri.as_str() == VOLUMES_URI {
            let item = self
                .volume_items()
                .into_iter()
                .find(|v| v.name == args.name);
            return Ok(ExplorerLookupResult {
                found: item.is_some(),
                item,
            });
        }
        let found = self.vfs.lookup_child(&dir_uri, &args.name)?;
        Ok(match found {
            Some(entry) => ExplorerLookupResult {
                found: true,
                item: Some(ExplorerItem {
                    name: entry.name,
                    uri: Some(entry.uri.as_str().to_string()),
                    kind: entry.kind,
                    is_link: entry.is_link,
                    size_bytes: entry.size_bytes,
                    modified_at: entry.modified_at,
                    attrs: entry.attrs,
                    item_index: None,
                }),
            },
            None => ExplorerLookupResult {
                found: false,
                item: None,
            },
        })
    }
}
