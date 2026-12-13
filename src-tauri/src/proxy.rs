use url::Url;

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct IeProxyConfig {
    pub auto_detect: bool,
    pub auto_config_url: Option<String>,
    pub proxy: Option<String>,
    pub proxy_bypass: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum AutoProxyOutcome {
    Proxy(Url),
    Direct,
    Unavailable,
}

pub fn ensure_rustls_provider() {
    if rustls::crypto::CryptoProvider::get_default().is_none() {
        let _ = rustls::crypto::ring::default_provider().install_default();
    }
}

#[allow(dead_code)]
pub fn classify_proxy_config(cfg: &IeProxyConfig) -> &'static str {
    let manual = cfg.proxy.as_deref().is_some_and(|s| !s.trim().is_empty());
    let auto = cfg.auto_detect
        || cfg
            .auto_config_url
            .as_deref()
            .is_some_and(|s| !s.trim().is_empty());
    match (manual, auto) {
        (true, true) => "both",
        (true, false) => "manual",
        (false, true) => "auto",
        (false, false) => "none",
    }
}

#[allow(dead_code)]
#[cfg(windows)]
pub fn classify_system_proxy() -> &'static str {
    match read_ie_proxy_config() {
        Ok(cfg) => classify_proxy_config(&cfg),
        Err(()) => "unknown",
    }
}

#[cfg(not(windows))]
pub fn classify_system_proxy() -> &'static str {
    "unknown"
}

#[cfg(windows)]
unsafe fn take_pwstr(ptr: windows::core::PWSTR) -> Option<String> {
    use windows::Win32::Foundation::{GlobalFree, HGLOBAL};
    if ptr.is_null() {
        return None;
    }
    let text = unsafe { ptr.to_string() }.ok().map(|s| s.trim().to_string());
    let _ = unsafe { GlobalFree(Some(HGLOBAL(ptr.0 as _))) };
    text.filter(|s| !s.is_empty())
}

#[cfg(windows)]
pub fn read_ie_proxy_config() -> Result<IeProxyConfig, ()> {
    use windows::Win32::Networking::WinHttp::{
        WinHttpGetIEProxyConfigForCurrentUser, WINHTTP_CURRENT_USER_IE_PROXY_CONFIG,
    };
    let mut raw = WINHTTP_CURRENT_USER_IE_PROXY_CONFIG::default();
    unsafe { WinHttpGetIEProxyConfigForCurrentUser(&mut raw) }.map_err(|_| ())?;
    let auto_config_url = unsafe { take_pwstr(raw.lpszAutoConfigUrl) };
    let proxy = unsafe { take_pwstr(raw.lpszProxy) };
    let proxy_bypass = unsafe { take_pwstr(raw.lpszProxyBypass) };
    Ok(IeProxyConfig {
        auto_detect: raw.fAutoDetect.as_bool(),
        auto_config_url,
        proxy,
        proxy_bypass,
    })
}

#[cfg(not(windows))]
pub fn read_ie_proxy_config() -> Result<IeProxyConfig, ()> {
    Err(())
}

#[cfg(windows)]
pub fn resolve_auto_proxy(target: &Url, cfg: &IeProxyConfig) -> AutoProxyOutcome {
    use std::os::windows::ffi::OsStrExt;
    use windows::core::{w, PCWSTR};
    use windows::Win32::Networking::WinHttp::{
        WinHttpCloseHandle, WinHttpGetProxyForUrl, WinHttpOpen, WINHTTP_ACCESS_TYPE_NAMED_PROXY,
        WINHTTP_ACCESS_TYPE_NO_PROXY, WINHTTP_AUTOPROXY_AUTO_DETECT, WINHTTP_AUTOPROXY_CONFIG_URL,
        WINHTTP_AUTOPROXY_OPTIONS, WINHTTP_AUTO_DETECT_TYPE_DHCP, WINHTTP_AUTO_DETECT_TYPE_DNS_A,
        WINHTTP_PROXY_INFO,
    };

    if !cfg.auto_detect && cfg.auto_config_url.is_none() {
        return AutoProxyOutcome::Unavailable;
    }

    let session = unsafe {
        WinHttpOpen(
            w!("PalgongPDF/1.1"),
            WINHTTP_ACCESS_TYPE_NO_PROXY,
            PCWSTR::null(),
            PCWSTR::null(),
            0,
        )
    };
    if session.is_null() {
        return AutoProxyOutcome::Unavailable;
    }

    let mut opts = WINHTTP_AUTOPROXY_OPTIONS {
        fAutoLogonIfChallenged: true.into(),
        ..Default::default()
    };
    if cfg.auto_detect {
        opts.dwFlags |= WINHTTP_AUTOPROXY_AUTO_DETECT;
        opts.dwAutoDetectFlags = WINHTTP_AUTO_DETECT_TYPE_DHCP | WINHTTP_AUTO_DETECT_TYPE_DNS_A;
    }
    let pac_wide: Option<Vec<u16>> = cfg.auto_config_url.as_ref().map(|pac| {
        std::ffi::OsStr::new(pac)
            .encode_wide()
            .chain(Some(0))
            .collect()
    });
    if let Some(ref wide) = pac_wide {
        opts.dwFlags |= WINHTTP_AUTOPROXY_CONFIG_URL;
        opts.lpszAutoConfigUrl = PCWSTR(wide.as_ptr());
    }

    let target_wide: Vec<u16> = std::ffi::OsStr::new(target.as_str())
        .encode_wide()
        .chain(Some(0))
        .collect();
    let mut info = WINHTTP_PROXY_INFO::default();
    let res = unsafe {
        WinHttpGetProxyForUrl(
            session,
            PCWSTR(target_wide.as_ptr()),
            &mut opts,
            &mut info,
        )
    };
    let _ = unsafe { WinHttpCloseHandle(session) };

    let proxy = unsafe { take_pwstr(info.lpszProxy) };
    let bypass = unsafe { take_pwstr(info.lpszProxyBypass) };

    if res.is_err() {
        return AutoProxyOutcome::Unavailable;
    }
    if info.dwAccessType == WINHTTP_ACCESS_TYPE_NAMED_PROXY {
        if let Some(raw_proxy) = proxy {
            if bypass
                .as_deref()
                .is_some_and(|rule| is_bypassed(target, rule))
            {
                return AutoProxyOutcome::Direct;
            }
            if let Some(url) = parse_proxy_list(&raw_proxy, target.scheme()) {
                return AutoProxyOutcome::Proxy(url);
            }
        }
        return AutoProxyOutcome::Direct;
    }
    AutoProxyOutcome::Direct
}

#[cfg(not(windows))]
pub fn resolve_auto_proxy(_target: &Url, _cfg: &IeProxyConfig) -> AutoProxyOutcome {
    AutoProxyOutcome::Unavailable
}

fn wildcard_match(pattern: &str, text: &str) -> bool {
    let p: Vec<char> = pattern.to_ascii_lowercase().chars().collect();
    let t: Vec<char> = text.to_ascii_lowercase().chars().collect();
    let mut pi = 0;
    let mut ti = 0;
    let mut star = None;
    let mut match_ti = 0;
    while ti < t.len() {
        if pi < p.len() && (p[pi] == '?' || p[pi] == t[ti]) {
            pi += 1;
            ti += 1;
        } else if pi < p.len() && p[pi] == '*' {
            star = Some(pi);
            match_ti = ti;
            pi += 1;
        } else if let Some(s) = star {
            pi = s + 1;
            match_ti += 1;
            ti = match_ti;
        } else {
            return false;
        }
    }
    while pi < p.len() && p[pi] == '*' {
        pi += 1;
    }
    pi == p.len()
}

pub fn is_bypassed(target: &Url, bypass: &str) -> bool {
    let Some(host) = target.host_str() else {
        return false;
    };
    let host_lower = host.trim_matches(['[', ']']).to_ascii_lowercase();
    let host_port = match target.port_or_known_default() {
        Some(port) => format!("{host_lower}:{port}"),
        None => host_lower.clone(),
    };
    for raw in bypass.split([';', ',', ' ', '\t', '\r', '\n']) {
        let pat = raw.trim();
        if pat.is_empty() {
            continue;
        }
        if pat.eq_ignore_ascii_case("<local>") {
            if !host_lower.contains('.')
                || host_lower == "localhost"
                || host_lower == "127.0.0.1"
                || host_lower == "::1"
            {
                return true;
            }
            continue;
        }
        let pat = pat
            .strip_prefix("http://")
            .or_else(|| pat.strip_prefix("https://"))
            .unwrap_or(pat);
        if pat.contains(':') {
            if wildcard_match(pat, &host_port) {
                return true;
            }
        } else if wildcard_match(pat, &host_lower) {
            return true;
        }
    }
    false
}

fn normalize_proxy_url(addr: &str, default_scheme: &str) -> Option<Url> {
    let trimmed = addr.trim();
    if trimmed.is_empty() {
        return None;
    }
    if trimmed.contains("://") {
        return Url::parse(trimmed).ok();
    }
    Url::parse(&format!("{default_scheme}://{trimmed}")).ok()
}

pub fn parse_proxy_list(raw: &str, target_scheme: &str) -> Option<Url> {
    let target_scheme = target_scheme.to_ascii_lowercase();
    let mut exact = None;
    let mut http = None;
    let mut unkeyed = None;
    let mut socks = None;
    for part in raw.split([';', ' ', '\t', '\r', '\n']) {
        let item = part.trim();
        if item.is_empty() {
            continue;
        }
        if let Some((proto, addr)) = item.split_once('=') {
            let p = proto.trim().to_ascii_lowercase();
            let a = addr.trim();
            if p == target_scheme && exact.is_none() {
                exact = normalize_proxy_url(a, "http");
            } else if p == "http" && http.is_none() {
                http = normalize_proxy_url(a, "http");
            } else if (p == "socks" || p == "socks5") && socks.is_none() {
                socks = normalize_proxy_url(a, "socks5");
            }
        } else if unkeyed.is_none() {
            unkeyed = normalize_proxy_url(item, "http");
        }
    }
    exact.or(unkeyed).or(http).or(socks)
}

pub fn resolve_proxy_with<FRead, FAuto>(
    target: &Url,
    read_cfg: FRead,
    resolve_auto: FAuto,
) -> Option<Url>
where
    FRead: FnOnce() -> Result<IeProxyConfig, ()>,
    FAuto: FnOnce(&Url, &IeProxyConfig) -> AutoProxyOutcome,
{
    let cfg = read_cfg().ok()?;
    if cfg.auto_detect || cfg.auto_config_url.is_some() {
        match resolve_auto(target, &cfg) {
            AutoProxyOutcome::Proxy(url) => return Some(url),
            AutoProxyOutcome::Direct => return None,
            AutoProxyOutcome::Unavailable => {}
        }
    }
    let raw_proxy = cfg.proxy.as_deref()?;
    if cfg
        .proxy_bypass
        .as_deref()
        .is_some_and(|rule| is_bypassed(target, rule))
    {
        return None;
    }
    parse_proxy_list(raw_proxy, target.scheme())
}

pub fn resolve_proxy_for_url(target: &Url) -> Option<Url> {
    resolve_proxy_with(target, read_ie_proxy_config, resolve_auto_proxy)
}

pub fn apply_reqwest_proxy(
    builder: reqwest::ClientBuilder,
    target: &Url,
    test_local: bool,
) -> reqwest::ClientBuilder {
    if test_local {
        return builder.no_proxy();
    }
    match resolve_proxy_for_url(target) {
        Some(proxy_url) => match reqwest::Proxy::all(proxy_url.as_str()) {
            Ok(proxy) => builder.proxy(proxy),
            Err(_) => builder.no_proxy(),
        },
        None => builder.no_proxy(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::sync::mpsc;

    #[test]
    fn parse_proxy_variants() {
        let u = parse_proxy_list("http=127.0.0.1:8080;https=127.0.0.1:8443", "https").unwrap();
        assert_eq!(u.as_str(), "http://127.0.0.1:8443/");
        let u2 = parse_proxy_list("10.0.0.2:3128", "https").unwrap();
        assert_eq!(u2.as_str(), "http://10.0.0.2:3128/");
        let u3 = parse_proxy_list("socks=127.0.0.1:1080", "https").unwrap();
        assert_eq!(u3.as_str(), "socks5://127.0.0.1:1080");
    }

    #[test]
    fn bypass_rules_work() {
        let local = Url::parse("https://intranet/a").unwrap();
        let wild = Url::parse("https://api.corp.local/a").unwrap();
        let ext = Url::parse("https://github.com/hackpoong/palgong-pdf").unwrap();
        let bypass = "*.corp.local;<local>";
        assert!(is_bypassed(&local, bypass));
        assert!(is_bypassed(&wild, bypass));
        assert!(!is_bypassed(&ext, bypass));
    }

    #[test]
    fn auto_proxy_outcomes_take_precedence() {
        let target = Url::parse("https://github.com/hackpoong/palgong-pdf").unwrap();
        let cfg = IeProxyConfig {
            auto_detect: false,
            auto_config_url: Some("http://pac.local/proxy.pac".into()),
            proxy: Some("127.0.0.1:3128".into()),
            proxy_bypass: None,
        };
        let pac_proxy = Url::parse("http://127.0.0.1:9999").unwrap();
        let got = resolve_proxy_with(
            &target,
            || Ok(cfg.clone()),
            |_, _| AutoProxyOutcome::Proxy(pac_proxy.clone()),
        );
        assert_eq!(got, Some(pac_proxy));

        let direct = resolve_proxy_with(&target, || Ok(cfg.clone()), |_, _| AutoProxyOutcome::Direct);
        assert_eq!(direct, None);

        let fallback = resolve_proxy_with(
            &target,
            || Ok(cfg),
            |_, _| AutoProxyOutcome::Unavailable,
        );
        assert_eq!(fallback.unwrap().as_str(), "http://127.0.0.1:3128/");
    }

    #[test]
    fn manual_proxy_routes_http_request_through_local_proxy() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let (tx, rx) = mpsc::channel::<String>();

        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut buf = [0u8; 2048];
            let n = stream.read(&mut buf).unwrap();
            let req = String::from_utf8_lossy(&buf[..n]).to_string();
            let _ = tx.send(req);
            let resp = "HTTP/1.1 200 OK\r\nContent-Length: 9\r\nConnection: close\r\n\r\nproxy-hit";
            let _ = stream.write_all(resp.as_bytes());
        });

        let target = Url::parse("http://example.invalid/latest.json").unwrap();
        let cfg = IeProxyConfig {
            auto_detect: false,
            auto_config_url: None,
            proxy: Some(format!("127.0.0.1:{}", addr.port())),
            proxy_bypass: Some("*.local;<local>".into()),
        };
        let resolved = resolve_proxy_with(
            &target,
            || Ok(cfg.clone()),
            |_, _| AutoProxyOutcome::Unavailable,
        )
        .expect("proxy should be resolved");
        assert_eq!(resolved.port(), Some(addr.port()));

        let bypassed = resolve_proxy_with(
            &Url::parse("http://myhost.local/test").unwrap(),
            || Ok(cfg),
            |_, _| AutoProxyOutcome::Unavailable,
        );
        assert_eq!(bypassed, None);

        ensure_rustls_provider();
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let body = rt.block_on(async move {
            let client = reqwest::Client::builder()
                .proxy(reqwest::Proxy::all(resolved.as_str()).unwrap())
                .timeout(std::time::Duration::from_secs(5))
                .build()
                .unwrap();
            client
                .get(target.as_str())
                .send()
                .await
                .unwrap()
                .text()
                .await
                .unwrap()
        });
        server.join().unwrap();

        assert_eq!(body, "proxy-hit");
        let raw_req = rx.recv().unwrap();
        assert!(
            raw_req.starts_with("GET http://example.invalid/latest.json"),
            "unexpected proxy request: {raw_req}"
        );
    }
}
