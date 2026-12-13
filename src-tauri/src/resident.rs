use crate::state::{flush_state, AppState};
use serde_json::{json, Value};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, Manager, State, WebviewWindow};
use tokio::sync::Notify;

const MIB: u64 = 1024 * 1024;
const A_AVAILABLE: u64 = 3 * 1024 * MIB;
const A_AVAILABLE_PERCENT: u64 = 30;
const A_COMMIT_PERCENT: u64 = 75;
const A_PAGES_PER_SEC: f64 = 50.0;
const A_TOTAL: u64 = 8 * 1024 * MIB;
const B_AVAILABLE: u64 = 1536 * MIB;
const B_AVAILABLE_PERCENT: u64 = 15;
const B_COMMIT_PERCENT: u64 = 85;
const C_PAGES_PER_SEC: f64 = 200.0;
const D_AVAILABLE: u64 = 500 * MIB;
const D_AVAILABLE_PERCENT: u64 = 5;
const D_COMMIT_PERCENT: u64 = 95;
const WARMUP_CPU_PERCENT: f64 = 40.0;
const RECENT_USE: u64 = 3 * 24 * 60 * 60;
const AVERAGE_WINDOW: u64 = 120;
const WORSEN_CONFIRM: u64 = 30;
const IMPROVE_CONFIRM: u64 = 300;
const SAMPLE_NORMAL: u64 = 60;
const SAMPLE_HIDDEN_C: u64 = 15;
const PDH_BASELINE: u64 = 1;
const LOW_MEMORY_REARM: u64 = 1;
const LOGON_GRACE: u64 = 120;
const LOGON_RETRY: u64 = 600;
const LOGON_LIMIT: u64 = 1800;
const HIDDEN_REDUCE: u64 = 60;
const IDLE_REDUCE: u64 = 1200;
const IDLE_REVIEW: u64 = 600;
const IDLE_EXIT_B: u64 = 1800;
const IDLE_EXIT_C: u64 = 60;
const IDLE_LIMIT: u64 = 8 * 60 * 60;
const RESUME_GRACE: u64 = 120;
const LOG_LIMIT: u64 = 256 * 1024;
const LAST_USED: &str = "residentLastUsed";

#[derive(Clone, Copy, Debug, Eq, Ord, PartialEq, PartialOrd)]
enum Grade {
    A,
    B,
    C,
    D,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Mode {
    S0,
    S1,
    S2,
    S3,
}

#[derive(Clone, Copy, Debug, Eq, Ord, PartialEq, PartialOrd)]
enum Stage {
    R1 = 1,
    R2 = 2,
    R3 = 3,
}

#[derive(Default)]
struct Signals {
    memory: Option<(u64, u64)>, // available, total
    commit: Option<(u64, u64)>, // used, limit
    pages_per_sec: Option<f64>,
    sustained_faults: bool,
    low_memory: bool,
    battery: bool,
    saver: bool,
    cpu_percent: Option<f64>,
    blocked: bool,
}

impl Signals {
    fn grade(&self) -> Grade {
        let available = |bytes, percent| {
            self.memory
                .is_some_and(|(free, total)| free >= bytes && free * 100 >= total * percent)
        };
        let commit = |percent| {
            self.commit
                .is_some_and(|(used, limit)| used * 100 <= limit * percent)
        };
        if self.low_memory
            || (self.memory.is_some() && !available(D_AVAILABLE, D_AVAILABLE_PERCENT))
            || self
                .commit
                .is_some_and(|(used, limit)| used * 100 > limit * D_COMMIT_PERCENT)
        {
            Grade::D
        } else if self.saver
            || self.sustained_faults
            || !available(B_AVAILABLE, B_AVAILABLE_PERCENT)
            || !commit(B_COMMIT_PERCENT)
        {
            Grade::C
        } else if available(A_AVAILABLE, A_AVAILABLE_PERCENT)
            && commit(A_COMMIT_PERCENT)
            && self.memory.is_some_and(|(_, total)| total >= A_TOTAL)
            && self
                .pages_per_sec
                .is_some_and(|rate| rate < A_PAGES_PER_SEC)
        {
            Grade::A
        } else {
            Grade::B
        }
    }

    fn can_preload(&self) -> bool {
        !self.blocked
            && !self.battery
            && self.cpu_percent.is_some_and(|cpu| cpu < WARMUP_CPU_PERCENT)
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum HiddenAction {
    None,
    Reduce,
    Release(&'static str),
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum Target {
    Main,
    Finder,
}

struct Hidden {
    since: Instant,
    reduce_at: Option<Instant>,
    stage: Stage,
    target: Stage,
    request: Option<u64>,
    pressure_since: Option<(Grade, Instant)>,
    next_review: Instant,
}

impl Hidden {
    fn new(now: Instant, target: Stage, resident: &Resident) -> Self {
        Self {
            since: now,
            reduce_at: (target == Stage::R1).then(|| now + resident.duration(HIDDEN_REDUCE)),
            stage: Stage::R1,
            target,
            request: None,
            pressure_since: None,
            next_review: now + resident.duration(IDLE_REDUCE),
        }
    }

    fn next_due(&self, resident: &Resident) -> Instant {
        let mut next = self.since + resident.duration(IDLE_LIMIT);
        if let Some(at) = self.reduce_at {
            next = next.min(at);
        }
        next = next.min(self.next_review);
        if let Some((grade, since)) = self.pressure_since {
            next = next.min(
                since
                    + resident.duration(if grade == Grade::B {
                        IDLE_EXIT_B
                    } else {
                        IDLE_EXIT_C
                    }),
            );
        }
        next
    }

    fn evaluate(&mut self, now: Instant, grade: Grade, resident: &Resident) -> HiddenAction {
        let idle_at = self.since + resident.duration(IDLE_REDUCE);
        if grade == Grade::D {
            return HiddenAction::Release("critical");
        }
        if now >= self.since + resident.duration(IDLE_LIMIT) {
            return HiddenAction::Release("idle-limit");
        }
        if now >= idle_at {
            self.reduce_at = None;
            self.target = Stage::R3;
            if now >= self.next_review {
                self.next_review = now + resident.duration(IDLE_REVIEW);
            }
            match grade {
                Grade::B | Grade::C => {
                    let since = self
                        .pressure_since
                        .filter(|&(last, _)| last == grade)
                        .map_or(now, |(_, since)| since);
                    self.pressure_since = Some((grade, since));
                    let wait = if grade == Grade::B {
                        IDLE_EXIT_B
                    } else {
                        IDLE_EXIT_C
                    };
                    if now >= since + resident.duration(wait) {
                        return HiddenAction::Release(if grade == Grade::B {
                            "idle-B"
                        } else {
                            "idle-C"
                        });
                    }
                }
                _ => {
                    self.pressure_since = None;
                }
            }
        } else if self.reduce_at.is_some_and(|at| now >= at) {
            self.reduce_at = None;
            self.target = if grade == Grade::A {
                Stage::R2
            } else {
                Stage::R3
            };
        }
        if self.request.is_none() && self.stage < self.target {
            HiddenAction::Reduce
        } else {
            HiddenAction::None
        }
    }
}

struct Policy {
    mode: Mode,
    grade: Option<Grade>,
    candidate: Option<(Grade, Instant)>,
    signals: Signals,
    next_sample: Instant,
    next_preload: Instant,
    wake_until: Option<Instant>,
    hidden: Option<Hidden>,
    finder_enabled: bool,
    finder_visible: bool,
    finder_hidden: Option<Hidden>,
    activation: u64,
    next_request: u64,
    after_install: bool,
    recent: bool,
}

impl Policy {
    fn should_run_loop(&self) -> bool {
        self.mode != Mode::S0 || self.finder_enabled || self.finder_hidden.is_some()
    }

    fn any_visible(&self) -> bool {
        self.mode == Mode::S2 || self.finder_visible
    }
    fn measure_grade(&mut self, now: Instant, measured: Grade, scale: f64) {
        let Some(current) = self.grade else {
            self.grade = Some(measured);
            return;
        };
        if current == measured {
            self.candidate = None;
            return;
        }
        if measured == Grade::D {
            self.grade = Some(Grade::D);
            self.candidate = None;
            return;
        }
        let worsening = measured > current;
        let delay = if worsening {
            WORSEN_CONFIRM
        } else {
            IMPROVE_CONFIRM
        };
        let (grade, since) = self
            .candidate
            .filter(|(grade, _)| (*grade > current) == worsening)
            .map_or((measured, now), |(grade, since)| {
                // Only adopt the grade that every intervening sample supports.
                (
                    if worsening {
                        grade.min(measured)
                    } else {
                        grade.max(measured)
                    },
                    since,
                )
            });
        if now >= since + scaled(delay, scale) {
            self.grade = Some(grade);
            self.candidate = None;
        } else {
            self.candidate = Some((grade, since));
        }
    }
}

pub struct Resident {
    policy: Mutex<Policy>,
    sensors: Mutex<platform::Sensors>,
    wake: Notify,
    scale: f64,
    started: Instant,
    log_path: PathBuf,
}

fn scaled(seconds: u64, scale: f64) -> Duration {
    Duration::from_secs_f64((seconds as f64 / scale).max(0.001))
}

fn epoch_seconds() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

fn log_path(data_dir: &Path) -> PathBuf {
    data_dir.join("resident.log")
}

impl Resident {
    pub fn new(
        started: Instant,
        data_dir: &Path,
        saved: &Value,
        background: bool,
        after_install: bool,
    ) -> Self {
        let scale = std::env::var("ONPDF_RES_TIME_SCALE")
            .ok()
            .and_then(|s| s.parse::<f64>().ok())
            .filter(|n| n.is_finite() && *n >= 1.0)
            .unwrap_or(1.0);
        let recent = saved
            .get(LAST_USED)
            .and_then(Value::as_u64)
            .is_some_and(|last| epoch_seconds().saturating_sub(last) < RECENT_USE);
        Self {
            policy: Mutex::new(Policy {
                mode: if background { Mode::S1 } else { Mode::S0 },
                grade: None,
                candidate: None,
                signals: Signals::default(),
                next_sample: started,
                next_preload: started + scaled(LOGON_GRACE, scale),
                wake_until: None,
                hidden: None,
                finder_enabled: false,
                finder_visible: false,
                finder_hidden: None,
                activation: 0,
                next_request: 0,
                after_install,
                recent,
            }),
            sensors: Mutex::new(platform::Sensors::default()),
            wake: Notify::new(),
            scale,
            started,
            log_path: log_path(data_dir),
        }
    }

    fn duration(&self, seconds: u64) -> Duration {
        scaled(seconds, self.scale)
    }

    fn record(&self, policy: &Policy, reason: &str) {
        let stage = match policy.mode {
            Mode::S0 => "X".into(),
            Mode::S3 => policy
                .hidden
                .as_ref()
                .map_or("-".into(), |h| format!("{:?}", h.stage)),
            _ => "-".into(),
        };
        let grade = policy.grade.map_or("-".into(), |g| format!("{g:?}"));
        let timestamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis();
        let line = format!(
            "{timestamp} pid={} grade={grade} state={:?} stage={stage} reason={reason}\n",
            std::process::id(),
            policy.mode
        );
        if let Some(parent) = self.log_path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        if fs::metadata(&self.log_path).is_ok_and(|m| m.len() + line.len() as u64 > LOG_LIMIT) {
            if let Ok(bytes) = fs::read(&self.log_path) {
                let tail = &bytes[bytes.len().saturating_sub(LOG_LIMIT as usize / 2)..];
                let start = tail
                    .iter()
                    .position(|byte| *byte == b'\n')
                    .map_or(tail.len(), |i| i + 1);
                let _ = fs::write(&self.log_path, &tail[start..]);
            }
        }
        if let Ok(mut file) = OpenOptions::new()
            .create(true)
            .append(true)
            .open(&self.log_path)
        {
            let _ = file.write_all(line.as_bytes());
        }
    }

    fn next_due(&self, policy: &Policy) -> Instant {
        if let Some(until) = policy.wake_until {
            return until;
        }
        let mut next = policy.next_sample;
        match policy.mode {
            Mode::S1 => next = next.min(policy.next_preload),
            Mode::S3 => {
                if let Some(hidden) = policy.hidden.as_ref() {
                    next = next.min(hidden.next_due(self));
                }
            }
            _ => {}
        }
        if let Some(fhidden) = policy.finder_hidden.as_ref() {
            next = next.min(fhidden.next_due(self));
        }
        next
    }
}

fn memory_limit_for(grade: Option<Grade>) -> u8 {
    match grade {
        Some(Grade::D) => 2,
        Some(Grade::C) => 1,
        _ => 0,
    }
}

pub fn start(app: &AppHandle, state: &Arc<AppState>, background: bool) {
    let resident = &state.residency;
    let finder_enabled = crate::finder::is_enabled(app);
    {
        let mut policy = resident.policy.lock().unwrap();
        policy.finder_enabled = finder_enabled;
    }
    let mut initial_grade = None;
    if background || resident.policy.lock().unwrap().should_run_loop() {
        let now = Instant::now();
        let mut policy = resident.policy.lock().unwrap();
        if background {
            resident.record(
                &policy,
                if policy.after_install {
                    "after-install"
                } else {
                    "logon"
                },
            );
        }
        policy.signals = resident.sensors.lock().unwrap().sample(
            now,
            resident.duration(AVERAGE_WINDOW),
            background,
        );
        policy.next_sample = now
            + resident.duration(if background && !policy.after_install {
                SAMPLE_NORMAL
            } else {
                PDH_BASELINE
            });
        if background {
            policy.next_preload = if policy.signals.grade() >= Grade::C
                || (!policy.after_install && (!policy.recent || !enabled(state)))
            {
                now
            } else if policy.after_install {
                policy.next_sample
            } else {
                now + resident.duration(LOGON_GRACE)
            };
        }
        if policy.signals.grade() >= Grade::C {
            policy.grade = Some(policy.signals.grade());
            initial_grade = policy.grade;
            resident.record(
                &policy,
                if policy.signals.low_memory {
                    "low-memory"
                } else {
                    "sample"
                },
            );
        }
    }
    if initial_grade.is_some() {
        crate::finder::apply_memory_grade(app, memory_limit_for(initial_grade));
    }
    platform::watch(app);
    let app = app.clone();
    let state = Arc::clone(state);
    tauri::async_runtime::spawn(async move {
        let resident = &state.residency;
        loop {
            let due = {
                let policy = resident.policy.lock().unwrap();
                policy.should_run_loop().then(|| resident.next_due(&policy))
            };
            let Some(due) = due else {
                resident.wake.notified().await;
                continue;
            };
            if tokio::time::timeout_at(due.into(), resident.wake.notified())
                .await
                .is_ok()
            {
                continue;
            }
            let (done, waited) = tokio::sync::oneshot::channel();
            let handle = app.clone();
            if app
                .run_on_main_thread(move || {
                    let _ = done.send(tick(&handle));
                })
                .is_err()
                || !waited.await.unwrap_or(false)
            {
                break;
            }
        }
    });
}

fn tick(app: &AppHandle) -> bool {
    let state = app.state::<Arc<AppState>>();
    let resident = &state.residency;
    let now = Instant::now();
    let mut policy = resident.policy.lock().unwrap();
    if policy.wake_until.is_some_and(|until| now < until) {
        return true;
    }
    policy.wake_until = None;
    let mut grade_changed = false;
    let mut new_grade = policy.grade;
    if now >= policy.next_sample {
        let waiting = policy.mode == Mode::S1;
        let previous = policy.grade;
        policy.signals = resident.sensors.lock().unwrap().sample(
            now,
            resident.duration(AVERAGE_WINDOW),
            waiting,
        );
        let measured = policy.signals.grade();
        // Take a PDH baseline before assigning the first ordinary grade.
        if policy.grade.is_some()
            || policy.signals.pages_per_sec.is_some()
            || measured >= Grade::C
            || waiting
        {
            policy.measure_grade(now, measured, resident.scale);
        }
        if policy.grade != previous {
            grade_changed = true;
            new_grade = policy.grade;
            resident.record(
                &policy,
                if policy.signals.low_memory {
                    "low-memory"
                } else {
                    "sample"
                },
            );
            if policy.mode == Mode::S2 {
                visible_pressure(app, &state, policy.grade);
            }
        }
        let interval = if (policy.mode == Mode::S3 || policy.finder_hidden.is_some())
            && policy.grade == Some(Grade::C)
        {
            SAMPLE_HIDDEN_C
        } else {
            SAMPLE_NORMAL
        };
        policy.next_sample = now + resident.duration(interval);
        if let (Some(current), Some((grade, since))) = (policy.grade, policy.candidate) {
            let confirm = if grade > current {
                WORSEN_CONFIRM
            } else {
                IMPROVE_CONFIRM
            };
            policy.next_sample = policy.next_sample.min(since + resident.duration(confirm));
        }
    }

    let grade = policy.grade.unwrap_or_else(|| policy.signals.grade());
    let mut main_release: Option<&'static str> = None;
    let mut main_preload: Option<Stage> = None;
    let mut main_reduce = false;
    match policy.mode {
        Mode::S1 => {
            let after_install = policy.after_install;
            let reason = if grade == Grade::D {
                Some("critical")
            } else if !after_install && (!enabled(&state) || !policy.recent || grade == Grade::C) {
                Some("skip-logon")
            } else if !crate::finder::pdf_enabled(app) {
                Some("pdf-off")
            } else {
                None
            };
            if let Some(reason) = reason {
                main_release = Some(reason);
            } else if now >= policy.next_preload {
                // Inspect the rolling CPU average at the two-minute mark and at each logon retry.
                if after_install || (grade == Grade::A && policy.signals.can_preload()) {
                    main_preload = Some(if grade == Grade::A {
                        Stage::R2
                    } else {
                        Stage::R3
                    });
                } else {
                    let limit = resident.started + resident.duration(LOGON_LIMIT);
                    if now >= limit {
                        main_release = Some("logon-timeout");
                    } else {
                        let retry = resident.duration(LOGON_RETRY);
                        let elapsed = now.saturating_duration_since(resident.started);
                        let retry_number =
                            (elapsed.as_secs_f64() / retry.as_secs_f64()).floor() as u32 + 1;
                        policy.next_preload = (resident.started + retry * retry_number).min(limit);
                    }
                }
            }
            policy.next_sample = policy.next_sample.min(policy.next_preload);
        }
        Mode::S3 => {
            if let Some(hidden) = policy.hidden.as_mut() {
                match hidden.evaluate(now, grade, resident) {
                    HiddenAction::Release(reason) => main_release = Some(reason),
                    HiddenAction::Reduce => main_reduce = true,
                    HiddenAction::None => {}
                }
            }
        }
        _ => {}
    }
    let finder_action = policy
        .finder_hidden
        .as_mut()
        .map_or(HiddenAction::None, |hidden| {
            hidden.evaluate(now, grade, resident)
        });
    drop(policy);

    if grade_changed {
        crate::finder::apply_memory_grade(app, memory_limit_for(new_grade));
    }

    if let Some(reason) = main_release {
        if !quit(app, reason) {
            return false;
        }
    } else if let Some(target) = main_preload {
        if let Ok(win) = crate::create_main_window(app, &state) {
            enter_hidden(&win, &state, target, "preload");
        } else if !quit(app, "window-error") {
            return false;
        }
    } else if main_reduce {
        if let Some(win) = app.get_webview_window("main") {
            request_reduction(&win, &state);
        }
    }

    match finder_action {
        HiddenAction::Release(reason) => {
            release_finder(app, &format!("finder-{reason}"));
        }
        HiddenAction::Reduce => {
            if let Some(win) = app.get_webview_window(crate::finder::LABEL) {
                request_finder_reduction(&win, &state);
            }
        }
        HiddenAction::None => {}
    }
    true
}

pub fn enabled(state: &AppState) -> bool {
    state.resident.load(Ordering::SeqCst)
}

fn used(state: &AppState) {
    {
        let mut store = state.data.lock().unwrap();
        store.state[LAST_USED] = json!(epoch_seconds());
        store.dirty = true;
    }
    flush_state(state);
}

pub fn opened(state: &AppState) {
    let mut policy = state.residency.policy.lock().unwrap();
    policy.activation += 1;
    if policy.mode != Mode::S2 {
        policy.mode = Mode::S2;
        policy.hidden = None;
        state.residency.record(&policy, "open");
    }
    drop(policy);
    platform::restore_process();
    state.residency.wake.notify_one();
    used(state);
}

pub fn finder_opened(state: &AppState) {
    {
        let mut policy = state.residency.policy.lock().unwrap();
        policy.finder_visible = true;
        policy.finder_hidden = None;
        state.residency.record(&policy, "finder-open");
    }
    platform::restore_process();
    state.residency.wake.notify_one();
}

pub fn hide_finder(win: &WebviewWindow, state: &AppState) {
    let (release_reason, throttle_proc) = {
        let mut policy = state.residency.policy.lock().unwrap();
        if !enabled(state) {
            (Some("finder-close-disabled"), false)
        } else if policy.grade == Some(Grade::D) || platform::low_now() {
            (Some("finder-close-critical"), false)
        } else {
            policy.finder_visible = false;
            let now = Instant::now();
            policy.finder_hidden = Some(Hidden::new(now, Stage::R1, &state.residency));
            if policy.grade == Some(Grade::C) {
                policy.next_sample = policy
                    .next_sample
                    .min(now + state.residency.duration(SAMPLE_HIDDEN_C));
            }
            state.residency.record(&policy, "finder-close");
            (None, !policy.any_visible())
        }
    };
    if let Some(reason) = release_reason {
        release_finder(win.app_handle(), reason);
        return;
    }
    let _ = win.hide();
    platform::lighten(win, throttle_proc);
    request_finder_reduction(win, state);
    state.residency.wake.notify_one();
}

pub fn restore_finder(
    win: &WebviewWindow,
    state: &AppState,
    show: impl FnOnce(WebviewWindow) + Send + 'static,
) {
    let stage = {
        let mut policy = state.residency.policy.lock().unwrap();
        let stage = policy.finder_hidden.take().map(|h| h.stage);
        policy.finder_visible = true;
        state.residency.record(&policy, "finder-restore");
        stage
    };
    state.residency.wake.notify_one();
    if let Some(stage) = stage {
        platform::restore(win, stage, show);
    } else {
        platform::restore_process();
        show(win.clone());
    }
}

fn release_finder(app: &AppHandle, reason: &str) {
    if let Some(state) = app.try_state::<Arc<AppState>>() {
        let mut policy = state.residency.policy.lock().unwrap();
        policy.finder_visible = false;
        policy.finder_hidden = None;
        state.residency.record(&policy, reason);
    }
    if let Some(fstate) = app.try_state::<crate::finder::commands::AppState>() {
        fstate.preview_cache.clear();
    }
    crate::finder::window::destroy_window_for_release(app);
}

pub fn close_requested(win: &WebviewWindow, state: &AppState) {
    if enabled(state) {
        let activation = state.residency.policy.lock().unwrap().activation;
        let _ = win.emit("app:resident-hide", json!({ "close": activation }));
    } else {
        let _ = win.emit("app:close-request", ());
    }
}

pub fn record_show_memory(state: &AppState) {
    let mem = platform::private_memory();
    let key = format!("mem.show.{}", crate::telemetry::bucket_mem_mb(mem));
    state.native_telemetry.record(&state.data_dir, &[], &[(&key, 1)], false);
}

pub fn hide(win: &WebviewWindow, state: &AppState, activation: u64) -> bool {
    let mut policy = state.residency.policy.lock().unwrap();
    if !enabled(state) || policy.activation != activation {
        return false;
    }
    // 창이 보이는데 상태가 「보임(S2)」이 아니면(opened()를 거치지 않고 창이 보인 경우) 바로잡고 숨긴다.
    // 예전에는 여기서 조용히 거절해 닫기(X)가 먹히지 않았다.
    if policy.mode != Mode::S2 {
        if !win.is_visible().unwrap_or(false) {
            return false;
        }
        policy.mode = Mode::S2;
        policy.hidden = None;
        state.residency.record(&policy, "close-fix");
    }
    let critical = policy.grade == Some(Grade::D) || platform::low_now();
    drop(policy);
    used(state);
    if critical {
        quit(win.app_handle(), "close-critical");
        return true;
    }
    if win.hide().is_err() {
        return false;
    }
    let mem = platform::private_memory();
    let mem_key = format!("mem.hide.{}", crate::telemetry::bucket_mem_mb(mem));
    state.native_telemetry.record(&state.data_dir, &[], &[(&mem_key, 1)], false);
    enter_hidden(win, state, Stage::R1, "close");
    true
}

fn enter_hidden(win: &WebviewWindow, state: &AppState, target: Stage, reason: &str) {
    let resident = &state.residency;
    let now = Instant::now();
    state.start_hidden.store(true, Ordering::SeqCst);
    let throttle_proc = {
        let mut policy = resident.policy.lock().unwrap();
        policy.mode = Mode::S3;
        policy.hidden = Some(Hidden::new(now, target, resident));
        if policy.grade == Some(Grade::C) {
            policy.next_sample = policy
                .next_sample
                .min(now + resident.duration(SAMPLE_HIDDEN_C));
        }
        resident.record(&policy, reason);
        !policy.any_visible()
    };
    platform::lighten(win, throttle_proc);
    crate::boot::show_tray(win.app_handle());
    request_reduction(win, state);
    resident.wake.notify_one();
}

fn visible_pressure(app: &AppHandle, state: &AppState, grade: Option<Grade>) {
    if state.renderer_ready.load(Ordering::SeqCst) && matches!(grade, Some(Grade::C | Grade::D)) {
        state.native_telemetry.record(&state.data_dir, &[("mem.pressure", 1)], &[], false);
        if let Some(win) = app.get_webview_window("main") {
            let _ = win.emit("app:resident-pressure", grade == Some(Grade::D));
        }
    }
}

fn low_memory(app: &AppHandle) {
    let state = app.state::<Arc<AppState>>();
    state.native_telemetry.record(&state.data_dir, &[("mem.pressure", 1)], &[], false);
    let (main_action, finder_release) = {
        let mut policy = state.residency.policy.lock().unwrap();
        if !policy.should_run_loop() {
            return;
        }
        let previous = policy.grade;
        policy.grade = Some(Grade::D);
        policy.candidate = None;
        if previous != policy.grade {
            state.residency.record(&policy, "low-memory");
        }
        let main_action = if policy.mode == Mode::S2 {
            (previous != policy.grade).then_some(true)
        } else if matches!(policy.mode, Mode::S1 | Mode::S3) {
            Some(false)
        } else {
            None
        };
        let finder_release = policy.finder_hidden.is_some();
        (main_action, finder_release)
    };
    if finder_release {
        release_finder(app, "finder-low-memory");
    }
    crate::finder::apply_memory_grade(app, memory_limit_for(Some(Grade::D)));
    match main_action {
        Some(true) => visible_pressure(app, &state, Some(Grade::D)),
        Some(false) => {
            quit(app, "low-memory");
        }
        None => {}
    }
}

fn resumed(app: &AppHandle) {
    let state = app.state::<Arc<AppState>>();
    let resident = &state.residency;
    let now = Instant::now();
    let until = now + resident.duration(RESUME_GRACE);
    let waiting = {
        let mut policy = resident.policy.lock().unwrap();
        policy.wake_until = Some(until);
        policy.next_sample = until;
        policy.candidate = None;
        policy.mode == Mode::S1
    };
    let mut sensors = resident.sensors.lock().unwrap();
    *sensors = platform::Sensors::default();
    // Start a fresh CPU/PDH interval for the evaluation after the wake grace period.
    sensors.sample(now, resident.duration(AVERAGE_WINDOW), waiting);
    resident.wake.notify_one();
}

fn request_reduction(win: &WebviewWindow, state: &AppState) {
    if !state.renderer_ready.load(Ordering::SeqCst) {
        return;
    }
    let resident = &state.residency;
    let (id, target, resume) = {
        let mut policy = resident.policy.lock().unwrap();
        let id = policy.next_request + 1;
        let Some(hidden) = policy.hidden.as_mut() else {
            return;
        };
        if hidden.request.is_some() || hidden.stage >= hidden.target {
            return;
        }
        hidden.request = Some(id);
        let reduction = (id, hidden.target, hidden.stage >= Stage::R2);
        policy.next_request = id;
        reduction
    };
    platform::prepare_reduction(win, resume, move |win| {
        let _ = win.emit(
            "app:resident-hide",
            json!({ "request": id, "stage": target as u8 }),
        );
    });
}

fn request_finder_reduction(win: &WebviewWindow, state: &AppState) {
    let resident = &state.residency;
    let (id, target, resume) = {
        let mut policy = resident.policy.lock().unwrap();
        let id = policy.next_request + 1;
        let Some(hidden) = policy.finder_hidden.as_mut() else {
            return;
        };
        if hidden.request.is_some() || hidden.stage >= hidden.target {
            return;
        }
        hidden.request = Some(id);
        let reduction = (id, hidden.target, hidden.stage >= Stage::R2);
        policy.next_request = id;
        reduction
    };
    platform::prepare_reduction(win, resume, move |win| {
        platform::reduce(&win, Target::Finder, id, target);
    });
}

pub fn restore(
    win: &WebviewWindow,
    state: &AppState,
    show: impl FnOnce(WebviewWindow) + Send + 'static,
) {
    let hidden = state
        .residency
        .policy
        .lock()
        .unwrap()
        .hidden
        .as_ref()
        .map(|hidden| hidden.stage);
    opened(state);
    let mem = platform::private_memory();
    let mem_key = format!("mem.restore.{}", crate::telemetry::bucket_mem_mb(mem));
    state.native_telemetry.record(
        &state.data_dir,
        &[("startup.kind.resident", 1)],
        &[(&mem_key, 1)],
        false,
    );
    if let Some(stage) = hidden {
        crate::boot::hide_tray(win.app_handle());
        platform::restore(win, stage, show);
    } else {
        show(win.clone());
    }
}

pub fn stopped(state: &AppState, reason: &str) {
    let mut policy = state.residency.policy.lock().unwrap();
    let visible = policy.mode == Mode::S2;
    if policy.mode != Mode::S0 {
        policy.mode = Mode::S0;
        policy.hidden = None;
        state.residency.record(&policy, reason);
    }
    drop(policy);
    if visible {
        used(state);
    }
}

/// 끝내기. 사용자가 끝내기를 고른 경우(quit·tray-quit·end-session)가 아니고 Finder가 켜져 있으면,
/// 프로그램은 남기고 팔공PDF 창만 놓아준다(색인은 계속). 돌려주는 값: 프로세스가 계속 살아 있으면 true.
pub fn quit(app: &AppHandle, reason: &str) -> bool {
    let state = app.state::<Arc<AppState>>();
    let explicit = matches!(reason, "quit" | "tray-quit" | "end-session");
    if !explicit && crate::finder::is_enabled(app) {
        stopped(&state, &format!("{reason}-release"));
        state.allow_close.store(true, Ordering::SeqCst);
        flush_state(&state);
        if let Some(win) = app.get_webview_window("main") {
            let _ = win.destroy();
        }
        state.renderer_ready.store(false, Ordering::SeqCst);
        state.window_shown.store(false, Ordering::SeqCst);
        state.start_hidden.store(false, Ordering::SeqCst);
        return true;
    }
    stopped(&state, reason);
    state.allow_close.store(true, Ordering::SeqCst);
    flush_state(&state);
    app.exit(0);
    false
}

pub fn request_quit(app: &AppHandle) {
    let state = app.state::<Arc<AppState>>();
    if let Some(win) = app.get_webview_window("main") {
        if win.is_visible().unwrap_or(true) {
            if state.renderer_ready.load(Ordering::SeqCst) {
                // Use the ordinary save prompt, then exit instead of hiding to the tray.
                let _ = win.emit("app:close-request", "quit");
            } else {
                state.quit_when_ready.store(true, Ordering::SeqCst);
                if state.renderer_ready.load(Ordering::SeqCst)
                    && state.quit_when_ready.swap(false, Ordering::SeqCst)
                {
                    let _ = win.emit("app:close-request", "quit");
                }
            }
            return;
        }
    }
    quit(app, "quit");
}

#[tauri::command]
pub fn resident_ready(app: AppHandle, state: State<'_, Arc<AppState>>) {
    state.renderer_ready.store(true, Ordering::SeqCst);
    if let Some(win) = app.get_webview_window("main") {
        let files = std::mem::take(&mut *state.pending_open.lock().unwrap());
        let jump = state.pending_jump.lock().unwrap().take();
        let verbs = std::mem::take(&mut *state.pending_verbs.lock().unwrap());
        if !files.is_empty() {
            let _ = win.emit("app:open-files", files);
        }
        if let Some(jump) = jump {
            let _ = win.emit("app:open-at", jump);
        }
        for verb in verbs {
            let _ = win.emit("app:verb", verb);
        }
        let (mode, grade) = {
            let policy = state.residency.policy.lock().unwrap();
            (policy.mode, policy.grade)
        };
        if mode == Mode::S2 {
            visible_pressure(&app, &state, grade);
        } else {
            request_reduction(&win, &state);
        }
        if state.quit_when_ready.swap(false, Ordering::SeqCst) {
            let _ = win.emit("app:close-request", "quit");
        }
    }
}

#[tauri::command]
pub fn resident_reduced(app: AppHandle, state: State<'_, Arc<AppState>>, request: u64, stage: u8) {
    let target = match stage {
        2 => Stage::R2,
        3 => Stage::R3,
        _ => return,
    };
    if !current_request_for(&state, Target::Main, request) {
        return;
    }
    if let Some(win) = app.get_webview_window("main") {
        platform::reduce(&win, Target::Main, request, target);
    }
}

pub(super) fn current_request_for(state: &AppState, target: Target, request: u64) -> bool {
    let policy = state.residency.policy.lock().unwrap();
    let slot = match target {
        Target::Main => policy.hidden.as_ref(),
        Target::Finder => policy.finder_hidden.as_ref(),
    };
    slot.is_some_and(|h| h.request == Some(request))
}

fn reduced_for(
    win: &WebviewWindow,
    target: Target,
    request: u64,
    stage: Stage,
    suspended: bool,
) {
    let state = win.state::<Arc<AppState>>();
    let mut policy = state.residency.policy.lock().unwrap();
    let slot = match target {
        Target::Main => policy.hidden.as_mut(),
        Target::Finder => policy.finder_hidden.as_mut(),
    };
    let Some(hidden) = slot.filter(|h| h.request == Some(request)) else {
        return;
    };
    hidden.request = None;
    hidden.stage = stage;
    if target == Target::Main {
        state.native_telemetry.record(
            &state.data_dir,
            &[(if suspended { "mem.reduce.done" } else { "mem.reduce.cancel" }, 1)],
            &[],
            false,
        );
    }
    let reason = match (target, suspended) {
        (Target::Main, true) => "suspended",
        (Target::Main, false) => "suspend-unavailable",
        (Target::Finder, true) => "finder-suspended",
        (Target::Finder, false) => "finder-suspend-unavailable",
    };
    state.residency.record(&policy, reason);
    drop(policy);
    match target {
        Target::Main => request_reduction(win, &state),
        Target::Finder => request_finder_reduction(win, &state),
    }
}

#[tauri::command]
pub fn resident_status(state: State<'_, Arc<AppState>>) -> String {
    let mode = state.residency.policy.lock().unwrap().mode;
    let label = match mode {
        Mode::S0 => "꺼짐",
        Mode::S1 => "대기 중",
        Mode::S2 => "사용 중",
        Mode::S3 => "숨김",
    };
    // 메모리 수치는 화면 엔진까지 더해 커 보이므로 사용자 화면에는 상태만 (개발용 실행에서만 수치)
    if std::env::var_os("ONPDF_DEBUG").is_none() {
        return label.to_string();
    }
    let memory = platform::private_memory() / MIB;
    format!("{label} · 메모리 {memory}MB")
}

#[cfg(windows)]
mod platform {
    use super::*;
    use std::cell::RefCell;
    use std::collections::VecDeque;
    use std::mem::size_of;
    use webview2_com::Microsoft::Web::WebView2::Win32::{ICoreWebView2, ICoreWebView2_3};
    use webview2_com::TrySuspendCompletedHandler;
    use windows::core::{w, Interface, BOOL, PCWSTR, PWSTR};
    use windows::Win32::Foundation::{
        CloseHandle, FILETIME, HANDLE, HWND, LPARAM, LRESULT, WAIT_OBJECT_0, WPARAM,
    };
    use windows::Win32::System::Diagnostics::ToolHelp::*;
    use windows::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows::Win32::System::Memory::{
        CreateMemoryResourceNotification, LowMemoryResourceNotification,
        QueryMemoryResourceNotification,
    };
    use windows::Win32::System::Performance::*;
    use windows::Win32::System::Power::{GetSystemPowerStatus, SYSTEM_POWER_STATUS};
    use windows::Win32::System::ProcessStatus::*;
    use windows::Win32::System::RemoteDesktop::*;
    use windows::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};
    use windows::Win32::System::Threading::*;
    use windows::Win32::UI::Shell::{
        SHQueryUserNotificationState, QUNS_BUSY, QUNS_PRESENTATION_MODE,
        QUNS_RUNNING_D3D_FULL_SCREEN,
    };
    use windows::Win32::UI::WindowsAndMessaging::*;

    struct Handle(usize);

    impl Handle {
        fn low_memory() -> Option<Self> {
            unsafe { CreateMemoryResourceNotification(LowMemoryResourceNotification) }
                .ok()
                .map(|h| Self(h.0 as usize))
        }

        fn raw(&self) -> HANDLE {
            HANDLE(self.0 as _)
        }

        fn signaled(&self) -> bool {
            let mut low = BOOL(0);
            unsafe {
                QueryMemoryResourceNotification(self.raw(), &mut low).is_ok() && low.as_bool()
            }
        }
    }

    impl Drop for Handle {
        fn drop(&mut self) {
            let _ = unsafe { CloseHandle(self.raw()) };
        }
    }

    struct Pdh {
        query: usize,
        counter: usize,
    }

    impl Pdh {
        fn open() -> Option<Self> {
            unsafe {
                let mut query = PDH_HQUERY::default();
                if PdhOpenQueryW(PCWSTR::null(), 0, &mut query) != 0 {
                    return None;
                }
                let mut counter = PDH_HCOUNTER::default();
                if PdhAddEnglishCounterW(query, w!("\\Memory\\Pages Input/sec"), 0, &mut counter)
                    != 0
                {
                    PdhCloseQuery(query);
                    return None;
                }
                Some(Self {
                    query: query.0 as usize,
                    counter: counter.0 as usize,
                })
            }
        }

        fn sample(&mut self) -> Option<f64> {
            let counter = PDH_HCOUNTER(self.counter as _);
            unsafe {
                if PdhCollectQueryData(PDH_HQUERY(self.query as _)) != 0 {
                    return None;
                }
                let mut output = PDH_FMT_COUNTERVALUE::default();
                (PdhGetFormattedCounterValue(counter, PDH_FMT_DOUBLE, None, &mut output) == 0
                    && matches!(
                        output.CStatus,
                        PDH_CSTATUS_VALID_DATA | PDH_CSTATUS_NEW_DATA
                    ))
                .then(|| output.Anonymous.doubleValue)
                .filter(|rate| rate.is_finite() && *rate >= 0.0)
            }
        }
    }

    impl Drop for Pdh {
        fn drop(&mut self) {
            unsafe {
                PdhCloseQuery(PDH_HQUERY(self.query as _));
            }
        }
    }

    #[derive(Default)]
    struct Average {
        parts: VecDeque<(Instant, Instant, f64)>,
    }

    impl Average {
        fn push(&mut self, start: Instant, now: Instant, window: Duration, rate: f64) -> f64 {
            let cutoff = now.checked_sub(window).unwrap_or(start);
            while self.parts.front().is_some_and(|&(_, end, _)| end <= cutoff) {
                self.parts.pop_front();
            }
            self.parts.push_back((start, now, rate));
            let (sum, duration) =
                self.parts
                    .iter()
                    .fold((0.0, 0.0), |(sum, duration), &(start, end, rate)| {
                        let seconds = end
                            .saturating_duration_since(start.max(cutoff))
                            .as_secs_f64();
                        (sum + seconds * rate, duration + seconds)
                    });
            if duration > 0.0 {
                sum / duration
            } else {
                rate
            }
        }
    }

    pub struct Sensors {
        low: Option<Handle>,
        pdh: Option<Pdh>,
        cpu_last: Option<(u64, u64)>,
        sampled: Option<Instant>,
        cpu: Average,
        pages: Average,
        high_faults_since: Option<Instant>,
    }

    impl Default for Sensors {
        fn default() -> Self {
            Self {
                low: None,
                pdh: None,
                cpu_last: None,
                sampled: None,
                cpu: Average::default(),
                pages: Average::default(),
                high_faults_since: None,
            }
        }
    }

    impl Sensors {
        pub fn sample(&mut self, now: Instant, window: Duration, waiting: bool) -> Signals {
            let first = self.sampled.is_none();
            if first {
                self.low = Handle::low_memory();
                self.pdh = Pdh::open();
            }
            let last = self.sampled.replace(now).unwrap_or(now);
            let page_rate = self.pdh.as_mut().and_then(Pdh::sample);
            if page_rate.is_some_and(|rate| rate >= C_PAGES_PER_SEC) {
                self.high_faults_since.get_or_insert(last);
            } else {
                self.high_faults_since = None;
            }
            let pages_per_sec = page_rate.map(|rate| self.pages.push(last, now, window, rate));
            let mut cpu_percent = None;
            if waiting {
                let previous = self.cpu_last;
                self.cpu_last = system_cpu();
                if let (Some((before_idle, before_total)), Some((idle, total))) =
                    (previous, self.cpu_last)
                {
                    let total = total.saturating_sub(before_total);
                    if total != 0 {
                        let busy = total.saturating_sub(idle.saturating_sub(before_idle));
                        cpu_percent = Some(self.cpu.push(
                            last,
                            now,
                            window,
                            busy as f64 * 100.0 / total as f64,
                        ));
                    }
                }
            }
            unsafe {
                let mut mem = MEMORYSTATUSEX {
                    dwLength: size_of::<MEMORYSTATUSEX>() as u32,
                    ..Default::default()
                };
                let mut perf = PERFORMANCE_INFORMATION::default();
                let mut power = SYSTEM_POWER_STATUS::default();
                let has_power = GetSystemPowerStatus(&mut power).is_ok();
                let blocked = waiting
                    && (matches!(
                        SHQueryUserNotificationState(),
                        Ok(QUNS_BUSY | QUNS_RUNNING_D3D_FULL_SCREEN | QUNS_PRESENTATION_MODE)
                    ) || GetSystemMetrics(SM_REMOTESESSION) != 0
                        || session_blocked());
                Signals {
                    memory: GlobalMemoryStatusEx(&mut mem)
                        .is_ok()
                        .then_some((mem.ullAvailPhys, mem.ullTotalPhys))
                        .filter(|&(_, total)| total != 0),
                    commit: GetPerformanceInfo(
                        &mut perf,
                        size_of::<PERFORMANCE_INFORMATION>() as u32,
                    )
                    .is_ok()
                    .then_some((perf.CommitTotal as u64, perf.CommitLimit as u64))
                    .filter(|&(_, limit)| limit != 0),
                    pages_per_sec,
                    sustained_faults: self
                        .high_faults_since
                        .is_some_and(|since| now.duration_since(since) > window),
                    low_memory: self.low.as_ref().is_some_and(Handle::signaled),
                    battery: has_power && power.ACLineStatus == 0,
                    saver: has_power && power.SystemStatusFlag == 1,
                    cpu_percent,
                    blocked,
                }
            }
        }
    }

    fn system_cpu() -> Option<(u64, u64)> {
        let mut idle = FILETIME::default();
        let mut kernel = FILETIME::default();
        let mut user = FILETIME::default();
        unsafe { GetSystemTimes(Some(&mut idle), Some(&mut kernel), Some(&mut user)) }.ok()?;
        let ticks = |t: FILETIME| (u64::from(t.dwHighDateTime) << 32) | u64::from(t.dwLowDateTime);
        Some((ticks(idle), ticks(kernel) + ticks(user)))
    }

    unsafe fn session_blocked() -> bool {
        let mut buffer = PWSTR::null();
        let mut bytes = 0;
        if WTSQuerySessionInformationW(
            None,
            WTS_CURRENT_SESSION,
            WTSClientProtocolType,
            &mut buffer,
            &mut bytes,
        )
        .is_ok()
        {
            let remote = bytes as usize >= size_of::<u16>() && *buffer.0 != 0;
            WTSFreeMemory(buffer.0.cast());
            if remote {
                return true;
            }
        }
        if WTSQuerySessionInformationW(
            None,
            WTS_CURRENT_SESSION,
            WTSSessionInfoEx,
            &mut buffer,
            &mut bytes,
        )
        .is_err()
        {
            return false;
        }
        let locked = if bytes as usize >= size_of::<WTSINFOEXW>() {
            let info = &*buffer.0.cast::<WTSINFOEXW>();
            info.Level == 1
                && info.Data.WTSInfoExLevel1.SessionFlags == WTS_SESSIONSTATE_LOCK as i32
        } else {
            false
        };
        WTSFreeMemory(buffer.0.cast());
        locked
    }

    thread_local! {
        static NOTIFICATION_APP: RefCell<Option<AppHandle>> = const { RefCell::new(None) };
    }

    unsafe extern "system" fn notifications(
        hwnd: HWND,
        msg: u32,
        wp: WPARAM,
        lp: LPARAM,
    ) -> LRESULT {
        if msg == WM_QUERYENDSESSION {
            NOTIFICATION_APP.with_borrow(|app| {
                if let Some(app) = app {
                    quit(app, "end-session");
                }
            });
            return LRESULT(1);
        }
        if msg == WM_POWERBROADCAST && wp.0 == PBT_APMRESUMEAUTOMATIC as usize {
            NOTIFICATION_APP.with_borrow(|app| {
                if let Some(app) = app {
                    resumed(app);
                }
            });
        }
        DefWindowProcW(hwnd, msg, wp, lp)
    }

    pub fn watch(app: &AppHandle) {
        NOTIFICATION_APP.with_borrow_mut(|value| *value = Some(app.clone()));
        unsafe {
            if let Ok(module) = GetModuleHandleW(None) {
                let class = w!("PalgongPDFResidentNotifications");
                let instance = module.into();
                let window_class = WNDCLASSW {
                    lpfnWndProc: Some(notifications),
                    hInstance: instance,
                    lpszClassName: class,
                    ..Default::default()
                };
                RegisterClassW(&window_class);
                // A hidden top-level window receives the broadcasts even before a WebView exists.
                let _ = CreateWindowExW(
                    WS_EX_TOOLWINDOW,
                    class,
                    w!(""),
                    WS_POPUP,
                    0,
                    0,
                    0,
                    0,
                    None,
                    None,
                    Some(instance),
                    None,
                );
            }
        }
        let app = app.clone();
        std::thread::spawn(move || {
            let Some(low) = Handle::low_memory() else {
                return;
            };
            loop {
                if unsafe { WaitForSingleObject(low.raw(), INFINITE) } != WAIT_OBJECT_0 {
                    break;
                }
                let handle = app.clone();
                if app.run_on_main_thread(move || low_memory(&handle)).is_err() {
                    break;
                }
                while low.signaled() {
                    std::thread::sleep(Duration::from_secs(LOW_MEMORY_REARM));
                }
            }
        });
    }

    pub fn low_now() -> bool {
        Handle::low_memory().is_some_and(|handle| handle.signaled())
    }

    fn process_ids(core: Option<&ICoreWebView2>) -> Vec<u32> {
        let mut ids = vec![std::process::id()];
        unsafe {
            if let Some(core) = core {
                let mut browser = 0;
                if core.BrowserProcessId(&mut browser).is_ok() && browser != 0 {
                    ids.push(browser);
                }
            }
            let Ok(snapshot) = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) else {
                return ids;
            };
            let mut entry = PROCESSENTRY32W {
                dwSize: size_of::<PROCESSENTRY32W>() as u32,
                ..Default::default()
            };
            let mut nodes = Vec::new();
            let mut ok = Process32FirstW(snapshot, &mut entry).is_ok();
            while ok {
                let end = entry
                    .szExeFile
                    .iter()
                    .position(|&ch| ch == 0)
                    .unwrap_or(entry.szExeFile.len());
                if String::from_utf16_lossy(&entry.szExeFile[..end])
                    .eq_ignore_ascii_case("msedgewebview2.exe")
                {
                    nodes.push((entry.th32ProcessID, entry.th32ParentProcessID));
                }
                ok = Process32NextW(snapshot, &mut entry).is_ok();
            }
            let _ = CloseHandle(snapshot);
            let mut next = 0;
            while next < ids.len() {
                let parent = ids[next];
                for &(pid, ppid) in &nodes {
                    if ppid == parent && !ids.contains(&pid) {
                        ids.push(pid);
                    }
                }
                next += 1;
            }
        }
        ids
    }

    fn priority(ids: &[u32], class: PROCESS_CREATION_FLAGS) {
        for &pid in ids {
            unsafe {
                if let Ok(handle) = OpenProcess(PROCESS_SET_INFORMATION, false, pid) {
                    let _ = SetPriorityClass(handle, class);
                    let _ = CloseHandle(handle);
                }
            }
        }
    }

    fn eco(ids: &[u32], on: bool) {
        let policy = PROCESS_POWER_THROTTLING_STATE {
            Version: PROCESS_POWER_THROTTLING_CURRENT_VERSION,
            ControlMask: PROCESS_POWER_THROTTLING_EXECUTION_SPEED,
            StateMask: if on {
                PROCESS_POWER_THROTTLING_EXECUTION_SPEED
            } else {
                0
            },
        };
        for &pid in ids {
            unsafe {
                if let Ok(handle) = OpenProcess(PROCESS_SET_INFORMATION, false, pid) {
                    let _ = SetProcessInformation(
                        handle,
                        ProcessPowerThrottling,
                        (&policy as *const PROCESS_POWER_THROTTLING_STATE).cast(),
                        size_of::<PROCESS_POWER_THROTTLING_STATE>() as u32,
                    );
                    let _ = CloseHandle(handle);
                }
            }
        }
    }

    fn trim(ids: &[u32]) {
        for &pid in ids {
            unsafe {
                if let Ok(handle) = OpenProcess(
                    PROCESS_SET_QUOTA | PROCESS_QUERY_LIMITED_INFORMATION,
                    false,
                    pid,
                ) {
                    let _ = K32EmptyWorkingSet(handle);
                    let _ = CloseHandle(handle);
                }
            }
        }
    }

    pub fn private_memory() -> u64 {
        process_ids(None)
            .into_iter()
            .map(|pid| unsafe {
                let Ok(handle) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) else {
                    return 0;
                };
                let size = size_of::<PROCESS_MEMORY_COUNTERS_EX>() as u32;
                let mut counters = PROCESS_MEMORY_COUNTERS_EX {
                    cb: size,
                    ..Default::default()
                };
                let ok = K32GetProcessMemoryInfo(
                    handle,
                    (&mut counters as *mut PROCESS_MEMORY_COUNTERS_EX).cast(),
                    size,
                );
                let _ = CloseHandle(handle);
                if ok.as_bool() {
                    counters.PrivateUsage as u64
                } else {
                    0
                }
            })
            .sum()
    }

    pub fn lighten(win: &WebviewWindow, throttle_proc: bool) {
        let _ = win.with_webview(move |wv| unsafe {
            let core = wv.controller().CoreWebView2().ok();
            if let Some(core) = &core {
                crate::boot::memory_low(core, true);
            }
            if throttle_proc {
                priority(&process_ids(core.as_ref()), BELOW_NORMAL_PRIORITY_CLASS);
            }
        });
    }

    pub fn restore_process() {
        let ids = process_ids(None);
        eco(&ids, false);
        priority(&ids, NORMAL_PRIORITY_CLASS);
    }

    pub fn prepare_reduction(
        win: &WebviewWindow,
        resume: bool,
        send: impl FnOnce(WebviewWindow) + Send + 'static,
    ) {
        let window = win.clone();
        if !resume {
            send(window);
            return;
        }
        let _ = win.with_webview(move |wv| unsafe {
            if let Ok(core) = wv
                .controller()
                .CoreWebView2()
                .and_then(|core| core.cast::<ICoreWebView2_3>())
            {
                let _ = core.Resume();
            }
            send(window);
        });
    }

    fn finish(
        win: &WebviewWindow,
        target: Target,
        request: u64,
        stage: Stage,
        ids: &[u32],
        suspended: bool,
    ) {
        let state = win.state::<Arc<AppState>>();
        if !current_request_for(&state, target, request) {
            return;
        }
        let throttle_proc = !state.residency.policy.lock().unwrap().any_visible();
        if throttle_proc {
            eco(ids, true);
            if stage == Stage::R3 {
                trim(ids);
            }
        }
        reduced_for(win, target, request, stage, suspended);
    }

    pub fn reduce(win: &WebviewWindow, target: Target, request: u64, stage: Stage) {
        let window = win.clone();
        let _ = win.with_webview(move |wv| unsafe {
            if !current_request_for(&window.state::<Arc<AppState>>(), target, request) {
                return;
            }
            let core = wv.controller().CoreWebView2().ok();
            let ids = process_ids(core.as_ref());
            let _ = wv.controller().SetIsVisible(false);
            let callback_window = window.clone();
            let callback_ids = ids.clone();
            let handler = TrySuspendCompletedHandler::create(Box::new(move |result, success| {
                finish(
                    &callback_window,
                    target,
                    request,
                    stage,
                    &callback_ids,
                    result.is_ok() && success,
                );
                Ok(())
            }));
            if !core
                .and_then(|core| core.cast::<ICoreWebView2_3>().ok())
                .is_some_and(|core| core.TrySuspend(&handler).is_ok())
            {
                finish(&window, target, request, stage, &ids, false);
            }
        });
    }

    pub fn restore(
        win: &WebviewWindow,
        stage: Stage,
        show: impl FnOnce(WebviewWindow) + Send + 'static,
    ) {
        let window = win.clone();
        let _ = win.with_webview(move |wv| unsafe {
            let core = wv.controller().CoreWebView2().ok();
            if let Some(core) = &core {
                if let Ok(suspend) = core.cast::<ICoreWebView2_3>() {
                    let _ = suspend.Resume();
                }
                crate::boot::memory_low(core, false);
            }
            let ids = process_ids(core.as_ref());
            if stage >= Stage::R2 {
                eco(&ids, false);
            }
            priority(&ids, NORMAL_PRIORITY_CLASS);
            let _ = wv.controller().SetIsVisible(true);
            show(window);
        });
    }
}

#[cfg(not(windows))]
mod platform {
    use super::*;

    #[derive(Default)]
    pub struct Sensors;
    impl Sensors {
        pub fn sample(&mut self, _: Instant, _: Duration, _: bool) -> Signals {
            Signals::default()
        }
    }

    pub fn watch(_: &AppHandle) {}
    pub fn low_now() -> bool {
        false
    }
    pub fn private_memory() -> u64 {
        0
    }
    pub fn lighten(_: &WebviewWindow, _: bool) {}
    pub fn restore_process() {}
    pub fn prepare_reduction(win: &WebviewWindow, _: bool, send: impl FnOnce(WebviewWindow)) {
        send(win.clone());
    }
    pub fn reduce(win: &WebviewWindow, target: Target, request: u64, stage: Stage) {
        reduced_for(win, target, request, stage, false);
    }
    pub fn restore(win: &WebviewWindow, _: Stage, show: impl FnOnce(WebviewWindow)) {
        show(win.clone());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_resident(start: Instant) -> Resident {
        Resident::new(
            start,
            Path::new("."),
            &serde_json::json!({}),
            false,
            false,
        )
    }

    #[test]
    fn signals_grade_matches_memory_thresholds() {
        let a = Signals {
            memory: Some((6 * 1024 * MIB, 16 * 1024 * MIB)),
            commit: Some((4 * 1024 * MIB, 16 * 1024 * MIB)),
            pages_per_sec: Some(10.0),
            ..Signals::default()
        };
        assert_eq!(a.grade(), Grade::A);

        let b = Signals {
            memory: Some((4 * 1024 * MIB, 16 * 1024 * MIB)),
            commit: Some((4 * 1024 * MIB, 16 * 1024 * MIB)),
            pages_per_sec: Some(10.0),
            ..Signals::default()
        };
        assert_eq!(b.grade(), Grade::B);

        let c = Signals {
            memory: Some((1024 * MIB, 16 * 1024 * MIB)),
            commit: Some((4 * 1024 * MIB, 16 * 1024 * MIB)),
            pages_per_sec: Some(10.0),
            ..Signals::default()
        };
        assert_eq!(c.grade(), Grade::C);

        let d = Signals {
            memory: Some((200 * MIB, 16 * 1024 * MIB)),
            commit: Some((4 * 1024 * MIB, 16 * 1024 * MIB)),
            pages_per_sec: Some(10.0),
            ..Signals::default()
        };
        assert_eq!(d.grade(), Grade::D);
    }

    #[test]
    fn hidden_evaluate_reduces_and_releases_on_grade_and_idle() {
        let t0 = Instant::now();
        let res = test_resident(t0);
        let mut h = Hidden::new(t0, Stage::R1, &res);

        // Before HIDDEN_REDUCE, stays None
        assert_eq!(h.evaluate(t0 + Duration::from_secs(10), Grade::A, &res), HiddenAction::None);

        // After HIDDEN_REDUCE (60s), requests R2 under Grade::A
        assert_eq!(h.evaluate(t0 + Duration::from_secs(60), Grade::A, &res), HiddenAction::Reduce);
        assert_eq!(h.target, Stage::R2);
        h.stage = Stage::R2;

        // Grade::D triggers immediate release
        assert_eq!(
            h.evaluate(t0 + Duration::from_secs(65), Grade::D, &res),
            HiddenAction::Release("critical")
        );

        // Under idle pressure Grade::C after IDLE_REDUCE (1200s) -> releases after IDLE_EXIT_C (60s)
        let mut h2 = Hidden::new(t0, Stage::R1, &res);
        assert_eq!(
            h2.evaluate(t0 + Duration::from_secs(IDLE_REDUCE), Grade::C, &res),
            HiddenAction::Reduce
        );
        assert_eq!(h2.target, Stage::R3);
        h2.stage = Stage::R3;
        assert_eq!(
            h2.evaluate(t0 + Duration::from_secs(IDLE_REDUCE + IDLE_EXIT_C), Grade::C, &res),
            HiddenAction::Release("idle-C")
        );

        // Exceeding IDLE_LIMIT releases even under Grade::A
        let mut h3 = Hidden::new(t0, Stage::R1, &res);
        assert_eq!(
            h3.evaluate(t0 + Duration::from_secs(IDLE_LIMIT), Grade::A, &res),
            HiddenAction::Release("idle-limit")
        );
    }

    #[test]
    fn memory_limit_for_maps_grades() {
        assert_eq!(memory_limit_for(None), 0);
        assert_eq!(memory_limit_for(Some(Grade::A)), 0);
        assert_eq!(memory_limit_for(Some(Grade::B)), 0);
        assert_eq!(memory_limit_for(Some(Grade::C)), 1);
        assert_eq!(memory_limit_for(Some(Grade::D)), 2);
    }
}
