//! #2214 M3 the change feed against a fake JMAP server: a new module starts
//! from now (no rescan), a restart resumes from the stored token, an OFF module
//! catches up from its own token, a lost history re-anchors without guessing,
//! a full queue stops the token (nothing dropped), and the API reports it.

use axum::extract::State;
use axum::routing::{get, post};
use axum::{Json, Router};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};

use mail_intel::feed::{poll_all, poll_module};
use mail_intel::jmap::Jmap;
use mail_intel::store::{ModuleStore, Stores};
use mail_intel::switches::Switches;

#[derive(Default)]
struct Fake {
    /// The account's mail, in arrival order; the state is its length.
    mails: Vec<String>,
    /// States the server can no longer compute changes from.
    forgotten_below: usize,
    /// Every method call, as "Method since=..." lines.
    calls: Vec<String>,
}

type Shared = Arc<Mutex<Fake>>;

async fn session() -> Json<Value> {
    Json(json!({ "primaryAccounts": { "urn:ietf:params:jmap:mail": "acc1" } }))
}

async fn api(State(f): State<Shared>, Json(body): Json<Value>) -> Json<Value> {
    let call = &body["methodCalls"][0];
    let name = call[0].as_str().unwrap_or("").to_string();
    let args = &call[1];
    let mut f = f.lock().unwrap();
    assert_eq!(args["accountId"], "acc1", "every call names the session's account");
    let resp = match name.as_str() {
        "Email/get" => {
            f.calls.push("Email/get".into());
            json!(["Email/get", { "state": f.mails.len().to_string(), "list": [] }, "0"])
        }
        "Email/changes" => {
            let since: usize = args["sinceState"].as_str().unwrap().parse().unwrap();
            let max = args["maxChanges"].as_u64().unwrap() as usize;
            f.calls.push(format!("Email/changes since={since}"));
            if since < f.forgotten_below {
                json!(["error", { "type": "cannotCalculateChanges" }, "0"])
            } else {
                let end = (since + max).min(f.mails.len());
                let created: Vec<String> = f.mails[since..end].to_vec();
                json!(["Email/changes", {
                    "oldState": since.to_string(), "newState": end.to_string(),
                    "hasMoreChanges": end < f.mails.len(),
                    "created": created, "updated": [], "destroyed": []
                }, "0"])
            }
        }
        other => {
            f.calls.push(other.to_string());
            json!(["error", { "type": "unknownMethod" }, "0"])
        }
    };
    Json(json!({ "methodResponses": [resp] }))
}

async fn fake_server(f: Shared) -> String {
    let app = Router::new()
        .route("/jmap/session", get(session))
        .route("/jmap/", post(api))
        .with_state(f);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    format!("http://{addr}")
}

fn mails(n: usize) -> Vec<String> {
    (0..n).map(|i| format!("m{i}")).collect()
}

#[tokio::test]
async fn a_new_module_starts_from_now_and_a_restart_resumes_without_a_rescan() {
    let f: Shared = Arc::new(Mutex::new(Fake { mails: mails(40_000), ..Default::default() }));
    let url = fake_server(f.clone()).await;
    let dir = tempfile::tempdir().unwrap();
    {
        let store = ModuleStore::open(dir.path(), "search_graph").unwrap();
        let jmap = Jmap::new(&url, "me", "pw").unwrap();
        let rep = poll_module(&jmap, &store, 20_000, 1).await.unwrap();
        assert_eq!(rep.outcome, "initialized");
        assert_eq!(store.backlog().unwrap(), 0, "40,000 existing mails are NOT rescanned");
        assert_eq!(store.email_state().unwrap().as_deref(), Some("40000"));
    }
    f.lock().unwrap().mails.extend(["n1".to_string(), "n2".to_string()]);
    // A restart: new client, store reopened from the same file.
    let store = ModuleStore::open(dir.path(), "search_graph").unwrap();
    let jmap = Jmap::new(&url, "me", "pw").unwrap();
    let rep = poll_module(&jmap, &store, 20_000, 2).await.unwrap();
    assert_eq!(rep.outcome, "caught_up");
    assert_eq!(rep.enqueued, 2);
    assert_eq!(store.peek(10).unwrap(), vec!["n1".to_string(), "n2".to_string()]);
    assert_eq!(store.email_state().unwrap().as_deref(), Some("40002"));
    let calls = f.lock().unwrap().calls.clone();
    assert_eq!(calls, vec!["Email/get".to_string(), "Email/changes since=40000".to_string()]);
    assert!(!calls.iter().any(|c| c.starts_with("Email/query")), "never a rescan");
}

#[tokio::test]
async fn an_off_module_is_untouched_and_catches_up_from_its_own_token() {
    let f: Shared = Arc::new(Mutex::new(Fake { mails: mails(10), ..Default::default() }));
    let url = fake_server(f.clone()).await;
    let dir = tempfile::tempdir().unwrap();
    let stores = Stores::open(dir.path()).unwrap();
    let jmap = Jmap::new(&url, "me", "pw").unwrap();
    let mut sw = Switches::load(dir.path(), r#"{"folders_tier1": true, "search_graph": true}"#).unwrap();
    let first = poll_all(&jmap, &stores, &sw, 20_000, 1).await;
    assert_eq!(first["folders_tier1"].outcome, "initialized");
    assert_eq!(first["folders_tier2"].outcome, "off");
    // search_graph goes OFF; mail arrives; tier 1 keeps reading.
    let off: BTreeMap<String, bool> = [("search_graph".to_string(), false)].into_iter().collect();
    sw.update(&off).unwrap();
    f.lock().unwrap().mails.extend(mails(3).into_iter().map(|m| format!("x{m}")));
    let second = poll_all(&jmap, &stores, &sw, 20_000, 2).await;
    assert_eq!(second["folders_tier1"].enqueued, 3);
    assert_eq!(second["search_graph"].outcome, "off");
    assert_eq!(stores.get("search_graph").unwrap().email_state().unwrap().as_deref(), Some("10"), "OFF never advances");
    // Back ON: it reads exactly the three it missed, from its own token.
    let on: BTreeMap<String, bool> = [("search_graph".to_string(), true)].into_iter().collect();
    sw.update(&on).unwrap();
    let third = poll_all(&jmap, &stores, &sw, 20_000, 3).await;
    assert_eq!(third["search_graph"].enqueued, 3);
    assert_eq!(third["folders_tier1"].enqueued, 0);
}

#[tokio::test]
async fn lost_history_re_anchors_and_a_full_queue_stops_the_token() {
    let f: Shared = Arc::new(Mutex::new(Fake { mails: mails(5), ..Default::default() }));
    let url = fake_server(f.clone()).await;
    let dir = tempfile::tempdir().unwrap();
    let store = ModuleStore::open(dir.path(), "folders_tier1").unwrap();
    let jmap = Jmap::new(&url, "me", "pw").unwrap();
    poll_module(&jmap, &store, 4, 1).await.unwrap(); // token 5
    {
        let mut g = f.lock().unwrap();
        g.mails.extend(mails(20).into_iter().map(|m| format!("y{m}")));
        g.forgotten_below = 6;
    }
    let rep = poll_module(&jmap, &store, 4, 2).await.unwrap();
    assert_eq!(rep.outcome, "resynced");
    assert_eq!(rep.enqueued, 0, "a lost history is never guessed");
    assert_eq!(store.email_state().unwrap().as_deref(), Some("25"));
    assert_eq!(store.counters().unwrap().get("gaps"), Some(&1));
    // Back-pressure: the bound is 4; 6 new mails arrive in pages of 500.
    f.lock().unwrap().mails.extend(mails(6).into_iter().map(|m| format!("z{m}")));
    let rep = poll_module(&jmap, &store, 4, 3).await.unwrap();
    assert_eq!(rep.outcome, "caught_up");
    assert_eq!(store.backlog().unwrap(), 6, "one page is taken whole: nothing dropped");
    let rep = poll_module(&jmap, &store, 4, 4).await.unwrap();
    assert_eq!(rep.outcome, "backpressure");
    assert_eq!(store.email_state().unwrap().as_deref(), Some("31"));
}
