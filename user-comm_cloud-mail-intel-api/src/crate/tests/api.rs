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
