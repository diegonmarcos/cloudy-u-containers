//! #2214 M4 tier 1 in SHADOW against a fake JMAP server and a fake gateway: the first model is
//! promoted (train promote:false, then the same rows with promote:true), a worse candidate is kept
//! out, new mail is scored and recorded with its tier 0 group (agreement per folder), a gateway
//! outage leaves the queue intact, and the mailbox is never written (no Email/set ever).

use axum::extract::State;
use axum::routing::{get, post};
use axum::{Json, Router};
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};

use mail_intel::jmap::Jmap;
use mail_intel::store::ModuleStore;
use mail_intel::tier1::{score_queue, train_cycle, Gateway, Group};

#[derive(Default)]
struct World {
    /// every JMAP method called
    jmap_calls: Vec<String>,
    /// (promote, rows) per /v1/train
    trains: Vec<(bool, usize)>,
    /// held-out precision the next candidate reports
    next_precision: f64,
    served: u64,
    versions: u64,
    gateway_down: bool,
}

type Shared = Arc<Mutex<World>>;

fn mailboxes() -> Value {
    json!([
        { "id": "inbox", "name": "Inbox" },
        { "id": "g1", "name": "1A1 Finance" },
        { "id": "g2", "name": "1C1 Dev" },
        { "id": "g9", "name": "1Z9 Unknown" },
        { "id": "t-wise", "name": "wise.com", "parentId": "g1" },
        { "id": "t-gh", "name": "github.com", "parentId": "g2" },
        { "id": "t-x", "name": "x.example", "parentId": "g9" }
    ])
}

/// 30 finance mails (wise.com), 20 dev mails (github.com), 5 unknown, and n1..n4 new mail.
fn email(id: &str) -> Value {
    let (domain, tag) = if id.starts_with('f') {
        ("wise.com", "t-wise")
    } else if id.starts_with('d') {
        ("github.com", "t-gh")
    } else if id.starts_with('u') {
        ("x.example", "t-x")
    } else {
        match id {
            "n1" => ("wise.com", "t-wise"),
            "n2" => ("github.com", "t-gh"),
            "n3" => ("x.example", "t-x"),
            _ => ("github.com", "t-wise"),
        }
    };
    let mut boxes = serde_json::Map::new();
    boxes.insert("inbox".to_string(), json!(true));
    boxes.insert(tag.to_string(), json!(true));
    json!({ "id": id, "from": [{ "email": format!("a@{domain}") }], "subject": format!("s {id}"), "preview": "p",
            "hasAttachment": false, "mailboxIds": boxes })
}

async fn session() -> Json<Value> {
    Json(json!({ "primaryAccounts": { "urn:ietf:params:jmap:mail": "acc1" } }))
}

async fn jmap(State(w): State<Shared>, Json(body): Json<Value>) -> Json<Value> {
    let call = &body["methodCalls"][0];
    let name = call[0].as_str().unwrap_or("").to_string();
    let args = &call[1];
    w.lock().unwrap().jmap_calls.push(name.clone());
    let resp = match name.as_str() {
        "Mailbox/get" => json!(["Mailbox/get", { "list": mailboxes() }, "0"]),
        "Email/query" => {
            let tags: Vec<String> = args["filter"]["conditions"].as_array().unwrap().iter().map(|c| c["inMailbox"].as_str().unwrap().to_string()).collect();
            let mut ids: Vec<String> = Vec::new();
            if tags.contains(&"t-wise".to_string()) {
                ids.extend((0..30).map(|i| format!("f{i}")));
            }
            if tags.contains(&"t-gh".to_string()) {
                ids.extend((0..20).map(|i| format!("d{i}")));
            }
            assert!(!tags.contains(&"t-x".to_string()), "the fallback group is never exported as a class");
            let pos = args["position"].as_u64().unwrap_or(0) as usize;
            let page: Vec<String> = ids.into_iter().skip(pos).collect();
            json!(["Email/query", { "ids": page }, "0"])
        }
        "Email/get" => {
            let list: Vec<Value> = args["ids"].as_array().unwrap().iter().filter_map(|i| i.as_str()).filter(|i| *i != "gone").map(email).collect();
            json!(["Email/get", { "list": list, "state": "1" }, "0"])
        }
        other => json!(["error", { "type": "unknownMethod", "method": other }, "0"]),
    };
    Json(json!({ "methodResponses": [resp] }))
}

async fn train(State(w): State<Shared>, headers: axum::http::HeaderMap, Json(b): Json<Value>) -> Json<Value> {
    assert_eq!(headers.get("x-c3-service").unwrap(), "mail-smart-folders");
    let mut w = w.lock().unwrap();
    let promote = b["options"]["promote"].as_bool().unwrap();
    assert_eq!(b["options"]["seed"], 42, "a fixed seed: the promoted retrain is the same model");
    assert_eq!(b["name"], "mail-sender");
    w.trains.push((promote, b["rows"].as_array().unwrap().len()));
    w.versions += 1;
    if promote {
        w.served = w.versions;
    }
    let p = w.next_precision;
    Json(json!({ "name": "mail-sender", "version": w.versions, "current": w.served, "promoted": promote,
        "metrics": { "accuracy": p, "per_label": { "1a1": { "precision": p, "recall": p, "n": 5 }, "1c1": { "precision": p, "recall": p, "n": 3 } } },
        "threshold_for_precision": { "0.95": 0.7 } }))
}

async fn route(State(w): State<Shared>, Json(b): Json<Value>) -> axum::response::Response {
    use axum::response::IntoResponse;
    let w = w.lock().unwrap();
    if w.gateway_down {
        return (axum::http::StatusCode::SERVICE_UNAVAILABLE, Json(json!({ "error": { "type": "upstream_unavailable" } }))).into_response();
    }
    assert_eq!(b["task"], "tabular/linear-classify");
    let label = if b["payload"]["fields"]["from_domain"] == "wise.com" { "1a1" } else { "1c1" };
    Json(json!({ "result": { "label": label, "confidence": 0.9, "margin": 0.5, "version": w.served }, "route_taken": "gateway:local", "cost_usd": 0.0 })).into_response()
}

async fn start(w: Shared) -> (String, String) {
    let j = Router::new().route("/jmap/session", get(session)).route("/jmap/", post(jmap)).with_state(w.clone());
    let g = Router::new().route("/v1/train", post(train)).route("/v1/route", post(route)).with_state(w);
    let mut out = Vec::new();
    for app in [j, g] {
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let a = l.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(l, app).await.unwrap() });
        out.push(format!("http://{a}"));
    }
    (out[0].clone(), out[1].clone())
}

fn groups() -> Vec<Group> {
    vec![
        Group { code: "1A1".into(), name: "1A1 Finance".into(), fallback: false },
        Group { code: "1C1".into(), name: "1C1 Dev".into(), fallback: false },
        Group { code: "1Z9".into(), name: "1Z9 Unknown".into(), fallback: true },
    ]
}

#[tokio::test]
async fn the_first_model_is_promoted_and_a_worse_one_is_kept_out() {
    let w: Shared = Arc::new(Mutex::new(World { next_precision: 0.9, ..Default::default() }));
    let (ju, gu) = start(w.clone()).await;
    let jm = Jmap::new(&ju, "me", "pw").unwrap();
    let gw = Gateway::new(&gu).unwrap();
    let dir = tempfile::tempdir().unwrap();
    let store = ModuleStore::open(dir.path(), "folders_tier1").unwrap();

    assert_eq!(train_cycle(&jm, &gw, &store, &groups(), 1000).await.unwrap(), "promoted");
    assert_eq!(w.lock().unwrap().trains, vec![(false, 50), (true, 50)], "candidate first, then the same 50 rows promoted");
    assert_eq!(store.get("model_version").unwrap().as_deref(), Some("2"));

    // a worse candidate: trained with promote:false only, the served model stays
    w.lock().unwrap().next_precision = 0.7;
    assert_eq!(train_cycle(&jm, &gw, &store, &groups(), 2000).await.unwrap(), "kept");
    assert_eq!(w.lock().unwrap().trains.len(), 3);
    assert_eq!(w.lock().unwrap().trains[2], (false, 50));
    assert_eq!(w.lock().unwrap().served, 2);
    assert_eq!(store.get("model_version").unwrap().as_deref(), Some("2"));
    assert!(store.get("last_train_reason").unwrap().unwrap().contains("drop"));
    assert!(!w.lock().unwrap().jmap_calls.iter().any(|c| c.contains("/set")), "shadow never writes the mailbox");
}

#[tokio::test]
async fn new_mail_is_scored_in_shadow_and_the_queue_survives_an_outage() {
    let w: Shared = Arc::new(Mutex::new(World { next_precision: 0.9, ..Default::default() }));
    let (ju, gu) = start(w.clone()).await;
    let jm = Jmap::new(&ju, "me", "pw").unwrap();
    let gw = Gateway::new(&gu).unwrap();
    let dir = tempfile::tempdir().unwrap();
    let store = ModuleStore::open(dir.path(), "folders_tier1").unwrap();
    let ids: Vec<String> = ["n1", "n2", "n3", "n4", "gone"].iter().map(|s| s.to_string()).collect();
    store.enqueue(&ids, 1).unwrap();

    // no model yet: nothing scored, nothing dropped
    assert_eq!(score_queue(&jm, &gw, &store, &groups(), 200, 5).await.unwrap().outcome, "no_model");
    assert_eq!(store.backlog().unwrap(), 5);

    train_cycle(&jm, &gw, &store, &groups(), 10).await.unwrap();
    // outage: the pass stops and the queue keeps every mail that still exists (a destroyed one,
    // first in queue order, is dropped: there is nothing left to classify)
    w.lock().unwrap().gateway_down = true;
    let r = score_queue(&jm, &gw, &store, &groups(), 200, 11).await.unwrap();
    assert_eq!((r.outcome.as_str(), r.scored, r.gone), ("degraded", 0, 1));
    assert_eq!(store.backlog().unwrap(), 4);
    assert_eq!(store.peek(10).unwrap(), vec!["n1", "n2", "n3", "n4"]);

    w.lock().unwrap().gateway_down = false;
    let r = score_queue(&jm, &gw, &store, &groups(), 200, 12).await.unwrap();
    assert_eq!(r.outcome, "scored");
    assert_eq!(r.scored, 4);
    assert_eq!(r.gone, 0);
    // n1 wise->1a1 agrees, n2 github->1c1 agrees, n3 fallback has no tier 0, n4 github under the wise tag disagrees
    assert_eq!((r.with_tier0, r.agreed), (3, 2));
    assert_eq!(store.backlog().unwrap(), 0);
    let d = store.decision("n4").unwrap().unwrap();
    assert_eq!((d.label.as_str(), d.tier0.as_deref()), ("1c1", Some("1a1")));
    assert_eq!(store.decision("n3").unwrap().unwrap().tier0, None);
    let ag = store.agreement().unwrap();
    assert_eq!(ag.get("1a1"), Some(&(2, 1)));
    assert_eq!(ag.get("1c1"), Some(&(1, 1)));
    let status = mail_intel::api::tier1_json(&store);
    assert_eq!(status["mode"], "shadow");
    assert_eq!(status["served_version"], 2);
    assert_eq!(status["agreement_with_tier0"]["1a1"]["decided"], 2);
    assert!(!w.lock().unwrap().jmap_calls.iter().any(|c| c.contains("/set")), "shadow never writes the mailbox");
}
