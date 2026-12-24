use omniview_core::{
    nanos_to_safe_unix_ms, observation_is_live, observations_have_strong_binding, to_safe_size,
    AppError, CancelToken, ObjectIdentity, ObservationScope, ResourceAvailability, ResourceChange,
    ResourceHandle, ResourceObservation, ResourceStatus, SourceRevision,
};
use std::collections::{HashMap, VecDeque};
use std::io::{Read, SeekFrom};
use std::sync::{Arc, Condvar, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

const EDGE_SAMPLE_BYTES: usize = 64 * 1024;
pub(super) const MAX_QUEUED_PROBES: usize = 8;
pub(super) const MAX_SUBSCRIBERS_PER_CHECK: usize = 16;
pub(super) const PROBE_WAIT_TIMEOUT: Duration = Duration::from_millis(1500);
const POLL_SLICE: Duration = Duration::from_millis(25);
const IDLE_WORKER_TIMEOUT: Duration = Duration::from_secs(10);

/// Lightweight adopted baseline stored on an open session (no OS handles or document bytes).
#[derive(Clone)]
pub(super) struct ResourceBaseline {
    pub(super) content_generation: u64,
    pub(super) handle: Arc<dyn ResourceHandle>,
    pub(super) size_bytes: Option<u64>,
    pub(super) modified_unix_nanos: Option<u128>,
    pub(super) created_unix_nanos: Option<u128>,
    pub(super) object_identity: Option<ObjectIdentity>,
    pub(super) source_revision: Option<SourceRevision>,
    pub(super) fast_fingerprint: Option<String>,
    pub(super) verified_full_hash: Option<String>,
    pub(super) baseline_stable: bool,
    pub(super) last_obs_seq: u64,
}

impl ResourceBaseline {
    /// Captures the first-generation baseline during `doc_open`.
    ///
    /// Stable only when the pre-open observation, the observation taken from
    /// the fingerprint reader itself, and the post-open observation are all
    /// live, strictly consistent, and strongly bound (same object identity or
    /// same byte-proving source revision). One-sided or weak evidence (same
    /// size/time with no comparable identity/revision) is unstable: status
    /// classification then reports `Indeterminate` instead of pairing a
    /// possibly-new baseline with the session the viewer adopted.
    pub(super) fn from_open(
        handle: Arc<dyn ResourceHandle>,
        pre_obs: Option<ResourceObservation>,
        fingerprint_obs: Option<ResourceObservation>,
        post_obs: Option<ResourceObservation>,
        fallback_size: Option<u64>,
        fast_fingerprint: Option<String>,
        verified_full_hash: Option<String>,
    ) -> Self {
        let stable = match (&pre_obs, &fingerprint_obs, &post_obs) {
            (Some(pre), Some(fp), Some(post)) => {
                observation_is_live(pre)
                    && observation_is_live(fp)
                    && observation_is_live(post)
                    && observations_consistent(pre, fp)
                    && observations_consistent(fp, post)
                    && observations_have_strong_binding(pre, fp)
                    && observations_have_strong_binding(fp, post)
            }
            _ => false,
        };
        let primary = fingerprint_obs
            .as_ref()
            .or(post_obs.as_ref())
            .or(pre_obs.as_ref());
        let (size_bytes, modified_unix_nanos, created_unix_nanos, object_identity, source_revision) =
            match primary {
                Some(obs) => (
                    obs.size_bytes.or(fallback_size),
                    obs.modified_unix_nanos,
                    obs.created_unix_nanos,
                    obs.object_identity.clone(),
                    obs.source_revision.clone(),
                ),
                None => (fallback_size, None, None, None, None),
            };
        Self {
            content_generation: 1,
            handle,
            size_bytes,
            modified_unix_nanos,
            created_unix_nanos,
            object_identity,
            source_revision,
            fast_fingerprint: if stable { fast_fingerprint } else { None },
            verified_full_hash: if stable { verified_full_hash } else { None },
            baseline_stable: stable,
            last_obs_seq: 0,
        }
    }

    /// Advances the baseline after the session itself adopted a verified new
    /// source version in-place (Tail/Markdown). Only a live observation with
    /// a known size may replace the baseline; weak evidence stays unstable
    /// rather than becoming a continuity proof.
    pub(super) fn adopt(&mut self, obs: ResourceObservation) -> bool {
        if !observation_is_live(&obs) || obs.size_bytes.is_none() {
            return false;
        }
        self.content_generation = self.content_generation.saturating_add(1);
        self.size_bytes = obs.size_bytes;
        self.modified_unix_nanos = obs.modified_unix_nanos;
        self.created_unix_nanos = obs.created_unix_nanos;
        self.baseline_stable = obs.object_identity.is_some()
            || obs
                .source_revision
                .as_ref()
                .is_some_and(|r| r.proves_bytes_unchanged);
        self.object_identity = obs.object_identity;
        self.source_revision = obs.source_revision;
        self.fast_fingerprint = None;
        self.verified_full_hash = None;
        self.last_obs_seq = 0;
        true
    }
}

/// Only comparable, conflicting facts abort an open. Missing optional
/// evidence still prevents a stable baseline in `from_open`.
pub(super) fn open_observations_conflict(a: &ResourceObservation, b: &ResourceObservation) -> bool {
    if !observation_is_live(a) || !observation_is_live(b) {
        return false;
    }
    matches!((&a.object_identity, &b.object_identity), (Some(x), Some(y)) if x.same_object(y) == Some(false))
        || matches!((&a.source_revision, &b.source_revision), (Some(x), Some(y)) if x.same_content(y) == Some(false))
        || matches!((a.size_bytes, b.size_bytes), (Some(x), Some(y)) if x != y)
        || matches!((a.modified_unix_nanos, b.modified_unix_nanos), (Some(x), Some(y)) if x != y)
        || matches!((a.created_unix_nanos, b.created_unix_nanos), (Some(x), Some(y)) if x != y)
}

/// Strict observation consistency: missing evidence is not agreement.
/// Identity/revision present on either side must be comparable and equal;
/// size must be known and equal; timestamps must agree in presence and value.
fn observations_consistent(a: &ResourceObservation, b: &ResourceObservation) -> bool {
    match (&a.object_identity, &b.object_identity) {
        (Some(id_a), Some(id_b)) if id_a.same_object(id_b) == Some(true) => {}
        (None, None) => {}
        _ => return false,
    }
    match (&a.source_revision, &b.source_revision) {
        (Some(rev_a), Some(rev_b)) if rev_a.same_content(rev_b) == Some(true) => {}
        (None, None) => {}
        _ => return false,
    }
    if !matches!((a.size_bytes, b.size_bytes), (Some(sa), Some(sb)) if sa == sb) {
        return false;
    }
    a.modified_unix_nanos == b.modified_unix_nanos && a.created_unix_nanos == b.created_unix_nanos
}

/// Permission/validation scope of a probe. Probes coalesce only within the
/// same scope: a restricted caller must never receive a result produced for
/// a differently-authorized caller (ADR-009 scenario 19).
#[derive(Clone, Copy, PartialEq, Eq, Hash)]
// `Restricted` is exercised by tests and reserved for a future
// differently-authorized caller; coalescing separation is already enforced.
#[cfg_attr(not(test), allow(dead_code))]
pub(super) enum ProbePolicy {
    DocumentOwner,
    Restricted,
}

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
struct ProbeKey {
    doc_id: u64,
    content_generation: u64,
    policy: ProbePolicy,
}

struct ProbeTask {
    key: ProbeKey,
    slot: Arc<Mutex<FlightSlot>>,
    baseline: ResourceBaseline,
    probe_cancel: CancelToken,
    obs_seq: u64,
}

struct ProbeFlight {
    obs_seq: u64,
    subscribers: usize,
    probe_cancel: CancelToken,
    finished: bool,
    result: Option<Result<ResourceStatus, AppError>>,
}

#[derive(Default)]
struct CoordState {
    next_obs_seq: u64,
    shutdown: bool,
    worker_running: bool,
    worker_exiting: bool,
    in_flight: Option<(ProbeKey, Arc<Mutex<FlightSlot>>)>,
    queue: VecDeque<ProbeTask>,
    flights: HashMap<ProbeKey, Arc<Mutex<FlightSlot>>>,
}

struct FlightSlot {
    flight: ProbeFlight,
}

/// Single-lane, on-demand blocking probe coordinator.
/// Spawns one worker thread only when a probe is requested and lets it exit when idle.
/// Timed-out I/O keeps occupying the single active slot until it returns (no thread explosion).
pub(super) struct ResourceProbeCoordinator {
    wait_timeout: Duration,
    idle_timeout: Duration,
    inner: Arc<(Mutex<CoordState>, Condvar)>,
    worker: Mutex<Option<JoinHandle<()>>>,
}

impl ResourceProbeCoordinator {
    pub(super) fn new() -> Self {
        Self::with_timeout(PROBE_WAIT_TIMEOUT)
    }

    pub(super) fn with_timeout(wait_timeout: Duration) -> Self {
        Self::with_timeouts(wait_timeout, IDLE_WORKER_TIMEOUT)
    }

    fn with_timeouts(wait_timeout: Duration, idle_timeout: Duration) -> Self {
        Self {
            wait_timeout,
            idle_timeout,
            inner: Arc::new((Mutex::new(CoordState::default()), Condvar::new())),
            worker: Mutex::new(None),
        }
    }

    pub(super) fn shutdown(&self) {
        let handle = {
            let (lock, cv) = &*self.inner;
            let mut state = lock.lock().unwrap_or_else(|p| p.into_inner());
            state.shutdown = true;
            if let Some((_, slot)) = &state.in_flight {
                let guard = slot.lock().unwrap_or_else(|p| p.into_inner());
                guard.flight.probe_cancel.cancel();
            }
            while let Some(task) = state.queue.pop_front() {
                task.probe_cancel.cancel();
                if state
                    .flights
                    .get(&task.key)
                    .is_some_and(|slot| Arc::ptr_eq(slot, &task.slot))
                {
                    state.flights.remove(&task.key);
                }
                let mut guard = task.slot.lock().unwrap_or_else(|p| p.into_inner());
                if !guard.flight.finished {
                    guard.flight.finished = true;
                    guard.flight.result =
                        Some(Err(AppError::resource_status_error("cancelled", true)));
                }
            }
            cv.notify_all();
            self.worker.lock().unwrap_or_else(|p| p.into_inner()).take()
        };
        if let Some(h) = handle {
            // Cancellation is cooperative: a blocking filesystem call may ignore it.
            // Never let engine destruction join such a call indefinitely; the worker
            // owns only Arc-shared coordinator state and exits when the call returns.
            if h.is_finished() {
                let _ = h.join();
            }
        }
    }

    /// Runs or joins a coalesced status check for `(doc_id, content_generation)`.
    /// Returns `(obs_seq, result)` when the caller completes before cancellation or timeout.
    pub(super) fn check(
        &self,
        doc_id: u64,
        baseline: ResourceBaseline,
        caller_cancel: &CancelToken,
    ) -> Result<(u64, ResourceStatus), AppError> {
        self.check_with_policy(doc_id, baseline, caller_cancel, ProbePolicy::DocumentOwner)
    }

    pub(super) fn check_with_policy(
        &self,
        doc_id: u64,
        baseline: ResourceBaseline,
        caller_cancel: &CancelToken,
        policy: ProbePolicy,
    ) -> Result<(u64, ResourceStatus), AppError> {
        if caller_cancel.is_cancelled() {
            return Err(AppError::resource_status_error("cancelled", true));
        }
        let key = ProbeKey {
            doc_id,
            content_generation: baseline.content_generation,
            policy,
        };
        let (slot, obs_seq, spawn_worker) = {
            let (lock, cv) = &*self.inner;
            let mut state = lock.lock().unwrap_or_else(|p| p.into_inner());
            if state.shutdown {
                return Err(AppError::resource_status_error("cancelled", true));
            }
            if let Some(existing) = state.flights.get(&key).cloned() {
                let mut guard = existing.lock().unwrap_or_else(|p| p.into_inner());
                if !guard.flight.finished && !guard.flight.probe_cancel.is_cancelled() {
                    if guard.flight.subscribers >= MAX_SUBSCRIBERS_PER_CHECK {
                        return Err(AppError::resource_status_error("overloaded", true));
                    }
                    guard.flight.subscribers += 1;
                    let obs_seq = guard.flight.obs_seq;
                    drop(guard);
                    (existing, obs_seq, false)
                } else {
                    // A finished flight, or one whose last subscriber cancelled it,
                    // must not absorb a new caller. The old task keeps its own slot;
                    // completion removes the map entry only if it is still that slot.
                    drop(guard);
                    if state
                        .flights
                        .get(&key)
                        .is_some_and(|slot| Arc::ptr_eq(slot, &existing))
                    {
                        state.flights.remove(&key);
                    }
                    self.enqueue_locked(&mut state, cv, key, baseline)?
                }
            } else {
                self.enqueue_locked(&mut state, cv, key, baseline)?
            }
        };

        if spawn_worker {
            self.ensure_worker();
        }

        let deadline = Instant::now() + self.wait_timeout;
        let (lock, cv) = &*self.inner;
        loop {
            if caller_cancel.is_cancelled() {
                self.detach_subscriber(&slot, key);
                return Err(AppError::resource_status_error("cancelled", true));
            }
            {
                let mut guard = slot.lock().unwrap_or_else(|p| p.into_inner());
                if guard.flight.finished {
                    guard.flight.subscribers = guard.flight.subscribers.saturating_sub(1);
                    let res =
                        guard.flight.result.clone().unwrap_or_else(|| {
                            Err(AppError::resource_status_error("cancelled", true))
                        });
                    drop(guard);
                    return res.map(|status| (obs_seq, status));
                }
            }
            let now = Instant::now();
            if now >= deadline {
                self.detach_subscriber(&slot, key);
                return Err(AppError::resource_status_error("timeout", true));
            }
            let slice = POLL_SLICE.min(deadline - now);
            let state = lock.lock().unwrap_or_else(|p| p.into_inner());
            let _ = cv.wait_timeout(state, slice);
        }
    }

    fn enqueue_locked(
        &self,
        state: &mut CoordState,
        cv: &Condvar,
        key: ProbeKey,
        baseline: ResourceBaseline,
    ) -> Result<(Arc<Mutex<FlightSlot>>, u64, bool), AppError> {
        // Bound queued work so a hung blocking I/O cannot spawn unbounded work.
        // The single in-flight probe additionally occupies the worker lane.
        if state.queue.len() >= MAX_QUEUED_PROBES {
            return Err(AppError::resource_status_error("overloaded", true));
        }
        state.next_obs_seq += 1;
        let obs_seq = state.next_obs_seq;
        let probe_cancel = CancelToken::new();
        let slot = Arc::new(Mutex::new(FlightSlot {
            flight: ProbeFlight {
                obs_seq,
                subscribers: 1,
                probe_cancel: probe_cancel.clone(),
                finished: false,
                result: None,
            },
        }));
        state.flights.insert(key, Arc::clone(&slot));
        state.queue.push_back(ProbeTask {
            key,
            slot: Arc::clone(&slot),
            baseline,
            probe_cancel,
            obs_seq,
        });
        let spawn_worker = !state.worker_running;
        if spawn_worker {
            state.worker_running = true;
        }
        cv.notify_all();
        Ok((slot, obs_seq, spawn_worker))
    }

    fn detach_subscriber(&self, slot: &Arc<Mutex<FlightSlot>>, key: ProbeKey) {
        // Mark cancellation under the same slot lock used to join a flight.
        let last_subscriber = {
            let mut guard = slot.lock().unwrap_or_else(|p| p.into_inner());
            if guard.flight.finished {
                return;
            }
            guard.flight.subscribers = guard.flight.subscribers.saturating_sub(1);
            if guard.flight.subscribers == 0 {
                guard.flight.probe_cancel.cancel();
                true
            } else {
                false
            }
        };
        if last_subscriber {
            let (lock, cv) = &*self.inner;
            let mut state = lock.lock().unwrap_or_else(|p| p.into_inner());
            if let Some(pos) = state
                .queue
                .iter()
                .position(|task| Arc::ptr_eq(&task.slot, slot))
            {
                state.queue.remove(pos);
                if state
                    .flights
                    .get(&key)
                    .is_some_and(|current| Arc::ptr_eq(current, slot))
                {
                    state.flights.remove(&key);
                }
                let mut guard = slot.lock().unwrap_or_else(|p| p.into_inner());
                guard.flight.finished = true;
                guard.flight.result = Some(Err(AppError::resource_status_error("cancelled", true)));
                cv.notify_all();
            }
            // If already in flight, keep the slot reachable until the worker
            // finishes it; a new caller will not join a cancelled flight.
        }
    }

    fn ensure_worker(&self) {
        let mut handle_slot = self.worker.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(existing) = handle_slot.take() {
            if !existing.is_finished() {
                let exiting = {
                    let (lock, _) = &*self.inner;
                    lock.lock()
                        .unwrap_or_else(|p| p.into_inner())
                        .worker_exiting
                };
                if !exiting {
                    // An active worker already owns the lane; this spawn request
                    // raced with its start and must not replace it.
                    *handle_slot = Some(existing);
                    return;
                }
                // The old worker declared itself exiting before returning. Join
                // that bounded exit instead of stranding queued work behind a
                // handle that merely has not finished unwinding yet.
                let _ = existing.join();
            } else {
                let _ = existing.join();
            }
        }
        {
            let (lock, _) = &*self.inner;
            let mut state = lock.lock().unwrap_or_else(|p| p.into_inner());
            if state.shutdown {
                state.worker_running = false;
                state.worker_exiting = true;
                return;
            }
            state.worker_running = true;
            state.worker_exiting = false;
        }
        let shared = Arc::clone(&self.inner);
        let idle_timeout = self.idle_timeout;
        let spawned = thread::Builder::new()
            .name("omniview-resource-probe".to_string())
            .spawn(move || worker_loop(shared, idle_timeout));
        match spawned {
            Ok(h) => *handle_slot = Some(h),
            Err(_) => {
                let (lock, cv) = &*self.inner;
                let mut state = lock.lock().unwrap_or_else(|p| p.into_inner());
                state.worker_running = false;
                state.worker_exiting = false;
                while let Some(task) = state.queue.pop_front() {
                    if state
                        .flights
                        .get(&task.key)
                        .is_some_and(|slot| Arc::ptr_eq(slot, &task.slot))
                    {
                        state.flights.remove(&task.key);
                    }
                    let mut guard = task.slot.lock().unwrap_or_else(|p| p.into_inner());
                    guard.flight.finished = true;
                    guard.flight.result =
                        Some(Err(AppError::resource_status_error("overloaded", true)));
                }
                cv.notify_all();
            }
        }
    }
}

fn finish_probe(
    shared: &(Mutex<CoordState>, Condvar),
    key: ProbeKey,
    slot: &Arc<Mutex<FlightSlot>>,
    result: Result<ResourceStatus, AppError>,
) {
    {
        let mut guard = slot.lock().unwrap_or_else(|p| p.into_inner());
        guard.flight.finished = true;
        guard.flight.result = Some(result);
    }
    let (lock, cv) = shared;
    let mut state = lock.lock().unwrap_or_else(|p| p.into_inner());
    if state
        .in_flight
        .as_ref()
        .is_some_and(|(_, current)| Arc::ptr_eq(current, slot))
    {
        state.in_flight = None;
    }
    // A newer flight for the same key may already have replaced this one in
    // the map. Removing by key alone would strand that newer flight.
    if state
        .flights
        .get(&key)
        .is_some_and(|current| Arc::ptr_eq(current, slot))
    {
        state.flights.remove(&key);
    }
    cv.notify_all();
}

fn fail_queued_after_worker_panic(shared: &(Mutex<CoordState>, Condvar)) {
    let (lock, cv) = shared;
    let mut state = lock.lock().unwrap_or_else(|p| p.into_inner());
    state.worker_running = false;
    state.worker_exiting = true;
    if let Some((key, slot)) = state.in_flight.take() {
        if state
            .flights
            .get(&key)
            .is_some_and(|current| Arc::ptr_eq(current, &slot))
        {
            state.flights.remove(&key);
        }
        let mut guard = slot.lock().unwrap_or_else(|p| p.into_inner());
        if !guard.flight.finished {
            guard.flight.finished = true;
            guard.flight.result = Some(Err(AppError::resource_status_error("probe_failed", true)));
        }
    }
    while let Some(task) = state.queue.pop_front() {
        if state
            .flights
            .get(&task.key)
            .is_some_and(|slot| Arc::ptr_eq(slot, &task.slot))
        {
            state.flights.remove(&task.key);
        }
        let mut guard = task.slot.lock().unwrap_or_else(|p| p.into_inner());
        if !guard.flight.finished {
            guard.flight.finished = true;
            guard.flight.result = Some(Err(AppError::resource_status_error("probe_failed", true)));
        }
    }
    cv.notify_all();
}

fn worker_loop(shared: Arc<(Mutex<CoordState>, Condvar)>, idle_timeout: Duration) {
    let shared_ref = Arc::clone(&shared);
    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(move || {
        worker_loop_inner(shared_ref, idle_timeout)
    }));
    if result.is_err() {
        fail_queued_after_worker_panic(&shared);
    }
}

fn worker_loop_inner(shared: Arc<(Mutex<CoordState>, Condvar)>, idle_timeout: Duration) {
    let (lock, cv) = &*shared;
    loop {
        let task = {
            let mut state = lock.lock().unwrap_or_else(|p| p.into_inner());
            loop {
                if state.shutdown {
                    state.worker_running = false;
                    state.worker_exiting = true;
                    cv.notify_all();
                    return;
                }
                if let Some(next) = state.queue.pop_front() {
                    state.in_flight = Some((next.key, Arc::clone(&next.slot)));
                    break next;
                }
                let (guard, timeout) = cv
                    .wait_timeout(state, idle_timeout)
                    .unwrap_or_else(|p| p.into_inner());
                state = guard;
                if timeout.timed_out() && state.queue.is_empty() && !state.shutdown {
                    state.worker_running = false;
                    state.worker_exiting = true;
                    cv.notify_all();
                    return;
                }
            }
        };

        let result = if task.probe_cancel.is_cancelled() {
            Err(AppError::resource_status_error("cancelled", true))
        } else {
            match std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                evaluate_status(task.key.doc_id, &task.baseline, &task.probe_cancel)
            })) {
                Ok(result) => result,
                Err(_) => Err(AppError::resource_status_error("probe_failed", true)),
            }
        };
        let _ = task.obs_seq;
        finish_probe(&shared, task.key, &task.slot, result);
    }
}

/// Evaluates resource status relative to `baseline` following ADR-009 §3.1 and §3.2.
/// Performs 0 content reads on normal checks; bounded edge sampling is capped at 128 KiB.
pub(super) fn evaluate_status(
    doc_id: u64,
    baseline: &ResourceBaseline,
    cancel: &CancelToken,
) -> Result<ResourceStatus, AppError> {
    if cancel.is_cancelled() {
        return Err(AppError::resource_status_error("cancelled", true));
    }
    let mut obs = baseline.handle.observe_status(cancel)?;
    if cancel.is_cancelled() {
        return Err(AppError::resource_status_error("cancelled", true));
    }

    let (change, continuity_verified) = classify_change(baseline, &mut obs, cancel)?;

    // Cached-only facts are not live observations and must not be presented
    // as current size/time; unknown stays null.
    let cached_only = obs.scope == ObservationScope::Cached;
    Ok(ResourceStatus {
        doc_id,
        content_generation: baseline.content_generation,
        availability: obs.availability,
        read_access: obs.read_access,
        size_bytes: if cached_only {
            None
        } else {
            to_safe_size(obs.size_bytes)
        },
        modified_at: if cached_only {
            None
        } else {
            nanos_to_safe_unix_ms(obs.modified_unix_nanos)
        },
        created_at: if cached_only {
            None
        } else {
            nanos_to_safe_unix_ms(obs.created_unix_nanos)
        },
        capabilities: obs.capabilities,
        change,
        continuity_verified,
    })
}

fn classify_change(
    baseline: &ResourceBaseline,
    obs: &mut ResourceObservation,
    cancel: &CancelToken,
) -> Result<(ResourceChange, bool), AppError> {
    // 1. Unavailable source or cached-only fallback cannot prove continuity or deletion.
    if obs.availability != ResourceAvailability::Available || obs.scope == ObservationScope::Cached
    {
        return Ok((ResourceChange::Indeterminate, false));
    }

    // 2. Comparable underlying object identity mismatch always reports replacement.
    if let (Some(base_id), Some(cur_id)) = (&baseline.object_identity, &obs.object_identity) {
        if base_id.same_object(cur_id) == Some(false) {
            return Ok((ResourceChange::Replaced, false));
        }
    }

    // 3. If baseline itself drifted during open, never stitch conflicting facts.
    if !baseline.baseline_stable {
        return Ok((ResourceChange::Indeterminate, false));
    }

    // 4. Immutable snapshot with a source revision guarantee.
    let revision_cmp = match (&baseline.source_revision, &obs.source_revision) {
        (Some(base_rev), Some(cur_rev)) => base_rev.same_content(cur_rev),
        _ => None,
    };
    if obs.scope == ObservationScope::ImmutableSnapshot && revision_cmp == Some(true) {
        return Ok((ResourceChange::NoChangeObserved, true));
    }
    if revision_cmp == Some(false) {
        return Ok((ResourceChange::Modified, false));
    }

    // 5. Comparable real-time size difference.
    let size_compared = match (baseline.size_bytes, obs.size_bytes) {
        (Some(a), Some(b)) => {
            if a != b {
                return Ok((ResourceChange::Modified, false));
            }
            true
        }
        _ => false,
    };

    let mtime_changed = match (baseline.modified_unix_nanos, obs.modified_unix_nanos) {
        (Some(a), Some(b)) => a != b,
        _ => false,
    };
    let ctime_changed = match (baseline.created_unix_nanos, obs.created_unix_nanos) {
        (Some(a), Some(b)) => a != b,
        _ => false,
    };

    // 6. Metadata changed without strong revision proof: perform bounded edge sampling if allowed.
    if (mtime_changed || ctime_changed)
        && revision_cmp != Some(true)
        && obs.capabilities.bounded_sampling
    {
        if let Some(expected_fp) = &baseline.fast_fingerprint {
            match sample_edge_fingerprint(baseline.handle.as_ref(), obs, expected_fp, cancel)? {
                SampleOutcome::Matched => {
                    obs.read_access = ResourceAvailability::Available;
                    // Equal edge samples cannot rule out middle-byte edits.
                    return Ok((ResourceChange::Indeterminate, false));
                }
                SampleOutcome::Modified => {
                    obs.read_access = ResourceAvailability::Available;
                    return Ok((ResourceChange::Modified, false));
                }
                SampleOutcome::Replaced => {
                    return Ok((ResourceChange::Replaced, false));
                }
                SampleOutcome::Unreadable(reason) => {
                    obs.read_access = reason;
                    return Ok((ResourceChange::Indeterminate, false));
                }
                SampleOutcome::Drifted => {
                    return Ok((ResourceChange::Indeterminate, false));
                }
            }
        }
    }

    // 7. Strong revision proves bytes unchanged.
    if revision_cmp == Some(true) {
        if mtime_changed || ctime_changed {
            return Ok((ResourceChange::MetadataChanged, true));
        }
        return Ok((ResourceChange::NoChangeObserved, true));
    }

    // 8. Time changed without byte-identity proof.
    if mtime_changed || ctime_changed {
        return Ok((ResourceChange::Indeterminate, false));
    }

    // 9. Real-time size matched with no observed metadata drift (still weak continuity).
    if size_compared {
        return Ok((ResourceChange::NoChangeObserved, false));
    }

    Ok((ResourceChange::Indeterminate, false))
}

enum SampleOutcome {
    Matched,
    Modified,
    Replaced,
    Drifted,
    Unreadable(ResourceAvailability),
}

fn sample_edge_fingerprint(
    handle: &dyn ResourceHandle,
    obs: &ResourceObservation,
    expected_fp: &str,
    cancel: &CancelToken,
) -> Result<SampleOutcome, AppError> {
    let (mut reader, pre_obs) = match handle.open_seekable_reader_observed(cancel) {
        Ok(pair) => pair,
        Err(err) => {
            if err.params.get("reason").and_then(|v| v.as_str()) == Some("cancelled") {
                return Err(err);
            }
            let access = match err.params.get("reason").and_then(|v| v.as_str()) {
                Some("sharing_violation") => ResourceAvailability::TemporarilyUnavailable,
                Some("access_denied") => ResourceAvailability::AccessDenied,
                Some("missing") => ResourceAvailability::Missing,
                _ => ResourceAvailability::Unknown,
            };
            return Ok(SampleOutcome::Unreadable(access));
        }
    };
    if cancel.is_cancelled() {
        return Err(AppError::resource_status_error("cancelled", true));
    }
    if let (Some(a), Some(b)) = (&obs.object_identity, &pre_obs.object_identity) {
        if a.same_object(b) == Some(false) {
            return Ok(SampleOutcome::Replaced);
        }
    }
    if !observations_consistent(obs, &pre_obs) {
        return Ok(SampleOutcome::Drifted);
    }

    let actual_size = match reader.seek(SeekFrom::End(0)) {
        Ok(sz) => sz,
        Err(_) => return Ok(SampleOutcome::Drifted),
    };
    if let Some(expected_sz) = obs.size_bytes {
        if actual_size != expected_sz {
            return Ok(SampleOutcome::Drifted);
        }
    }

    let mut hasher = blake3::Hasher::new();
    hasher.update(&actual_size.to_le_bytes());

    let head_expected = (actual_size.min(EDGE_SAMPLE_BYTES as u64)) as usize;
    if head_expected > 0 {
        if reader.seek(SeekFrom::Start(0)).is_err() {
            return Ok(SampleOutcome::Drifted);
        }
        let mut head = vec![0u8; head_expected];
        let head_read = match read_exact_up_to(reader.as_mut(), &mut head, cancel)? {
            Some(n) => n,
            None => return Ok(SampleOutcome::Drifted),
        };
        if head_read != head_expected {
            return Ok(SampleOutcome::Drifted);
        }
        hasher.update(&head);
    }

    if actual_size > EDGE_SAMPLE_BYTES as u64 {
        if cancel.is_cancelled() {
            return Err(AppError::resource_status_error("cancelled", true));
        }
        let tail_offset = actual_size.saturating_sub(EDGE_SAMPLE_BYTES as u64);
        if reader.seek(SeekFrom::Start(tail_offset)).is_err() {
            return Ok(SampleOutcome::Drifted);
        }
        let mut tail = vec![0u8; EDGE_SAMPLE_BYTES];
        let tail_read = match read_exact_up_to(reader.as_mut(), &mut tail, cancel)? {
            Some(n) => n,
            None => return Ok(SampleOutcome::Drifted),
        };
        if tail_read != EDGE_SAMPLE_BYTES {
            return Ok(SampleOutcome::Drifted);
        }
        hasher.update(&tail);
    }

    drop(reader);

    let post_obs = handle.observe_status(cancel)?;
    if post_obs.availability != ResourceAvailability::Available {
        return Ok(SampleOutcome::Drifted);
    }
    if let (Some(a), Some(b)) = (&pre_obs.object_identity, &post_obs.object_identity) {
        if a.same_object(b) == Some(false) {
            return Ok(SampleOutcome::Replaced);
        }
    }
    if !observations_consistent(&pre_obs, &post_obs) {
        return Ok(SampleOutcome::Drifted);
    }

    let sample_fp = hasher.finalize().to_hex().to_string();
    Ok(if sample_fp == expected_fp {
        SampleOutcome::Matched
    } else {
        SampleOutcome::Modified
    })
}

fn read_exact_up_to(
    reader: &mut dyn Read,
    buf: &mut [u8],
    cancel: &CancelToken,
) -> Result<Option<usize>, AppError> {
    let mut total = 0usize;
    while total < buf.len() {
        if cancel.is_cancelled() {
            return Err(AppError::resource_status_error("cancelled", true));
        }
        match reader.read(&mut buf[total..]) {
            Ok(0) => break,
            Ok(n) => total += n,
            Err(_) => return Ok(None),
        }
    }
    Ok(Some(total))
}

#[cfg(test)]
mod tests {
    use super::*;
    use omniview_core::{ReadSeek, ResourceUri};
    use std::io::{self, Seek};
    use std::path::Path;
    use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
    use std::sync::Barrier;

    struct VirtualState {
        obs: ResourceObservation,
        head: Vec<u8>,
        tail: Vec<u8>,
        open_err: Option<&'static str>,
        post_obs: Option<ResourceObservation>,
        short_read: bool,
    }

    struct VirtualHandle {
        uri: ResourceUri,
        state: Mutex<VirtualState>,
        bytes_read: AtomicU64,
        obs_calls: AtomicUsize,
        block_gate: Mutex<Option<(Arc<Barrier>, Arc<Barrier>)>>,
        allow_cancel_unblock: AtomicBool,
        panic_once: AtomicBool,
    }

    impl VirtualHandle {
        fn new(size: u64, mtime: Option<u128>, byte_fill: u8) -> Arc<Self> {
            let edge = size.min(EDGE_SAMPLE_BYTES as u64) as usize;
            let obs = ResourceObservation {
                scope: ObservationScope::CurrentAddress,
                availability: ResourceAvailability::Available,
                read_access: ResourceAvailability::Unknown,
                size_bytes: Some(size),
                modified_unix_nanos: mtime,
                created_unix_nanos: Some(1_000_000_000),
                object_identity: None,
                source_revision: None,
                capabilities: ResourceStatusCapabilities {
                    live_stat: true,
                    immutable_snapshot: false,
                    bounded_sampling: true,
                    object_identity: false,
                    source_revision: false,
                },
            };
            Arc::new(Self {
                uri: ResourceUri::parse("file:///virtual/sample.log").unwrap(),
                state: Mutex::new(VirtualState {
                    obs,
                    head: vec![byte_fill; edge],
                    tail: vec![byte_fill; edge],
                    open_err: None,
                    post_obs: None,
                    short_read: false,
                }),
                bytes_read: AtomicU64::new(0),
                obs_calls: AtomicUsize::new(0),
                block_gate: Mutex::new(None),
                allow_cancel_unblock: AtomicBool::new(false),
                panic_once: AtomicBool::new(false),
            })
        }

        fn fast_fp(size: u64, head: &[u8], tail: &[u8]) -> String {
            let mut h = blake3::Hasher::new();
            h.update(&size.to_le_bytes());
            h.update(head);
            if size > EDGE_SAMPLE_BYTES as u64 {
                h.update(tail);
            }
            h.finalize().to_hex().to_string()
        }
    }

    struct VirtualReader<'a> {
        owner: &'a VirtualHandle,
        size: u64,
        pos: u64,
        head: Vec<u8>,
        tail: Vec<u8>,
        short_read: bool,
    }

    impl Read for VirtualReader<'_> {
        fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
            if self.pos >= self.size {
                return Ok(0);
            }
            let remaining = (self.size - self.pos) as usize;
            let want = buf.len().min(remaining);
            let actual = if self.short_read && want > 1 {
                // Return EOF after half the edge chunk to simulate truncation drift.
                self.pos = self.size;
                want / 2
            } else {
                for (i, slot) in buf[..want].iter_mut().enumerate() {
                    let abs = self.pos + i as u64;
                    if abs < self.head.len() as u64 {
                        *slot = self.head[abs as usize];
                    } else if self.size > EDGE_SAMPLE_BYTES as u64
                        && abs >= self.size - self.tail.len() as u64
                    {
                        let idx = (abs - (self.size - self.tail.len() as u64)) as usize;
                        *slot = self.tail[idx];
                    } else {
                        *slot = b'M';
                    }
                }
                self.pos += want as u64;
                want
            };
            self.owner
                .bytes_read
                .fetch_add(actual as u64, Ordering::SeqCst);
            Ok(actual)
        }
    }

    impl Seek for VirtualReader<'_> {
        fn seek(&mut self, from: SeekFrom) -> io::Result<u64> {
            let next = match from {
                SeekFrom::Start(n) => n as i128,
                SeekFrom::End(d) => self.size as i128 + d as i128,
                SeekFrom::Current(d) => self.pos as i128 + d as i128,
            };
            if next < 0 {
                return Err(io::Error::new(io::ErrorKind::InvalidInput, "neg seek"));
            }
            self.pos = next as u64;
            Ok(self.pos)
        }
    }

    impl ResourceHandle for VirtualHandle {
        fn uri(&self) -> &ResourceUri {
            &self.uri
        }
        fn try_local_path(&self) -> Option<&Path> {
            None
        }
        fn size_bytes(&self) -> Option<u64> {
            self.state.lock().unwrap().obs.size_bytes
        }
        fn open_reader(&self) -> Result<Box<dyn Read + Send>, AppError> {
            Err(AppError::internal("unused"))
        }
        fn open_seekable_reader(&self) -> Result<Box<dyn ReadSeek + Send>, AppError> {
            Err(AppError::internal("unused"))
        }
        fn status_capabilities(&self) -> ResourceStatusCapabilities {
            self.state.lock().unwrap().obs.capabilities
        }
        fn observe_status(&self, cancel: &CancelToken) -> Result<ResourceObservation, AppError> {
            let n = self.obs_calls.fetch_add(1, Ordering::SeqCst);
            if self.panic_once.swap(false, Ordering::SeqCst) {
                panic!("synthetic probe panic");
            }
            let gate = if n == 0 {
                self.block_gate.lock().unwrap().clone()
            } else {
                None
            };
            if let Some((entered, release)) = gate {
                entered.wait();
                if self.allow_cancel_unblock.load(Ordering::SeqCst) {
                    while !cancel.is_cancelled() {
                        thread::sleep(Duration::from_millis(5));
                    }
                    return Err(AppError::resource_status_error("cancelled", true));
                }
                release.wait();
            }
            if cancel.is_cancelled() {
                return Err(AppError::resource_status_error("cancelled", true));
            }
            let st = self.state.lock().unwrap();
            if n > 0 {
                if let Some(post) = &st.post_obs {
                    return Ok(post.clone());
                }
            }
            Ok(st.obs.clone())
        }
        fn open_seekable_reader_observed(
            &self,
            _cancel: &CancelToken,
        ) -> Result<(Box<dyn ReadSeek + Send>, ResourceObservation), AppError> {
            Err(AppError::resource_status_error("io_error", true))
        }
    }

    struct ArcVirtualHandle(Arc<VirtualHandle>);

    impl ResourceHandle for ArcVirtualHandle {
        fn uri(&self) -> &ResourceUri {
            self.0.uri()
        }
        fn try_local_path(&self) -> Option<&Path> {
            None
        }
        fn size_bytes(&self) -> Option<u64> {
            self.0.size_bytes()
        }
        fn open_reader(&self) -> Result<Box<dyn Read + Send>, AppError> {
            self.0.open_reader()
        }
        fn open_seekable_reader(&self) -> Result<Box<dyn ReadSeek + Send>, AppError> {
            self.0.open_seekable_reader()
        }
        fn status_capabilities(&self) -> ResourceStatusCapabilities {
            self.0.status_capabilities()
        }
        fn observe_status(&self, cancel: &CancelToken) -> Result<ResourceObservation, AppError> {
            self.0.observe_status(cancel)
        }
        fn open_seekable_reader_observed(
            &self,
            cancel: &CancelToken,
        ) -> Result<(Box<dyn ReadSeek + Send>, ResourceObservation), AppError> {
            if cancel.is_cancelled() {
                return Err(AppError::resource_status_error("cancelled", true));
            }
            let st = self.0.state.lock().unwrap();
            if let Some(reason) = st.open_err {
                return Err(AppError::resource_status_error(reason, true));
            }
            let size = st.obs.size_bytes.unwrap_or(0);
            let obs = st.obs.clone();
            let head = st.head.clone();
            let tail = st.tail.clone();
            let short_read = st.short_read;
            drop(st);
            struct OwnedReader {
                owner: Arc<VirtualHandle>,
                size: u64,
                pos: u64,
                head: Vec<u8>,
                tail: Vec<u8>,
                short_read: bool,
            }
            impl Read for OwnedReader {
                fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
                    let mut vr = VirtualReader {
                        owner: &self.owner,
                        size: self.size,
                        pos: self.pos,
                        head: self.head.clone(),
                        tail: self.tail.clone(),
                        short_read: self.short_read,
                    };
                    let n = vr.read(buf)?;
                    self.pos = vr.pos;
                    Ok(n)
                }
            }
            impl Seek for OwnedReader {
                fn seek(&mut self, from: SeekFrom) -> io::Result<u64> {
                    let next = match from {
                        SeekFrom::Start(n) => n as i128,
                        SeekFrom::End(d) => self.size as i128 + d as i128,
                        SeekFrom::Current(d) => self.pos as i128 + d as i128,
                    };
                    if next < 0 {
                        return Err(io::Error::new(io::ErrorKind::InvalidInput, "neg seek"));
                    }
                    self.pos = next as u64;
                    Ok(self.pos)
                }
            }
            Ok((
                Box::new(OwnedReader {
                    owner: Arc::clone(&self.0),
                    size,
                    pos: 0,
                    head,
                    tail,
                    short_read,
                }),
                obs,
            ))
        }
    }

    #[cfg(test)]
    use omniview_core::ResourceStatusCapabilities;

    fn baseline_for(vh: &Arc<VirtualHandle>, size: u64, byte_fill: u8) -> ResourceBaseline {
        // Stable baselines require strong binding; give the virtual source a
        // comparable object identity unless a test already set one.
        {
            let mut st = vh.state.lock().unwrap();
            if st.obs.object_identity.is_none() && st.obs.source_revision.is_none() {
                st.obs.object_identity = Some(ObjectIdentity {
                    scope: "win32_file_id".into(),
                    key: vec![1, 2, 3],
                });
                st.obs.capabilities.object_identity = true;
            }
        }
        let obs = vh.state.lock().unwrap().obs.clone();
        let edge = size.min(EDGE_SAMPLE_BYTES as u64) as usize;
        let fp = VirtualHandle::fast_fp(size, &vec![byte_fill; edge], &vec![byte_fill; edge]);
        ResourceBaseline::from_open(
            Arc::new(ArcVirtualHandle(Arc::clone(vh))),
            Some(obs.clone()),
            Some(obs.clone()),
            Some(obs),
            Some(size),
            Some(fp),
            None,
        )
    }

    #[test]
    fn open_rejects_conflicts_but_allows_incomplete_evidence_without_certifying_it() {
        let vh = VirtualHandle::new(100, Some(42), b'A');
        let original = vh.state.lock().unwrap().obs.clone();
        let mut current = original.clone();
        current.size_bytes = None;
        current.modified_unix_nanos = None;
        assert!(!open_observations_conflict(&original, &current));
        assert!(!observations_consistent(&original, &current));
        current.modified_unix_nanos = Some(43);
        assert!(open_observations_conflict(&original, &current));
        let mut first = original.clone();
        first.object_identity = Some(ObjectIdentity {
            scope: "test".into(),
            key: vec![1],
        });
        assert!(!open_observations_conflict(&first, &original));
        let mut replaced = first.clone();
        replaced.object_identity.as_mut().unwrap().key = vec![2];
        assert!(open_observations_conflict(&first, &replaced));
    }

    #[test]
    fn unchanged_10gb_file_reads_zero_bytes_and_sampling_is_capped_at_128kib() {
        let ten_gb = 10_u64 * 1024 * 1024 * 1024;
        let vh = VirtualHandle::new(ten_gb, Some(5_000_000_000), b'A');
        let baseline = baseline_for(&vh, ten_gb, b'A');

        // Normal check: 0 content bytes read, weak continuity.
        let status = evaluate_status(1, &baseline, &CancelToken::new()).unwrap();
        assert_eq!(status.availability, ResourceAvailability::Available);
        assert_eq!(status.read_access, ResourceAvailability::Unknown);
        assert_eq!(status.change, ResourceChange::NoChangeObserved);
        assert!(!status.continuity_verified);
        assert_eq!(vh.bytes_read.load(Ordering::SeqCst), 0);
        // 10 GB is within JS safe integer range.
        assert_eq!(status.size_bytes, Some(ten_gb));

        // Same size, mtime changed, head modified: bounded sample reads exactly 128 KiB.
        {
            let mut st = vh.state.lock().unwrap();
            st.obs.modified_unix_nanos = Some(6_000_000_000);
            st.head[0] = b'Z';
        }
        let status = evaluate_status(1, &baseline, &CancelToken::new()).unwrap();
        assert_eq!(status.change, ResourceChange::Modified);
        assert_eq!(status.read_access, ResourceAvailability::Available);
        assert_eq!(vh.bytes_read.load(Ordering::SeqCst), 128 * 1024);

        // Equal edge sample despite mtime change remains Indeterminate (cannot rule out middle edits).
        vh.bytes_read.store(0, Ordering::SeqCst);
        vh.state.lock().unwrap().head[0] = b'A';
        let status = evaluate_status(1, &baseline, &CancelToken::new()).unwrap();
        assert_eq!(status.change, ResourceChange::Indeterminate);
        assert!(!status.continuity_verified);
        assert_eq!(vh.bytes_read.load(Ordering::SeqCst), 128 * 1024);
    }

    #[test]
    fn distinguishes_replacement_sharing_lock_missing_drift_and_immutable_snapshot() {
        let vh = VirtualHandle::new(2048, Some(100), b'X');
        {
            let mut st = vh.state.lock().unwrap();
            st.obs.object_identity = Some(ObjectIdentity {
                scope: "win32_file_id".into(),
                key: vec![1, 2, 3],
            });
            st.obs.capabilities.object_identity = true;
        }
        let baseline = baseline_for(&vh, 2048, b'X');

        // Atomic replace with different object_identity even with identical bytes.
        vh.state.lock().unwrap().obs.object_identity = Some(ObjectIdentity {
            scope: "win32_file_id".into(),
            key: vec![4, 5, 6],
        });
        let st = evaluate_status(1, &baseline, &CancelToken::new()).unwrap();
        assert_eq!(st.change, ResourceChange::Replaced);
        assert!(!st.continuity_verified);

        // Restore identity, trigger sharing violation during edge sample.
        {
            let mut s = vh.state.lock().unwrap();
            s.obs.object_identity = Some(ObjectIdentity {
                scope: "win32_file_id".into(),
                key: vec![1, 2, 3],
            });
            s.obs.modified_unix_nanos = Some(200);
            s.open_err = Some("sharing_violation");
        }
        let st = evaluate_status(1, &baseline, &CancelToken::new()).unwrap();
        assert_eq!(st.availability, ResourceAvailability::Available);
        assert_eq!(st.read_access, ResourceAvailability::TemporarilyUnavailable);
        assert_eq!(st.change, ResourceChange::Indeterminate);

        // Short read during sampling discards sample.
        {
            let mut s = vh.state.lock().unwrap();
            s.open_err = None;
            s.short_read = true;
        }
        let st = evaluate_status(1, &baseline, &CancelToken::new()).unwrap();
        assert_eq!(st.change, ResourceChange::Indeterminate);
        assert!(!st.continuity_verified);

        // Missing file reports Missing + Indeterminate.
        vh.state.lock().unwrap().obs.availability = ResourceAvailability::Missing;
        let st = evaluate_status(1, &baseline, &CancelToken::new()).unwrap();
        assert_eq!(st.availability, ResourceAvailability::Missing);
        assert_eq!(st.change, ResourceChange::Indeterminate);

        // Strong revision unchanged with mtime change -> MetadataChanged with continuity_verified.
        let snap = VirtualHandle::new(512, Some(100), b'S');
        {
            let mut s = snap.state.lock().unwrap();
            s.obs.scope = ObservationScope::CurrentAddress;
            s.obs.capabilities.bounded_sampling = false;
            s.obs.capabilities.source_revision = true;
            s.obs.source_revision = Some(SourceRevision {
                scope: "rev".into(),
                token: vec![7],
                proves_bytes_unchanged: true,
            });
        }
        let snap_base = baseline_for(&snap, 512, b'S');
        snap.state.lock().unwrap().obs.modified_unix_nanos = Some(999);
        let st = evaluate_status(2, &snap_base, &CancelToken::new()).unwrap();
        assert_eq!(st.change, ResourceChange::MetadataChanged);
        assert!(st.continuity_verified);
    }

    #[test]
    fn coalesces_compatible_subscribers_and_bounds_queue_when_probe_is_blocked() {
        let coord = Arc::new(ResourceProbeCoordinator::with_timeout(Duration::from_secs(
            5,
        )));
        let vh = VirtualHandle::new(1024, Some(100), b'Q');
        let entered = Arc::new(Barrier::new(2));
        let release = Arc::new(Barrier::new(2));
        *vh.block_gate.lock().unwrap() = Some((Arc::clone(&entered), Arc::clone(&release)));
        let baseline = baseline_for(&vh, 1024, b'Q');

        let c1 = Arc::clone(&coord);
        let b1 = baseline.clone();
        let cancel1 = CancelToken::new();
        let cancel1_t = cancel1.clone();
        let t1 = thread::spawn(move || c1.check(1, b1, &cancel1_t));

        entered.wait();

        // Second subscriber joins the same (doc_id=1, gen=1) flight.
        let c2 = Arc::clone(&coord);
        let b2 = baseline.clone();
        let t2 = thread::spawn(move || c2.check(1, b2, &CancelToken::new()));

        // Cancel subscriber 1 while subscriber 2 remains attached; probe must still succeed for 2.
        wait_until(|| {
            let state = coord.inner.0.lock().unwrap();
            let joined = state
                .flights
                .values()
                .any(|slot| slot.lock().unwrap().flight.subscribers == 2);
            joined
        });
        cancel1.cancel();
        release.wait();

        let err1 = t1.join().unwrap().unwrap_err();
        assert_eq!(err1.params["reason"], "cancelled");
        let (_, st2) = t2.join().unwrap().unwrap();
        assert_eq!(st2.change, ResourceChange::NoChangeObserved);
        // Coalesced into a single underlying observation call.
        assert_eq!(vh.obs_calls.load(Ordering::SeqCst), 1);

        coord.shutdown();
    }

    #[test]
    fn timeout_keeps_blocking_probe_bounded_without_fabricating_missing() {
        let coord = ResourceProbeCoordinator::with_timeout(Duration::from_millis(80));
        let vh = VirtualHandle::new(1024, Some(100), b'T');
        // The probe blocks until it is cancelled. Nobody waits for it to start: on a
        // busy machine the timeout can come first, and then it never does.
        let entered = Arc::new(Barrier::new(1));
        let release = Arc::new(Barrier::new(2));
        *vh.block_gate.lock().unwrap() = Some((Arc::clone(&entered), Arc::clone(&release)));
        vh.allow_cancel_unblock.store(true, Ordering::SeqCst);
        let baseline = baseline_for(&vh, 1024, b'T');

        let err = coord.check(9, baseline, &CancelToken::new()).unwrap_err();
        assert_eq!(err.params["reason"], "timeout");
        assert!(err.recoverable);
        // `allow_cancel_unblock` lets the worker exit on `cancel` without waiting on `release`.
        coord.shutdown();
    }

    #[test]
    fn weak_or_one_sided_open_evidence_never_makes_stable_baseline() {
        let vh = VirtualHandle::new(2048, Some(100), b'W');
        let weak_obs = vh.state.lock().unwrap().obs.clone();
        assert!(weak_obs.object_identity.is_none());
        // Same size/time on all three observations, but no comparable
        // identity/revision: a same-size/same-time replacement during open
        // cannot be excluded, so the baseline must be unstable and status
        // classification Indeterminate rather than NoChangeObserved.
        let baseline = ResourceBaseline::from_open(
            Arc::new(ArcVirtualHandle(Arc::clone(&vh))),
            Some(weak_obs.clone()),
            Some(weak_obs.clone()),
            Some(weak_obs.clone()),
            Some(2048),
            Some("fp".into()),
            Some("hash".into()),
        );
        assert!(!baseline.baseline_stable);
        assert!(baseline.fast_fingerprint.is_none());
        assert!(baseline.verified_full_hash.is_none());
        let status = evaluate_status(1, &baseline, &CancelToken::new()).unwrap();
        assert_eq!(status.change, ResourceChange::Indeterminate);
        assert!(!status.continuity_verified);

        // One-sided evidence is likewise unstable even with identity.
        let mut strong_obs = weak_obs;
        strong_obs.object_identity = Some(ObjectIdentity {
            scope: "win32_file_id".into(),
            key: vec![1, 2, 3],
        });
        let baseline = ResourceBaseline::from_open(
            Arc::new(ArcVirtualHandle(Arc::clone(&vh))),
            Some(strong_obs.clone()),
            None,
            Some(strong_obs),
            Some(2048),
            Some("fp".into()),
            None,
        );
        assert!(!baseline.baseline_stable);
    }

    #[test]
    fn different_permission_scopes_do_not_coalesce() {
        let coord = Arc::new(ResourceProbeCoordinator::with_timeout(Duration::from_secs(
            5,
        )));
        let vh = VirtualHandle::new(1024, Some(100), b'R');
        let entered = Arc::new(Barrier::new(2));
        let release = Arc::new(Barrier::new(2));
        *vh.block_gate.lock().unwrap() = Some((Arc::clone(&entered), Arc::clone(&release)));
        let baseline = baseline_for(&vh, 1024, b'R');

        let owner_coord = Arc::clone(&coord);
        let owner_baseline = baseline.clone();
        let owner = thread::spawn(move || {
            owner_coord.check_with_policy(
                3,
                owner_baseline,
                &CancelToken::new(),
                ProbePolicy::DocumentOwner,
            )
        });
        entered.wait();
        let restricted_coord = Arc::clone(&coord);
        let restricted = thread::spawn(move || {
            restricted_coord.check_with_policy(
                3,
                baseline,
                &CancelToken::new(),
                ProbePolicy::Restricted,
            )
        });
        // The restricted probe queues separately instead of joining the
        // owner's flight.
        wait_until(|| coord.inner.0.lock().unwrap().queue.len() == 1);
        release.wait();
        owner.join().unwrap().unwrap();
        restricted.join().unwrap().unwrap();
        assert_eq!(vh.obs_calls.load(Ordering::SeqCst), 2);
        coord.shutdown();
    }

    #[test]
    fn growth_truncation_cached_only_no_timestamp_and_access_denied_evidence() {
        // Growth and truncation to zero are Modified (never safe-append proof).
        let vh = VirtualHandle::new(2048, Some(100), b'G');
        let baseline = baseline_for(&vh, 2048, b'G');
        vh.state.lock().unwrap().obs.size_bytes = Some(4096);
        let status = evaluate_status(1, &baseline, &CancelToken::new()).unwrap();
        assert_eq!(status.change, ResourceChange::Modified);
        assert_eq!(status.size_bytes, Some(4096));
        vh.state.lock().unwrap().obs.size_bytes = Some(0);
        let status = evaluate_status(1, &baseline, &CancelToken::new()).unwrap();
        assert_eq!(status.change, ResourceChange::Modified);
        assert_eq!(status.size_bytes, Some(0));

        // Access denied is reported as such, never as missing/modified.
        {
            let mut st = vh.state.lock().unwrap();
            st.obs.size_bytes = Some(2048);
            st.obs.availability = ResourceAvailability::AccessDenied;
            st.obs.read_access = ResourceAvailability::AccessDenied;
        }
        let status = evaluate_status(1, &baseline, &CancelToken::new()).unwrap();
        assert_eq!(status.availability, ResourceAvailability::AccessDenied);
        assert_eq!(status.read_access, ResourceAvailability::AccessDenied);
        assert_eq!(status.change, ResourceChange::Indeterminate);

        // Cached-only size is not a live observation: size/time stay null.
        {
            let mut st = vh.state.lock().unwrap();
            st.obs.scope = ObservationScope::Cached;
            st.obs.availability = ResourceAvailability::Unsupported;
            st.obs.read_access = ResourceAvailability::Unknown;
            st.obs.size_bytes = Some(2048);
        }
        let status = evaluate_status(1, &baseline, &CancelToken::new()).unwrap();
        assert_eq!(status.change, ResourceChange::Indeterminate);
        assert_eq!(status.size_bytes, None);
        assert_eq!(status.modified_at, None);
        assert_eq!(status.created_at, None);

        // Live size with no timestamp: time stays null, size still compares.
        let vh = VirtualHandle::new(1024, None, b'N');
        vh.state.lock().unwrap().obs.created_unix_nanos = None;
        let baseline = baseline_for(&vh, 1024, b'N');
        let status = evaluate_status(2, &baseline, &CancelToken::new()).unwrap();
        assert_eq!(status.change, ResourceChange::NoChangeObserved);
        assert_eq!(status.size_bytes, Some(1024));
        assert_eq!(status.modified_at, None);
        assert_eq!(status.created_at, None);

        // Oversized size/time drop to null instead of losing JS precision,
        // and the serialized status leaks no path/identity/error text.
        let vh = VirtualHandle::new(
            omniview_core::JS_MAX_SAFE_INTEGER + 1,
            Some(u128::MAX),
            b'J',
        );
        let baseline = baseline_for(&vh, omniview_core::JS_MAX_SAFE_INTEGER + 1, b'J');
        let status = evaluate_status(3, &baseline, &CancelToken::new()).unwrap();
        assert_eq!(status.size_bytes, None);
        assert_eq!(status.modified_at, None);
        let json = serde_json::to_value(&status).unwrap();
        let text = json.to_string();
        assert!(json.get("size_bytes").is_some_and(|v| v.is_null()));
        assert!(!text.contains("virtual"));
        assert!(!text.contains("win32_file_id"));
        assert!(json.get("uri").is_none());
        assert!(json.get("object_identity").is_none());
    }

    fn wait_until(mut condition: impl FnMut() -> bool) {
        let deadline = Instant::now() + Duration::from_secs(2);
        while !condition() {
            assert!(Instant::now() < deadline, "condition not reached");
            thread::sleep(Duration::from_millis(5));
        }
    }

    #[test]
    fn queue_and_subscriber_limits_are_enforced_with_blocked_probe() {
        // Queue: one in-flight + MAX_QUEUED_PROBES queued; the next distinct
        // document is overloaded instead of waiting behind unbounded work.
        let coord = Arc::new(ResourceProbeCoordinator::with_timeout(Duration::from_secs(
            5,
        )));
        let vh = VirtualHandle::new(1024, Some(100), b'Q');
        let entered = Arc::new(Barrier::new(2));
        let release = Arc::new(Barrier::new(2));
        *vh.block_gate.lock().unwrap() = Some((Arc::clone(&entered), Arc::clone(&release)));
        let baseline = baseline_for(&vh, 1024, b'Q');
        let mut handles = Vec::new();
        for doc_id in 1..=(MAX_QUEUED_PROBES as u64 + 1) {
            let coord = Arc::clone(&coord);
            let baseline = baseline.clone();
            handles.push(thread::spawn(move || {
                coord.check(doc_id, baseline, &CancelToken::new())
            }));
            if doc_id == 1 {
                entered.wait();
            }
        }
        wait_until(|| coord.inner.0.lock().unwrap().queue.len() == MAX_QUEUED_PROBES);
        let err = coord
            .check(999, baseline.clone(), &CancelToken::new())
            .unwrap_err();
        assert_eq!(err.params["reason"], "overloaded");
        release.wait();
        for handle in handles {
            handle.join().unwrap().unwrap();
        }
        assert_eq!(vh.obs_calls.load(Ordering::SeqCst), MAX_QUEUED_PROBES + 1);
        coord.shutdown();

        // Subscribers: MAX_SUBSCRIBERS_PER_CHECK share one flight; one more is
        // overloaded and does not start a second underlying probe.
        let coord = Arc::new(ResourceProbeCoordinator::with_timeout(Duration::from_secs(
            5,
        )));
        let vh = VirtualHandle::new(1024, Some(100), b'S');
        let entered = Arc::new(Barrier::new(2));
        let release = Arc::new(Barrier::new(2));
        *vh.block_gate.lock().unwrap() = Some((Arc::clone(&entered), Arc::clone(&release)));
        let baseline = baseline_for(&vh, 1024, b'S');
        let mut handles = Vec::new();
        for index in 0..MAX_SUBSCRIBERS_PER_CHECK {
            let coord = Arc::clone(&coord);
            let baseline = baseline.clone();
            handles.push(thread::spawn(move || {
                coord.check(7, baseline, &CancelToken::new())
            }));
            if index == 0 {
                entered.wait();
            }
        }
        wait_until(|| {
            let state = coord.inner.0.lock().unwrap();
            state.flights.values().next().is_some_and(|slot| {
                slot.lock().unwrap().flight.subscribers == MAX_SUBSCRIBERS_PER_CHECK
            })
        });
        let err = coord.check(7, baseline, &CancelToken::new()).unwrap_err();
        assert_eq!(err.params["reason"], "overloaded");
        release.wait();
        for handle in handles {
            handle.join().unwrap().unwrap();
        }
        assert_eq!(vh.obs_calls.load(Ordering::SeqCst), 1);
        coord.shutdown();
    }

    #[test]
    fn finishing_old_flight_does_not_delete_newer_flight_for_same_key() {
        let coord = ResourceProbeCoordinator::new();
        let key = ProbeKey {
            doc_id: 42,
            content_generation: 1,
            policy: ProbePolicy::DocumentOwner,
        };
        let make_slot = |obs_seq| {
            Arc::new(Mutex::new(FlightSlot {
                flight: ProbeFlight {
                    obs_seq,
                    subscribers: 1,
                    probe_cancel: CancelToken::new(),
                    finished: false,
                    result: None,
                },
            }))
        };
        let old_slot = make_slot(1);
        let new_slot = make_slot(2);
        {
            let mut state = coord.inner.0.lock().unwrap();
            state.in_flight = Some((key, Arc::clone(&old_slot)));
            state.flights.insert(key, Arc::clone(&new_slot));
        }
        finish_probe(
            &coord.inner,
            key,
            &old_slot,
            Err(AppError::resource_status_error("cancelled", true)),
        );
        let state = coord.inner.0.lock().unwrap();
        assert!(state.in_flight.is_none());
        assert!(state
            .flights
            .get(&key)
            .is_some_and(|slot| Arc::ptr_eq(slot, &new_slot)));
    }

    #[test]
    fn worker_respawns_after_idle_exit_and_exiting_handle_is_joined() {
        let coord = ResourceProbeCoordinator::with_timeouts(
            Duration::from_secs(2),
            Duration::from_millis(30),
        );
        let vh = VirtualHandle::new(1024, Some(100), b'I');
        let baseline = baseline_for(&vh, 1024, b'I');
        coord
            .check(1, baseline.clone(), &CancelToken::new())
            .unwrap();
        wait_until(|| coord.inner.0.lock().unwrap().worker_exiting);
        coord.check(1, baseline, &CancelToken::new()).unwrap();
        assert_eq!(vh.obs_calls.load(Ordering::SeqCst), 2);
        coord.shutdown();
    }

    #[test]
    fn probe_panic_is_isolated_and_next_probe_succeeds() {
        let coord = ResourceProbeCoordinator::with_timeout(Duration::from_secs(2));
        let vh = VirtualHandle::new(1024, Some(100), b'P');
        vh.panic_once.store(true, Ordering::SeqCst);
        let baseline = baseline_for(&vh, 1024, b'P');
        let err = coord
            .check(1, baseline.clone(), &CancelToken::new())
            .unwrap_err();
        assert_eq!(err.params["reason"], "probe_failed");
        let (_, status) = coord.check(1, baseline, &CancelToken::new()).unwrap();
        assert_eq!(status.change, ResourceChange::NoChangeObserved);
        coord.shutdown();
    }

    #[test]
    fn shutdown_cancels_in_flight_probe_without_joining_blocked_io() {
        let coord = Arc::new(ResourceProbeCoordinator::with_timeout(Duration::from_secs(
            5,
        )));
        let vh = VirtualHandle::new(1024, Some(100), b'B');
        let entered = Arc::new(Barrier::new(2));
        let release = Arc::new(Barrier::new(2));
        *vh.block_gate.lock().unwrap() = Some((Arc::clone(&entered), Arc::clone(&release)));
        let baseline = baseline_for(&vh, 1024, b'B');
        let check_coord = Arc::clone(&coord);
        let check = thread::spawn(move || check_coord.check(1, baseline, &CancelToken::new()));
        entered.wait();

        let started = Instant::now();
        coord.shutdown();
        assert!(
            started.elapsed() < Duration::from_secs(1),
            "shutdown joined blocked I/O"
        );
        let err = coord
            .check(2, baseline_for(&vh, 1024, b'B'), &CancelToken::new())
            .unwrap_err();
        assert_eq!(err.params["reason"], "cancelled");

        release.wait();
        let err = check.join().unwrap().unwrap_err();
        assert_eq!(err.params["reason"], "cancelled");
    }
}
