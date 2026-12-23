//! #2214 M3 the API: status per module, the switches (writes need the fleet
//! bearer, fail closed), the taxonomy as mounted.

use axum::body::Body;
use axum::http::{Request, StatusCode};
use serde_json::{json, Value};
use std::sync::Arc;
use tokio::sync::RwLock;

use mail_intel::api::{publish_all, router, snapshot_status_json, status_json, AppState};
use mail_intel::status::{ModuleSnapshot, StatusSnapshots};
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
        status: StatusSnapshots::new(),
        cfg,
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

/// #2214 the status lock test: every store lock is held, by a graph build (the search_graph connection
/// it holds for each batch) and by the main loop's own publication waiting behind it, for this long.
const HOLD_MS: u64 = 1500;
/// #2214 the bound on one GET /v1/status while every store lock is held.
const STATUS_BOUND_MS: u128 = 50;

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn status_answers_within_50_ms_while_the_main_loop_and_a_graph_build_hold_every_store_lock() {
    use std::sync::atomic::{AtomicBool, Ordering};
    let dir = tempfile::tempdir().unwrap();
    let st = state(dir.path(), "http://127.0.0.1:9/auth");
    publish_all(&st);
    let before: Vec<u64> = mail_intel::MODULES.iter().map(|m| st.status.latest(m).unwrap().seq).collect();
    let published_as_of = st.status.latest("search_graph").unwrap().as_of;
    let app = router(st.clone());

    // The graph build: it takes every module store's connection and holds them all for HOLD_MS.
    let (held_tx, held_rx) = std::sync::mpsc::channel::<()>();
    let holder = {
        let st = st.clone();
        std::thread::spawn(move || {
            let guards: Vec<_> = mail_intel::MODULES.iter().map(|m| st.stores.get(m).unwrap().sql()).collect();
            held_tx.send(()).unwrap();
            std::thread::sleep(std::time::Duration::from_millis(HOLD_MS));
            drop(guards);
        })
    };
    held_rx.recv().unwrap();
    // The main loop: its publication after the pass waits on those same locks.
    let published = Arc::new(AtomicBool::new(false));
    let main_loop = {
        let (st, published) = (st.clone(), published.clone());
        std::thread::spawn(move || {
            publish_all(&st);
            published.store(true, Ordering::SeqCst);
        })
    };

    for i in 0..5 {
        let t0 = std::time::Instant::now();
        let (code, s) = send(app.clone(), Request::get("/v1/status").body(Body::empty()).unwrap()).await;
        let ms = t0.elapsed().as_millis();
        assert!(ms < STATUS_BOUND_MS, "status answered in {ms} ms (call {i}) while every store lock was held; the bound is {STATUS_BOUND_MS} ms");
        assert_eq!(code, StatusCode::OK);
        for m in mail_intel::MODULES {
            assert!(s["modules"][m].is_object(), "{m} reported from its snapshot");
            assert!(s["modules"][m]["as_of"].is_i64(), "{m} says when its snapshot was read");
            assert!(s["modules"][m]["age_s"].is_i64(), "{m} says how old its snapshot is");
        }
        assert_eq!(s["modules"]["search_graph"]["as_of"], published_as_of);
        assert!(s["modules"]["search_graph"]["graph"]["stats"].is_object(), "the graph block is served while the graph store is held");
        assert!(s["modules"]["folders_tier1"]["tier1"].is_object(), "the tier 1 block is served while the tier 1 store is held");
        assert_eq!(s["stale"], false);
    }
    assert!(!published.load(Ordering::SeqCst), "every status call above ran while the main loop was still waiting on the store locks");

    holder.join().unwrap();
    main_loop.join().unwrap();
    assert!(published.load(Ordering::SeqCst));
    for (m, b) in mail_intel::MODULES.iter().zip(before) {
        assert!(st.status.latest(m).unwrap().seq > b, "{m}: the main loop's publication lands once the locks are free");
    }
}

#[tokio::test]
async fn the_snapshot_status_keeps_every_field_of_the_store_status() {
    let dir = tempfile::tempdir().unwrap();
    let st = state(dir.path(), "http://127.0.0.1:9/auth");
    // a first read creates the slices' tables (the file sizes move once); the second is the one compared
    publish_all(&st);
    let _ = status_json(&st).await;
    publish_all(&st);
    let fresh = status_json(&st).await;
    let mut snap = snapshot_status_json(&st).await;
    // only these are added: per module the snapshot's as_of and age, at the top its as_of and staleness
    for m in mail_intel::MODULES {
        let o = snap["modules"][m].as_object_mut().unwrap();
        assert!(o.remove("as_of").unwrap().is_i64());
        assert!(o.remove("age_s").unwrap().as_i64().unwrap() >= 0);
    }
    let o = snap.as_object_mut().unwrap();
    assert!(o.remove("as_of").unwrap().is_i64());
    assert_eq!(o.remove("stale"), Some(json!(false)));
    assert_eq!(o.remove("stale_after_s"), Some(json!(3 * st.cfg.poll_s.max(10))));
    assert!(o.get("stale_reason").is_none());
    assert_eq!(snap, fresh, "the snapshot status is the store status, field for field");
    // a switch change shows at once, without a new snapshot
    st.switches.write().await.on.insert("folders_tier2".into(), true);
    let s = snapshot_status_json(&st).await;
    assert_eq!(s["modules"]["folders_tier2"]["switch"], true);
    assert_eq!(s["modules"]["folders_tier2"]["health"], "no_credential");
}

#[tokio::test]
async fn an_old_or_missing_snapshot_makes_the_status_stale_and_says_why() {
    let dir = tempfile::tempdir().unwrap();
    let st = state(dir.path(), "http://127.0.0.1:9/auth");
    let s = snapshot_status_json(&st).await;
    assert_eq!(s["stale"], true, "before any snapshot");
    assert!(s["stale_reason"].as_str().unwrap().contains("search_graph has no snapshot yet"));
    assert!(s["modules"]["search_graph"]["as_of"].is_null());
    assert_eq!(s["modules"]["search_graph"]["switch"], true);
    publish_all(&st);
    let block = st.status.latest("search_graph").unwrap().block.clone();
    let old = mail_intel::now_epoch() - 10_000;
    let seq = st.status.next_seq();
    assert!(st.status.publish("search_graph", ModuleSnapshot { as_of: old, seq, block: block.clone() }));
    assert!(!st.status.publish("search_graph", ModuleSnapshot { as_of: mail_intel::now_epoch(), seq: seq - 1, block }), "an earlier read never replaces a later one");
    let s = snapshot_status_json(&st).await;
    assert_eq!(s["stale"], true);
    assert_eq!(s["as_of"], old, "the status is as old as its oldest snapshot");
    assert!(s["modules"]["search_graph"]["age_s"].as_i64().unwrap() >= 10_000);
    assert!(s["stale_reason"].as_str().unwrap().contains("search_graph snapshot is"));
}

// #2214 a fake JMAP server for one pass: the session, the feed (Email/get of no ids, Email/changes)
// and the graph build's reads (Mailbox/get, Email/query), on an account of `n` mails.
async fn fake_jmap(n: usize) -> String {
    use axum::routing::{get, post};
    async fn session() -> axum::Json<Value> {
        axum::Json(json!({ "primaryAccounts": { "urn:ietf:params:jmap:mail": "acc1" } }))
    }
    let api = move |axum::Json(body): axum::Json<Value>| async move {
        let call = &body["methodCalls"][0];
        let resp = match call[0].as_str().unwrap_or("") {
            "Email/get" => json!(["Email/get", { "state": n.to_string(), "list": [] }, "0"]),
            "Email/changes" => json!(["Email/changes", { "oldState": n.to_string(), "newState": n.to_string(), "hasMoreChanges": false, "created": [], "updated": [], "destroyed": [] }, "0"]),
            "Mailbox/get" => json!(["Mailbox/get", { "list": [] }, "0"]),
            "Email/query" => json!(["Email/query", { "ids": [], "position": 0 }, "0"]),
            _ => json!(["error", { "type": "unknownMethod" }, "0"]),
        };
        axum::Json(json!({ "methodResponses": [resp] }))
    };
    let app = axum::Router::new().route("/jmap/session", get(session)).route("/jmap/", post(api));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    format!("http://{addr}")
}

#[tokio::test]
async fn the_status_snapshot_updates_after_a_pass() {
    let url = fake_jmap(7).await;
    let dir = tempfile::tempdir().unwrap();
    let mut cfg = Config::from_env();
    cfg.data_dir = dir.path().to_path_buf();
    cfg.jmap_url = url.clone();
    cfg.jmap_user = Some("me".into());
    cfg.jmap_password = Some("pw".into());
    let taxonomy = json!({ "source": "candidate", "folders": [] });
    let st = Arc::new(AppState {
        stores: Stores::open(dir.path()).unwrap(),
        switches: RwLock::new(Switches::load(dir.path(), r#"{"search_graph": true}"#).unwrap()),
        last_pass: RwLock::new(None),
        jmap_error: RwLock::new(None),
        taxonomy: taxonomy.clone(),
        http: reqwest::Client::new(),
        status: StatusSnapshots::new(),
        cfg,
    });
    publish_all(&st);
    let app = router(st.clone());
    let (_, s) = send(app.clone(), Request::get("/v1/status").body(Body::empty()).unwrap()).await;
    let g = &s["modules"]["search_graph"];
    assert_eq!(g["has_state_token"], false);
    assert_eq!(g["health"], "starting");
    assert!(g["last_run"].is_null());
    assert!(g["graph"]["backfill"].is_null());
    let seq0 = st.status.latest("search_graph").unwrap().seq;
    let as_of0 = g["as_of"].as_i64().unwrap();

    let jmap = mail_intel::jmap::Jmap::new(&url, "me", "pw").unwrap();
    let gateway = mail_intel::tier1::Gateway::new("http://127.0.0.1:9").unwrap();
    let embedder = mail_intel::search::Embedder::new("http://127.0.0.1:9").unwrap();
    let groups = mail_intel::tier1::sender_groups(&taxonomy);
    mail_intel::pass::run_pass(&st, &jmap, &gateway, &embedder, &groups).await;

    let (code, s) = send(app.clone(), Request::get("/v1/status").body(Body::empty()).unwrap()).await;
    assert_eq!(code, StatusCode::OK);
    let g = &s["modules"]["search_graph"];
    assert_eq!(g["has_state_token"], true, "the feed's new token is in the snapshot");
    assert_eq!(g["last_outcome"], "initialized");
    assert_eq!(g["health"], "ok");
    assert!(g["last_run"].is_i64());
    assert!(g["graph"]["backfill"].as_str().unwrap().starts_with("done:"), "the graph build's cursor is in the snapshot");
    assert!(g["as_of"].as_i64().unwrap() >= as_of0);
    assert!(st.status.latest("search_graph").unwrap().seq > seq0, "the pass published a new snapshot");
    assert_eq!(s["modules"]["folders_tier1"]["health"], "off");
    assert_eq!(s["stale"], false);
}
