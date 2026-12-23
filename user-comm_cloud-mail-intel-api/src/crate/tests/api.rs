//! #2214 M3 the API: status per module, the switches (writes need the fleet
//! bearer, fail closed), the taxonomy as mounted.

use axum::body::Body;
use axum::http::{Request, StatusCode};
use serde_json::{json, Value};
use std::sync::Arc;
use tokio::sync::RwLock;

use mail_intel::api::{router, status_json, AppState};
use mail_intel::config::Config;
use mail_intel::store::Stores;
use mail_intel::switches::Switches;

fn state(dir: &std::path::Path, verify_url: &str) -> Arc<AppState> {
    let mut cfg = Config::from_env();
    cfg.data_dir = dir.to_path_buf();
    cfg.jmap_user = None;
    cfg.jmap_password = None;
    cfg.verify_url = verify_url.to_string();
    Arc::new(AppState {
        stores: Stores::open(dir).unwrap(),
        switches: RwLock::new(Switches::load(dir, r#"{"search_graph": true}"#).unwrap()),
        last_pass: RwLock::new(None),
        jmap_error: RwLock::new(None),
        taxonomy: json!({ "source": "candidate", "folders": [{ "name": "2A2 💼 Work", "code": "2A2" }] }),
        http: reqwest::Client::new(),
        cfg,
        status_cache: Default::default(),
    })
}

async fn send(app: axum::Router, req: Request<Body>) -> (StatusCode, Value) {
    use tower::ServiceExt;
    let resp = app.oneshot(req).await.unwrap();
    let code = resp.status();
    let bytes = axum::body::to_bytes(resp.into_body(), 1 << 20).await.unwrap();
    (code, serde_json::from_slice(&bytes).unwrap_or(Value::Null))
}

#[tokio::test]
async fn status_reports_every_module_and_the_missing_credential() {
    let dir = tempfile::tempdir().unwrap();
    let st = state(dir.path(), "http://127.0.0.1:9/auth");
    let s = status_json(&st).await;
    assert_eq!(s["spend_usd"], 0);
    assert_eq!(s["jmap"]["credential"], false);
    for m in mail_intel::MODULES {
        assert!(s["modules"][m].is_object(), "{m} reported");
    }
    assert_eq!(s["modules"]["search_graph"]["health"], "no_credential");
    assert_eq!(s["modules"]["folders_tier2"]["health"], "off");
    assert_eq!(s["modules"]["folders_tier2"]["switch"], false);
}

#[tokio::test]
async fn switch_writes_fail_closed_and_reads_and_taxonomy_are_served() {
    let dir = tempfile::tempdir().unwrap();
    // Nothing listens on port 9: the verifier is unreachable, so every write is refused.
    let app = router(state(dir.path(), "http://127.0.0.1:9/auth"));
    let put = |auth: Option<&str>| {
        let mut b = Request::builder().method("PUT").uri("/v1/switches").header("content-type", "application/json");
        if let Some(a) = auth {
            b = b.header("authorization", a);
        }
        b.body(Body::from(r#"{"folders_tier2": true}"#)).unwrap()
    };
    let (code, _) = send(app.clone(), put(None)).await;
    assert_eq!(code, StatusCode::UNAUTHORIZED);
    let (code, _) = send(app.clone(), put(Some("Bearer ft_x"))).await;
    assert_eq!(code, StatusCode::UNAUTHORIZED, "an unreachable verifier refuses (fail closed)");
    let (code, sw) = send(app.clone(), Request::get("/v1/switches").body(Body::empty()).unwrap()).await;
    assert_eq!(code, StatusCode::OK);
    assert_eq!(sw["folders_tier2"], false);
    assert_eq!(sw["search_graph"], true);
    let (code, tx) = send(app.clone(), Request::get("/v1/taxonomy").body(Body::empty()).unwrap()).await;
    assert_eq!(code, StatusCode::OK);
    assert_eq!(tx["folders"][0]["code"], "2A2");
    // #2214 M6: search exists; with its module OFF it says so (the app falls back to keyword search)
    let (code, e) = send(app.clone(), Request::get("/v1/search?q=x").body(Body::empty()).unwrap()).await;
    assert_eq!(code, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(e["error"]["type"], "switched_off");
    // #2214 M7: the graph answers (empty here), a node is required, the depth is capped
    let (code, g) = send(app.clone(), Request::get("/v1/graph/stats").body(Body::empty()).unwrap()).await;
    assert_eq!(code, StatusCode::OK);
    assert_eq!(g["nodes"], 0);
    let (code, _) = send(app.clone(), Request::get("/v1/graph/neighbors").body(Body::empty()).unwrap()).await;
    assert_eq!(code, StatusCode::BAD_REQUEST);
    let (code, e) = send(app.clone(), Request::get("/v1/graph/neighbors?node=a@b.c&depth=4").body(Body::empty()).unwrap()).await;
    assert_eq!(code, StatusCode::BAD_REQUEST);
    assert!(e["error"]["message"].as_str().unwrap().contains("at most 3"));
    let (code, _) = send(app.clone(), Request::get("/v1/graph/neighbors?node=a@b.c").body(Body::empty()).unwrap()).await;
    assert_eq!(code, StatusCode::NOT_FOUND);
    let (code, _) = send(app.clone(), Request::get("/v1/graph/thread/T1").body(Body::empty()).unwrap()).await;
    assert_eq!(code, StatusCode::NOT_FOUND);
    // a later slice's endpoint still answers a typed not_implemented naming its slice
    let (code, e) = send(app.clone(), Request::get("/v1/costs").body(Body::empty()).unwrap()).await;
    assert_eq!(code, StatusCode::NOT_IMPLEMENTED);
    assert_eq!(e["error"]["type"], "not_implemented");
    assert!(e["error"]["message"].as_str().unwrap().contains("M11"));
}

#[tokio::test]
async fn graph_routes_say_switched_off_when_the_module_is_off() {
    let dir = tempfile::tempdir().unwrap();
    let st = state(dir.path(), "http://127.0.0.1:9/auth");
    st.switches.write().await.on.insert("search_graph".into(), false);
    let app = router(st);
    for uri in ["/v1/graph/stats", "/v1/graph/neighbors?node=x", "/v1/graph/path?a=x&b=y", "/v1/graph/threads?node=x", "/v1/graph/thread/T1"] {
        let (code, e) = send(app.clone(), Request::get(uri).body(Body::empty()).unwrap()).await;
        assert_eq!(code, StatusCode::SERVICE_UNAVAILABLE, "{uri}");
        assert_eq!(e["error"]["type"], "switched_off", "{uri}");
    }
}

/// #2214 a graph build holds the search_graph store for a whole ingest batch (as `ingest_all` does): hold it here.
fn hold_store(st: &Arc<AppState>, module: &'static str) -> (std::sync::mpsc::Sender<()>, std::thread::JoinHandle<()>) {
    let (release, wait) = std::sync::mpsc::channel::<()>();
    let (held, is_held) = std::sync::mpsc::channel::<()>();
    let st2 = st.clone();
    let h = std::thread::spawn(move || {
        let store = st2.stores.get(module).expect("module store");
        let _conn = store.sql();
        held.send(()).unwrap();
        let _ = wait.recv();
    });
    is_held.recv().unwrap();
    (release, h)
}

#[tokio::test]
async fn status_never_waits_on_a_busy_module_store() {
    use mail_intel::api::STATUS_BUDGET_MS;
    use std::time::{Duration, Instant};
    let dir = tempfile::tempdir().unwrap();
    let st = state(dir.path(), "http://127.0.0.1:9/auth");
    let get = || Request::get("/v1/status").body(Body::empty()).unwrap();
    // a complete status first: the one served while a store is busy
    let (code, fresh) = send(router(st.clone()), get()).await;
    assert_eq!(code, StatusCode::OK);
    assert_eq!(fresh["stale"], false);
    assert!(fresh["as_of"].is_i64());
    for m in mail_intel::MODULES {
        assert!(fresh["modules"][m].is_object(), "{m} reported");
    }
    let (release, holder) = hold_store(&st, "search_graph");
    let t0 = Instant::now();
    let (code, s) = send(router(st.clone()), get()).await;
    let waited = t0.elapsed();
    assert_eq!(code, StatusCode::OK);
    assert!(waited < Duration::from_millis(STATUS_BUDGET_MS + 1000), "status waited {waited:?} on a busy store");
    assert_eq!(s["stale"], true, "the last complete status, marked stale");
    assert_eq!(s["as_of"], fresh["as_of"]);
    assert_eq!(s["modules"], fresh["modules"]);
    assert!(s["stale_reason"].as_str().is_some_and(|r| r.contains("busy")));
    // a second call while that refresh is still blocked starts no second refresh and answers at once
    let t1 = Instant::now();
    let (code, s2) = send(router(st.clone()), get()).await;
    assert_eq!(code, StatusCode::OK);
    assert!(t1.elapsed() < Duration::from_millis(500), "a second status waited {:?}", t1.elapsed());
    assert_eq!(s2["stale"], true);
    // the build ends: the blocked refresh finishes and status is fresh again
    release.send(()).unwrap();
    holder.join().unwrap();
    let mut back = false;
    for _ in 0..50 {
        let (_, s3) = send(router(st.clone()), get()).await;
        if s3["stale"] == false {
            assert!(s3["modules"]["search_graph"].is_object());
            back = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert!(back, "status stays stale after the store is free");
}

#[tokio::test]
async fn status_before_any_complete_status_answers_stale_with_the_service_block() {
    use std::time::{Duration, Instant};
    let dir = tempfile::tempdir().unwrap();
    let st = state(dir.path(), "http://127.0.0.1:9/auth");
    let (release, holder) = hold_store(&st, "folders_tier1");
    let t0 = Instant::now();
    let s = mail_intel::api::status_within(st.clone(), Duration::from_millis(200)).await;
    assert!(t0.elapsed() < Duration::from_millis(1200), "status waited {:?}", t0.elapsed());
    assert_eq!(s["service"], "cloud-mail-intel-api");
    assert_eq!(s["spend_usd"], 0);
    assert_eq!(s["jmap"]["credential"], false);
    assert_eq!(s["stale"], true);
    assert!(s["as_of"].is_null());
    assert_eq!(s["modules"], json!({}));
    release.send(()).unwrap();
    holder.join().unwrap();
}
