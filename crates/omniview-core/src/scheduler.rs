use crate::event::CancelToken;
use std::collections::VecDeque;
use std::sync::{Arc, Condvar, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

/// 4-tier priority levels for the microkernel's unified cross-format `ViewerWorkBudget`.
///
/// Ordering guarantees: `FirstPaint > Viewport > Prefetch > Background`.
/// Anti-starvation aging may promote `Background -> Prefetch -> Viewport`, but never
/// overtakes `FirstPaint`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum WorkPriority {
    /// Initial first-paint or open-critical work.
    FirstPaint = 0,
    /// Active foreground viewport interaction (visible render, search, progressive filter).
    Viewport = 1,
    /// Speculative adjacent page, slide, chapter, or sibling-image prefetch.
    Prefetch = 2,
    /// Background metadata hydration, sparse indexing, and content fingerprinting.
    Background = 3,
}

impl WorkPriority {
    pub const COUNT: usize = 4;
}

/// Snapshot of scheduler queue occupancy and cancelled-job reclamation.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct WorkBudgetStats {
    pub queued_by_tier: [usize; WorkPriority::COUNT],
    pub purged_cancelled: u64,
}

/// Hard cap on queued (not yet running) jobs across all priorities. Submissions
/// past the cap are rejected explicitly instead of growing memory without bound.
pub const MAX_QUEUED_JOBS: usize = 256;
/// A queued job is promoted one priority tier after waiting this long, so a
/// steady stream of viewport work cannot starve lower tiers forever.
const AGING_PROMOTION_AFTER: Duration = Duration::from_millis(250);

type Job = Box<dyn FnOnce() + Send + 'static>;

struct QueuedJob {
    job: Job,
    enqueued_at: Instant,
    doc_id: Option<u64>,
    cancel: Option<CancelToken>,
    /// Priority the job was submitted with. Aging only moves a job between
    /// queues to prevent starvation; it never changes what the job *is*, so
    /// per-document purges match on this instead of the queue it sits in.
    origin: WorkPriority,
}

#[derive(Default)]
struct QueueState {
    queues: [VecDeque<QueuedJob>; WorkPriority::COUNT],
    purged_cancelled: u64,
    shutdown: bool,
}

impl QueueState {
    fn queued_len(&self) -> usize {
        self.queues.iter().map(VecDeque::len).sum()
    }

    fn is_empty(&self) -> bool {
        self.queues.iter().all(VecDeque::is_empty)
    }

    /// Promotes the head of each lower tier when it has waited past the aging
    /// threshold, up to `Viewport` (tier 1) so `FirstPaint` (tier 0) is never pre-empted.
    fn age_queues(&mut self, now: Instant) {
        for tier in (2..self.queues.len()).rev() {
            let aged = self.queues[tier]
                .front()
                .is_some_and(|q| now.duration_since(q.enqueued_at) >= AGING_PROMOTION_AFTER);
            if aged {
                if let Some(mut job) = self.queues[tier].pop_front() {
                    job.enqueued_at = now;
                    self.queues[tier - 1].push_back(job);
                }
            }
        }
    }

    fn pop_next(&mut self) -> Option<Job> {
        self.age_queues(Instant::now());
        for q in &mut self.queues {
            while let Some(queued) = q.pop_front() {
                if queued
                    .cancel
                    .as_ref()
                    .is_some_and(CancelToken::is_cancelled)
                {
                    self.purged_cancelled += 1;
                    continue;
                }
                return Some(queued.job);
            }
        }
        None
    }

    /// Drops queued jobs of `doc_id` that were submitted at or below `min_priority`.
    /// Every queue is scanned because aging may have promoted a job out of the
    /// queue it was submitted to.
    fn purge_doc(&mut self, doc_id: u64, min_priority: WorkPriority) -> usize {
        let mut removed = 0usize;
        for q in &mut self.queues {
            let before = q.len();
            q.retain(|item| !(item.doc_id == Some(doc_id) && item.origin >= min_priority));
            removed += before - q.len();
        }
        self.purged_cancelled += removed as u64;
        removed
    }

    /// Drops queued jobs of `doc_id` that were submitted at exactly `priority`,
    /// wherever aging has moved them, and leaves jobs submitted at other
    /// priorities alone even when they currently sit in that tier's queue.
    fn purge_doc_tier(&mut self, doc_id: u64, priority: WorkPriority) -> usize {
        let mut removed = 0usize;
        for q in &mut self.queues {
            let before = q.len();
            q.retain(|item| !(item.doc_id == Some(doc_id) && item.origin == priority));
            removed += before - q.len();
        }
        self.purged_cancelled += removed as u64;
        removed
    }

    fn stats(&self) -> WorkBudgetStats {
        WorkBudgetStats {
            queued_by_tier: [
                self.queues[0].len(),
                self.queues[1].len(),
                self.queues[2].len(),
                self.queues[3].len(),
            ],
            purged_cancelled: self.purged_cancelled,
        }
    }
}

struct SharedPool {
    state: Mutex<QueueState>,
    cvar: Condvar,
}

/// Why a submission was not accepted. Callers that care (background hashing,
/// indexing) can log/skip; fire-and-forget callers may ignore it, but the job
/// is never silently queued past the bound or dropped during shutdown.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SubmitError {
    QueueFull,
    ShuttingDown,
}

/// Zero-dependency bounded 4-tier priority thread pool with per-document cancellation.
pub struct WorkScheduler {
    shared: Arc<SharedPool>,
    workers: Mutex<Vec<JoinHandle<()>>>,
}

impl WorkScheduler {
    pub fn new(worker_count: usize) -> Self {
        let count = worker_count.clamp(1, 32);
        let shared = Arc::new(SharedPool {
            state: Mutex::new(QueueState::default()),
            cvar: Condvar::new(),
        });
        let mut handles = Vec::with_capacity(count);
        for idx in 0..count {
            let shared_ref = Arc::clone(&shared);
            let builder = thread::Builder::new().name(format!("omniview-worker-{idx}"));
            let handle = builder
                .spawn(move || loop {
                    let job = {
                        let mut guard = shared_ref.state.lock().unwrap_or_else(|p| p.into_inner());
                        while guard.is_empty() && !guard.shutdown {
                            guard = shared_ref
                                .cvar
                                .wait(guard)
                                .unwrap_or_else(|p| p.into_inner());
                        }
                        if guard.shutdown && guard.is_empty() {
                            return;
                        }
                        guard.pop_next()
                    };
                    if let Some(task) = job {
                        if std::panic::catch_unwind(std::panic::AssertUnwindSafe(task)).is_err() {
                            // Sanitized: no payload, path, or user content.
                            eprintln!("omniview-worker: background job panicked (isolated)");
                        }
                    }
                })
                .expect("spawn omniview worker thread");
            handles.push(handle);
        }
        Self {
            shared,
            workers: Mutex::new(handles),
        }
    }

    /// Enqueues a task at the requested priority without document affinity.
    pub fn submit<F>(&self, priority: WorkPriority, job: F) -> Result<(), SubmitError>
    where
        F: FnOnce() + Send + 'static,
    {
        self.submit_for_doc(None, priority, None, job)
    }

    /// Enqueues a task tied to `doc_id` and an optional `CancelToken`.
    ///
    /// Already-cancelled tokens are discarded immediately without consuming queue capacity.
    pub fn submit_for_doc<F>(
        &self,
        doc_id: Option<u64>,
        priority: WorkPriority,
        cancel: Option<CancelToken>,
        job: F,
    ) -> Result<(), SubmitError>
    where
        F: FnOnce() + Send + 'static,
    {
        if cancel.as_ref().is_some_and(CancelToken::is_cancelled) {
            let mut guard = self.shared.state.lock().unwrap_or_else(|p| p.into_inner());
            guard.purged_cancelled += 1;
            return Ok(());
        }
        let mut guard = self.shared.state.lock().unwrap_or_else(|p| p.into_inner());
        if guard.shutdown {
            return Err(SubmitError::ShuttingDown);
        }
        if guard.queued_len() >= MAX_QUEUED_JOBS {
            return Err(SubmitError::QueueFull);
        }
        guard.queues[priority as usize].push_back(QueuedJob {
            job: Box::new(job),
            enqueued_at: Instant::now(),
            doc_id,
            cancel,
            origin: priority,
        });
        self.shared.cvar.notify_one();
        Ok(())
    }

    /// Immediately drops queued jobs for `doc_id` submitted at or below `min_priority`
    /// (numerically `>=`), including ones aging has since promoted to a higher queue.
    /// Returns the number of dropped queued jobs.
    pub fn cancel_queued_for_doc(&self, doc_id: u64, min_priority: WorkPriority) -> usize {
        let mut guard = self.shared.state.lock().unwrap_or_else(|p| p.into_inner());
        guard.purge_doc(doc_id, min_priority)
    }

    /// Immediately drops queued jobs for `doc_id` submitted at exactly `priority` without
    /// disturbing work submitted at other priorities (e.g., purge speculative `Prefetch` on
    /// tab switch while keeping one-shot `Background` hashing/indexing intact). The match is
    /// on the submitted priority, so a `Background` job that aged into the `Prefetch` queue
    /// survives and a `Prefetch` job that aged into the `Viewport` queue is still dropped.
    pub fn cancel_queued_tier_for_doc(&self, doc_id: u64, priority: WorkPriority) -> usize {
        let mut guard = self.shared.state.lock().unwrap_or_else(|p| p.into_inner());
        guard.purge_doc_tier(doc_id, priority)
    }

    pub fn queued_len(&self) -> usize {
        self.shared
            .state
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .queued_len()
    }

    pub fn stats(&self) -> WorkBudgetStats {
        self.shared
            .state
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .stats()
    }

    /// Signals workers to drain pending queues (or drop them when
    /// `drop_pending`) and joins them, waiting at most `timeout` in total.
    /// Workers still running after the deadline are detached (their current
    /// job finishes in the background) rather than blocking shutdown forever.
    /// Returns true when every worker joined within the deadline.
    pub fn shutdown_timeout(&self, drop_pending: bool, timeout: Duration) -> bool {
        {
            let mut guard = self.shared.state.lock().unwrap_or_else(|p| p.into_inner());
            if drop_pending {
                for q in &mut guard.queues {
                    q.clear();
                }
            }
            guard.shutdown = true;
            self.shared.cvar.notify_all();
        }
        let handles = {
            let mut guard = self.workers.lock().unwrap_or_else(|p| p.into_inner());
            std::mem::take(&mut *guard)
        };
        let deadline = Instant::now() + timeout;
        let mut all_joined = true;
        for handle in handles {
            // JoinHandle has no timed join; poll completion until the deadline.
            while !handle.is_finished() {
                if Instant::now() >= deadline {
                    all_joined = false;
                    break;
                }
                thread::sleep(Duration::from_millis(2));
            }
            if handle.is_finished() {
                let _ = handle.join();
            }
            // Unfinished handles are dropped here, detaching the thread.
        }
        all_joined
    }

    /// Bounded shutdown used by existing callers: drains or drops pending work
    /// and waits at most 5 seconds for workers to finish their current job.
    pub fn shutdown(&self, drop_pending: bool) {
        let _ = self.shutdown_timeout(drop_pending, Duration::from_secs(5));
    }
}

impl Drop for WorkScheduler {
    fn drop(&mut self) {
        // Never block process teardown indefinitely on a stuck job.
        let _ = self.shutdown_timeout(true, Duration::from_millis(500));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Barrier;

    #[test]
    fn executes_four_priority_tiers_in_strict_order() {
        let scheduler = WorkScheduler::new(1);
        let gate = Arc::new(Barrier::new(2));
        let order = Arc::new(Mutex::new(Vec::<&'static str>::new()));

        let g_block = Arc::clone(&gate);
        scheduler
            .submit(WorkPriority::FirstPaint, move || {
                g_block.wait();
            })
            .expect("submit blocker");

        for (priority, label) in [
            (WorkPriority::Background, "background"),
            (WorkPriority::Prefetch, "prefetch"),
            (WorkPriority::Viewport, "viewport"),
            (WorkPriority::FirstPaint, "first_paint"),
        ] {
            let o = Arc::clone(&order);
            scheduler
                .submit(priority, move || {
                    o.lock().unwrap().push(label);
                })
                .expect("submit job");
        }

        gate.wait();
        scheduler.shutdown(false);
        assert_eq!(
            *order.lock().unwrap(),
            vec!["first_paint", "viewport", "prefetch", "background"]
        );
    }

    #[test]
    fn rejects_submissions_past_queue_cap_and_after_shutdown() {
        let scheduler = WorkScheduler::new(1);
        let gate = Arc::new(Barrier::new(2));
        let g_block = Arc::clone(&gate);
        scheduler
            .submit(WorkPriority::FirstPaint, move || {
                g_block.wait();
            })
            .expect("submit blocker");
        // Wait until the blocker is running (queue empty) so the cap counts
        // only queued jobs.
        while scheduler.queued_len() > 0 {
            thread::sleep(Duration::from_millis(1));
        }
        for _ in 0..MAX_QUEUED_JOBS {
            scheduler
                .submit(WorkPriority::Background, || {})
                .expect("within cap");
        }
        assert_eq!(
            scheduler.submit(WorkPriority::Background, || {}),
            Err(SubmitError::QueueFull)
        );
        gate.wait();
        scheduler.shutdown(true);
        assert_eq!(
            scheduler.submit(WorkPriority::Background, || {}),
            Err(SubmitError::ShuttingDown)
        );
    }

    #[test]
    fn aged_background_job_promotes_up_to_viewport_without_overtaking_first_paint() {
        let mut state = QueueState::default();
        let old = Instant::now() - AGING_PROMOTION_AFTER - Duration::from_millis(10);
        state.queues[WorkPriority::Background as usize].push_back(QueuedJob {
            job: Box::new(|| {}),
            enqueued_at: old,
            doc_id: None,
            cancel: None,
            origin: WorkPriority::Background,
        });
        // Two aging passes promote Background -> Prefetch -> Viewport.
        state.age_queues(Instant::now());
        assert_eq!(state.queues[WorkPriority::Prefetch as usize].len(), 1);
        let later = Instant::now() + AGING_PROMOTION_AFTER + Duration::from_millis(10);
        state.age_queues(later);
        assert_eq!(state.queues[WorkPriority::Viewport as usize].len(), 1);
        // A third pass must NOT promote into FirstPaint (tier 0).
        let much_later = later + AGING_PROMOTION_AFTER + Duration::from_millis(10);
        state.age_queues(much_later);
        assert_eq!(state.queues[WorkPriority::Viewport as usize].len(), 1);
        assert!(state.queues[WorkPriority::FirstPaint as usize].is_empty());
        assert!(state.queues[WorkPriority::Background as usize].is_empty());
    }

    #[test]
    fn cancels_queued_jobs_for_switched_doc_and_skips_cancelled_tokens() {
        let scheduler = WorkScheduler::new(1);
        let gate = Arc::new(Barrier::new(2));
        let executed = Arc::new(Mutex::new(Vec::<&'static str>::new()));

        let g_block = Arc::clone(&gate);
        scheduler
            .submit(WorkPriority::FirstPaint, move || {
                g_block.wait();
            })
            .expect("blocker");
        while scheduler.queued_len() > 0 {
            thread::sleep(Duration::from_millis(1));
        }

        // Doc 1 has Viewport, Prefetch, and Background jobs queued.
        for (prio, tag) in [
            (WorkPriority::Viewport, "doc1-viewport"),
            (WorkPriority::Prefetch, "doc1-prefetch"),
            (WorkPriority::Background, "doc1-background"),
        ] {
            let ex = Arc::clone(&executed);
            scheduler
                .submit_for_doc(Some(1), prio, None, move || {
                    ex.lock().unwrap().push(tag);
                })
                .expect("submit doc1");
        }
        // Doc 2 has a cancelled token job and a live prefetch job.
        let cancelled = CancelToken::new();
        let ex_cancel = Arc::clone(&executed);
        scheduler
            .submit_for_doc(
                Some(2),
                WorkPriority::Prefetch,
                Some(cancelled.clone()),
                move || {
                    ex_cancel.lock().unwrap().push("doc2-cancelled");
                },
            )
            .expect("submit doc2 cancelled");
        cancelled.cancel();

        let ex_live = Arc::clone(&executed);
        scheduler
            .submit_for_doc(Some(2), WorkPriority::Prefetch, None, move || {
                ex_live.lock().unwrap().push("doc2-live");
            })
            .expect("submit doc2 live");

        // Switching away from doc 1 purges its Prefetch & Background work while keeping Viewport.
        let purged = scheduler.cancel_queued_for_doc(1, WorkPriority::Prefetch);
        assert_eq!(purged, 2);

        gate.wait();
        scheduler.shutdown(false);
        assert_eq!(
            *executed.lock().unwrap(),
            vec!["doc1-viewport", "doc2-live"]
        );
        assert!(scheduler.stats().purged_cancelled >= 3);
    }

    #[test]
    fn cancels_only_target_tier_preserving_background_work() {
        let scheduler = WorkScheduler::new(1);
        let gate = Arc::new(Barrier::new(2));
        let executed = Arc::new(Mutex::new(Vec::<&'static str>::new()));

        let g_block = Arc::clone(&gate);
        scheduler
            .submit(WorkPriority::FirstPaint, move || {
                g_block.wait();
            })
            .expect("blocker");
        while scheduler.queued_len() > 0 {
            thread::sleep(Duration::from_millis(1));
        }

        for (prio, tag) in [
            (WorkPriority::Viewport, "doc1-viewport"),
            (WorkPriority::Prefetch, "doc1-prefetch"),
            (WorkPriority::Background, "doc1-background"),
        ] {
            let ex = Arc::clone(&executed);
            scheduler
                .submit_for_doc(Some(1), prio, None, move || {
                    ex.lock().unwrap().push(tag);
                })
                .expect("submit doc1");
        }

        let purged = scheduler.cancel_queued_tier_for_doc(1, WorkPriority::Prefetch);
        assert_eq!(purged, 1);

        gate.wait();
        scheduler.shutdown(false);
        assert_eq!(
            *executed.lock().unwrap(),
            vec!["doc1-viewport", "doc1-background"]
        );
    }

    #[test]
    fn document_purges_match_the_submitted_priority_after_aging_moved_the_jobs() {
        let old = Instant::now() - AGING_PROMOTION_AFTER - Duration::from_millis(10);
        let aged_state = || {
            let mut state = QueueState::default();
            for origin in [WorkPriority::Background, WorkPriority::Prefetch] {
                state.queues[origin as usize].push_back(QueuedJob {
                    job: Box::new(|| {}),
                    enqueued_at: old,
                    doc_id: Some(1),
                    cancel: None,
                    origin,
                });
            }
            // One aging pass shifts both jobs up a queue: the Background job now sits in
            // the Prefetch queue and the Prefetch job in the Viewport queue.
            state.age_queues(Instant::now());
            assert_eq!(
                [
                    state.queues[WorkPriority::Viewport as usize].len(),
                    state.queues[WorkPriority::Prefetch as usize].len(),
                    state.queues[WorkPriority::Background as usize].len(),
                ],
                [1, 1, 0]
            );
            state
        };
        let origins = |state: &QueueState| -> Vec<WorkPriority> {
            state.queues.iter().flatten().map(|j| j.origin).collect()
        };

        // Tab switch: only the speculative Prefetch job goes, although it is the
        // Background job that currently occupies the Prefetch queue.
        let mut state = aged_state();
        assert_eq!(state.purge_doc_tier(1, WorkPriority::Prefetch), 1);
        assert_eq!(origins(&state), vec![WorkPriority::Background]);

        // Another document's purge never touches these jobs.
        let mut state = aged_state();
        assert_eq!(state.purge_doc_tier(2, WorkPriority::Prefetch), 0);
        assert_eq!(state.purge_doc(2, WorkPriority::FirstPaint), 0);
        assert_eq!(origins(&state).len(), 2);

        // "At or below Background" must not take the Prefetch job that aged into Viewport,
        // and "at or below Prefetch" takes both wherever they sit.
        let mut state = aged_state();
        assert_eq!(state.purge_doc(1, WorkPriority::Background), 1);
        assert_eq!(origins(&state), vec![WorkPriority::Prefetch]);
        let mut state = aged_state();
        assert_eq!(state.purge_doc(1, WorkPriority::Prefetch), 2);
        assert!(origins(&state).is_empty());
    }

    #[test]
    fn background_job_that_aged_while_queued_survives_a_tab_switch_purge() {
        let scheduler = WorkScheduler::new(1);
        let release_blocker = Arc::new(Barrier::new(2));
        let blocker = Arc::clone(&release_blocker);
        scheduler
            .submit(WorkPriority::FirstPaint, move || {
                blocker.wait();
            })
            .expect("blocker");
        while scheduler.queued_len() > 0 {
            thread::sleep(Duration::from_millis(1));
        }

        let background_ran = Arc::new(Mutex::new(false));
        let ran = Arc::clone(&background_ran);
        scheduler
            .submit_for_doc(Some(1), WorkPriority::Background, None, move || {
                *ran.lock().unwrap() = true;
            })
            .expect("doc 1 background");

        // Foreground work of another document: the worker takes it right after the
        // blocker and parks in it, so the aged Background job stays observable in queue.
        let viewport_entered = Arc::new(Barrier::new(2));
        let release_viewport = Arc::new(Barrier::new(2));
        let (entered, release) = (Arc::clone(&viewport_entered), Arc::clone(&release_viewport));
        scheduler
            .submit_for_doc(Some(2), WorkPriority::Viewport, None, move || {
                entered.wait();
                release.wait();
            })
            .expect("doc 2 viewport");

        // Only a lower bound matters: the Background job must have waited past the
        // aging threshold before the worker looks at the queues again.
        thread::sleep(AGING_PROMOTION_AFTER + Duration::from_millis(50));
        release_blocker.wait();
        viewport_entered.wait();
        assert_eq!(
            scheduler.stats().queued_by_tier,
            [0, 0, 1, 0],
            "the Background job aged into the Prefetch queue"
        );

        // What the engine does for the tab being left.
        assert_eq!(
            scheduler.cancel_queued_tier_for_doc(1, WorkPriority::Prefetch),
            0
        );

        release_viewport.wait();
        scheduler.shutdown(false);
        assert!(
            *background_ran.lock().unwrap(),
            "one-shot Background work must still run after the tab switch"
        );
    }

    #[test]
    fn panicking_job_does_not_kill_worker_and_shutdown_is_bounded() {
        let scheduler = WorkScheduler::new(1);
        scheduler
            .submit(WorkPriority::Viewport, || panic!("boom"))
            .expect("submit panic job");
        let done = Arc::new(Mutex::new(false));
        let d = Arc::clone(&done);
        scheduler
            .submit(WorkPriority::Viewport, move || {
                *d.lock().unwrap() = true;
            })
            .expect("submit follow-up");
        scheduler.shutdown(false);
        assert!(*done.lock().unwrap(), "worker survived the panic");

        // A stuck job must not block shutdown past the deadline.
        let scheduler = WorkScheduler::new(1);
        scheduler
            .submit(WorkPriority::Viewport, || {
                thread::sleep(Duration::from_secs(30));
            })
            .expect("submit stuck job");
        while scheduler.queued_len() > 0 {
            thread::sleep(Duration::from_millis(1));
        }
        let started = Instant::now();
        let joined = scheduler.shutdown_timeout(true, Duration::from_millis(100));
        assert!(!joined);
        assert!(started.elapsed() < Duration::from_secs(2));
    }
}
