//! #2214 M7 the knowledge graph from a fixture thread set behind a fake JMAP server: the backfill
//! reads the history oldest first and finishes, ingest is idempotent, replied_to resolves in either
//! arrival order, `introduced` marks a recipient brought into a thread, a moved mail has its
//! filed_as replaced, walks honour the depth cap, a multi-hop path is found, and threads are listed
//! with their awaiting state. Headers only: Email/get never asks for a body.

use axum::extract::State;
use axum::routing::{get, post};
use axum::{Json, Router};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use mail_intel::graph::{build_pass, folder_codes, ingest, neighbors, path, resolve, stats, thread, threads, own_domains, PROPS};
use mail_intel::jmap::{Jmap, MailboxRow};
use mail_intel::store::ModuleStore;

#[derive(Default)]
struct World {
    props: Vec<Vec<String>>,
    queries: Vec<(usize, bool)>,
}
type Shared = Arc<Mutex<World>>;

fn taxonomy() -> Value {
    json!({ "folders": [
        { "code": "1A1", "name": "1A1 Finance", "kind": "sender-group" },
        { "code": "2B2", "name": "2B2 Alerts", "kind": "view" } ] })
}

fn boxes() -> Value {
    json!([
        { "id": "inbox", "name": "Inbox" },
        { "id": "g1", "name": "1A1 Finance" },
        { "id": "t-acme", "name": "acme.com", "parentId": "g1" },
        { "id": "alerts", "name": "2B2 Alerts" }
    ])
}

fn mail(id: &str) -> Option<Value> {
    let a = |e: &str, n: &str| json!({ "email": e, "name": n });
    Some(match id {
        "m1" => json!({ "id": "m1", "threadId": "T1", "messageId": ["<1@acme>"], "subject": "Invoice", "receivedAt": "2026-12-01T10:00:00Z",
            "from": [a("Alice@Acme.com", "Alice A")], "to": [a("me@diegonmarcos.com", "")], "mailboxIds": { "inbox": true, "t-acme": true } }),
        "m2" => json!({ "id": "m2", "threadId": "T1", "messageId": ["<2@me>"], "inReplyTo": ["<1@acme>"], "subject": "Re: Invoice",
            "receivedAt": "2026-12-02T10:00:00Z", "from": [a("me@diegonmarcos.com", "")], "to": [a("alice@acme.com", "Alice A")],
            "cc": [a("bob@beta.org", "Bob B")], "mailboxIds": { "inbox": true } }),
        "m3" => json!({ "id": "m3", "threadId": "T2", "messageId": ["<3@beta>"], "subject": "Intro", "receivedAt": "2026-12-03T10:00:00Z",
            "from": [a("bob@beta.org", "Bob B")], "to": [a("carol@gamma.net", "Carol C")], "mailboxIds": { "inbox": true } }),
        "m4" => json!({ "id": "m4", "threadId": "T3", "messageId": ["<4@gamma>"], "inReplyTo": ["<missing@x>"], "subject": "Hello",
            "receivedAt": "2026-12-04T10:00:00Z", "from": [a("carol@gamma.net", "Carol C")], "to": [a("me@diegonmarcos.com", "")],
            "mailboxIds": { "inbox": true, "alerts": true } }),
        _ => return None,
    })
}

const ORDER: &[&str] = &["m1", "m2", "m3", "m4"];

async fn session() -> Json<Value> {
    Json(json!({ "primaryAccounts": { "urn:ietf:params:jmap:mail": "acc1" } }))
}

async fn jmap(State(w): State<Shared>, Json(body): Json<Value>) -> Json<Value> {
    let call = &body["methodCalls"][0];
    let args = &call[1];
    let resp = match call[0].as_str().unwrap() {
        "Mailbox/get" => json!(["Mailbox/get", { "list": boxes() }, "0"]),
        "Email/query" => {
            let pos = args["position"].as_u64().unwrap_or(0) as usize;
            let asc = args["sort"][0]["isAscending"].as_bool().unwrap_or(false);
            w.lock().unwrap().queries.push((pos, asc));
            let mut ids: Vec<&str> = ORDER.to_vec();
            if !asc {
                ids.reverse();
            }
            let limit = args["limit"].as_u64().unwrap_or(500) as usize;
            let page: Vec<&str> = ids.into_iter().skip(pos).take(limit).collect();
            json!(["Email/query", { "ids": page }, "0"])
        }
        "Email/get" => {
            let props: Vec<String> = args["properties"].as_array().unwrap().iter().map(|p| p.as_str().unwrap().to_string()).collect();
            w.lock().unwrap().props.push(props);
            let list: Vec<Value> = args["ids"].as_array().unwrap().iter().filter_map(|i| mail(i.as_str().unwrap())).collect();
            json!(["Email/get", { "list": list, "state": "1" }, "0"])
        }
        other => json!(["error", { "type": "unknownMethod", "method": other }, "0"]),
    };
    Json(json!({ "methodResponses": [resp] }))
}

async fn start(w: Shared) -> String {
    let app = Router::new().route("/jmap/session", get(session)).route("/jmap/", post(jmap)).with_state(w);
    let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let a = l.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(l, app).await.unwrap() });
    format!("http://{a}")
}

fn folders() -> HashMap<String, String> {
    let rows: Vec<MailboxRow> = serde_json::from_value(boxes()).unwrap();
    folder_codes(&rows, &taxonomy())
}

#[tokio::test]
async fn the_backfill_builds_the_graph_once_and_walks_answer_multi_hop_questions() {
    let w: Shared = Arc::new(Mutex::new(World::default()));
    let jm = Jmap::new(&start(w.clone()).await, "me", "pw").unwrap();
    let dir = tempfile::tempdir().unwrap();
    let store = ModuleStore::open(dir.path(), "search_graph").unwrap();
    let own = own_domains("diegonmarcos.com");
    store.enqueue(&["m4".to_string(), "gone".to_string()], 1).unwrap();

    let r = build_pass(&jm, &store, &taxonomy(), &own, std::time::Duration::from_secs(30)).await.unwrap();
    assert_eq!(r.outcome, "built");
    assert_eq!((r.ingested, r.gone, r.backfilled, r.backfill_done), (1, 1, 4, true), "{r:?}");
    assert_eq!(store.backlog().unwrap(), 0);
    assert!(store.get("graph_backfill").unwrap().unwrap().starts_with("done:"));
    {
        let w = w.lock().unwrap();
        assert!(w.queries.iter().all(|(_, asc)| *asc), "the history is read oldest first");
        for p in &w.props {
            assert_eq!(p, &PROPS.iter().map(|s| s.to_string()).collect::<Vec<_>>(), "headers only");
            assert!(!p.iter().any(|x| x.contains("body") || x == "preview"));
        }
    }
    let before = stats(&store.sql()).unwrap();
    // a second pass: the backfill is done, nothing is re-read; a re-ingest adds nothing
    let r = build_pass(&jm, &store, &taxonomy(), &own, std::time::Duration::from_secs(30)).await.unwrap();
    assert_eq!((r.ingested, r.backfilled), (0, 0));
    store.enqueue(&ORDER.iter().map(|s| s.to_string()).collect::<Vec<_>>(), 2).unwrap();
    build_pass(&jm, &store, &taxonomy(), &own, std::time::Duration::from_secs(30)).await.unwrap();
    assert_eq!(stats(&store.sql()).unwrap(), before, "ingest is idempotent");
    assert_eq!(before["messages"], 4);
    assert_eq!(before["nodes_by_kind"]["address"], 4, "alice, me, bob, carol (case folded)");
    assert_eq!(before["nodes_by_kind"]["thread"], 3);
    assert_eq!(before["edges_by_kind"]["replied_to"], 1, "m2 -> m1; m4's parent is not in the mailbox");
    assert_eq!(before["edges_by_kind"]["introduced"], 1, "me brought bob into T1");

    let conn = store.sql();
    let node = |s: &str| resolve(&conn, s).unwrap().unwrap_or_else(|| panic!("{s}"));
    assert_eq!(node("ALICE@acme.com").kind, "address");
    assert_eq!(node("person:alice a").kind, "person");
    assert_eq!(node("beta.org").kind, "domain");
    assert_eq!(node("folder:1a1").key, "1A1");

    // depth 1 around bob: the mails he sent and got, his domain, his name, who introduced him
    let n = neighbors(&conn, node("bob@beta.org").id, None, 1, 50).unwrap();
    let keys: Vec<String> = n["neighbors"].as_array().unwrap().iter().map(|x| format!("{}:{}", x["node"]["kind"].as_str().unwrap(), x["node"]["key"].as_str().unwrap())).collect();
    for k in ["message:m2", "message:m3", "domain:beta.org", "person:bob b", "address:me@diegonmarcos.com"] {
        assert!(keys.contains(&k.to_string()), "{k} in {keys:?}");
    }
    assert!(n["neighbors"].as_array().unwrap().iter().all(|x| x["depth"] == 1));
    // the depth cap: asking for 9 walks 3
    let deep = neighbors(&conn, node("bob@beta.org").id, None, 9, 500).unwrap();
    assert_eq!(deep["depth"], 3);
    assert!(deep["neighbors"].as_array().unwrap().iter().all(|x| x["depth"].as_u64().unwrap() <= 3));
    // one edge kind only
    let sent = neighbors(&conn, node("bob@beta.org").id, Some("sent"), 1, 50).unwrap();
    assert_eq!(sent["neighbors"].as_array().unwrap().len(), 1);

    // multi-hop: alice to carol (through a mail and a person in between)
    let p = path(&conn, node("alice@acme.com").id, node("carol@gamma.net").id, 6).unwrap().expect("a path");
    assert_eq!(p["length"], 4, "{p}");
    assert!(path(&conn, node("alice@acme.com").id, node("carol@gamma.net").id, 3).unwrap().is_none(), "not within 3 hops");

    // threads and their state
    let t = threads(&conn, &node("person:alice a"), None, 10).unwrap();
    assert_eq!(t["total"], 1);
    assert_eq!(t["threads"][0]["thread_id"], "T1");
    assert_eq!(t["threads"][0]["state"], "awaiting_them", "the owner answered last");
    let c = threads(&conn, &node("gamma.net"), Some("awaiting_me"), 10).unwrap();
    assert_eq!(c["total"], 2);
    assert_eq!(c["threads"][0]["thread_id"], "T3", "newest first");
    assert_eq!(threads(&conn, &node("gamma.net"), Some("awaiting_them"), 10).unwrap()["total"], 0);
    let th = thread(&conn, "T1").unwrap().unwrap();
    assert_eq!(th["messages"].as_array().unwrap().len(), 2);
    assert_eq!(th["messages"][1]["cc"], json!(["bob@beta.org"]));
    assert!(thread(&conn, "nope").unwrap().is_none());
    // filed_as: m1 under its sender tag is filed as the tag's group; m4 as Alerts
    let f = neighbors(&conn, node("message:m1").id, Some("filed_as"), 1, 10).unwrap();
    assert_eq!(f["neighbors"][0]["node"]["key"], "1A1");
}

#[test]
fn replied_to_resolves_in_either_order_and_a_move_replaces_filed_as() {
    let mut conn = rusqlite::Connection::open_in_memory().unwrap();
    mail_intel::graph::init(&conn).unwrap();
    let own = own_domains("diegonmarcos.com");
    // the reply first, then its parent
    ingest(&mut conn, &mail("m2").unwrap(), &folders(), &own).unwrap();
    ingest(&mut conn, &mail("m1").unwrap(), &folders(), &own).unwrap();
    assert_eq!(stats(&conn).unwrap()["edges_by_kind"]["replied_to"], 1);
    let m1 = resolve(&conn, "message:m1").unwrap().unwrap();
    assert_eq!(neighbors(&conn, m1.id, Some("filed_as"), 1, 10).unwrap()["neighbors"][0]["node"]["key"], "1A1");
    let mut moved = mail("m1").unwrap();
    moved["mailboxIds"] = json!({ "alerts": true });
    ingest(&mut conn, &moved, &folders(), &own).unwrap();
    let f = neighbors(&conn, m1.id, Some("filed_as"), 1, 10).unwrap();
    assert_eq!(f["neighbors"].as_array().unwrap().len(), 1, "the old folder edge is gone");
    assert_eq!(f["neighbors"][0]["node"]["key"], "2B2");
    // a row without an id or a thread is not a mail
    assert!(!ingest(&mut conn, &json!({ "id": "x" }), &folders(), &own).unwrap());
}
