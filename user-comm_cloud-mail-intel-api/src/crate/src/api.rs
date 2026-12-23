//! HTTP API (mesh: `http://cloud-mail-intel-api.mesh.diegonmarcos.com:4193`).
//!
//! M3 serves `/health`, `GET /v1/status`, `GET|PUT /v1/switches` and
//! `GET /v1/taxonomy`. The routes of the later slices are declared now and
//! answer a typed `not_implemented` naming their slice, so a caller can tell
//! "not built yet" from "broken".

use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::sync::Arc;
use tokio::sync::RwLock;

use crate::config::Config;
use crate::feed::ModuleReport;
use crate::store::Stores;
use crate::switches::Switches;

pub struct AppState {
    pub cfg: Config,
    pub stores: Stores,
    pub switches: RwLock<Switches>,
    pub last_pass: RwLock<Option<(i64, BTreeMap<String, ModuleReport>)>>,
    pub jmap_error: RwLock<Option<String>>,
    pub taxonomy: Value,
    pub http: reqwest::Client,
    /// #2214 the latest published status block per module: all `GET /v1/status` reads.
    pub status: crate::status::StatusSnapshots,
}

pub fn router(state: Arc<AppState>) -> Router {
    Router::new()
        .route("/health", get(|| async { "ok" }))
        .route("/v1/status", get(status))
        .route("/v1/switches", get(get_switches).put(put_switches))
        .route("/v1/taxonomy", get(taxonomy))
        .route("/v1/messages/:id/classification", get(classification))
        .route("/v1/feedback", post(feedback))
        .route("/v1/tier1/rollback", post(tier1_rollback))
        .route("/v1/tier1/resume", post(tier1_resume))
        .route("/v1/search", get(search))
        .route("/v1/graph/stats", get(graph_stats))
        .route("/v1/graph/neighbors", get(graph_neighbors))
        .route("/v1/graph/path", get(graph_path))
        .route("/v1/graph/threads", get(graph_threads))
        .route("/v1/graph/thread/:id", get(graph_thread))
        .route("/v1/reindex", post(reindex))
        .route("/v1/costs", get(|| later("M11")))
        .with_state(state)
}

fn err(code: StatusCode, kind: &str, message: &str) -> Response {
    (code, Json(json!({ "error": { "type": kind, "message": message } }))).into_response()
}

async fn later(slice: &'static str) -> Response {
    err(StatusCode::NOT_IMPLEMENTED, "not_implemented", &format!("this endpoint ships with #2214 slice {slice}"))
}

/// #2214 one module's status block read from its store: backlog, state token, last run and outcome,
/// last error, counters and its slice's block. Every field but `switch` and `health`. Takes the
/// module store's lock (each read on its own): only a publisher or [`status_json`] calls it, never the
/// `GET /v1/status` handler.
pub fn module_block(st: &AppState, m: &str) -> Option<Value> {
    let store = st.stores.get(m)?;
    let mut o = serde_json::Map::new();
    o.insert("backlog".into(), json!(store.backlog().ok()));
    o.insert("has_state_token".into(), json!(store.email_state().ok().flatten().is_some()));
    o.insert("last_run".into(), json!(store.get("last_run").ok().flatten().and_then(|v| v.parse::<i64>().ok())));
    o.insert("last_outcome".into(), json!(store.get("last_outcome").ok().flatten()));
    o.insert("last_error".into(), json!(store.get("last_error").ok().flatten()));
    o.insert("counters".into(), json!(store.counters().unwrap_or_default()));
    if m == "search_semantic" {
        o.insert("index".into(), crate::search::index_json(store, &st.cfg.data_dir, crate::search::query_p95()));
    }
    if m == "search_graph" {
        let stats = crate::graph::stats(&store.sql()).unwrap_or_else(|e| json!({ "error": format!("{e:#}") }));
        o.insert("graph".into(), json!({ "stats": stats, "backfill": store.get("graph_backfill").ok().flatten() }));
    }
    if m == "folders_tier1" {
        o.insert("tier1".into(), tier1_json(store));
    }
    Some(Value::Object(o))
}

/// `switch` and `health` of a module block, from the live switch and the block's own outcome and token.
fn with_switch_and_health(mut block: Value, on: bool, credential: bool, jmap_error: bool) -> Value {
    let outcome = block.get("last_outcome").and_then(Value::as_str).map(str::to_string);
    let token = block.get("has_state_token").and_then(Value::as_bool).unwrap_or(false);
    let health = crate::status::health(on, credential, jmap_error, outcome.as_deref(), token);
    if let Value::Object(o) = &mut block {
        o.insert("switch".into(), json!(on));
        o.insert("health".into(), json!(health));
    }
    block
}

/// Per module: switch, health, backlog, last run and outcome, counters, read from the stores now (it
/// waits on a store a build holds). For in-process callers; `GET /v1/status` serves [`snapshot_status_json`].
pub async fn status_json(st: &AppState) -> Value {
    let switches = st.switches.read().await.clone();
    let jmap_error = st.jmap_error.read().await.clone();
    let mut modules = serde_json::Map::new();
    for m in crate::MODULES {
        let Some(block) = module_block(st, m) else { continue };
        modules.insert(m.to_string(), with_switch_and_health(block, switches.is_on(m), st.cfg.has_credential(), jmap_error.is_some()));
    }
    json!({
        "service": "cloud-mail-intel-api",
        "version": env!("CARGO_PKG_VERSION"),
        "jmap": { "credential": st.cfg.has_credential(), "url": st.cfg.jmap_url, "last_error": jmap_error },
        "spend_usd": 0,
        "modules": modules,
    })
}

/// #2214 read `module`'s block from its store and publish it as the module's latest status snapshot.
/// The order ticket is taken before the read, so a slower earlier read never replaces a later one.
pub fn publish_module(st: &AppState, m: &str) -> bool {
    let seq = st.status.next_seq();
    let as_of = crate::now_epoch();
    match module_block(st, m) {
        Some(block) => st.status.publish(m, crate::status::ModuleSnapshot { as_of, seq, block }),
        None => false,
    }
}

/// #2214 publish every module's status snapshot (at start, and after the change feed of each pass).
pub fn publish_all(st: &AppState) {
    for m in crate::MODULES {
        publish_module(st, m);
    }
}

/// #2214 republish `m` off the request path, after a handler changed its store: the handler answers
/// at once and the status follows as soon as the store is free.
fn republish(st: &Arc<AppState>, m: &'static str) {
    let st = st.clone();
    tokio::task::spawn_blocking(move || {
        publish_module(&st, m);
    });
}

/// #2214 seconds after which a snapshot is stale: [`crate::status::STALE_AFTER_PASSES`] poll intervals.
pub fn stale_after_s(cfg: &Config) -> i64 {
    (crate::status::STALE_AFTER_PASSES * cfg.poll_s.max(10)) as i64
}

/// #2214 the `GET /v1/status` body, from the latest snapshots only (no store lock): every field of
/// [`status_json`], plus per module the `as_of` and `age_s` of its snapshot, and at the top the
/// oldest snapshot's `as_of`, `stale` (some snapshot is older than `stale_after_s`, or missing) and,
/// when stale, `stale_reason`.
pub async fn snapshot_status_json(st: &AppState) -> Value {
    let switches = st.switches.read().await.clone();
    let jmap_error = st.jmap_error.read().await.clone();
    let now = crate::now_epoch();
    let limit = stale_after_s(&st.cfg);
    let mut modules = serde_json::Map::new();
    let mut oldest: Option<i64> = None;
    let mut late: Vec<String> = Vec::new();
    for m in crate::MODULES {
        if st.stores.get(m).is_none() {
            continue;
        }
        let snap = st.status.latest(m);
        let (block, as_of) = match &snap {
            Some(s) => (s.block.clone(), Some(s.as_of)),
            None => (json!({}), None),
        };
        let mut block = with_switch_and_health(block, switches.is_on(m), st.cfg.has_credential(), jmap_error.is_some());
        let age = as_of.map(|a| (now - a).max(0));
        if let Value::Object(o) = &mut block {
            o.insert("as_of".into(), json!(as_of));
            o.insert("age_s".into(), json!(age));
        }
        match (as_of, age) {
            (Some(a), Some(g)) => {
                oldest = Some(oldest.map_or(a, |o| o.min(a)));
                if g > limit {
                    late.push(format!("{m} snapshot is {g} s old"));
                }
            }
            _ => late.push(format!("{m} has no snapshot yet")),
        }
        modules.insert(m.to_string(), block);
    }
    let mut out = json!({
        "service": "cloud-mail-intel-api",
        "version": env!("CARGO_PKG_VERSION"),
        "jmap": { "credential": st.cfg.has_credential(), "url": st.cfg.jmap_url, "last_error": jmap_error },
        "spend_usd": 0,
        "modules": modules,
        "as_of": oldest,
        "stale": !late.is_empty(),
        "stale_after_s": limit,
    });
    if !late.is_empty() {
        out["stale_reason"] = json!(format!("{} (stale after {limit} s)", late.join("; ")));
    }
    out
}

async fn status(State(st): State<Arc<AppState>>) -> Json<Value> {
    // #2214 the mutant the status lock test must catch: status reading a module store (built only
    // with this feature, by the guard's mutant run; never in a release build).
    #[cfg(feature = "mutant-status-store-lock")]
    {
        let _ = st.stores.get("search_graph").map(|s| s.backlog());
    }
    Json(snapshot_status_json(&st).await)
}

async fn get_switches(State(st): State<Arc<AppState>>) -> Json<Value> {
    Json(json!(st.switches.read().await.on))
}

async fn put_switches(State(st): State<Arc<AppState>>, headers: HeaderMap, body: Json<Value>) -> Response {
    let auth = headers.get("authorization").and_then(|v| v.to_str().ok());
    if !crate::auth::verify(&st.http, &st.cfg.verify_url, auth).await {
        return err(StatusCode::UNAUTHORIZED, "unauthorized", "a fleet bearer is required to change a switch");
    }
    let patch: BTreeMap<String, bool> = match serde_json::from_value(body.0) {
        Ok(p) => p,
        Err(_) => return err(StatusCode::BAD_REQUEST, "bad_request", "body must be {module: bool}"),
    };
    let mut sw = st.switches.write().await;
    match sw.update(&patch) {
        Ok(()) => Json(json!(sw.on)).into_response(),
        Err(e) => err(StatusCode::BAD_REQUEST, "bad_request", &format!("{e:#}")),
    }
}

/// #2214 M4 "why this folder": the tier 1 decision recorded for one mail, and (M4b) whether its
/// keyword was written (`applied`: `written`, `skip:<reason>`, `rolled_back`, `shadow`).
async fn classification(State(st): State<Arc<AppState>>, Path(id): Path<String>) -> Response {
    let Some(store) = st.stores.get("folders_tier1") else {
        return err(StatusCode::NOT_FOUND, "not_found", "no tier 1 store");
    };
    match store.decision(&id) {
        Ok(Some(d)) => Json(json!({
            "email_id": d.email_id,
            "tier": 1,
            "mode": crate::tier1::mode_word(st.cfg.tier1_applies(), store),
            "applied": store.applied(&d.email_id).ok().flatten().unwrap_or_else(|| "shadow".into()),
            "axis": "sender",
            "label": d.label,
            "keyword": format!("$c3s_{}", d.label),
            "confidence": d.confidence,
            "margin": d.margin,
            "model": crate::tier1::MODEL,
            "version": d.version,
            "tier0": d.tier0,
            "agrees_with_tier0": d.tier0.as_deref().map(|t| t == d.label),
            "decided_at": d.decided_at,
        }))
        .into_response(),
        Ok(None) => err(StatusCode::NOT_FOUND, "not_found", "no tier 1 decision for this mail"),
        Err(e) => err(StatusCode::INTERNAL_SERVER_ERROR, "internal", &format!("{e:#}")),
    }
}

/// #2214 tier 1's confidence per label on mail no tier 0 rule files (`unfiled`, where apply acts without ground
/// truth) beside the same on rule-filed mail (`filed`), so the shift between the two is reported, not assumed away.
fn score_distribution(store: &crate::store::ModuleStore) -> Value {
    let mut out = json!({ "unfiled": {}, "filed": {}, "buckets": ["<0.5", "0.5-0.8", "0.8-0.95", ">=0.95"] });
    for ((unfiled, label), (n, mean, b)) in store.score_distribution().unwrap_or_default() {
        out[if unfiled { "unfiled" } else { "filed" }][label] = json!({ "n": n, "mean_confidence": mean, "buckets": b });
    }
    out
}

/// #2214 M4 the tier 1 model block of /v1/status: served version and its held-out metrics, the last
/// training cycle, and the shadow agreement with tier 0 per folder.
pub fn tier1_json(store: &crate::store::ModuleStore) -> Value {
    let g = |k: &str| store.get(k).ok().flatten();
    let j = |k: &str| g(k).and_then(|v| serde_json::from_str::<Value>(&v).ok());
    let agreement: serde_json::Map<String, Value> = store
        .agreement()
        .unwrap_or_default()
        .into_iter()
        .map(|(l, (n, ok))| (l, json!({ "decided": n, "agree": ok, "rate": if n > 0 { ok as f64 / n as f64 } else { 0.0 } })))
        .collect();
    let ood_json = { let gt = crate::tier1::ApplyGate::from_store(store, "0.95"); let abstain = if gt.ood { "sender_domain_seen" } else { "off" }; json!({
                "abstain": abstain,
                "label_domains_recorded": gt.label_domains.as_ref().map(|m| m.iter().map(|(l, d)| (l.clone(), d.len())).collect::<BTreeMap<_, _>>()),
                "min_unfiled_n": gt.min_unfiled_n, "collapse_min_domains": gt.collapse_min_domains, "collapse_max_sd": gt.collapse_max_sd,
                "unfiled_by_domain": gt.unfiled.iter().map(|(l, (n, doms))| (l.clone(), json!({
                    "n": n, "domains": doms.len(),
                    "collapsed": crate::tier1::collapsed(doms, gt.collapse_min_domains, gt.collapse_max_sd),
                    "per_domain": doms.iter().map(|(d, k, m)| (d.clone(), json!({ "n": k, "mean_confidence": m }))).collect::<BTreeMap<_, _>>(),
                }))).collect::<BTreeMap<_, _>>(),
            }) };
    let week_ago = crate::now_epoch() - 7 * 86_400;
    let writes: serde_json::Map<String, Value> = store
        .write_counts(week_ago)
        .unwrap_or_default()
        .into_iter()
        .map(|(k, (all, week))| (k, json!({ "total": all, "last_7_days": week })))
        .collect();
    json!({
        "mode": g("mode").unwrap_or_else(|| "shadow".into()),
        "apply": {
            "target_precision": g("apply_target"),
            "halted": g("apply_halted").filter(|v| !v.is_empty()),
            "outcomes": store.applied_counts().unwrap_or_default(),
            "keywords_written": writes,
            "manual_labels": store.manual_counts().unwrap_or_default(),
            "export_manual_rows": g("export_manual").and_then(|v| v.parse::<i64>().ok()),
            "min_holdout": crate::tier1::ApplyGate::from_store(store, "0.95").min_holdout,
            "daily_cap": crate::tier1::daily_cap(store),
            "written_today": store.write_counts(crate::now_epoch() - crate::now_epoch().rem_euclid(86_400)).unwrap_or_default().values().map(|(_, d)| *d).sum::<i64>(),
            "paused_by_daily_cap": crate::tier1::paused_by_cap(store, crate::now_epoch()),
            "label_daily_cap": crate::tier1::label_daily_cap(store),
            "ood": ood_json,
            "skipped": store.applied_counts().unwrap_or_default().into_iter().filter(|(k, _)| k.starts_with("skip:")).collect::<BTreeMap<_, _>>(),
        },
        "model": crate::tier1::MODEL,
        "gateway_service": crate::tier1::SERVICE,
        "served_version": g("model_version").and_then(|v| v.parse::<u64>().ok()),
        "held_out": j("model_metrics"),
        "held_out_precision": g("model_precision").and_then(|v| v.parse::<f64>().ok()),
        "thresholds": j("model_thresholds"),
        "candidate_version": g("candidate_version").and_then(|v| v.parse::<u64>().ok()),
        "last_train": g("last_train").and_then(|v| v.parse::<i64>().ok()),
        "last_train_outcome": g("last_train_outcome"),
        "last_train_reason": g("last_train_reason"),
        "export_per_class": j("export_per_class"),
        "export_too_small": j("export_too_small"),
        "agreement_with_tier0": agreement,
        "score_distribution": score_distribution(store),
    })
}

/// #2214 M6 GET /v1/search?q=&mode=keyword|semantic|hybrid&folder=&from=&after=&limit=
async fn search(State(st): State<Arc<AppState>>, Query(p): Query<BTreeMap<String, String>>) -> Response {
    if !st.switches.read().await.is_on("search_semantic") {
        return err(StatusCode::SERVICE_UNAVAILABLE, "switched_off", "search_semantic is off: use keyword search");
    }
    let Some(store) = st.stores.get("search_semantic") else {
        return err(StatusCode::NOT_FOUND, "not_found", "no search store");
    };
    let q = crate::search::Query {
        q: p.get("q").cloned().unwrap_or_default(),
        mode: p.get("mode").cloned().unwrap_or_default(),
        folder: p.get("folder").cloned().filter(|s| !s.is_empty()),
        from: p.get("from").cloned().filter(|s| !s.is_empty()),
        after: p.get("after").cloned().filter(|s| !s.is_empty()),
        limit: p.get("limit").and_then(|v| v.parse().ok()).unwrap_or(20),
    };
    if q.q.trim().is_empty() {
        return err(StatusCode::BAD_REQUEST, "bad_request", "q is required");
    }
    let emb = match crate::search::Embedder::new(&st.cfg.gateway_url) {
        Ok(e) => e,
        Err(e) => return err(StatusCode::INTERNAL_SERVER_ERROR, "internal", &format!("{e:#}")),
    };
    let t0 = std::time::Instant::now();
    match crate::search::search(&emb, store, &q).await {
        Ok(v) => {
            crate::search::record_query_ms(t0.elapsed().as_millis() as u64);
            Json(v).into_response()
        }
        Err(e) => err(StatusCode::BAD_GATEWAY, "search_failed", &format!("{e:#}")),
    }
}

/// #2214 M6 POST /v1/reindex {model?, dry_run?}: the estimate first (dry_run, the default); a start
/// re-queues the account's history into a namespace of `model` built beside the active one. Paid
/// embedding models are refused while the spend is 0 USD. A fleet bearer is required.
async fn reindex(State(st): State<Arc<AppState>>, headers: HeaderMap, body: Json<Value>) -> Response {
    let auth = headers.get("authorization").and_then(|v| v.to_str().ok());
    if !crate::auth::verify(&st.http, &st.cfg.verify_url, auth).await {
        return err(StatusCode::UNAUTHORIZED, "unauthorized", "a fleet bearer is required to reindex");
    }
    let Some(store) = st.stores.get("search_semantic") else {
        return err(StatusCode::NOT_FOUND, "not_found", "no search store");
    };
    let (active, building) = crate::search::namespaces(store);
    let model = body.get("model").and_then(Value::as_str).unwrap_or(active.as_str()).to_string();
    let dry_run = body.get("dry_run").and_then(Value::as_bool).unwrap_or(true);
    let (Some(user), Some(pw)) = (st.cfg.jmap_user.clone(), st.cfg.jmap_password.clone()) else {
        return err(StatusCode::SERVICE_UNAVAILABLE, "no_credential", "no JMAP credential");
    };
    let jmap = match crate::jmap::Jmap::new(&st.cfg.jmap_url, &user, &pw) {
        Ok(j) => j,
        Err(e) => return err(StatusCode::INTERNAL_SERVER_ERROR, "internal", &format!("{e:#}")),
    };
    let ids = match jmap.email_query(json!({}), 500_000).await {
        Ok(i) => i,
        Err(e) => return err(StatusCode::BAD_GATEWAY, "jmap_failed", &format!("{e:#}")),
    };
    let c = store.counters().unwrap_or_default();
    let (indexed, chunks, ms) = (*c.get("indexed").unwrap_or(&0), *c.get("chunks").unwrap_or(&0), *c.get("index_ms").unwrap_or(&0));
    let per_mail = if indexed > 0 { chunks as f64 / indexed as f64 } else { 1.5 };
    let per_chunk = if chunks > 0 { ms as f64 / chunks as f64 } else { 15.0 };
    let mut est = crate::search::reindex_estimate(ids.len(), per_mail, per_chunk, &model);
    est["active_model"] = json!(active);
    est["building_model"] = json!(building);
    if est["paid"] == json!(true) {
        est["refused"] = json!("paid embedding models are off: the spend is 0 USD");
        return (StatusCode::BAD_REQUEST, Json(est)).into_response();
    }
    if dry_run {
        est["started"] = json!(false);
        return Json(est).into_response();
    }
    if model != active {
        if let Err(e) = store.set("building_ns", &model) {
            return err(StatusCode::INTERNAL_SERVER_ERROR, "internal", &format!("{e:#}"));
        }
    }
    let now = crate::now_epoch();
    let queued = store.enqueue(&ids, now).unwrap_or(0);
    est["started"] = json!(true);
    est["queued"] = json!(queued);
    republish(&st, "search_semantic");
    Json(est).into_response()
}

/// #2214 M7 the graph store, or the typed reason it cannot answer (`switched_off` when the module is
/// off: the MCP tools say so instead of answering from a stale graph).
async fn graph_store(st: &AppState) -> Result<&crate::store::ModuleStore, Response> {
    if !st.switches.read().await.is_on("search_graph") {
        return Err(err(StatusCode::SERVICE_UNAVAILABLE, "switched_off", "search_graph is off"));
    }
    st.stores.get("search_graph").ok_or_else(|| err(StatusCode::NOT_FOUND, "not_found", "no graph store"))
}

fn graph_node(conn: &rusqlite::Connection, raw: Option<&String>, name: &str) -> Result<crate::graph::Node, Response> {
    let Some(raw) = raw.filter(|s| !s.trim().is_empty()) else {
        return Err(err(StatusCode::BAD_REQUEST, "bad_request", &format!("{name} is required (kind:key, an address, a domain, a person, a thread id)")));
    };
    match crate::graph::resolve(conn, raw) {
        Ok(Some(n)) => Ok(n),
        Ok(None) => Err(err(StatusCode::NOT_FOUND, "not_found", &format!("no graph node for {raw}"))),
        Err(e) => Err(err(StatusCode::INTERNAL_SERVER_ERROR, "internal", &format!("{e:#}"))),
    }
}

fn internal(e: anyhow::Error) -> Response {
    err(StatusCode::INTERNAL_SERVER_ERROR, "internal", &format!("{e:#}"))
}

/// GET /v1/graph/stats
async fn graph_stats(State(st): State<Arc<AppState>>) -> Response {
    let store = match graph_store(&st).await {
        Ok(s) => s,
        Err(r) => return r,
    };
    let stats = crate::graph::stats(&store.sql());
    match stats {
        Ok(mut v) => {
            v["backfill"] = json!(store.get("graph_backfill").ok().flatten());
            Json(v).into_response()
        }
        Err(e) => internal(e),
    }
}

/// GET /v1/graph/neighbors?node=&edge=&depth=(1..3)&limit=
async fn graph_neighbors(State(st): State<Arc<AppState>>, Query(p): Query<BTreeMap<String, String>>) -> Response {
    let store = match graph_store(&st).await {
        Ok(s) => s,
        Err(r) => return r,
    };
    let edge = p.get("edge").map(String::as_str).filter(|e| !e.is_empty());
    if let Some(e) = edge {
        if !crate::graph::EDGE_KINDS.contains(&e) {
            return err(StatusCode::BAD_REQUEST, "bad_request", &format!("edge must be one of {}", crate::graph::EDGE_KINDS.join(", ")));
        }
    }
    let depth = p.get("depth").and_then(|v| v.parse().ok()).unwrap_or(1usize);
    if depth > crate::graph::MAX_DEPTH {
        return err(StatusCode::BAD_REQUEST, "bad_request", &format!("depth is at most {}", crate::graph::MAX_DEPTH));
    }
    let limit = p.get("limit").and_then(|v| v.parse().ok()).unwrap_or(50usize).min(500);
    let conn = store.sql();
    let n = match graph_node(&conn, p.get("node"), "node") {
        Ok(n) => n,
        Err(r) => return r,
    };
    match crate::graph::neighbors(&conn, n.id, edge, depth, limit) {
        Ok(v) => Json(v).into_response(),
        Err(e) => internal(e),
    }
}

/// GET /v1/graph/path?a=&b=&max_depth=(1..6)
async fn graph_path(State(st): State<Arc<AppState>>, Query(p): Query<BTreeMap<String, String>>) -> Response {
    let store = match graph_store(&st).await {
        Ok(s) => s,
        Err(r) => return r,
    };
    let max_depth = p.get("max_depth").and_then(|v| v.parse().ok()).unwrap_or(crate::graph::MAX_PATH_DEPTH);
    let conn = store.sql();
    let a = match graph_node(&conn, p.get("a"), "a") {
        Ok(n) => n,
        Err(r) => return r,
    };
    let b = match graph_node(&conn, p.get("b"), "b") {
        Ok(n) => n,
        Err(r) => return r,
    };
    match crate::graph::path(&conn, a.id, b.id, max_depth) {
        Ok(Some(v)) => Json(v).into_response(),
        Ok(None) => err(StatusCode::NOT_FOUND, "no_path", &format!("no path within {} hops", max_depth.min(crate::graph::MAX_PATH_DEPTH))),
        Err(e) => internal(e),
    }
}

/// GET /v1/graph/threads?node=(person|address|domain)&state=(awaiting_me|awaiting_them)&limit=
async fn graph_threads(State(st): State<Arc<AppState>>, Query(p): Query<BTreeMap<String, String>>) -> Response {
    let store = match graph_store(&st).await {
        Ok(s) => s,
        Err(r) => return r,
    };
    let state = p.get("state").map(String::as_str).filter(|s| !s.is_empty());
    if state.is_some_and(|s| s != "awaiting_me" && s != "awaiting_them") {
        return err(StatusCode::BAD_REQUEST, "bad_request", "state must be awaiting_me or awaiting_them");
    }
    let limit = p.get("limit").and_then(|v| v.parse().ok()).unwrap_or(20usize).min(200);
    let conn = store.sql();
    let n = match graph_node(&conn, p.get("node"), "node") {
        Ok(n) => n,
        Err(r) => return r,
    };
    if !matches!(n.kind.as_str(), "person" | "address" | "domain") {
        return err(StatusCode::BAD_REQUEST, "bad_request", "node must be a person, an address or a domain");
    }
    match crate::graph::threads(&conn, &n, state, limit) {
        Ok(v) => Json(v).into_response(),
        Err(e) => internal(e),
    }
}

/// GET /v1/graph/thread/{id}
async fn graph_thread(State(st): State<Arc<AppState>>, Path(id): Path<String>) -> Response {
    let store = match graph_store(&st).await {
        Ok(s) => s,
        Err(r) => return r,
    };
    let conn = store.sql();
    match crate::graph::thread(&conn, &id) {
        Ok(Some(v)) => Json(v).into_response(),
        Ok(None) => err(StatusCode::NOT_FOUND, "not_found", "no such thread in the graph"),
        Err(e) => internal(e),
    }
}

fn jmap_of(cfg: &Config) -> Result<crate::jmap::Jmap, Response> {
    let (Some(user), Some(pw)) = (cfg.jmap_user.clone(), cfg.jmap_password.clone()) else {
        return Err(err(StatusCode::SERVICE_UNAVAILABLE, "no_credential", "no JMAP credential"));
    };
    crate::jmap::Jmap::new(&cfg.jmap_url, &user, &pw).map_err(|e| err(StatusCode::INTERNAL_SERVER_ERROR, "internal", &format!("{e:#}")))
}

/// #2214 M4b POST /v1/feedback {email_id, keyword}: Cloud Mail's Refile, a human decision on the
/// keyword's axis (`$c3<axis>_<code>` + `$c3<axis>_m`). Fleet bearer required; only a keyword the
/// taxonomy declares is accepted.
async fn feedback(State(st): State<Arc<AppState>>, headers: HeaderMap, body: Json<Value>) -> Response {
    let auth = headers.get("authorization").and_then(|v| v.to_str().ok());
    if !crate::auth::verify(&st.http, &st.cfg.verify_url, auth).await {
        return err(StatusCode::UNAUTHORIZED, "unauthorized", "a fleet bearer is required to refile");
    }
    let (Some(id), Some(kw)) = (body.get("email_id").and_then(Value::as_str), body.get("keyword").and_then(Value::as_str)) else {
        return err(StatusCode::BAD_REQUEST, "bad_request", "body must be {email_id, keyword}");
    };
    let Some(store) = st.stores.get("folders_tier1") else {
        return err(StatusCode::NOT_FOUND, "not_found", "no tier 1 store");
    };
    let declared = crate::keywords::declared(&st.taxonomy);
    let jmap = match jmap_of(&st.cfg) {
        Ok(j) => j,
        Err(r) => return r,
    };
    use crate::feedback::RefileError as E;
    match crate::feedback::refile(&jmap, store, &declared, id, kw, crate::now_epoch()).await {
        Ok(o) => {
            republish(&st, "folders_tier1");
            Json(json!(o)).into_response()
        }
        Err(E::Undeclared(k)) => err(StatusCode::BAD_REQUEST, "undeclared_keyword", &format!("{k} is not a keyword of the taxonomy")),
        Err(E::NotFound) => err(StatusCode::NOT_FOUND, "not_found", "no such mail"),
        Err(E::Refused(k)) => err(StatusCode::BAD_GATEWAY, "jmap_refused", &k),
        Err(E::Other(e)) => err(StatusCode::BAD_GATEWAY, "jmap_failed", &format!("{e:#}")),
    }
}

/// #2214 M4b POST /v1/tier1/rollback {dry_run?}: remove every keyword tier 1 wrote (manual and
/// tier 2 axes are left alone) and halt applying. The default is a dry run. Fleet bearer required.
async fn tier1_rollback(State(st): State<Arc<AppState>>, headers: HeaderMap, body: Option<Json<Value>>) -> Response {
    let auth = headers.get("authorization").and_then(|v| v.to_str().ok());
    if !crate::auth::verify(&st.http, &st.cfg.verify_url, auth).await {
        return err(StatusCode::UNAUTHORIZED, "unauthorized", "a fleet bearer is required to roll back");
    }
    let dry_run = body.as_ref().and_then(|b| b.get("dry_run")).and_then(Value::as_bool).unwrap_or(true);
    let Some(store) = st.stores.get("folders_tier1") else {
        return err(StatusCode::NOT_FOUND, "not_found", "no tier 1 store");
    };
    let jmap = match jmap_of(&st.cfg) {
        Ok(j) => j,
        Err(r) => return r,
    };
    match crate::tier1::rollback(&jmap, store, dry_run, crate::now_epoch()).await {
        Ok(r) => {
            if !dry_run {
                republish(&st, "folders_tier1");
            }
            Json(json!(r)).into_response()
        }
        Err(e) => err(StatusCode::BAD_GATEWAY, "rollback_failed", &format!("{e:#}")),
    }
}

/// #2214 M4b POST /v1/tier1/resume: lift a rollback's halt. Fleet bearer required.
async fn tier1_resume(State(st): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    let auth = headers.get("authorization").and_then(|v| v.to_str().ok());
    if !crate::auth::verify(&st.http, &st.cfg.verify_url, auth).await {
        return err(StatusCode::UNAUTHORIZED, "unauthorized", "a fleet bearer is required to resume");
    }
    let Some(store) = st.stores.get("folders_tier1") else {
        return err(StatusCode::NOT_FOUND, "not_found", "no tier 1 store");
    };
    match crate::tier1::resume(store) {
        Ok(()) => {
            republish(&st, "folders_tier1");
            Json(json!({ "mode": crate::tier1::mode_word(st.cfg.tier1_applies(), store) })).into_response()
        }
        Err(e) => err(StatusCode::INTERNAL_SERVER_ERROR, "internal", &format!("{e:#}")),
    }
}

async fn taxonomy(State(st): State<Arc<AppState>>) -> Json<Value> {
    Json(st.taxonomy.clone())
}
