//! c3-ml-routing-api entry point. `--healthcheck <url>` is the container healthcheck (no curl in the image).
//! `--bench-ab [models_dir] [rounds]` is the #2217 risk 11 host A/B (src/bench.rs): a CLI mode only, never an HTTP route.

use c3_ml_routing_api::{build_state, log::Logger, router, Settings};
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream, ToSocketAddrs};
use std::time::Duration;
use zeroize::Zeroizing;

fn healthcheck(url: &str) -> i32 {
    let rest = match url.strip_prefix("http://") {
        Some(r) => r,
        None => return 2,
    };
    let (hostport, path) = match rest.find('/') {
        Some(i) => (&rest[..i], &rest[i..]),
        None => (rest, "/"),
    };
    let addr: Option<SocketAddr> = hostport.to_socket_addrs().ok().and_then(|mut a| a.next());
    let Some(addr) = addr else { return 1 };
    let Ok(mut s) = TcpStream::connect_timeout(&addr, Duration::from_secs(3)) else { return 1 };
    let _ = s.set_read_timeout(Some(Duration::from_secs(3)));
    if write!(s, "GET {path} HTTP/1.1\r\nHost: {hostport}\r\nConnection: close\r\n\r\n").is_err() {
        return 1;
    }
    let mut buf = [0u8; 64];
    let n = s.read(&mut buf).unwrap_or(0);
    let head = String::from_utf8_lossy(&buf[..n]);
    if head.starts_with("HTTP/1.1 200") || head.starts_with("HTTP/1.0 200") { 0 } else { 1 }
}

fn take_env(name: &str) -> Option<Zeroizing<String>> {
    let v = std::env::var(name).ok().map(Zeroizing::new);
    // The value now lives only in zeroizing memory, not in the process environment.
    std::env::remove_var(name);
    v.filter(|s| !s.trim().is_empty())
}

#[tokio::main]
async fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.get(1).map(|a| a.as_str()) == Some("--healthcheck") {
        std::process::exit(healthcheck(args.get(2).map(|s| s.as_str()).unwrap_or("http://127.0.0.1:4190/health")));
    }
    if args.get(1).map(|a| a.as_str()) == Some("--bench-ab") {
        let dir = args.get(2).cloned().or_else(|| std::env::var("C3ML_MODELS").ok()).unwrap_or_else(|| "/models".into());
        let rounds = args.get(3).and_then(|r| r.parse().ok()).unwrap_or(2);
        match c3_ml_routing_api::bench::ab(std::path::Path::new(&dir), rounds) {
            Ok(report) => {
                print!("{report}");
                std::process::exit(0);
            }
            Err(e) => {
                eprintln!("bench-ab: {e}");
                std::process::exit(1);
            }
        }
    }
    let log = Logger::stdout();
    let config_json = std::env::var("C3ML_CONFIG").unwrap_or_default();
    let redact_json = std::env::var("C3ML_REDACT_JSON").unwrap_or_default();
    let data_dir = std::env::var("C3ML_DATA").ok().filter(|s| !s.is_empty()).map(std::path::PathBuf::from);
    let settings = Settings {
        config_json,
        redact_json,
        data_dir,
        models_dir: std::env::var("C3ML_MODELS").ok().filter(|s| !s.is_empty()).map(std::path::PathBuf::from),
        kek_b64: take_env("C3ML_KEK"),
        bootstrap_openrouter: take_env("C3ML_OPENROUTER_API_KEY"),
        alert_token: take_env("C3ML_ALERT_RELAY_TOKEN"),
        log: log.clone(),
    };
    let st = match build_state(settings) {
        Ok(s) => s,
        Err(e) => {
            log.event("start_failed", serde_json::json!({ "error": e }));
            std::process::exit(1);
        }
    };
    let host = std::env::var("BIND_HOST").unwrap_or_else(|_| "127.0.0.1".into());
    let port = std::env::var("PORT").unwrap_or_else(|_| "4190".into());
    let addr = format!("{host}:{port}");
    let listener = match tokio::net::TcpListener::bind(&addr).await {
        Ok(l) => l,
        Err(e) => {
            log.event("bind_failed", serde_json::json!({ "addr": addr, "error": e.to_string() }));
            std::process::exit(1);
        }
    };
    log.event("listening", serde_json::json!({
        "addr": addr, "services": st.cfg.services.len(), "sealing_key": st.keys.has_kek(),
        "key_held": st.keys.get("openrouter").is_some(), "experts": st.registry.models.len(),
    }));
    let shutdown = async {
        let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()).expect("signal");
        tokio::select! { _ = term.recv() => {}, _ = tokio::signal::ctrl_c() => {} }
    };
    c3_ml_routing_api::spawn_housekeeping(st.clone());
    if let Err(e) = axum::serve(listener, router(st)).with_graceful_shutdown(shutdown).await {
        log.event("serve_failed", serde_json::json!({ "error": e.to_string() }));
        std::process::exit(1);
    }
}
