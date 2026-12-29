use omniview_core::CancelToken;
use serde::{Deserialize, Serialize};
use std::sync::{Condvar, Mutex, OnceLock};
use std::time::Duration;

pub(crate) const MAX_CONSECUTIVE_HIGH: u32 = 6;
/// Bounded aging for the Low tier: after this many Normal acquisitions while a
/// Low waiter is queued, the Low waiter runs next (PDF-04 evaluation: the
/// High cap alone left Low starvable under continuous Normal load).
pub(crate) const MAX_CONSECUTIVE_NORMAL: u32 = 8;
const CANCEL_POLL_INTERVAL: Duration = Duration::from_millis(15);

/// 3-tier cooperative priority levels for serialized PDFium FFI execution.
/// Mirrors O'Reilly *Web Performance Engineering* Ch.13 cooperative scheduling:
/// visible page renders preempt thumbnails and background search, with LIFO for
/// freshest scroll viewports and bounded aging to prevent starvation.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
pub enum RenderPriority {
    High = 0,
    Normal = 1,
    Low = 2,
}

impl RenderPriority {
    pub fn from_str_opt(raw: Option<&str>) -> Self {
        match raw {
            Some("low") => Self::Low,
            Some("normal") => Self::Normal,
            _ => Self::High,
        }
    }

    #[inline]
    fn idx(self) -> usize {
        self as usize
    }
}

#[derive(Clone)]
struct Waiter {
    ticket: u64,
    cancel: Option<CancelToken>,
}

impl Waiter {
    fn is_cancelled(&self) -> bool {
        self.cancel.as_ref().is_some_and(CancelToken::is_cancelled)
    }
}

#[derive(Default)]
struct SchedulerState {
    busy: bool,
    next_ticket: u64,
    consecutive_high: u32,
    consecutive_normal: u32,
    waiters: [Vec<Waiter>; 3],
}

impl SchedulerState {
    fn prune_cancelled(&mut self) {
        for q in &mut self.waiters {
            q.retain(|w| !w.is_cancelled());
        }
    }

    fn remove_ticket(&mut self, priority: RenderPriority, ticket: u64) {
        self.waiters[priority.idx()].retain(|w| w.ticket != ticket);
    }

    fn select_next_ticket(&mut self) -> Option<(RenderPriority, u64)> {
        self.prune_cancelled();
        let hi = &self.waiters[RenderPriority::High.idx()];
        let norm = &self.waiters[RenderPriority::Normal.idx()];
        let low = &self.waiters[RenderPriority::Low.idx()];

        if !hi.is_empty()
            && (self.consecutive_high < MAX_CONSECUTIVE_HIGH || (norm.is_empty() && low.is_empty()))
        {
            // LIFO for High priority so rapid scrolling renders the freshest viewport first.
            return hi.last().map(|w| (RenderPriority::High, w.ticket));
        }
        if self.consecutive_normal >= MAX_CONSECUTIVE_NORMAL {
            if let Some(w) = low.first() {
                return Some((RenderPriority::Low, w.ticket));
            }
        }
        if let Some(w) = norm.first() {
            return Some((RenderPriority::Normal, w.ticket));
        }
        if let Some(w) = low.first() {
            return Some((RenderPriority::Low, w.ticket));
        }
        hi.last().map(|w| (RenderPriority::High, w.ticket))
    }
}

pub struct PdfiumScheduler {
    state: Mutex<SchedulerState>,
    cvar: Condvar,
}

pub struct PdfiumPermit<'a> {
    scheduler: &'a PdfiumScheduler,
}

impl Drop for PdfiumPermit<'_> {
    fn drop(&mut self) {
        let mut guard = self
            .scheduler
            .state
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        guard.busy = false;
        self.scheduler.cvar.notify_all();
    }
}

impl PdfiumScheduler {
    pub fn new() -> Self {
        Self {
            state: Mutex::new(SchedulerState::default()),
            cvar: Condvar::new(),
        }
    }

    pub fn global() -> &'static Self {
        static INSTANCE: OnceLock<PdfiumScheduler> = OnceLock::new();
        INSTANCE.get_or_init(PdfiumScheduler::new)
    }

    /// Acquires exclusive FFI execution access, respecting priority ordering, LIFO for High,
    /// bounded aging, and timely cancellation exit even while another FFI call is running.
    pub fn acquire(
        &self,
        priority: RenderPriority,
        cancel: Option<&CancelToken>,
    ) -> Option<PdfiumPermit<'_>> {
        if cancel.is_some_and(CancelToken::is_cancelled) {
            return None;
        }
        let mut guard = self.state.lock().unwrap_or_else(|p| p.into_inner());
        let ticket = guard.next_ticket;
        guard.next_ticket = guard.next_ticket.wrapping_add(1);
        guard.waiters[priority.idx()].push(Waiter {
            ticket,
            cancel: cancel.cloned(),
        });

        while guard.busy || guard.select_next_ticket() != Some((priority, ticket)) {
            if cancel.is_some_and(CancelToken::is_cancelled) {
                guard.remove_ticket(priority, ticket);
                self.cvar.notify_all();
                return None;
            }
            if cancel.is_some() {
                let (next_guard, _) = self
                    .cvar
                    .wait_timeout(guard, CANCEL_POLL_INTERVAL)
                    .unwrap_or_else(|p| p.into_inner());
                guard = next_guard;
            } else {
                guard = self.cvar.wait(guard).unwrap_or_else(|p| p.into_inner());
            }
        }

        guard.remove_ticket(priority, ticket);
        if cancel.is_some_and(CancelToken::is_cancelled) {
            self.cvar.notify_all();
            return None;
        }
        match priority {
            RenderPriority::High => {
                guard.consecutive_high = guard.consecutive_high.saturating_add(1);
            }
            RenderPriority::Normal => {
                guard.consecutive_high = 0;
                guard.consecutive_normal = guard.consecutive_normal.saturating_add(1);
            }
            RenderPriority::Low => {
                guard.consecutive_high = 0;
                guard.consecutive_normal = 0;
            }
        }
        guard.busy = true;
        Some(PdfiumPermit { scheduler: self })
    }

    /// Returns true if any non-cancelled High-priority task is currently waiting for FFI access.
    pub fn has_high_priority_waiter(&self) -> bool {
        let mut guard = self.state.lock().unwrap_or_else(|p| p.into_inner());
        guard.prune_cancelled();
        !guard.waiters[RenderPriority::High.idx()].is_empty()
    }
}

impl Default for PdfiumScheduler {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;
    use std::thread;

    fn wait_until(pred: &dyn Fn() -> bool) {
        let deadline = std::time::Instant::now() + Duration::from_secs(2);
        while !pred() && std::time::Instant::now() < deadline {
            thread::sleep(Duration::from_millis(2));
        }
    }

    #[test]
    fn high_priority_preempts_low_priority_waiters() {
        let sched = Arc::new(PdfiumScheduler::new());
        let order = Arc::new(Mutex::new(Vec::<&'static str>::new()));

        let hold = sched.acquire(RenderPriority::High, None).unwrap();

        let s_low = Arc::clone(&sched);
        let o_low = Arc::clone(&order);
        let t_low = thread::spawn(move || {
            let _p = s_low.acquire(RenderPriority::Low, None).unwrap();
            o_low.lock().unwrap().push("low");
        });

        wait_until(&|| !sched.state.lock().unwrap().waiters[RenderPriority::Low.idx()].is_empty());

        let s_hi = Arc::clone(&sched);
        let o_hi = Arc::clone(&order);
        let t_hi = thread::spawn(move || {
            let _p = s_hi.acquire(RenderPriority::High, None).unwrap();
            o_hi.lock().unwrap().push("high");
        });

        wait_until(&|| sched.has_high_priority_waiter());
        assert!(sched.has_high_priority_waiter());
        drop(hold);

        t_low.join().unwrap();
        t_hi.join().unwrap();

        assert_eq!(*order.lock().unwrap(), vec!["high", "low"]);
    }

    #[test]
    fn cancelled_task_bails_without_entering() {
        let sched = PdfiumScheduler::new();
        let cancel = CancelToken::new();
        cancel.cancel();
        assert!(sched.acquire(RenderPriority::High, Some(&cancel)).is_none());
    }

    #[test]
    fn cancelled_high_waiter_does_not_ghost_block_low_or_prefetch() {
        let sched = Arc::new(PdfiumScheduler::new());
        let hold = sched.acquire(RenderPriority::Normal, None).unwrap();

        let cancel_hi = CancelToken::new();
        let s_hi = Arc::clone(&sched);
        let c_hi = cancel_hi.clone();
        let t_hi = thread::spawn(move || s_hi.acquire(RenderPriority::High, Some(&c_hi)).is_some());

        wait_until(&|| sched.has_high_priority_waiter());
        assert!(sched.has_high_priority_waiter());

        // Cancelling the blocked High waiter must immediately unblock has_high_priority_waiter()
        // and allow the thread to exit within ~15ms even while `hold` is still active.
        cancel_hi.cancel();
        assert!(!sched.has_high_priority_waiter());
        assert!(!t_hi.join().unwrap());
        drop(hold);
    }

    #[test]
    fn high_priority_uses_lifo_for_freshest_viewport() {
        let sched = Arc::new(PdfiumScheduler::new());
        let order = Arc::new(Mutex::new(Vec::<u32>::new()));
        let hold = sched.acquire(RenderPriority::Low, None).unwrap();

        let mut handles = Vec::new();
        for id in [1u32, 2, 3] {
            let s = Arc::clone(&sched);
            let o = Arc::clone(&order);
            handles.push(thread::spawn(move || {
                let _p = s.acquire(RenderPriority::High, None).unwrap();
                o.lock().unwrap().push(id);
            }));
            wait_until(&|| {
                sched.state.lock().unwrap().waiters[RenderPriority::High.idx()].len() == id as usize
            });
        }

        drop(hold);
        for h in handles {
            h.join().unwrap();
        }
        assert_eq!(*order.lock().unwrap(), vec![3, 2, 1]);
    }

    #[test]
    fn aging_prevents_normal_starvation_under_continuous_high_load() {
        let sched = Arc::new(PdfiumScheduler::new());
        let order = Arc::new(Mutex::new(Vec::<&'static str>::new()));

        let hold = sched.acquire(RenderPriority::Low, None).unwrap();
        let s_norm = Arc::clone(&sched);
        let o_norm = Arc::clone(&order);
        let t_norm = thread::spawn(move || {
            let _p = s_norm.acquire(RenderPriority::Normal, None).unwrap();
            o_norm.lock().unwrap().push("normal");
        });
        wait_until(&|| {
            !sched.state.lock().unwrap().waiters[RenderPriority::Normal.idx()].is_empty()
        });
        drop(hold);

        // Run MAX_CONSECUTIVE_HIGH + 2 back-to-back High requests while Normal is waiting.
        // Wait: acquire Normal first while holding a permit so Normal sits in queue alongside Highs.
        t_norm.join().unwrap();
        order.lock().unwrap().clear();

        let hold2 = sched.acquire(RenderPriority::Low, None).unwrap();
        let s_norm2 = Arc::clone(&sched);
        let o_norm2 = Arc::clone(&order);
        let t_norm2 = thread::spawn(move || {
            let _p = s_norm2.acquire(RenderPriority::Normal, None).unwrap();
            o_norm2.lock().unwrap().push("normal");
        });
        wait_until(&|| {
            !sched.state.lock().unwrap().waiters[RenderPriority::Normal.idx()].is_empty()
        });

        let mut hi_threads = Vec::new();
        for idx in 1..=(MAX_CONSECUTIVE_HIGH + 2) {
            let s = Arc::clone(&sched);
            let o = Arc::clone(&order);
            hi_threads.push(thread::spawn(move || {
                let _p = s.acquire(RenderPriority::High, None).unwrap();
                o.lock().unwrap().push("high");
            }));
            wait_until(&|| {
                sched.state.lock().unwrap().waiters[RenderPriority::High.idx()].len()
                    == idx as usize
            });
        }

        drop(hold2);
        t_norm2.join().unwrap();
        for t in hi_threads {
            t.join().unwrap();
        }
        let recorded = order.lock().unwrap().clone();
        let norm_pos = recorded.iter().position(|&k| k == "normal").unwrap();
        assert!(
            norm_pos <= MAX_CONSECUTIVE_HIGH as usize,
            "normal waiter should run after at most {MAX_CONSECUTIVE_HIGH} high tasks, got {recorded:?}"
        );
    }
    #[test]
    fn aging_prevents_low_starvation_under_continuous_normal_load() {
        // PDF-04: before bounded Normal aging, a Low waiter (prefetch/search)
        // could starve forever behind a continuous Normal stream.
        let sched = Arc::new(PdfiumScheduler::new());
        let order = Arc::new(Mutex::new(Vec::<&'static str>::new()));
        let hold = sched.acquire(RenderPriority::High, None).unwrap();
        let (s_low, o_low) = (Arc::clone(&sched), Arc::clone(&order));
        let t_low = thread::spawn(move || {
            let _p = s_low.acquire(RenderPriority::Low, None).unwrap();
            o_low.lock().unwrap().push("low");
        });
        wait_until(&|| !sched.state.lock().unwrap().waiters[RenderPriority::Low.idx()].is_empty());
        let mut normals = Vec::new();
        for idx in 1..=(MAX_CONSECUTIVE_NORMAL + 4) {
            let (s, o) = (Arc::clone(&sched), Arc::clone(&order));
            normals.push(thread::spawn(move || {
                let _p = s.acquire(RenderPriority::Normal, None).unwrap();
                o.lock().unwrap().push("normal");
            }));
            wait_until(&|| {
                sched.state.lock().unwrap().waiters[RenderPriority::Normal.idx()].len()
                    == idx as usize
            });
        }
        drop(hold);
        t_low.join().unwrap();
        for t in normals {
            t.join().unwrap();
        }
        let recorded = order.lock().unwrap().clone();
        let low_pos = recorded.iter().position(|&k| k == "low").unwrap();
        assert!(
            low_pos <= MAX_CONSECUTIVE_NORMAL as usize,
            "low waiter should run after at most {MAX_CONSECUTIVE_NORMAL} normal tasks, got {recorded:?}"
        );
    }

    #[test]
    fn synthetic_queue_wait_measurement_high_behind_low_and_normal() {
        // PDF-04 reproducible queue-wait evidence (scheduler level, no
        // pdfium.dll): each FFI section is modelled as a 20 ms permit hold.
        // A High viewport request arriving while 1 Low section runs and
        // 3 Low + 2 Normal waiters are queued must wait only for the running
        // section, not for the queued lower tiers.
        let sched = Arc::new(PdfiumScheduler::new());
        let hold = sched.acquire(RenderPriority::Low, None).unwrap();
        let mut waiters = Vec::new();
        for prio in [
            RenderPriority::Low,
            RenderPriority::Low,
            RenderPriority::Low,
            RenderPriority::Normal,
            RenderPriority::Normal,
        ] {
            let s = Arc::clone(&sched);
            waiters.push(thread::spawn(move || {
                let _p = s.acquire(prio, None).unwrap();
                thread::sleep(Duration::from_millis(20));
            }));
        }
        wait_until(&|| {
            let st = sched.state.lock().unwrap();
            st.waiters.iter().map(Vec::len).sum::<usize>() == 5
        });
        let s_hi = Arc::clone(&sched);
        // Start timing inside the worker, not while the OS creates it. Confirm
        // the queue order directly as well as enforcing the 60 ms budget.
        let t_hi = thread::spawn(move || {
            let started = std::time::Instant::now();
            let _p = s_hi.acquire(RenderPriority::High, None).unwrap();
            let elapsed = started.elapsed();
            let state = s_hi.state.lock().unwrap();
            let queued = state.waiters.iter().map(Vec::len).sum::<usize>();
            (elapsed, queued)
        });
        wait_until(&|| sched.has_high_priority_waiter());
        // Release the running Low section 20 ms after High queued.
        thread::sleep(Duration::from_millis(20));
        drop(hold);
        let (high_wait, queued) = t_hi.join().unwrap();
        for w in waiters {
            w.join().unwrap();
        }
        assert_eq!(queued, 5, "High must run before every queued lower tier");
        eprintln!(
            "PDF-04 synthetic: high queue wait behind 1 running + 3 low + 2 normal (20 ms sections) = {:?}",
            high_wait
        );
        assert!(
            high_wait < Duration::from_millis(60),
            "high waited {high_wait:?}; queued lower tiers must not add their sections"
        );
    }
}
