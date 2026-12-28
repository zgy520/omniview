//! EXP-17 recursive filename search with selective `child_uris` resolution.

use super::super::OmniViewEngine;
use super::dto::{
    ExplorerItem, ExplorerSearchCancelArgs, ExplorerSearchHit, ExplorerSearchStartArgs,
    ExplorerSearchStartResult, ExplorerSearchStepArgs, ExplorerSearchStepResult,
    EXPLORER_SEARCH_DIRS_PER_STEP, EXPLORER_SEARCH_MAX_DIRS, EXPLORER_SEARCH_MAX_EXAMINED,
    EXPLORER_SEARCH_MAX_MATCHES, EXPLORER_SEARCH_PER_DIR_EXAMINED,
};
use super::filter::CompiledFilter;
use super::{canonical_dir_uri, ExplorerIoGate};
use omniview_core::{AppError, CancelToken, DirChild, ResourceKind, ResourceUri, VfsAccessor};
use std::collections::{HashSet, VecDeque};

pub(super) struct SearchJob {
    filter: CompiledFilter,
    queue: VecDeque<ResourceUri>,
    visited: HashSet<String>,
    dirs_scanned: u64,
    examined: u64,
    matched: u64,
    skipped: u64,
    unreadable: u64,
    truncated: bool,
}

impl OmniViewEngine {
    pub fn explorer_search_start_args(
        &self,
        args: ExplorerSearchStartArgs,
    ) -> Result<ExplorerSearchStartResult, AppError> {
        let root = canonical_dir_uri(&args.root_uri)?;
        let filter = CompiledFilter::compile(
            &args.query,
            args.filter_kind.unwrap_or_default(),
            args.show_hidden.unwrap_or(true),
        );
        if filter.is_unrestricted_query() {
            return Err(AppError::internal("explorer_search_empty_query"));
        }
        let mut state = self.explorer.lock().unwrap_or_else(|p| p.into_inner());
        if state.search_cancels.len() >= 4 {
            return Err(AppError::internal("explorer_search_busy"));
        }
        state.next_search_id += 1;
        let search_id = state.next_search_id;
        let mut visited = HashSet::new();
        visited.insert(root.as_str().to_string());
        state.search_cancels.insert(search_id, CancelToken::new());
        state.searches.insert(
            search_id,
            SearchJob {
                filter,
                queue: VecDeque::from([root.clone()]),
                visited,
                dirs_scanned: 0,
                examined: 0,
                matched: 0,
                skipped: 0,
                unreadable: 0,
                truncated: false,
            },
        );
        Ok(ExplorerSearchStartResult {
            search_id,
            root_uri: root.as_str().to_string(),
        })
    }

    pub fn explorer_search_cancel_args(
        &self,
        args: ExplorerSearchCancelArgs,
    ) -> Result<(), AppError> {
        let mut state = self.explorer.lock().unwrap_or_else(|p| p.into_inner());
        state.searches.remove(&args.search_id);
        if let Some(handle) = state.search_cancels.remove(&args.search_id) {
            handle.cancel();
            // A stopped UI may never request another step. Retain only a
            // bounded set of recent acknowledgements for late callers.
            if state.cancelled_searches.len() >= 64 {
                if let Some(oldest) = state.cancelled_searches.iter().min().copied() {
                    state.cancelled_searches.remove(&oldest);
                }
            }
            state.cancelled_searches.insert(args.search_id);
        }
        Ok(())
    }

    pub fn explorer_search_step_args(
        &self,
        args: ExplorerSearchStepArgs,
    ) -> Result<ExplorerSearchStepResult, AppError> {
        // Take the job out so scanning never holds the snapshot lock;
        // cancellation triggers the job's CancelToken and lands in
        // `cancelled_searches` meanwhile.
        let (mut job, cancel) = {
            let mut state = self.explorer.lock().unwrap_or_else(|p| p.into_inner());
            if state.cancelled_searches.remove(&args.search_id) {
                state.search_cancels.remove(&args.search_id);
                return Ok(ExplorerSearchStepResult {
                    search_id: args.search_id,
                    hits: Vec::new(),
                    dirs_scanned: 0,
                    examined: 0,
                    matched: 0,
                    skipped: 0,
                    done: true,
                    complete: false,
                    cancelled: true,
                });
            }
            let job = state
                .searches
                .remove(&args.search_id)
                .ok_or_else(|| AppError::internal("explorer_search_expired"))?;
            let token = state
                .search_cancels
                .get(&args.search_id)
                .cloned()
                .unwrap_or_default();
            (job, token)
        };
        // Links are never followed, so the whole job stays where its root is.
        let remote = job
            .queue
            .front()
            .is_some_and(|dir| self.host.is_remote_location(dir));
        let _permit = ExplorerIoGate::acquire(&self.explorer_search_io, remote, &cancel)
            .inspect_err(|_| {
                let mut state = self.explorer.lock().unwrap_or_else(|p| p.into_inner());
                state.search_cancels.remove(&args.search_id);
                state.cancelled_searches.remove(&args.search_id);
            })?;
        let mut hits: Vec<ExplorerSearchHit> = Vec::new();
        let mut cancelled = false;
        let mut scanned_this_step = 0usize;
        while scanned_this_step < EXPLORER_SEARCH_DIRS_PER_STEP {
            if job.queue.is_empty()
                || job.dirs_scanned >= EXPLORER_SEARCH_MAX_DIRS
                || job.examined >= EXPLORER_SEARCH_MAX_EXAMINED
                || job.matched as usize >= EXPLORER_SEARCH_MAX_MATCHES
            {
                if !job.queue.is_empty() {
                    job.truncated = true;
                }
                break;
            }
            if cancel.is_cancelled() {
                cancelled = true;
                break;
            }
            let Some(dir_uri) = job.queue.pop_front() else {
                break;
            };
            scanned_this_step += 1;
            job.dirs_scanned += 1;
            // Collect only items that either match the query or are non-link
            // subdirectories to descend into — skip URI resolution for every
            // non-matching regular file.
            let mut candidates: Vec<(ExplorerItem, bool, bool)> = Vec::new();
            let outcome = self.vfs.scan_dir(
                &dir_uri,
                EXPLORER_SEARCH_PER_DIR_EXAMINED
                    .min((EXPLORER_SEARCH_MAX_EXAMINED - job.examined) as usize),
                &cancel,
                &mut |child| {
                    if child.attrs.hidden && !job.filter.includes_hidden() {
                        return;
                    }
                    let is_dir = child.kind == ResourceKind::Directory;
                    let is_link_dir = is_dir && (child.is_link || child.attrs.reparse);
                    if is_link_dir {
                        job.skipped += 1;
                    }
                    let descend = is_dir && !is_link_dir;
                    let is_match = job.filter.matches_child(&child);
                    if is_match || descend {
                        candidates.push((
                            ExplorerItem {
                                name: child.name.to_string(),
                                uri: None,
                                kind: child.kind,
                                is_link: child.is_link,
                                size_bytes: child.size_bytes,
                                modified_at: child.modified_at,
                                attrs: child.attrs,
                                item_index: None,
                            },
                            is_match,
                            descend,
                        ));
                    }
                },
            );
            let outcome = match outcome {
                Ok(outcome) => outcome,
                Err(_) => {
                    if cancel.is_cancelled() {
                        cancelled = true;
                        break;
                    }
                    job.skipped += 1;
                    job.unreadable += 1;
                    continue;
                }
            };
            job.examined += outcome.examined;
            job.skipped += outcome.skipped;
            job.unreadable += outcome.skipped;
            if outcome.truncated {
                job.truncated = true;
            }
            if candidates.is_empty() {
                continue;
            }
            let dir_children: Vec<DirChild<'_>> = candidates
                .iter()
                .map(|(item, _, _)| DirChild {
                    name: item.name.as_str(),
                    kind: item.kind,
                    is_link: item.is_link,
                    size_bytes: item.size_bytes,
                    modified_at: item.modified_at,
                    attrs: item.attrs,
                })
                .collect();
            let uris = self
                .vfs
                .child_uris(&dir_uri, &dir_children)
                .unwrap_or_default();
            for ((item, is_match, descend), child_uri) in candidates
                .into_iter()
                .zip(uris.into_iter().chain(std::iter::repeat(None)))
            {
                if cancel.is_cancelled() {
                    cancelled = true;
                    break;
                }
                if child_uri.is_none() {
                    job.skipped += 1;
                    job.unreadable += 1;
                    continue;
                }
                if is_match && job.matched as usize >= EXPLORER_SEARCH_MAX_MATCHES {
                    job.truncated = true;
                    break;
                }
                if is_match {
                    job.matched += 1;
                    hits.push(ExplorerSearchHit {
                        dir_uri: dir_uri.as_str().to_string(),
                        item: ExplorerItem {
                            uri: child_uri.as_ref().map(|uri| uri.as_str().to_string()),
                            ..item
                        },
                    });
                }
                if descend {
                    if let Some(child_uri) = child_uri {
                        let canonical = canonical_dir_uri(child_uri.as_str()).unwrap_or(child_uri);
                        if job.visited.insert(canonical.as_str().to_string()) {
                            job.queue.push_back(canonical);
                        } else {
                            job.skipped += 1;
                        }
                    }
                }
            }
        }
        let mut state = self.explorer.lock().unwrap_or_else(|p| p.into_inner());
        cancelled |= cancel.is_cancelled();
        let done = cancelled
            || job.queue.is_empty()
            || job.truncated && scanned_this_step == 0
            || job.dirs_scanned >= EXPLORER_SEARCH_MAX_DIRS
            || job.examined >= EXPLORER_SEARCH_MAX_EXAMINED
            || job.matched as usize >= EXPLORER_SEARCH_MAX_MATCHES;
        let complete =
            done && job.queue.is_empty() && !cancelled && !job.truncated && job.unreadable == 0;
        let result = ExplorerSearchStepResult {
            search_id: args.search_id,
            hits,
            dirs_scanned: job.dirs_scanned,
            examined: job.examined,
            matched: job.matched,
            skipped: job.skipped,
            done,
            complete,
            cancelled,
        };
        if done {
            state.cancelled_searches.remove(&args.search_id);
            state.search_cancels.remove(&args.search_id);
        } else {
            state.searches.insert(args.search_id, job);
        }
        Ok(result)
    }
}
