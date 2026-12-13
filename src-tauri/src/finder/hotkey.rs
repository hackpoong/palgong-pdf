use std::sync::{mpsc, Arc, Mutex};

pub const HOTKEY_CONFLICT_MSG: &str =
    "다른 프로그램이 이 단축키를 쓰고 있습니다. 다른 키를 지정하세요.";

#[derive(Clone, Debug)]
struct HotkeySpec {
    enabled: bool,
    keys: String,
}

pub struct HotkeyManager {
    #[cfg(windows)]
    thread_id: u32,
    pending_update: Arc<Mutex<Option<(HotkeySpec, mpsc::Sender<Option<String>>)>>>,
    last_error: Arc<Mutex<Option<String>>>,
}

#[cfg(windows)]
fn parse_hotkey(keys: &str) -> Result<(u32, u32), String> {
    use windows::Win32::UI::Input::KeyboardAndMouse::{
        MOD_ALT, MOD_CONTROL, MOD_NOREPEAT, MOD_SHIFT, MOD_WIN,
    };

    let mut mods = MOD_NOREPEAT.0;
    let mut main_key: Option<u32> = None;

    for raw in keys.split('+') {
        let part = raw.trim();
        if part.is_empty() {
            continue;
        }
        match part.to_ascii_lowercase().as_str() {
            "ctrl" | "control" => mods |= MOD_CONTROL.0,
            "alt" => mods |= MOD_ALT.0,
            "shift" => mods |= MOD_SHIFT.0,
            "win" | "meta" | "super" => mods |= MOD_WIN.0,
            k => {
                if main_key.is_some() {
                    return Err("단축키 형식이 올바르지 않습니다.".to_string());
                }
                main_key = Some(parse_vk(k)?);
            }
        }
    }

    let vk = main_key.ok_or_else(|| "단축키의 기본 키가 없습니다.".to_string())?;
    if (mods & (MOD_CONTROL.0 | MOD_ALT.0)) == 0 {
        return Err("Ctrl 또는 Alt 키를 포함해야 합니다.".to_string());
    }
    Ok((mods, vk))
}

#[cfg(windows)]
fn parse_vk(k: &str) -> Result<u32, String> {
    if k.len() == 1 {
        let b = k.as_bytes()[0];
        if b.is_ascii_alphabetic() {
            return Ok(b.to_ascii_uppercase() as u32);
        }
        if b.is_ascii_digit() {
            return Ok(b as u32);
        }
        return match b {
            b'`' => Ok(0xC0),
            b'-' => Ok(0xBD),
            b'=' => Ok(0xBB),
            b'[' => Ok(0xDB),
            b']' => Ok(0xDD),
            b'\\' => Ok(0xDC),
            b';' => Ok(0xBA),
            b'\'' => Ok(0xDE),
            b',' => Ok(0xBC),
            b'.' => Ok(0xBE),
            b'/' => Ok(0xBF),
            _ => Err(format!("지원하지 않는 키입니다: {k}")),
        };
    }
    if let Some(num) = k.strip_prefix('f').and_then(|s| s.parse::<u32>().ok()) {
        if (1..=24).contains(&num) {
            return Ok(0x6F + num);
        }
    }
    match k {
        "space" => Ok(0x20),
        "enter" | "return" => Ok(0x0D),
        "tab" => Ok(0x09),
        "backspace" => Ok(0x08),
        "insert" | "ins" => Ok(0x2D),
        "delete" | "del" => Ok(0x2E),
        "home" => Ok(0x24),
        "end" => Ok(0x23),
        "pageup" | "pgup" => Ok(0x21),
        "pagedown" | "pgdn" => Ok(0x22),
        "up" | "arrowup" => Ok(0x26),
        "down" | "arrowdown" => Ok(0x28),
        "left" | "arrowleft" => Ok(0x25),
        "right" | "arrowright" => Ok(0x27),
        _ => Err(format!("지원하지 않는 키입니다: {k}")),
    }
}

impl HotkeyManager {
    pub fn start<F>(enabled: bool, keys: String, on_trigger: F) -> Self
    where
        F: Fn() + Send + Sync + 'static,
    {
        let pending_update: Arc<Mutex<Option<(HotkeySpec, mpsc::Sender<Option<String>>)>>> =
            Arc::new(Mutex::new(None));
        let last_error: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));

        #[cfg(windows)]
        {
            use windows::Win32::Foundation::{LPARAM, WPARAM};
            use windows::Win32::System::Threading::GetCurrentThreadId;
            use windows::Win32::UI::Input::KeyboardAndMouse::{
                RegisterHotKey, UnregisterHotKey, HOT_KEY_MODIFIERS,
            };
            use windows::Win32::UI::WindowsAndMessaging::{
                GetMessageW, PeekMessageW, MSG, PM_NOREMOVE, WM_APP, WM_HOTKEY, WM_QUIT,
            };

            const HOTKEY_ID: i32 = 1;
            const WM_UPDATE_HOTKEY: u32 = WM_APP + 1;
            const WM_STOP_HOTKEY: u32 = WM_APP + 2;

            let _ = WM_STOP_HOTKEY;
            let pending_ref = pending_update.clone();
            let err_ref = last_error.clone();
            let (tid_tx, tid_rx) = mpsc::channel::<u32>();

            let apply_reg = |spec: &HotkeySpec| -> Option<String> {
                unsafe {
                    let _ = UnregisterHotKey(None, HOTKEY_ID);
                }
                if !spec.enabled {
                    return None;
                }
                match parse_hotkey(&spec.keys) {
                    Ok((mods, vk)) => {
                        let ok = unsafe {
                            RegisterHotKey(None, HOTKEY_ID, HOT_KEY_MODIFIERS(mods), vk).is_ok()
                        };
                        if ok {
                            None
                        } else {
                            Some(HOTKEY_CONFLICT_MSG.to_string())
                        }
                    }
                    Err(e) => Some(e),
                }
            };

            std::thread::Builder::new()
                .name("hotkey-loop".to_string())
                .spawn(move || unsafe {
                    let mut msg = MSG::default();
                    // 메시지 큐 생성 보장
                    let _ = PeekMessageW(&mut msg, None, 0, 0, PM_NOREMOVE);
                    let tid = GetCurrentThreadId();
                    let init_err = apply_reg(&HotkeySpec { enabled, keys });
                    *err_ref.lock().unwrap_or_else(|e| e.into_inner()) = init_err;
                    let _ = tid_tx.send(tid);

                    while GetMessageW(&mut msg, None, 0, 0).as_bool() {
                        if msg.message == WM_HOTKEY && msg.wParam.0 as i32 == HOTKEY_ID {
                            on_trigger();
                        } else if msg.message == WM_UPDATE_HOTKEY {
                            let item = pending_ref.lock().unwrap_or_else(|e| e.into_inner()).take();
                            if let Some((spec, reply)) = item {
                                let err = apply_reg(&spec);
                                *err_ref.lock().unwrap_or_else(|e| e.into_inner()) = err.clone();
                                let _ = reply.send(err);
                            }
                        } else if msg.message == WM_QUIT || msg.message == WM_STOP_HOTKEY {
                            break;
                        }
                    }
                    let _ = UnregisterHotKey(None, HOTKEY_ID);
                    let _ = (WPARAM(0), LPARAM(0));
                })
                .ok();

            let thread_id = tid_rx.recv().unwrap_or(0);
            Self {
                thread_id,
                pending_update,
                last_error,
            }
        }

        #[cfg(not(windows))]
        {
            let _ = (enabled, keys, on_trigger);
            Self {
                pending_update,
                last_error,
            }
        }
    }

    pub fn last_error(&self) -> Option<String> {
        self.last_error
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    pub fn update(&self, enabled: bool, keys: String) -> Option<String> {
        #[cfg(windows)]
        {
            use windows::Win32::Foundation::{LPARAM, WPARAM};
            use windows::Win32::UI::WindowsAndMessaging::{PostThreadMessageW, WM_APP};
            const WM_UPDATE_HOTKEY: u32 = WM_APP + 1;

            if self.thread_id == 0 {
                return None;
            }
            let (tx, rx) = mpsc::channel();
            *self
                .pending_update
                .lock()
                .unwrap_or_else(|e| e.into_inner()) = Some((HotkeySpec { enabled, keys }, tx));
            let posted = unsafe {
                PostThreadMessageW(self.thread_id, WM_UPDATE_HOTKEY, WPARAM(0), LPARAM(0)).is_ok()
            };
            if !posted {
                return self.last_error();
            }
            rx.recv().unwrap_or_else(|_| self.last_error())
        }
        #[cfg(not(windows))]
        {
            let _ = (enabled, keys);
            None
        }
    }

    pub fn stop(&self) {
        #[cfg(windows)]
        if self.thread_id != 0 {
            use windows::Win32::Foundation::{LPARAM, WPARAM};
            use windows::Win32::UI::WindowsAndMessaging::{PostThreadMessageW, WM_QUIT};
            unsafe {
                let _ = PostThreadMessageW(self.thread_id, WM_QUIT, WPARAM(0), LPARAM(0));
            }
        }
    }
}
