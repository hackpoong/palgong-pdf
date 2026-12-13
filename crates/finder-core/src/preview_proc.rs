//! 미리보기용 작업 프로세스 (통합판 「팔공 업무도구」).
//! 팔공PDF와 한 프로세스라 오류가 나면 프로그램 전체가 끝난다(panic = "abort").
//! 그래서 문서 속을 읽는 미리보기(표 모양·PDF 낱말 자리·작성자·zip 목록)는 이 프로세스에 맡긴다.
//! 고장 난 문서를 읽다 작업 프로세스가 죽으면 그 미리보기만 실패하고 다음 요청 때 다시 띄운다.
//! 2분 동안 안 쓰면 끝내 메모리를 돌려받는다.

use std::path::PathBuf;
use std::sync::atomic::{AtomicI64, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, Once, Weak};
use std::time::{Duration, Instant};

use serde::de::DeserializeOwned;

use crate::indexer::{JobObject, WorkerProc};
use crate::worker::{PreviewCall, WorkerRequest};

const IDLE_EXIT: Duration = Duration::from_secs(120);
const FAIL: &str = "미리보기를 만들지 못했습니다.";
const STALE: &str = "새 미리보기 요청이 있어 건너뜀";

struct Slot {
    proc: Option<WorkerProc>,
    last_used: Instant,
}

pub struct PreviewProc {
    exe: PathBuf,
    job: Option<JobObject>,
    slot: Mutex<Slot>,
    next_id: AtomicI64,
    /// 미리보기 칸 요청(표 모양·PDF 낱말 자리·zip 목록) 번호. 칸에는 마지막 것만 쓰인다.
    pane_seq: AtomicU64,
    reaper: Once,
}

impl PreviewProc {
    pub fn new(exe: PathBuf) -> Arc<Self> {
        Arc::new(Self {
            exe,
            job: JobObject::new(),
            slot: Mutex::new(Slot {
                proc: None,
                last_used: Instant::now(),
            }),
            next_id: AtomicI64::new(1),
            pane_seq: AtomicU64::new(0),
            reaper: Once::new(),
        })
    }

    /// 요청 하나를 보내고 답을 받는다. 시간이 넘거나 작업 프로세스가 죽으면 끝내고 오류.
    pub fn call<T: DeserializeOwned>(self: &Arc<Self>, call: PreviewCall, timeout: Duration) -> Result<T, String> {
        // 큰 한글 문서를 읽는 동안 결과를 빠르게 넘기면 옛 미리보기 요청이 줄을 선다.
        // 칸에는 마지막 요청만 쓰이므로, 차례가 왔을 때 더 새 요청이 있으면 일하지 않고 돌려보낸다.
        let pane = matches!(
            call,
            PreviewCall::Layout { .. } | PreviewCall::PdfHits { .. } | PreviewCall::ZipList { .. }
        );
        let ticket = if pane { self.pane_seq.fetch_add(1, Ordering::SeqCst) + 1 } else { 0 };
        let mut slot = self.slot.lock().unwrap_or_else(|e| e.into_inner());
        if pane && self.pane_seq.load(Ordering::SeqCst) != ticket {
            return Err(STALE.to_string());
        }
        if slot.proc.is_none() {
            slot.proc = Some(WorkerProc::spawn_with(&self.exe, self.job.as_ref(), false, false)?);
            self.start_reaper();
        }
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let req = WorkerRequest::Preview { id, call };
        let res = slot.proc.as_mut().map(|p| p.request(&req, timeout));
        slot.last_used = Instant::now();
        match res {
            Some(Ok(resp)) if resp.status == "ok" => {
                serde_json::from_value(resp.value.unwrap_or(serde_json::Value::Null)).map_err(|_| FAIL.to_string())
            }
            Some(Ok(resp)) => Err(resp.error.unwrap_or_else(|| FAIL.to_string())),
            _ => {
                if let Some(p) = slot.proc.take() {
                    p.kill_and_wait();
                }
                Err(FAIL.to_string())
            }
        }
    }

    fn start_reaper(self: &Arc<Self>) {
        let weak: Weak<Self> = Arc::downgrade(self);
        self.reaper.call_once(|| {
            let _ = std::thread::Builder::new()
                .name("pf-preview-reaper".to_string())
                .spawn(move || loop {
                    std::thread::sleep(Duration::from_secs(30));
                    let Some(me) = weak.upgrade() else { break };
                    let mut slot = me.slot.lock().unwrap_or_else(|e| e.into_inner());
                    if slot.proc.is_some() && slot.last_used.elapsed() >= IDLE_EXIT {
                        if let Some(p) = slot.proc.take() {
                            p.finish();
                        }
                    }
                });
        });
    }
}
