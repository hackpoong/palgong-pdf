use std::sync::atomic::{AtomicBool, AtomicU64, AtomicU8, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use serde::Serialize;

pub const MEM_LIMIT_NONE: u8 = 0;
pub const MEM_LIMIT_SLOW: u8 = 1;
pub const MEM_LIMIT_ALL: u8 = 2;

pub mod metrics {
    use super::{AtomicU64, Ordering};

    static SEARCH_COUNT: AtomicU64 = AtomicU64::new(0);
    static INDEX_RUNS: AtomicU64 = AtomicU64::new(0);
    static INDEX_MS_SUM: AtomicU64 = AtomicU64::new(0);
    static INDEX_MS_MAX: AtomicU64 = AtomicU64::new(0);
    static LARGE_FILES: AtomicU64 = AtomicU64::new(0);
    static LARGE_MS_SUM: AtomicU64 = AtomicU64::new(0);
    static LARGE_MS_MAX: AtomicU64 = AtomicU64::new(0);
    static OCR_FILES: AtomicU64 = AtomicU64::new(0);
    static OCR_MS_SUM: AtomicU64 = AtomicU64::new(0);
    static OCR_MS_MAX: AtomicU64 = AtomicU64::new(0);
    static FAST_SCAN_RUNS: AtomicU64 = AtomicU64::new(0);
    static FAST_SCAN_MS_SUM: AtomicU64 = AtomicU64::new(0);
    static FAST_SCAN_MS_MAX: AtomicU64 = AtomicU64::new(0);

    fn update_max(slot: &AtomicU64, val: u64) {
        let mut cur = slot.load(Ordering::Relaxed);
        while val > cur {
            match slot.compare_exchange_weak(cur, val, Ordering::Relaxed, Ordering::Relaxed) {
                Ok(_) => break,
                Err(actual) => cur = actual,
            }
        }
    }

    pub fn record_search() {
        SEARCH_COUNT.fetch_add(1, Ordering::Relaxed);
    }

    pub fn record_index_run(ms: u64) {
        INDEX_RUNS.fetch_add(1, Ordering::Relaxed);
        INDEX_MS_SUM.fetch_add(ms, Ordering::Relaxed);
        update_max(&INDEX_MS_MAX, ms);
    }

    pub fn record_large_file(ms: u64) {
        LARGE_FILES.fetch_add(1, Ordering::Relaxed);
        LARGE_MS_SUM.fetch_add(ms, Ordering::Relaxed);
        update_max(&LARGE_MS_MAX, ms);
    }

    pub fn record_ocr_file(ms: u64) {
        OCR_FILES.fetch_add(1, Ordering::Relaxed);
        OCR_MS_SUM.fetch_add(ms, Ordering::Relaxed);
        update_max(&OCR_MS_MAX, ms);
    }

    pub fn record_fast_scan(ms: u64) {
        FAST_SCAN_RUNS.fetch_add(1, Ordering::Relaxed);
        FAST_SCAN_MS_SUM.fetch_add(ms, Ordering::Relaxed);
        update_max(&FAST_SCAN_MS_MAX, ms);
    }

    #[derive(Debug, Clone, Default, super::Serialize)]
    #[serde(rename_all = "camelCase")]
    pub struct FinderDeltaMetrics {
        pub search_count: u64,
        pub index_runs: u64,
        pub index_ms_sum: u64,
        pub index_ms_max: u64,
        pub large_files: u64,
        pub large_ms_sum: u64,
        pub large_ms_max: u64,
        pub ocr_files: u64,
        pub ocr_ms_sum: u64,
        pub ocr_ms_max: u64,
        pub fast_scan_runs: u64,
        pub fast_scan_ms_sum: u64,
        pub fast_scan_ms_max: u64,
    }

    pub fn take_all() -> FinderDeltaMetrics {
        FinderDeltaMetrics {
            search_count: SEARCH_COUNT.swap(0, Ordering::Relaxed),
            index_runs: INDEX_RUNS.swap(0, Ordering::Relaxed),
            index_ms_sum: INDEX_MS_SUM.swap(0, Ordering::Relaxed),
            index_ms_max: INDEX_MS_MAX.swap(0, Ordering::Relaxed),
            large_files: LARGE_FILES.swap(0, Ordering::Relaxed),
            large_ms_sum: LARGE_MS_SUM.swap(0, Ordering::Relaxed),
            large_ms_max: LARGE_MS_MAX.swap(0, Ordering::Relaxed),
            ocr_files: OCR_FILES.swap(0, Ordering::Relaxed),
            ocr_ms_sum: OCR_MS_SUM.swap(0, Ordering::Relaxed),
            ocr_ms_max: OCR_MS_MAX.swap(0, Ordering::Relaxed),
            fast_scan_runs: FAST_SCAN_RUNS.swap(0, Ordering::Relaxed),
            fast_scan_ms_sum: FAST_SCAN_MS_SUM.swap(0, Ordering::Relaxed),
            fast_scan_ms_max: FAST_SCAN_MS_MAX.swap(0, Ordering::Relaxed),
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexStatus {
    pub stage: String, // "priority" | "drives" | "rescan" | "content" | "done"
    pub current: String,
    pub found: usize,
    pub total: usize,
    pub content_done: usize,
    pub content_total: usize,
    pub large_pending: usize,
    pub ocr_pending: usize,
    pub large_done: usize,
    pub large_total: usize,
    pub ocr_done: usize,
    pub ocr_total: usize,
    pub slow_paused_by_battery: bool,
    #[serde(default)]
    pub memory_limit: u8,
    pub ocr_available: bool,
    pub unread: usize,
    pub paused: bool,
}

impl Default for IndexStatus {
    fn default() -> Self {
        Self {
            stage: "priority".to_string(),
            current: String::new(),
            found: 0,
            total: 0,
            content_done: 0,
            content_total: 0,
            large_pending: 0,
            ocr_pending: 0,
            large_done: 0,
            large_total: 0,
            ocr_done: 0,
            ocr_total: 0,
            slow_paused_by_battery: false,
            memory_limit: MEM_LIMIT_NONE,
            ocr_available: true,
            unread: 0,
            paused: false,
        }
    }
}

pub type StatusSink = Arc<dyn Fn(&IndexStatus) + Send + Sync>;

struct Inner {
    status: IndexStatus,
    last_emit: Instant,
    sink: StatusSink,
}

pub struct StatusTracker {
    inner: Mutex<Inner>,
    paused: AtomicBool,
    battery_paused: AtomicBool,
    memory_limit: AtomicU8,
    cancelled: AtomicBool,
    pause_lock: Mutex<()>,
    pause_cv: Condvar,
}

impl StatusTracker {
    pub fn new(sink: StatusSink, initial: IndexStatus) -> Self {
        let paused = initial.paused;
        let battery_paused = initial.slow_paused_by_battery;
        let memory_limit = initial.memory_limit;
        Self {
            inner: Mutex::new(Inner {
                status: initial,
                last_emit: Instant::now() - Duration::from_secs(1),
                sink,
            }),
            paused: AtomicBool::new(paused),
            battery_paused: AtomicBool::new(battery_paused),
            memory_limit: AtomicU8::new(memory_limit),
            cancelled: AtomicBool::new(false),
            pause_lock: Mutex::new(()),
            pause_cv: Condvar::new(),
        }
    }

    pub fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::Acquire)
    }

    pub fn cancel(&self) {
        self.cancelled.store(true, Ordering::Release);
        let _g = self.pause_lock.lock().unwrap_or_else(|e| e.into_inner());
        self.pause_cv.notify_all();
    }

    pub fn reset_cancel(&self) {
        self.cancelled.store(false, Ordering::Release);
    }

    pub fn is_paused(&self) -> bool {
        self.paused.load(Ordering::Relaxed)
    }

    pub fn is_battery_paused(&self) -> bool {
        self.battery_paused.load(Ordering::Relaxed)
    }

    pub fn memory_limit(&self) -> u8 {
        self.memory_limit.load(Ordering::Relaxed)
    }

    pub fn set_memory_limit(&self, level: u8) {
        let prev = self.memory_limit.swap(level, Ordering::SeqCst);
        if level < prev {
            let _g = self.pause_lock.lock().unwrap_or_else(|e| e.into_inner());
            self.pause_cv.notify_all();
        }
        if prev != level {
            let (sink, payload) = {
                let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                guard.status.memory_limit = level;
                guard.last_emit = Instant::now();
                (guard.sink.clone(), guard.status.clone())
            };
            sink(&payload);
        }
    }

    pub fn set_paused(&self, paused: bool) -> IndexStatus {
        self.paused.store(paused, Ordering::SeqCst);
        if !paused {
            let _g = self.pause_lock.lock().unwrap_or_else(|e| e.into_inner());
            self.pause_cv.notify_all();
        }
        let (sink, payload) = {
            let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            guard.status.paused = paused;
            guard.last_emit = Instant::now();
            (guard.sink.clone(), guard.status.clone())
        };
        sink(&payload);
        payload
    }

    pub fn set_battery_paused(&self, battery_paused: bool) {
        let prev = self.battery_paused.swap(battery_paused, Ordering::SeqCst);
        if !battery_paused {
            let _g = self.pause_lock.lock().unwrap_or_else(|e| e.into_inner());
            self.pause_cv.notify_all();
        }
        if prev != battery_paused {
            let (sink, payload) = {
                let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                guard.status.slow_paused_by_battery = battery_paused;
                guard.last_emit = Instant::now();
                (guard.sink.clone(), guard.status.clone())
            };
            sink(&payload);
        }
    }

    pub fn wait_if_paused(&self) {
        if (!self.paused.load(Ordering::Relaxed)
            && self.memory_limit.load(Ordering::Relaxed) < MEM_LIMIT_ALL)
            || self.cancelled.load(Ordering::Acquire)
        {
            return;
        }
        let mut guard = self.pause_lock.lock().unwrap_or_else(|e| e.into_inner());
        while (self.paused.load(Ordering::Relaxed)
            || self.memory_limit.load(Ordering::Relaxed) >= MEM_LIMIT_ALL)
            && !self.cancelled.load(Ordering::Acquire)
        {
            guard = self.pause_cv.wait(guard).unwrap_or_else(|e| e.into_inner());
        }
    }

    pub fn wait_if_slow_paused(&self) {
        if (!self.paused.load(Ordering::Relaxed)
            && !self.battery_paused.load(Ordering::Relaxed)
            && self.memory_limit.load(Ordering::Relaxed) < MEM_LIMIT_SLOW)
            || self.cancelled.load(Ordering::Acquire)
        {
            return;
        }
        let mut guard = self.pause_lock.lock().unwrap_or_else(|e| e.into_inner());
        while (self.paused.load(Ordering::Relaxed)
            || self.battery_paused.load(Ordering::Relaxed)
            || self.memory_limit.load(Ordering::Relaxed) >= MEM_LIMIT_SLOW)
            && !self.cancelled.load(Ordering::Acquire)
        {
            guard = self.pause_cv.wait(guard).unwrap_or_else(|e| e.into_inner());
        }
    }

    pub fn update(&self, mut status: IndexStatus, force: bool) {
        status.paused = self.paused.load(Ordering::Relaxed);
        status.slow_paused_by_battery = self.battery_paused.load(Ordering::Relaxed);
        status.memory_limit = self.memory_limit.load(Ordering::Relaxed);
        let emit_target = {
            let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            guard.status = status.clone();
            let elapsed = guard.last_emit.elapsed();
            if force || elapsed >= Duration::from_millis(250) {
                guard.last_emit = Instant::now();
                Some((guard.sink.clone(), status))
            } else {
                None
            }
        };
        if let Some((sink, payload)) = emit_target {
            sink(&payload);
        }
    }

    pub fn mutate<F>(&self, force: bool, f: F)
    where
        F: FnOnce(&mut IndexStatus),
    {
        let paused = self.paused.load(Ordering::Relaxed);
        let battery = self.battery_paused.load(Ordering::Relaxed);
        let mem = self.memory_limit.load(Ordering::Relaxed);
        let emit_target = {
            let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            f(&mut guard.status);
            guard.status.paused = paused;
            guard.status.slow_paused_by_battery = battery;
            guard.status.memory_limit = mem;
            let elapsed = guard.last_emit.elapsed();
            if force || elapsed >= Duration::from_millis(250) {
                guard.last_emit = Instant::now();
                Some((guard.sink.clone(), guard.status.clone()))
            } else {
                None
            }
        };
        if let Some((sink, payload)) = emit_target {
            sink(&payload);
        }
    }

    pub fn snapshot(&self) -> IndexStatus {
        self.inner
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .status
            .clone()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;

    #[test]
    fn memory_limit_controls_normal_and_slow_queues() {
        let tracker = Arc::new(StatusTracker::new(
            Arc::new(|_| {}),
            IndexStatus::default(),
        ));

        // Grade C: normal queue continues, slow queue pauses until recovery
        tracker.set_memory_limit(MEM_LIMIT_SLOW);
        tracker.wait_if_paused();

        let (tx_slow, rx_slow) = mpsc::channel();
        let t1 = tracker.clone();
        let j1 = std::thread::spawn(move || {
            t1.wait_if_slow_paused();
            let _ = tx_slow.send(());
        });
        assert!(rx_slow.recv_timeout(Duration::from_millis(60)).is_err());
        tracker.set_memory_limit(MEM_LIMIT_NONE);
        assert!(rx_slow.recv_timeout(Duration::from_secs(1)).is_ok());
        j1.join().unwrap();

        // Grade D: both normal and slow queues pause; recovering to C unblocks normal only
        tracker.set_memory_limit(MEM_LIMIT_ALL);
        let (tx_norm, rx_norm) = mpsc::channel();
        let (tx_slow2, rx_slow2) = mpsc::channel();
        let t2 = tracker.clone();
        let t3 = tracker.clone();
        let j2 = std::thread::spawn(move || {
            t2.wait_if_paused();
            let _ = tx_norm.send(());
        });
        let j3 = std::thread::spawn(move || {
            t3.wait_if_slow_paused();
            let _ = tx_slow2.send(());
        });
        assert!(rx_norm.recv_timeout(Duration::from_millis(60)).is_err());
        assert!(rx_slow2.recv_timeout(Duration::from_millis(60)).is_err());

        tracker.set_memory_limit(MEM_LIMIT_SLOW);
        assert!(rx_norm.recv_timeout(Duration::from_secs(1)).is_ok());
        assert!(rx_slow2.recv_timeout(Duration::from_millis(60)).is_err());

        tracker.set_memory_limit(MEM_LIMIT_NONE);
        assert!(rx_slow2.recv_timeout(Duration::from_secs(1)).is_ok());
        j2.join().unwrap();
        j3.join().unwrap();
    }
}
