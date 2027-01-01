//! Data plane outside the OpenRouter front door: health, readiness, experts, usage, the typed /v1/route, /v1/train
//! and the classifier artifacts (#2217 slices G1 and G3).

use crate::chat::{purpose_of, service_of};
use crate::errors::ApiError;
use crate::ledger::Row;
use crate::state::{AppState, Lane};
use crate::util::{date_of, day_start, month_start, now_unix, parse_date, request_id};
use axum::body::{Body, Bytes};
use axum::extract::{Path, Query, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use c3_ml_core::classifier::{train, TrainOptions, TrainRow};
use c3_ml_core::registry::Expert;
use c3_ml_core::route::{RouteError, RouteRequest};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::Arc;
use std::time::Instant;

pub const OPENAPI_JSON: &str = include_str!("../../data/openapi.json");

pub async fn health(State(st): State<Arc<AppState>>) -> Json<Value> {
    Json(json!({
        "status": "ok",
        "service": "c3-ml-routing-api",
        "version": env!("CARGO_PKG_VERSION"),
        "uptime_s": st.started.elapsed().as_secs(),
    }))
}

pub fn expert_state(st: &AppState, e: &Expert) -> &'static str {
    if !st.switches.expert(&e.id) {
        return "disabled";
    }
    match e.runtime.as_str() {
        "builtin" => "ready",
        "trained" => {
            if st.classifiers.names().iter().any(|n| st.classifiers.current(n).is_some()) {
                "ready"
            } else {
                "not_installed"
            }
        }
        "onnx" => {
            if st.models.is_pulling(&e.id) {
                "installing"
            } else if matches!(st.models.self_check(&e.id), Some(Err(_))) {
                // #2217 G4 risk 11: the tokenizer failed its canaries; refused, never served.
                "tokenizer_self_check_failed"
            } else if st.models.installed(e) {
                "ready"
            } else {
                "not_installed"
            }
        }
        // Served by the fleet embeddings service (woken on demand); its health is that service's.
        "proxy" => "ready",
        _ => "not_installed",
    }
}

pub async fn ready(State(st): State<Arc<AppState>>) -> Response {
    let ledger = st.ledger.ok();
    let experts: Vec<&str> = st.registry.models.iter().filter(|e| expert_state(&st, e) == "ready").map(|e| e.id.as_str()).collect();
    let body = json!({
        "ready": ledger,
        "ledger": ledger,
        "sealing_key": st.keys.has_kek(),
        "keys": { "openrouter": st.keys.get("openrouter").is_some() },
        "key_store_error": st.keys.load_error,
        "external_calls": st.switches.external(),
        "experts_ready": experts,
        "classifiers": st.classifiers.names(),
        "lanes": {
            "interactive": { "size": st.lanes.interactive_size, "free": st.lanes.interactive.available_permits() },
            "bulk": { "size": st.lanes.bulk_size, "free": st.lanes.bulk.available_permits() },
        },
        "services_declared": st.cfg.services.len(),
    });
    let code = if ledger { StatusCode::OK } else { StatusCode::SERVICE_UNAVAILABLE };
    (code, Json(body)).into_response()
}

/// #2217 A3 Cloud SI's tiny specialists' inputs (see lib.rs device_bundle).
pub async fn device_bundle(State(st): State<Arc<AppState>>) -> Json<Value> {
    Json(st.device_bundle.clone())
}

pub async fn experts(State(st): State<Arc<AppState>>) -> Json<Value> {
    let rows: Vec<Value> = st
        .registry
        .models
        .iter()
        .map(|e| {
            let mut v = json!({
                "id": e.id, "label": e.label, "tier": e.tier, "task": e.task, "runtime": e.runtime,
                "state": expert_state(&st, e), "bytes_on_disk": if e.runtime == "onnx" { st.models.bytes_on_disk(e) } else { e.bytes },
                "declared_bytes": e.bytes, "licence": e.licence, "device": e.device,
            });
            if e.runtime == "onnx" {
                v["loaded"] = json!(st.models.is_loaded(&e.id));
                v["model_id"] = json!(e.model_id);
                v["dimensions"] = json!(e.dimensions);
                v["files"] = json!(e.files.iter().map(|f| json!({ "name": f.name, "sha256": f.sha256, "bytes": f.bytes })).collect::<Vec<_>>());
            }
            if e.runtime == "proxy" {
                v["model_id"] = json!(e.model_id);
                v["upstream_model"] = json!(e.upstream_model);
            }
            if e.runtime == "trained" {
                v["artifacts"] = json!(st
                    .classifiers
                    .names()
                    .iter()
                    .map(|n| json!({ "name": n, "current": st.classifiers.current(n), "versions": st.classifiers.versions(n) }))
                    .collect::<Vec<_>>());
            }
            v
        })
        .collect();
    Json(json!({ "experts": rows, "registry_version": st.registry.version }))
}

#[derive(Deserialize)]
pub struct UsageQ {
    group: Option<String>,
    from: Option<String>,
    to: Option<String>,
}

#[derive(Deserialize)]
pub struct ActivityQ {
    limit: Option<usize>,
}

/// GET /v1/activity?limit=N (#2524): the latest ledger rows (never a prompt or a key) and the global caps.
pub async fn activity(State(st): State<Arc<AppState>>, headers: HeaderMap, Query(q): Query<ActivityQ>) -> Response {
    if let Err(e) = service_of(&st, &headers, false) {
        return e.into_response();
    }
    let cap = st.budgets.global();
    Json(json!({ "data": st.ledger.recent(q.limit.unwrap_or(100).min(1000)),
                 "budget": { "daily_usd": cap.daily_usd, "monthly_usd": cap.monthly_usd },
                 "alert": crate::alert::report(&st) }))
    .into_response()
}

/// GET /v1/usage?group=service|model|day|service_model|route|rule&from=YYYY-MM-DD&to=YYYY-MM-DD (to inclusive; default: this month).
pub async fn usage(State(st): State<Arc<AppState>>, headers: HeaderMap, Query(q): Query<UsageQ>) -> Response {
    if let Err(e) = service_of(&st, &headers, false) {
        return e.into_response();
    }
    let now = now_unix();
    let from = match q.from.as_deref() {
        None => month_start(now),
        Some(s) => match parse_date(s) {
            Some(t) => t,
            None => return ApiError::BadRequest("from is YYYY-MM-DD".into()).into_response(),
        },
    };
    let to = match q.to.as_deref() {
        None => day_start(now) + 86_400,
        Some(s) => match parse_date(s) {
            Some(t) => t + 86_400,
            None => return ApiError::BadRequest("to is YYYY-MM-DD".into()).into_response(),
        },
    };
    let group = q.group.unwrap_or_else(|| "service".into());
    match st.ledger.usage(&group, from, to) {
        Ok(rows) => {
            let total: f64 = rows.iter().map(|r| r["cost_usd"].as_f64().unwrap_or(0.0)).sum();
            let calls: i64 = rows.iter().map(|r| r["calls"].as_i64().unwrap_or(0)).sum();
            let local: i64 = rows.iter().map(|r| r["local_calls"].as_i64().unwrap_or(0)).sum();
            Json(json!({ "group": group, "from": date_of(from), "to": date_of(to - 86_400), "rows": rows,
                         "total": { "cost_usd": total, "calls": calls, "local_calls": local } }))
            .into_response()
        }
        Err(e) => ApiError::BadRequest(e).into_response(),
    }
}

fn route_error(e: RouteError) -> ApiError {
    match e {
        RouteError::BadRequest(m) => ApiError::BadRequest(m),
        RouteError::NotInstalled(id) => ApiError::ExpertNotInstalled(id),
        RouteError::UnknownTask(t) => ApiError::UnknownTask(t),
        RouteError::BlockedPii(n) => ApiError::BlockedPii(n),
    }
}

fn local_row(rid: &str, service: &str, purpose: &str, model: &str, t0: Instant, status: &str) -> Row {
    Row {
        ts: now_unix(),
        request_id: rid.into(),
        service: service.into(),
        purpose: purpose.into(),
        route: "gateway:local".into(),
        provider: "local".into(),
        rule: "private".into(),
        model: model.into(),
        cost_usd: 0.0,
        cost_source: "local".into(),
        latency_ms: t0.elapsed().as_millis() as u64,
        status: status.into(),
        ..Default::default()
    }
}

/// POST /v1/route: {task, payload, options} -> {task, result, route_taken, latency_ms, cost_usd, request_id}.
pub async fn route(State(st): State<Arc<AppState>>, headers: HeaderMap, body: Bytes) -> Response {
    let t0 = Instant::now();
    let rid = request_id();
    let service = match service_of(&st, &headers, true) {
        Ok(s) => s.unwrap(),
        Err(e) => return e.into_response(),
    };
    let purpose = purpose_of(&headers, "route");
    let req: RouteRequest = match serde_json::from_slice(&body) {
        Ok(r) => r,
        Err(_) => return ApiError::BadRequest("body is {task, payload, options}".into()).into_response(),
    };
    // nlp/embed names its model (default local/e5-small); every other task has one expert.
    let expert_id = if req.task == "nlp/embed" {
        let m = req.payload.get("model").and_then(|m| m.as_str()).unwrap_or("local/e5-small");
        st.registry.by_model(&st.cfg.alias(m)).filter(|e| e.task == "nlp/embed").map(|e| e.id.clone())
    } else {
        st.registry.by_task(&req.task).map(|e| e.id.clone())
    };
    let res: Result<Value, ApiError> = async {
        let expert = expert_id.clone().ok_or_else(|| ApiError::UnknownTask(req.task.clone()))?;
        st.switches.check_local(&service, &expert)?;
        let _permit = st.lanes.acquire(Lane::Bulk).await?;
        // #2217 G4: the model tasks (async, model files and the fleet embeddings service) before the code experts.
        if req.task == "nlp/embed" || req.task == "nlp/rerank" {
            return model_task(&st, &req.task, &req.payload).await;
        }
        let st2 = st.clone();
        let task = req.task.clone();
        let payload = req.payload.clone();
        let out = tokio::task::spawn_blocking(move || {
            st2.experts.run(&task, &payload, &|n, v| st2.classifiers.load(n, v)).map(|(v, _)| v)
        })
        .await
        .map_err(|_| ApiError::Internal("expert task failed".into()))?;
        out.map_err(route_error)
    }
    .await;
    let model = expert_id.unwrap_or_else(|| "-".into());
    match res {
        Ok(result) => {
            let row = local_row(&rid, &service, &purpose, &model, t0, "ok");
            let latency = row.latency_ms;
            st.record(&row);
            let mut r = Json(json!({ "task": req.task, "result": result, "route_taken": "gateway:local", "latency_ms": latency, "cost_usd": 0.0, "request_id": rid })).into_response();
            r.headers_mut().insert("x-c3-request-id", rid.parse().unwrap());
            r.headers_mut().insert("x-c3-route", "gateway:local".parse().unwrap());
            r
        }
        Err(e) => {
            st.record(&local_row(&rid, &service, &purpose, &model, t0, e.kind()));
            let mut r = e.into_response();
            r.headers_mut().insert("x-c3-request-id", rid.parse().unwrap());
            r
        }
    }
}

#[derive(Deserialize)]
struct TrainBody {
    name: String,
    labels: Vec<String>,
    rows: Vec<TrainRow>,
    #[serde(default)]
    options: Option<TrainOptions>,
}

/// POST /v1/train: train a named linear classifier; answer {name, version, metrics, threshold_for_precision, promoted}.
pub async fn train_handler(State(st): State<Arc<AppState>>, headers: HeaderMap, body: Bytes) -> Response {
    let t0 = Instant::now();
    let rid = request_id();
    let service = match service_of(&st, &headers, true) {
        Ok(s) => s.unwrap(),
        Err(e) => return e.into_response(),
    };
    let res: Result<Value, ApiError> = async {
        st.switches.check_local(&service, "linear-classify")?;
        let b: TrainBody = serde_json::from_slice(&body).map_err(|e| ApiError::BadRequest(format!("body: {e}")))?;
        if b.rows.len() > 200_000 {
            return Err(ApiError::BadRequest("at most 200000 rows per training call".into()));
        }
        let _permit = st.lanes.acquire(Lane::Bulk).await?;
        let version = st.classifiers.next_version(&b.name)?;
        let opts = b.options.unwrap_or_default();
        let promote = opts.promote;
        let max = st.classifiers.max_bytes();
        let now = now_unix();
        let name = b.name.clone();
        let model = tokio::task::spawn_blocking(move || train(&name, version, &b.labels, &b.rows, &opts, now, max))
            .await
            .map_err(|_| ApiError::Internal("training task failed".into()))?
            .map_err(|e| ApiError::BadRequest(e.0))?;
        let bytes = st.classifiers.save(&model, promote)?;
        Ok(json!({
            "name": model.header.name, "version": model.header.version, "metrics": model.header.metrics,
            "threshold_for_precision": model.header.threshold_for_precision, "promoted": promote,
            "current": st.classifiers.current(&model.header.name), "bytes": bytes, "trained_by": service,
        }))
    }
    .await;
    match res {
        Ok(v) => {
            st.record(&local_row(&rid, &service, "train", "linear-classify", t0, "ok"));
            Json(v).into_response()
        }
        Err(e) => {
            st.record(&local_row(&rid, &service, "train", "linear-classify", t0, e.kind()));
            e.into_response()
        }
    }
}

/// GET /v1/classifiers/{name}/artifact?format=full|device&version=N
pub async fn artifact(State(st): State<Arc<AppState>>, Path(name): Path<String>, Query(q): Query<HashMap<String, String>>) -> Response {
    let version = q.get("version").and_then(|v| v.parse::<u64>().ok());
    let Some(m) = st.classifiers.load(&name, version) else {
        return ApiError::ExpertNotInstalled(format!("linear-classify:{name}")).into_response();
    };
    let (bytes, fmt) = match q.get("format").map(|s| s.as_str()).unwrap_or("full") {
        "full" => (m.to_bytes(), "full"),
        "device" => (m.to_device_bytes(st.classifiers.device_max_bytes()), "device"),
        _ => return ApiError::BadRequest("format is full or device".into()).into_response(),
    };
    let digest = sha2::Sha256::digest(&bytes);
    let hex: String = digest.iter().map(|b| format!("{b:02x}")).collect();
    let mut r = Response::new(Body::from(bytes));
    let h = r.headers_mut();
    h.insert(header::CONTENT_TYPE, "application/octet-stream".parse().unwrap());
    h.insert("x-c3-artifact-sha256", hex.parse().unwrap());
    h.insert("x-c3-artifact-format", fmt.parse().unwrap());
    h.insert("x-c3-artifact-version", m.header.version.to_string().parse().unwrap());
    r
}

use sha2::Digest;

/// nlp/embed {texts[], model?} -> {model, dimensions, vectors}; nlp/rerank {query, documents[], top_n?} -> results.
async fn model_task(st: &Arc<AppState>, task: &str, payload: &Value) -> Result<Value, ApiError> {
    let strings = |k: &str| -> Result<Vec<String>, ApiError> {
        payload.get(k).and_then(|v| v.as_array()).filter(|a| !a.is_empty())
            .and_then(|a| a.iter().map(|x| x.as_str().map(String::from)).collect::<Option<Vec<_>>>())
            .ok_or_else(|| ApiError::BadRequest(format!("payload.{k} is a non-empty array of strings")))
    };
    if task == "nlp/embed" {
        let m = payload.get("model").and_then(|m| m.as_str()).unwrap_or("local/e5-small");
        let e = st.registry.by_model(&st.cfg.alias(m)).filter(|e| e.task == "nlp/embed").cloned().ok_or_else(|| ApiError::ExpertNotInstalled(m.to_string()))?;
        let texts = strings("texts")?;
        if texts.len() > st.cfg.models.max_inputs {
            return Err(ApiError::BadRequest(format!("at most {} texts per call", st.cfg.models.max_inputs)));
        }
        let (vecs, tokens) = if e.runtime == "onnx" { crate::embed::local_embed(st, &e, texts).await? } else { crate::embed::proxy_embed(st, &e, &texts).await? };
        return Ok(json!({ "model": m, "dimensions": vecs.first().map(|v| v.len()).unwrap_or(0), "tokens": tokens, "vectors": vecs }));
    }
    let e = st.registry.by_task("nlp/rerank").cloned().ok_or_else(|| ApiError::UnknownTask(task.into()))?;
    let q = payload.get("query").and_then(|q| q.as_str()).ok_or_else(|| ApiError::BadRequest("payload.query (string) is required".into()))?;
    let docs = strings("documents")?;
    let top = payload.get("top_n").and_then(|n| n.as_u64()).map(|n| n as usize);
    crate::embed::proxy_rerank(st, &e, q, &docs, top).await
}

pub async fn openapi() -> Response {
    ([(header::CONTENT_TYPE, "application/json")], OPENAPI_JSON).into_response()
}
