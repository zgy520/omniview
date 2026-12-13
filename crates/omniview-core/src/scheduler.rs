use std::collections::VecDeque;
use std::sync::{Arc, Condvar, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

/// 3-tier priority levels for the microkernel's bounded background worker pool.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum WorkPriority {
    High = 0,
    Normal = 1,
    Low = 2,
}

/// Hard cap on queued (not yet running) jobs across all priorities. Submissions
/// past the cap are rejected explicitly instead of growing memory without bound.
pub const MAX_QUEUED_JOBS: usize = 256;
/// A queued job is promoted one priority tier after waiting this long, so a
/// steady stream of high-priority work cannot starve lower tiers forever.
const AGING_PROMOTION_AFTER: Duration = Duration::from_millis(250);

type Job = Box<dyn FnOnce() + Send + 'static>;

struct QueuedJob {
    job: Job,
    enqueued_at: Instant,
}

#[derive(Default)]
struct QueueState {
    queues: [VecDeque<QueuedJob>; 3],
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
    /// threshold. Only heads are considered, preserving FIFO within a tier.
    fn age_queues(&mut self, now: Instant) {
        for tier in (1..self.queues.len()).rev() {
            let aged = self.queues[tier]
                .front()
                .is_some_and(|q| now.duration_since(q.enqueued_at) >= AGING_PROMOTION_AFTER);
            if aged {
                if let Some(job) = self.queues[tier].pop_front() {
                    // Reset the wait clock so promotion is one tier per interval.
                    self.queues[tier - 1].push_back(QueuedJob {
                        job: job.job,
                        enqueued_at: now,
                    });
                }
            }
        }
    }

    fn pop_next(&mut self) -> Option<Job> {
        self.age_queues(Instant::now());
        for q in &mut self.queues {
            if let Some(queued) = q.pop_front() {
                return Some(queued.job);
            }
        }
        None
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

/// Zero-dependency bounded priority thread pool replacing unbounded `std::thread::spawn` calls.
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
                            // Timed wait so aging is re-evaluated even when no
                            // new job arrives to wake the pool.
                            let (g, _) = shared_ref
                                .cvar
                                .wait_timeout(guard, AGING_PROMOTION_AFTER)
                                .unwrap_or_else(|p| p.into_inner());
                            guard = g;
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

    /// Enqueues a task at the requested priority.
    ///
    /// Returns `Err(SubmitError::QueueFull)` when the bounded queue is full and
    /// `Err(SubmitError::ShuttingDown)` after shutdown began; the job is dropped
    /// in both cases and the caller decides how to surface it.
    pub fn submit<F>(&self, priority: WorkPriority, job: F) -> Result<(), SubmitError>
    where
        F: FnOnce() + Send + 'static,
    {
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
        });
        self.shared.cvar.notify_one();
        Ok(())
    }

    pub fn queued_len(&self) -> usize {
        self.shared
            .state
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .queued_len()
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
    fn executes_higher_priority_jobs_before_lower_priority_jobs() {
        let scheduler = WorkScheduler::new(1);
        let gate = Arc::new(Barrier::new(2));
        let order = Arc::new(Mutex::new(Vec::<&'static str>::new()));

        let g_block = Arc::clone(&gate);
        scheduler
            .submit(WorkPriority::High, move || {
                g_block.wait();
            })
            .expect("submit blocker");

        for (priority, label) in [
            (WorkPriority::Low, "low"),
            (WorkPriority::Normal, "normal"),
            (WorkPriority::High, "high"),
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
        assert_eq!(*order.lock().unwrap(), vec!["high", "normal", "low"]);
    }

    #[test]
    fn rejects_submissions_past_queue_cap_and_after_shutdown() {
        let scheduler = WorkScheduler::new(1);
        let gate = Arc::new(Barrier::new(2));
        let g_block = Arc::clone(&gate);
        scheduler
            .submit(WorkPriority::High, move || {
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
                .submit(WorkPriority::Low, || {})
                .expect("within cap");
        }
        assert_eq!(
            scheduler.submit(WorkPriority::Low, || {}),
            Err(SubmitError::QueueFull)
        );
        gate.wait();
        scheduler.shutdown(true);
        assert_eq!(
            scheduler.submit(WorkPriority::Low, || {}),
            Err(SubmitError::ShuttingDown)
        );
    }

    #[test]
    fn aged_low_priority_job_is_promoted_ahead_of_fresh_high_jobs() {
        let mut state = QueueState::default();
        let old = Instant::now() - AGING_PROMOTION_AFTER - Duration::from_millis(10);
        state.queues[WorkPriority::Low as usize].push_back(QueuedJob {
            job: Box::new(|| {}),
            enqueued_at: old,
        });
        // Two aging passes promote Low -> Normal -> High (head of high queue
        // is still behind an existing high job, but ahead of later arrivals).
        state.age_queues(Instant::now());
        assert_eq!(state.queues[WorkPriority::Normal as usize].len(), 1);
        let later = Instant::now() + AGING_PROMOTION_AFTER + Duration::from_millis(10);
        state.age_queues(later);
        assert_eq!(state.queues[WorkPriority::High as usize].len(), 1);
        assert!(state.queues[WorkPriority::Low as usize].is_empty());
    }

    #[test]
    fn panicking_job_does_not_kill_worker_and_shutdown_is_bounded() {
        let scheduler = WorkScheduler::new(1);
        scheduler
            .submit(WorkPriority::Normal, || panic!("boom"))
            .expect("submit panic job");
        let done = Arc::new(Mutex::new(false));
        let d = Arc::clone(&done);
        scheduler
            .submit(WorkPriority::Normal, move || {
                *d.lock().unwrap() = true;
            })
            .expect("submit follow-up");
        scheduler.shutdown(false);
        assert!(*done.lock().unwrap(), "worker survived the panic");

        // A stuck job must not block shutdown past the deadline.
        let scheduler = WorkScheduler::new(1);
        scheduler
            .submit(WorkPriority::Normal, || {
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
