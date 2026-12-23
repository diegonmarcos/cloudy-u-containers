//! #2214 M6 the search module against a fake JMAP server and a fake gateway embedder (hashed bag of
//! words, deterministic): queued mail is indexed with the `passage: ` prefix, an alert by subject
//! only, a destroyed mail is dropped, and keyword, semantic and hybrid queries rank the fixture.
//! A gateway outage leaves the queue intact; a paid model is refused before any call.

use axum::extract::State;
use axum::routing::{get, post};
use axum::{Json, Router};
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};

use mail_intel::jmap::Jmap;
use mail_intel::search::{index_queue, search, Embedder, Query};
use mail_intel::store::ModuleStore;

#[derive(Default)]
struct World {
    inputs: Vec<String>,
    down: bool,
}
type Shared = Arc<Mutex<World>>;

fn bow(text: &str) -> Vec<f32> {
    let mut v = vec![0f32; 64];
    for w in text.to_lowercase().split(|c: char| !c.is_alphanumeric()).filter(|w| w.len() > 1) {
        if w == "passage" || w == "query" {
            continue;
        }
        let h = w.bytes().fold(7u64, |h, b| h.wrapping_mul(31).wrapping_add(b as u64));
        v[(h % 64) as usize] += 1.0;
    }
    v
}

fn mail(id: &str) -> Option<Value> {
    let (subject, body, boxes) = match id {
        "e-invoice" => ("Invoice 77", "the payment of 9 euros is due on Friday", json!({ "inbox": true })),
        "e-flight" => ("Your flight", "boarding at gate 12, seat 4A", json!({ "inbox": true })),
        "e-alert" => ("Disk usage high", "payment invoice words that must not be indexed", json!({ "inbox": true, "box-alerts": true })),
        _ => return None,
    };
    Some(json!({ "id": id, "subject": subject, "from": [{ "email": "a@x.io" }], "receivedAt": "2026-12-01T00:00:00Z", "mailboxIds": boxes,
        "textBody": [{ "partId": "1", "type": "text/plain" }], "bodyValues": { "1": { "value": body } } }))
}

async fn session() -> Json<Value> {
    Json(json!({ "primaryAccounts": { "urn:ietf:params:jmap:mail": "acc1" } }))
}

async fn jmap(Json(body): Json<Value>) -> Json<Value> {
    let call = &body["methodCalls"][0];
    let resp = match call[0].as_str().unwrap_or("") {
        "Mailbox/get" => json!(["Mailbox/get", { "list": [{ "id": "box-alerts", "name": "2B2 Alerts" }, { "id": "inbox", "name": "Inbox" }] }, "0"]),
        "Email/get" => {
            assert_eq!(call[1]["fetchTextBodyValues"], true);
            let list: Vec<Value> = call[1]["ids"].as_array().unwrap().iter().filter_map(|i| mail(i.as_str().unwrap())).collect();
            json!(["Email/get", { "list": list }, "0"])
        }
        other => json!(["error", { "type": "unknownMethod", "method": other }, "0"]),
    };
    Json(json!({ "methodResponses": [resp] }))
}

async fn embeddings(State(w): State<Shared>, headers: axum::http::HeaderMap, Json(b): Json<Value>) -> axum::response::Response {
    use axum::response::IntoResponse;
    assert_eq!(headers.get("x-c3-service").unwrap(), "mail-search-semantic");
    let mut w = w.lock().unwrap();
    if w.down {
        return (axum::http::StatusCode::SERVICE_UNAVAILABLE, Json(json!({ "error": { "type": "upstream_unavailable" } }))).into_response();
    }
    let inputs: Vec<String> = b["input"].as_array().unwrap().iter().map(|s| s.as_str().unwrap().to_string()).collect();
    w.inputs.extend(inputs.iter().cloned());
    let data: Vec<Value> = inputs.iter().enumerate().map(|(i, t)| json!({ "index": i, "embedding": bow(t) })).collect();
    Json(json!({ "data": data, "model": b["model"] })).into_response()
}

async fn start(w: Shared) -> (String, String) {
    let j = Router::new().route("/jmap/session", get(session)).route("/jmap/", post(jmap));
    let g = Router::new().route("/v1/embeddings", post(embeddings)).with_state(w);
    let mut out = Vec::new();
    let lj = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    out.push(format!("http://{}", lj.local_addr().unwrap()));
    tokio::spawn(async move { axum::serve(lj, j).await.unwrap() });
    let lg = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    out.push(format!("http://{}", lg.local_addr().unwrap()));
    tokio::spawn(async move { axum::serve(lg, g).await.unwrap() });
    (out[0].clone(), out[1].clone())
}

fn taxonomy() -> Value {
    json!({ "folders": [{ "code": "2B2", "name": "2B2 Alerts", "kind": "view" }] })
}

fn q(text: &str, mode: &str) -> Query {
    Query { q: text.into(), mode: mode.into(), limit: 10, ..Default::default() }
}

#[tokio::test]
async fn queued_mail_is_indexed_and_ranked_in_every_mode() {
    let w: Shared = Arc::new(Mutex::new(World::default()));
    let (ju, gu) = start(w.clone()).await;
    let jm = Jmap::new(&ju, "me", "pw").unwrap();
    let emb = Embedder::new(&gu).unwrap();
    let dir = tempfile::tempdir().unwrap();
    let store = ModuleStore::open(dir.path(), "search_semantic").unwrap();
    let ids: Vec<String> = ["e-invoice", "e-flight", "e-alert", "e-gone"].iter().map(|s| s.to_string()).collect();
    store.enqueue(&ids, 1).unwrap();

    // outage first: nothing indexed, the live mail stays queued
    w.lock().unwrap().down = true;
    let r = index_queue(&jm, &emb, &store, &taxonomy(), 32).await.unwrap();
    assert_eq!(r.outcome, "degraded");
    assert_eq!(r.indexed, 0);
    assert!(store.backlog().unwrap() >= 3);
    w.lock().unwrap().down = false;

    let r = index_queue(&jm, &emb, &store, &taxonomy(), 32).await.unwrap();
    assert_eq!((r.outcome.as_str(), r.indexed, r.gone), ("indexed", 3, 1));
    assert_eq!(store.backlog().unwrap(), 0);
    let inputs = w.lock().unwrap().inputs.clone();
    assert!(inputs.iter().all(|i| i.starts_with("passage: ")), "{inputs:?}");
    assert!(inputs.iter().any(|i| i == "passage: Disk usage high"), "an alert is embedded by its subject only: {inputs:?}");
    assert!(!inputs.iter().any(|i| i.contains("must not be indexed")));

    let ids_of = |v: &Value| -> Vec<String> { v["results"].as_array().unwrap().iter().map(|r| r["email_id"].as_str().unwrap().to_string()).collect() };
    let kw = search(&emb, &store, &q("payment invoice", "keyword")).await.unwrap();
    assert_eq!(ids_of(&kw), vec!["e-invoice"], "the alert's body is not indexed, so its payment/invoice words never match");
    let sem = search(&emb, &store, &q("gate boarding seat", "semantic")).await.unwrap();
    assert_eq!(ids_of(&sem)[0], "e-flight");
    let hy = search(&emb, &store, &q("invoice payment due", "hybrid")).await.unwrap();
    assert_eq!(ids_of(&hy)[0], "e-invoice");
    assert!(w.lock().unwrap().inputs.iter().any(|i| i.starts_with("query: ")), "queries carry the query prefix");
    let filtered = search(&emb, &store, &Query { from: Some("nobody@else".into()), ..q("invoice", "keyword") }).await.unwrap();
    assert!(ids_of(&filtered).is_empty());
}

#[tokio::test]
async fn a_paid_embedding_model_is_refused_before_any_call() {
    let w: Shared = Arc::new(Mutex::new(World::default()));
    let (_, gu) = start(w.clone()).await;
    let emb = Embedder::new(&gu).unwrap();
    let e = emb.embed("openai/text-embedding-3-small", &["passage: x".to_string()]).await.unwrap_err();
    assert!(format!("{e:#}").contains("0 USD"));
    assert!(w.lock().unwrap().inputs.is_empty());
}
