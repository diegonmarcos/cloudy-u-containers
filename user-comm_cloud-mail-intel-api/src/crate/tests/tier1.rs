//! #2214 M4 tier 1 in SHADOW against a fake JMAP server and a fake gateway: the first model is
//! promoted (train promote:false, then the same rows with promote:true), a worse candidate is kept
//! out, new mail is scored and recorded with its tier 0 group (agreement per folder), a gateway
//! outage leaves the queue intact, and the mailbox is never written in shadow (no Email/set ever).
//! #2214 M4b apply: only gated decisions on mail no rule files are written, as `$c3s_<code>` +
//! `$c3s_t1` keyword-only patches; manual and tier 2 axes are left alone; the echo pass writes
//! nothing; a refile is manual and trains at weight 5; a failed write keeps the queue; a rollback
//! removes only tier 1's keywords and halts applying.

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
    /// hold-out mails per label the fake trainer reports (None: 25, above the declared minimum of 20)
    holdout_n: Option<u64>,
    served: u64,
    versions: u64,
    gateway_down: bool,
    /// keywords per mail (M4b)
    keywords: std::collections::HashMap<String, serde_json::Map<String, Value>>,
    /// every Email/set update patch received, in order
    set_patches: Vec<(String, Value)>,
    /// Email/set answers a method error
    set_fails: bool,
    /// weights of the rows of each /v1/train
    train_weights: Vec<Vec<f64>>,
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
/// M4b: n5 and n8 are wise.com and n6, n7 github.com, none under a sender tag (no rule files them).
fn email(id: &str, keywords: Option<&serde_json::Map<String, Value>>) -> Value {
    let (domain, tag) = if id.starts_with('f') {
        ("wise.com", Some("t-wise"))
    } else if id.starts_with('d') {
        ("github.com", Some("t-gh"))
    } else if id.starts_with('u') {
        ("x.example", Some("t-x"))
    } else {
        match id {
            "n1" => ("wise.com", Some("t-wise")),
            "n2" => ("github.com", Some("t-gh")),
            "n3" => ("x.example", Some("t-x")),
            "n5" | "n8" => ("wise.com", None),
            "n6" | "n7" => ("github.com", None),
            _ => ("github.com", Some("t-wise")),
        }
    };
    let mut boxes = serde_json::Map::new();
    boxes.insert("inbox".to_string(), json!(true));
    if let Some(tag) = tag {
        boxes.insert(tag.to_string(), json!(true));
    }
    json!({ "id": id, "from": [{ "email": format!("a@{domain}") }], "subject": format!("s {id}"), "preview": "p",
            "hasAttachment": false, "mailboxIds": boxes, "keywords": keywords.cloned().unwrap_or_default() })
}

async fn session() -> Json<Value> {
    Json(json!({ "primaryAccounts": { "urn:ietf:params:jmap:mail": "acc1" } }))
}

async fn jmap(State(w): State<Shared>, Json(body): Json<Value>) -> Json<Value> {
    let call = &body["methodCalls"][0];
    let name = call[0].as_str().unwrap_or("").to_string();
    let args = &call[1];
    let mut w = w.lock().unwrap();
    w.jmap_calls.push(name.clone());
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
            let list: Vec<Value> = args["ids"]
                .as_array()
                .unwrap()
                .iter()
                .filter_map(|i| i.as_str())
                .filter(|i| *i != "gone")
                .map(|i| email(i, w.keywords.get(i)))
                .collect();
            json!(["Email/get", { "list": list, "state": "1" }, "0"])
        }
        "Email/set" if w.set_fails => json!(["error", { "type": "serverFail" }, "0"]),
        "Email/set" => {
            assert!(args.get("create").is_none() && args.get("destroy").is_none(), "keyword updates only");
            let mut updated = serde_json::Map::new();
            for (id, patch) in args["update"].as_object().unwrap() {
                w.set_patches.push((id.clone(), patch.clone()));
                let kw = w.keywords.entry(id.clone()).or_default();
                for (path, v) in patch.as_object().unwrap() {
                    let k = path.strip_prefix("keywords/").expect("only keyword paths are ever patched");
                    if v.is_null() {
                        kw.remove(k);
                    } else {
                        kw.insert(k.to_string(), v.clone());
                    }
                }
                updated.insert(id.clone(), Value::Null);
            }
            json!(["Email/set", { "updated": updated, "notUpdated": {} }, "0"])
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
    let weights: Vec<f64> = b["rows"].as_array().unwrap().iter().map(|r| r["weight"].as_f64().unwrap()).collect();
    w.train_weights.push(weights);
    w.versions += 1;
    if promote {
        w.served = w.versions;
    }
    let p = w.next_precision;
    let n = w.holdout_n.unwrap_or(25);
    Json(json!({ "name": "mail-sender", "version": w.versions, "current": w.served, "promoted": promote,
        "metrics": { "accuracy": p, "per_label": { "1a1": { "precision": p, "recall": p, "n": n }, "1c1": { "precision": p, "recall": p, "n": n } } },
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
    let confidence = if b["payload"]["fields"]["subject"] == "s n8" { 0.6 } else { 0.9 };
    Json(json!({ "result": { "label": label, "confidence": confidence, "margin": 0.5, "version": w.served }, "route_taken": "gateway:local", "cost_usd": 0.0 })).into_response()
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

fn kws(list: &[&str]) -> serde_json::Map<String, Value> {
    list.iter().map(|k| (k.to_string(), json!(true))).collect()
}

#[tokio::test]
async fn apply_writes_only_gated_keywords_and_a_rollback_undoes_them() {
    use mail_intel::tier1::{effective_mode, rollback, score_queue_mode, Mode};
    let w: Shared = Arc::new(Mutex::new(World { next_precision: 0.97, ..Default::default() }));
    {
        let mut w = w.lock().unwrap();
        w.keywords.insert("n6".into(), kws(&["$c3s_1a1", "$c3s_m"]));
        w.keywords.insert("n7".into(), kws(&["$c3s_1a1", "$c3s_t2", "$seen"]));
        w.keywords.insert("n5".into(), kws(&["$seen"]));
    }
    let (ju, gu) = start(w.clone()).await;
    let jm = Jmap::new(&ju, "me", "pw").unwrap();
    let gw = Gateway::new(&gu).unwrap();
    let dir = tempfile::tempdir().unwrap();
    let store = ModuleStore::open(dir.path(), "folders_tier1").unwrap();
    earlier_gates_only(&store);
    let apply = Mode::Apply { target: "0.95".into() };
    let q = |ids: &[&str]| ids.iter().map(|s| s.to_string()).collect::<Vec<_>>();

    assert_eq!(train_cycle(&jm, &gw, &store, &groups(), 10).await.unwrap(), "promoted");
    store.enqueue(&q(&["n1", "n3", "n5", "n6", "n7"]), 11).unwrap();
    let r = score_queue_mode(&jm, &gw, &store, &groups(), 200, 12, &apply).await.unwrap();
    assert_eq!(r.outcome, "scored");
    assert_eq!(r.scored, 5);
    // n1: a rule files it (tier 0 1A1). n3: the fallback (no rule) -> 1c1. n5: no tag -> 1a1.
    // n6: a human decided the axis. n7: tier 2 decided it.
    assert_eq!(r.written, 2, "{r:?}");
    assert_eq!(r.skipped.get("tier0_decided"), Some(&1));
    assert_eq!(r.skipped.get("manual"), Some(&1));
    assert_eq!(r.skipped.get("tier2"), Some(&1));
    assert_eq!(store.backlog().unwrap(), 0);
    {
        let w = w.lock().unwrap();
        assert_eq!(w.jmap_calls.iter().filter(|c| *c == "Email/set").count(), 1, "one Email/set per pass");
        assert_eq!(w.keywords["n3"], kws(&["$c3s_1c1", "$c3s_t1"]));
        assert_eq!(w.keywords["n5"], kws(&["$seen", "$c3s_1a1", "$c3s_t1"]), "other keywords are kept");
        assert_eq!(w.keywords["n6"], kws(&["$c3s_1a1", "$c3s_m"]), "a manual axis is never overwritten");
        assert_eq!(w.keywords["n7"], kws(&["$c3s_1a1", "$c3s_t2", "$seen"]), "nor a tier 2 one");
        assert!(!w.keywords.contains_key("n1"), "mail a rule files gets no tier 1 keyword");
        for (_, p) in &w.set_patches {
            assert!(p.as_object().unwrap().keys().all(|k| k.starts_with("keywords/$c3")), "{p}");
        }
    }
    assert_eq!(store.applied("n5").unwrap().as_deref(), Some("written"));
    assert_eq!(store.applied("n1").unwrap().as_deref(), Some("skip:tier0_decided"));
    let wc = store.write_counts(0).unwrap();
    assert_eq!(wc.get("$c3s_1a1"), Some(&(1, 1)));
    assert_eq!(wc.get("$c3s_1c1"), Some(&(1, 1)));

    // the echo: the sorter's Email/changes re-queues both; the second pass writes nothing
    store.enqueue(&q(&["n3", "n5"]), 13).unwrap();
    let r = score_queue_mode(&jm, &gw, &store, &groups(), 200, 14, &apply).await.unwrap();
    assert_eq!((r.written, r.skipped.get("already").copied()), (0, Some(2)));
    assert_eq!(w.lock().unwrap().jmap_calls.iter().filter(|c| *c == "Email/set").count(), 1, "idempotent: no second write");
    assert_eq!(store.applied("n5").unwrap().as_deref(), Some("written"), "the echo keeps the mail counted as written");

    // under the calibrated threshold: a suggestion, not a write
    store.enqueue(&q(&["n8"]), 15).unwrap();
    let r = score_queue_mode(&jm, &gw, &store, &groups(), 200, 16, &apply).await.unwrap();
    assert_eq!((r.written, r.skipped.get("below_threshold").copied()), (0, Some(1)));

    // a failed write keeps the mail queued (it is rescored next pass)
    store.enqueue(&q(&["n2", "n5"]), 17).unwrap();
    w.lock().unwrap().set_fails = true;
    w.lock().unwrap().keywords.insert("n5".into(), kws(&["$seen"])); // as if the keyword was lost
    let r = score_queue_mode(&jm, &gw, &store, &groups(), 200, 18, &apply).await.unwrap();
    assert_eq!(r.outcome, "degraded");
    assert!(r.error.as_deref().unwrap().contains("keyword write"));
    assert_eq!(store.peek(10).unwrap(), vec!["n5"], "n2 (tier 0) is done; n5 waits for its write");
    w.lock().unwrap().set_fails = false;
    let r = score_queue_mode(&jm, &gw, &store, &groups(), 200, 19, &apply).await.unwrap();
    assert_eq!((r.outcome.as_str(), r.written), ("scored", 1));
    assert_eq!(store.backlog().unwrap(), 0);

    // a refile is a human decision, and tier 1 then trains on it with weight 5
    let declared = mail_intel::keywords::declared(&json!({ "folders": [
        { "code": "1A1", "keyword": "$c3s_1a1" }, { "code": "1C1", "keyword": "$c3s_1c1" } ] }));
    let o = mail_intel::feedback::refile(&jm, &store, &declared, "n5", "$c3s_1c1", 20).await.unwrap();
    assert!(o.written && o.axis == "s" && o.folder == "1C1");
    assert_eq!(w.lock().unwrap().keywords["n5"], kws(&["$seen", "$c3s_1c1", "$c3s_m"]));
    assert!(matches!(
        mail_intel::feedback::refile(&jm, &store, &declared, "n5", "$c3s_9z9", 21).await,
        Err(mail_intel::feedback::RefileError::Undeclared(_))
    ));
    store.set("last_train", "0").unwrap();
    train_cycle(&jm, &gw, &store, &groups(), 100_000).await.unwrap();
    let last = w.lock().unwrap().train_weights.last().unwrap().clone();
    assert_eq!(last.len(), 51, "the 50 weak rows plus the refiled mail");
    assert_eq!(last.iter().filter(|x| **x == 5.0).count(), 1);
    assert_eq!(store.get("export_manual").unwrap().as_deref(), Some("1"));

    // rollback: dry run first changes nothing
    let sets_before = w.lock().unwrap().jmap_calls.iter().filter(|c| *c == "Email/set").count();
    let d = rollback(&jm, &store, true, 30).await.unwrap();
    assert_eq!((d.considered, d.removed, d.skipped.get("manual").copied()), (2, 1, Some(1)));
    // #2214 the dry run lists exactly the keywords it would remove: n3's tier 1 1c1, not n5's (a human refiled it)
    assert_eq!(d.keywords, [("$c3s_1c1".to_string(), 1usize)].into_iter().collect::<std::collections::BTreeMap<_, _>>());
    assert_eq!(w.lock().unwrap().jmap_calls.iter().filter(|c| *c == "Email/set").count(), sets_before);
    assert!(effective_mode(true, "0.95", &store) != Mode::Shadow, "a dry run does not halt");
    let r = rollback(&jm, &store, false, 31).await.unwrap();
    assert_eq!((r.removed, r.halted), (1, true));
    {
        let w = w.lock().unwrap();
        assert!(w.keywords["n3"].is_empty(), "back to what tier 0 alone produces");
        assert_eq!(w.keywords["n5"], kws(&["$seen", "$c3s_1c1", "$c3s_m"]), "the human decision stays");
    }
    assert!(store.writes(0, 10).unwrap().is_empty());
    assert_eq!(store.applied("n3").unwrap().as_deref(), Some("rolled_back"));
    // halted: the echo of the removal is scored in shadow and writes nothing
    assert_eq!(effective_mode(true, "0.95", &store), Mode::Shadow);
    store.enqueue(&q(&["n3"]), 32).unwrap();
    let sets = w.lock().unwrap().jmap_calls.iter().filter(|c| *c == "Email/set").count();
    score_queue_mode(&jm, &gw, &store, &groups(), 200, 33, &effective_mode(true, "0.95", &store)).await.unwrap();
    assert_eq!(w.lock().unwrap().jmap_calls.iter().filter(|c| *c == "Email/set").count(), sets);
    assert!(w.lock().unwrap().keywords["n3"].is_empty());
}

#[tokio::test]
async fn the_client_refuses_any_patch_beyond_c3_keywords_before_sending() {
    let w: Shared = Arc::new(Mutex::new(World::default()));
    let (ju, _) = start(w.clone()).await;
    let jm = Jmap::new(&ju, "me", "pw").unwrap();
    for bad in [json!({ "mailboxIds/t-wise": true }), json!({ "keywords/$seen": true }), json!({ "keywords/$c3s_1a1": true, "mailboxIds": {} })] {
        let patches: std::collections::BTreeMap<String, serde_json::Map<String, Value>> =
            [("n1".to_string(), bad.as_object().unwrap().clone())].into_iter().collect();
        assert!(jm.email_set_keywords(&patches).await.is_err(), "{bad}");
    }
    assert!(!w.lock().unwrap().jmap_calls.iter().any(|c| c == "Email/set"), "nothing was sent");
}

/// #2214 the stricter gate: a label measured on fewer than the declared 20 hold-out mails is never written, whatever its
/// precision; every decision is still scored and recorded (shadow).
#[tokio::test]
async fn a_label_under_the_declared_holdout_minimum_is_not_written() {
    use mail_intel::tier1::{score_queue_mode, Mode};
    let w: Shared = Arc::new(Mutex::new(World { next_precision: 0.99, holdout_n: Some(19), ..Default::default() }));
    let (ju, gu) = start(w.clone()).await;
    let jm = Jmap::new(&ju, "me", "pw").unwrap();
    let gw = Gateway::new(&gu).unwrap();
    let dir = tempfile::tempdir().unwrap();
    let store = ModuleStore::open(dir.path(), "folders_tier1").unwrap();
    store.set("apply_min_holdout", "20").unwrap();
    earlier_gates_only(&store);
    assert_eq!(train_cycle(&jm, &gw, &store, &groups(), 10).await.unwrap(), "promoted");
    store.enqueue(&["n3".to_string(), "n5".to_string()], 11).unwrap();
    let sets = w.lock().unwrap().jmap_calls.iter().filter(|c| *c == "Email/set").count();
    let r = score_queue_mode(&jm, &gw, &store, &groups(), 200, 12, &Mode::Apply { target: "0.95".into() }).await.unwrap();
    assert_eq!((r.scored, r.written), (2, 0), "{r:?}");
    assert_eq!(r.skipped.get("label_holdout_too_small"), Some(&2));
    assert_eq!(w.lock().unwrap().jmap_calls.iter().filter(|c| *c == "Email/set").count(), sets, "no Email/set at all");
    assert!(store.writes(0, 10).unwrap().is_empty());
}

/// #2214 the declared daily write cap: at the cap apply pauses itself for the UTC day and the rest is scored in shadow.
#[tokio::test]
async fn the_daily_write_cap_pauses_apply_and_keeps_scoring() {
    use mail_intel::tier1::{paused_by_cap, score_queue_mode, Mode};
    let w: Shared = Arc::new(Mutex::new(World { next_precision: 0.99, ..Default::default() }));
    let (ju, gu) = start(w.clone()).await;
    let jm = Jmap::new(&ju, "me", "pw").unwrap();
    let gw = Gateway::new(&gu).unwrap();
    let dir = tempfile::tempdir().unwrap();
    let store = ModuleStore::open(dir.path(), "folders_tier1").unwrap();
    store.set("apply_daily_cap", "1").unwrap();
    earlier_gates_only(&store);
    assert_eq!(train_cycle(&jm, &gw, &store, &groups(), 10).await.unwrap(), "promoted");
    let now = 86_400 * 3 + 100;
    assert!(!paused_by_cap(&store, now));
    store.enqueue(&["n3".to_string(), "n5".to_string()], 11).unwrap();
    let r = score_queue_mode(&jm, &gw, &store, &groups(), 200, now, &Mode::Apply { target: "0.95".into() }).await.unwrap();
    assert_eq!((r.scored, r.written), (2, 1), "{r:?}");
    assert_eq!(r.skipped.get("daily_cap"), Some(&1));
    assert!(paused_by_cap(&store, now), "paused for the rest of the day");
    assert_eq!(store.backlog().unwrap(), 0, "the capped mail is scored and recorded, not left queued");
    // the same day: nothing more is written
    // the same day: n6 and n7 (github.com, no rule, confident) would pass the gate, and both are held by the cap
    store.enqueue(&["n6".to_string(), "n7".to_string()], now + 1).unwrap();
    let r = score_queue_mode(&jm, &gw, &store, &groups(), 200, now + 2, &Mode::Apply { target: "0.95".into() }).await.unwrap();
    assert_eq!((r.scored, r.written, r.skipped.get("daily_cap").copied()), (2, 0, Some(2)), "{r:?}");
    // the next UTC day the pause has lifted
    assert!(!paused_by_cap(&store, now + 86_400));
}

/// The checks of the earlier gate tests only (hold-out, threshold, rule, manual/tier 2, the daily cap): the out-of-distribution
/// abstention and the unfiled-spread gate are declared on by default and have their own tests below.
fn earlier_gates_only(store: &ModuleStore) {
    store.set("apply_ood", "off").unwrap();
    store.set("apply_min_unfiled_n", "0").unwrap();
    store.set("apply_min_unfiled_spread", "0").unwrap();
}

/// #2214 out-of-distribution abstention: a sender domain the label never trained on is not written; a seen one is.
#[tokio::test]
async fn an_unseen_sender_domain_abstains_and_a_seen_one_is_written() {
    use mail_intel::tier1::{score_queue_mode, Mode};
    let w: Shared = Arc::new(Mutex::new(World { next_precision: 0.99, ..Default::default() }));
    let (ju, gu) = start(w.clone()).await;
    let jm = Jmap::new(&ju, "me", "pw").unwrap();
    let gw = Gateway::new(&gu).unwrap();
    let dir = tempfile::tempdir().unwrap();
    let store = ModuleStore::open(dir.path(), "folders_tier1").unwrap();
    store.set("apply_min_unfiled_n", "0").unwrap();
    store.set("apply_min_unfiled_spread", "0").unwrap();
    assert_eq!(train_cycle(&jm, &gw, &store, &groups(), 10).await.unwrap(), "promoted");
    assert!(store.get("model_label_domains").unwrap().unwrap().contains("wise.com"), "recorded with the promoted model");
    // n5: wise.com -> 1a1, a domain 1a1 trained on. n3: x.example -> 1c1, never seen by 1c1.
    store.enqueue(&["n3".to_string(), "n5".to_string()], 11).unwrap();
    let r = score_queue_mode(&jm, &gw, &store, &groups(), 200, 12, &Mode::Apply { target: "0.95".into() }).await.unwrap();
    assert_eq!((r.scored, r.written), (2, 1), "{r:?}");
    assert_eq!(r.skipped.get("ood_sender_unseen"), Some(&1));
    assert_eq!(store.writes(0, 10).unwrap().iter().map(|(id, kw, _)| (id.as_str(), kw.as_str())).collect::<Vec<_>>(), vec![("n5", "$c3s_1a1")]);
}

/// #2214 the unfiled-spread gate on the live pattern: unfiled mail all scored the same is refused, nothing is sent.
#[tokio::test]
async fn a_label_with_no_spread_on_unfiled_mail_is_not_written() {
    use mail_intel::tier1::{score_queue_mode, Mode};
    let w: Shared = Arc::new(Mutex::new(World { next_precision: 0.99, ..Default::default() }));
    let (ju, gu) = start(w.clone()).await;
    let jm = Jmap::new(&ju, "me", "pw").unwrap();
    let gw = Gateway::new(&gu).unwrap();
    let dir = tempfile::tempdir().unwrap();
    let store = ModuleStore::open(dir.path(), "folders_tier1").unwrap();
    store.set("apply_ood", "off").unwrap();
    store.set("apply_min_unfiled_n", "2").unwrap();
    assert_eq!(train_cycle(&jm, &gw, &store, &groups(), 10).await.unwrap(), "promoted");
    // shadow first: n6 and n7 (github.com, no rule) are both scored 1c1 at 0.9, so 1c1 has two unfiled mails and no spread
    store.enqueue(&["n6".to_string(), "n7".to_string()], 11).unwrap();
    score_queue_mode(&jm, &gw, &store, &groups(), 200, 12, &Mode::Shadow).await.unwrap();
    store.enqueue(&["n6".to_string(), "n7".to_string()], 13).unwrap();
    let sets = w.lock().unwrap().jmap_calls.iter().filter(|c| *c == "Email/set").count();
    let r = score_queue_mode(&jm, &gw, &store, &groups(), 200, 14, &Mode::Apply { target: "0.95".into() }).await.unwrap();
    assert_eq!((r.scored, r.written), (2, 0), "{r:?}");
    assert_eq!(r.skipped.get("label_no_spread"), Some(&2));
    assert_eq!(w.lock().unwrap().jmap_calls.iter().filter(|c| *c == "Email/set").count(), sets, "no Email/set at all");
}

/// #2214 the per-label daily cap: two writes of one label against a cap of 1 write one, the other stays a suggestion.
#[tokio::test]
async fn the_per_label_daily_cap_holds_a_label() {
    use mail_intel::tier1::{score_queue_mode, Mode};
    let w: Shared = Arc::new(Mutex::new(World { next_precision: 0.99, ..Default::default() }));
    let (ju, gu) = start(w.clone()).await;
    let jm = Jmap::new(&ju, "me", "pw").unwrap();
    let gw = Gateway::new(&gu).unwrap();
    let dir = tempfile::tempdir().unwrap();
    let store = ModuleStore::open(dir.path(), "folders_tier1").unwrap();
    earlier_gates_only(&store);
    store.set("apply_label_cap", "1").unwrap();
    assert_eq!(train_cycle(&jm, &gw, &store, &groups(), 10).await.unwrap(), "promoted");
    store.enqueue(&["n6".to_string(), "n7".to_string()], 11).unwrap();
    let r = score_queue_mode(&jm, &gw, &store, &groups(), 200, 12, &Mode::Apply { target: "0.95".into() }).await.unwrap();
    assert_eq!((r.scored, r.written), (2, 1), "{r:?}");
    assert_eq!(r.skipped.get("label_daily_cap"), Some(&1));
}

