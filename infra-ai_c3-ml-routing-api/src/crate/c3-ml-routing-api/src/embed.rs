//! #2217 slice G4: POST /v1/embeddings (OpenAI-compatible), the nlp/embed and nlp/rerank route tasks, the device file
//! endpoint for Cloud SI's runtime install, the admin pull / remove and the measured metrics.
//!
//! Models: `local/e5-small` (default; in-process INT8 ONNX, 384 dimensions), `local/bge-m3` and the reranker (proxied to
//! cloudy-ai-embeddings-api, whose front wakes the model container), or an OpenRouter embedding slug (paid: it passes
//! the same switches, budget, redaction and ledger as chat).

use crate::chat::{purpose_of, service_of};
use crate::errors::ApiError;
use crate::ledger::Row;
use crate::state::{AppState, Lane};
use crate::upstream::transport;
use crate::util::{now_unix, request_id};
use axum::body::{Body, Bytes};
use axum::extract::{Path, Query, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use c3_ml_core::pii::{Policy, Session};
use c3_ml_core::registry::Expert;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::Arc;
use std::time::Instant;

fn inputs_of(v: &Value) -> Result<Vec<String>, ApiError> {
    match v {
        Value::String(s) => Ok(vec![s.clone()]),
        Value::Array(a) if !a.is_empty() => a
            .iter()
            .map(|x| x.as_str().map(String::from).ok_or_else(|| ApiError::BadRequest("input is a string or an array of strings".into())))
            .collect(),
        _ => Err(ApiError::BadRequest("input is a string or a non-empty array of strings".into())),
    }
}

fn row(rid: &str, service: &str, purpose: &str, route: &str, provider: &str, model: &str, t0: Instant, status: &str) -> Row {
    Row {
        ts: now_unix(),
        request_id: rid.into(),
        service: service.into(),
        purpose: purpose.into(),
        route: route.into(),
        provider: provider.into(),
        model: model.into(),
        cost_source: if provider == "openrouter" { "none".into() } else { "local".into() },
        // #2524 a fleet embedding never leaves: that is the private rule.
        rule: if provider == "local" { "private".into() } else { String::new() },
        latency_ms: t0.elapsed().as_millis() as u64,
        status: status.into(),
        ..Default::default()
    }
}

/// Start a background pull of [e] when auto_pull is on and none is running (the first-use install).
pub fn ensure_pulling(st: &Arc<AppState>, e: &Expert) {
    if !st.cfg.models.auto_pull || st.models.is_pulling(&e.id) || st.models.installed(e) {
        return;
    }
    let st2 = st.clone();
    let e2 = e.clone();
    tokio::spawn(async move {
        let r = st2.models.pull(&e2).await;
        match r {
            Ok(v) => st2.log.event("model_installed", v),
            Err(err) => st2.log.event("model_pull_failed", json!({ "id": e2.id, "error": err.kind(), "message": err.message() })),
        }
    });
}

/// Local e5 embeddings (blocking work in spawn_blocking). Answers expert_not_installed (and starts the pull) when absent.
pub async fn local_embed(st: &Arc<AppState>, e: &Expert, inputs: Vec<String>) -> Result<(Vec<Vec<f32>>, usize), ApiError> {
    if !st.switches.expert(&e.id) {
        return Err(ApiError::SwitchedOff(format!("expert {}", e.id)));
    }
    if !st.models.installed(e) {
        ensure_pulling(st, e);
        return Err(ApiError::ExpertNotInstalled(e.id.clone()));
    }
    let st2 = st.clone();
    let e2 = e.clone();
    let n = inputs.len();
    let t0 = Instant::now();
    let out = tokio::task::spawn_blocking(move || {
        let m = st2.models.e5(&e2)?;
        m.embed(&inputs).map_err(ApiError::Internal)
    })
    .await
    .map_err(|_| ApiError::Internal("embedding task failed".into()))??;
    let bucket = if n == 1 { "e5:1" } else if n <= 8 { "e5:2-8" } else if n <= 32 { "e5:9-32" } else { "e5:33+" };
    st.models.latencies.lock().unwrap().add(bucket, t0.elapsed().as_millis() as u64);
    Ok(out)
}

/// bge-m3 at the fleet embeddings service (OpenAI-compatible /embeddings).
pub async fn proxy_embed(st: &AppState, e: &Expert, inputs: &[String]) -> Result<(Vec<Vec<f32>>, usize), ApiError> {
    if !st.switches.expert(&e.id) {
        return Err(ApiError::SwitchedOff(format!("expert {}", e.id)));
    }
    let api = &st.cfg.models.embeddings_api;
    let model = e.upstream_model.clone().unwrap_or_default();
    let r = st
        .upstream
        .http
        .post(format!("{}/embeddings", api.base.trim_end_matches('/')))
        .timeout(std::time::Duration::from_secs(api.timeout_s))
        .json(&json!({ "model": model, "input": inputs }))
        .send()
        .await
        .map_err(|x| ApiError::UpstreamError { status: 0, message: format!("embeddings service: {}", transport(&x)) })?;
    let status = r.status().as_u16();
    if !r.status().is_success() {
        return Err(ApiError::UpstreamError { status, message: "embeddings service".into() });
    }
    let v: Value = r.json().await.map_err(|_| ApiError::UpstreamError { status, message: "embeddings service answer is not JSON".into() })?;
    let mut data: Vec<(usize, Vec<f32>)> = v["data"]
        .as_array()
        .ok_or_else(|| ApiError::UpstreamError { status, message: "embeddings service answer has no data".into() })?
        .iter()
        .enumerate()
        .map(|(i, d)| {
            let idx = d["index"].as_u64().map(|x| x as usize).unwrap_or(i);
            (idx, d["embedding"].as_array().map(|a| a.iter().filter_map(|x| x.as_f64()).map(|x| x as f32).collect()).unwrap_or_default())
        })
        .collect();
    data.sort_by_key(|(i, _)| *i);
    if data.len() != inputs.len() {
        return Err(ApiError::UpstreamError { status, message: format!("embeddings service answered {} vectors for {} inputs", data.len(), inputs.len()) });
    }
    let tokens = v["usage"]["prompt_tokens"].as_u64().unwrap_or(0) as usize;
    Ok((data.into_iter().map(|(_, x)| x).collect(), tokens))
}

/// The reranker at the fleet embeddings service: {query, documents} -> scores per document index.
pub async fn proxy_rerank(st: &AppState, e: &Expert, query: &str, docs: &[String], top_n: Option<usize>) -> Result<Value, ApiError> {
    if !st.switches.expert(&e.id) {
        return Err(ApiError::SwitchedOff(format!("expert {}", e.id)));
    }
    let api = &st.cfg.models.embeddings_api;
    let mut body = json!({ "model": e.upstream_model, "query": query, "documents": docs, "return_documents": false });
    if let Some(n) = top_n {
        body["top_n"] = json!(n);
    }
    let r = st
        .upstream
        .http
        .post(format!("{}/rerank", api.base.trim_end_matches('/')))
        .timeout(std::time::Duration::from_secs(api.timeout_s))
        .json(&body)
        .send()
        .await
        .map_err(|x| ApiError::UpstreamError { status: 0, message: format!("embeddings service: {}", transport(&x)) })?;
    let status = r.status().as_u16();
    if !r.status().is_success() {
        return Err(ApiError::UpstreamError { status, message: "rerank".into() });
    }
    let v: Value = r.json().await.map_err(|_| ApiError::UpstreamError { status, message: "rerank answer is not JSON".into() })?;
    let mut results: Vec<Value> = v["results"]
        .as_array()
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .map(|x| json!({ "index": x["index"], "score": x["relevance_score"].as_f64().or_else(|| x["score"].as_f64()) }))
        .collect();
    results.sort_by(|a, b| b["score"].as_f64().partial_cmp(&a["score"].as_f64()).unwrap_or(std::cmp::Ordering::Equal));
    Ok(json!({ "results": results, "model": e.id }))
}

/// POST /v1/embeddings
pub async fn embeddings(State(st): State<Arc<AppState>>, headers: HeaderMap, body: Bytes) -> Response {
    let t0 = Instant::now();
    let rid = request_id();
    let service = match service_of(&st, &headers, true) {
        Ok(s) => s.unwrap(),
        Err(e) => return e.into_response(),
    };
    let purpose = purpose_of(&headers, "embeddings");
    let mut model_name = String::new();
    let res: Result<Response, ApiError> = async {
        let v: Value = serde_json::from_slice(&body).map_err(|_| ApiError::BadRequest("the body is not JSON".into()))?;
        model_name = v.get("model").and_then(|m| m.as_str()).unwrap_or("local/e5-small").to_string();
        model_name = st.cfg.alias(&model_name);
        let inputs = inputs_of(v.get("input").unwrap_or(&Value::Null))?;
        if inputs.len() > st.cfg.models.max_inputs {
            return Err(ApiError::BadRequest(format!("at most {} inputs per call", st.cfg.models.max_inputs)));
        }
        let _permit = st.lanes.acquire(Lane::Bulk).await?;
        if let Some(e) = st.registry.by_model(&model_name).cloned() {
            if !st.switches.service(&service) {
                return Err(ApiError::SwitchedOff(format!("service {service}")));
            }
            let (vecs, tokens) = match e.runtime.as_str() {
                "onnx" => local_embed(&st, &e, inputs).await?,
                "proxy" if e.task == "nlp/embed" => proxy_embed(&st, &e, &inputs).await?,
                _ => return Err(ApiError::BadRequest(format!("{model_name} is not an embedding model"))),
            };
            let mut r = row(&rid, &service, &purpose, "gateway:local", "local", &e.id, t0, "ok");
            r.prompt_tokens = tokens as u64;
            st.record(&r);
            let data: Vec<Value> = vecs.into_iter().enumerate().map(|(i, x)| json!({ "object": "embedding", "index": i, "embedding": x })).collect();
            return Ok(Json(json!({ "object": "list", "data": data, "model": model_name,
                "usage": { "prompt_tokens": tokens, "total_tokens": tokens },
                "c3": { "request_id": rid, "route_taken": "gateway:local", "cost_usd": 0.0 } })).into_response());
        }
        if model_name.starts_with("local/") {
            return Err(ApiError::ExpertNotInstalled(model_name.clone()));
        }
        // An OpenRouter embedding model: the same order as chat (switch, rules, redaction, budget, key, upstream, ledger).
        let (rule_name, rule) = st.cfg.rules.pick(&headers)?;
        if !rule.external {
            return Err(ApiError::ModelNotAllowed(format!("{model_name} (rule {rule_name}: fleet or on-device only)")));
        }
        st.switches.check_external(&service)?;
        crate::chat::check_model(&st, &service, &model_name)?;
        let policy = st.cfg.policy(&service);
        let mut sess = Session::new();
        let mut red: Vec<String> = Vec::with_capacity(inputs.len());
        let mut chars = 0usize;
        for i in &inputs {
            chars += i.chars().count();
            red.push(sess.redact(&st.redactor, i, &[]));
        }
        if policy == Policy::Block && sess.count > 0 {
            return Err(ApiError::BlockedPii(sess.count));
        }
        let dflt = st.cfg.upstream.default_price_per_mtok_usd / 1e6;
        let price = st.upstream.price(&model_name).await.unwrap_or((dflt, dflt));
        let estimate = (chars as f64 / 4.0 + 1.0) * price.0;
        let _reservation = st.budgets.reserve(&st.ledger, &service, &model_name, estimate)?;
        let key = st.keys.get("openrouter").ok_or_else(|| ApiError::NoKey("OpenRouter".into()))?;
        let resp = st
            .upstream
            .http
            .post(st.upstream.url("/v1/embeddings"))
            .bearer_auth(key.as_str())
            .json(&json!({ "model": model_name, "input": red, "provider": { "data_collection": "deny" }, "usage": { "include": true } }))
            .send()
            .await
            .map_err(|x| ApiError::UpstreamError { status: 0, message: transport(&x) })?;
        drop(key);
        let status = resp.status().as_u16();
        if !resp.status().is_success() {
            return Err(ApiError::UpstreamError { status, message: "embeddings".into() });
        }
        let mut out: Value = resp.json().await.map_err(|_| ApiError::UpstreamError { status, message: "answer is not JSON".into() })?;
        let pt = out["usage"]["prompt_tokens"].as_u64().unwrap_or(0);
        let (cost, src) = match out["usage"]["cost"].as_f64() {
            Some(c) => (c, "actual"),
            None => (pt as f64 * price.0, "estimate"),
        };
        let mut r = row(&rid, &service, &purpose, "gateway:openrouter", "openrouter", &model_name, t0, "ok");
        r.prompt_tokens = pt;
        r.cost_usd = cost;
        r.cost_source = src.into();
        r.redactions = sess.count as u64;
        r.rule = rule_name;
        st.record(&r);
        out["c3"] = json!({ "request_id": rid, "route_taken": "gateway:openrouter", "cost_usd": cost, "cost_source": src, "redactions": sess.count });
        Ok(Json(out).into_response())
    }
    .await;
    match res {
        Ok(r) => r,
        Err(e) => {
            let provider = if model_name.starts_with("local/") || model_name.is_empty() { "local" } else { "openrouter" };
            let mut r = row(&rid, &service, &purpose, if provider == "local" { "gateway:local" } else { "gateway:openrouter" }, provider, &model_name, t0, e.kind());
            if provider != "local" {
                r.rule = st.cfg.rules.pick(&headers).map(|x| x.0).unwrap_or_default();
            }
            st.record(&r);
            e.into_response()
        }
    }
}

/// GET /v1/experts/models/{id}/file?name=<file>: a device model's file for Cloud SI's runtime install (sha256 in
/// data/models.json, X-C3-File-Sha256 here too).
/// `Range: bytes=N-` (the only form Cloud SI's resumable install sends): the offset, when it is inside the file.
pub fn range_from(h: &HeaderMap, size: u64) -> Option<u64> {
    let v = h.get(header::RANGE)?.to_str().ok()?.trim();
    let n: u64 = v.strip_prefix("bytes=")?.strip_suffix('-')?.parse().ok()?;
    (n > 0 && n < size).then_some(n)
}

pub async fn model_file(State(st): State<Arc<AppState>>, h: HeaderMap, Path(id): Path<String>, Query(q): Query<HashMap<String, String>>) -> Response {
    let Some(e) = st.registry.by_id(&id).cloned() else {
        return ApiError::NotFound.into_response();
    };
    if !e.device || e.files.is_empty() {
        return ApiError::BadRequest(format!("{id} has no device file")).into_response();
    }
    let name = q.get("name").cloned().unwrap_or_else(|| e.files[0].name.clone());
    let Some(decl) = e.files.iter().find(|f| f.name == name).cloned() else {
        return ApiError::NotFound.into_response();
    };
    let Some(path) = st.models.file_path(&e, &name) else {
        ensure_pulling(&st, &e);
        return ApiError::ExpertNotInstalled(e.id.clone()).into_response();
    };
    // #2217 A3 a resumed install asks for the rest of the file (206 + Content-Range); any other Range is the whole file.
    let from = range_from(&h, decl.bytes);
    match tokio::fs::File::open(&path).await {
        Ok(mut f) => {
            if let Some(n) = from {
                use tokio::io::AsyncSeekExt;
                if f.seek(std::io::SeekFrom::Start(n)).await.is_err() {
                    return ApiError::Internal("model file unreadable".into()).into_response();
                }
            }
            let stream = tokio_util_stream(f);
            let mut r = Response::new(Body::from_stream(stream));
            let hs = r.headers_mut();
            hs.insert(header::CONTENT_TYPE, "application/octet-stream".parse().unwrap());
            hs.insert(header::ACCEPT_RANGES, "bytes".parse().unwrap());
            hs.insert(header::CONTENT_LENGTH, (decl.bytes - from.unwrap_or(0)).to_string().parse().unwrap());
            hs.insert("x-c3-file-sha256", decl.sha256.parse().unwrap());
            if let Some(n) = from {
                hs.insert(header::CONTENT_RANGE, format!("bytes {n}-{}/{}", decl.bytes - 1, decl.bytes).parse().unwrap());
                *r.status_mut() = StatusCode::PARTIAL_CONTENT;
            }
            r
        }
        Err(_) => ApiError::Internal("model file unreadable".into()).into_response(),
    }
}

/// A file as a stream of 256 KB chunks (no extra crate).
fn tokio_util_stream(f: tokio::fs::File) -> impl futures_util::Stream<Item = Result<Bytes, std::io::Error>> {
    futures_util::stream::unfold(f, |mut f| async move {
        use tokio::io::AsyncReadExt;
        let mut buf = vec![0u8; 256 * 1024];
        match f.read(&mut buf).await {
            Ok(0) => None,
            Ok(n) => {
                buf.truncate(n);
                Some((Ok(Bytes::from(buf)), f))
            }
            Err(e) => Some((Err(e), f)),
        }
    })
}

async fn admin_guard(st: &AppState, h: &HeaderMap) -> Result<(), ApiError> {
    st.admin.check(h.get("authorization").and_then(|v| v.to_str().ok())).await
}

/// POST /v1/admin/models/{id}/pull
pub async fn admin_pull(State(st): State<Arc<AppState>>, h: HeaderMap, Path(id): Path<String>) -> Response {
    if let Err(e) = admin_guard(&st, &h).await {
        return e.into_response();
    }
    let Some(e) = st.registry.by_id(&id).cloned() else {
        return ApiError::NotFound.into_response();
    };
    match st.models.pull(&e).await {
        Ok(v) => {
            st.log.event("model_installed", v.clone());
            Json(v).into_response()
        }
        Err(err) => {
            st.log.event("model_pull_failed", json!({ "id": id, "error": err.kind(), "message": err.message() }));
            err.into_response()
        }
    }
}

/// DELETE /v1/admin/models/{id}
pub async fn admin_remove(State(st): State<Arc<AppState>>, h: HeaderMap, Path(id): Path<String>) -> Response {
    if let Err(e) = admin_guard(&st, &h).await {
        return e.into_response();
    }
    let Some(e) = st.registry.by_id(&id).cloned() else {
        return ApiError::NotFound.into_response();
    };
    match st.models.remove(&e) {
        Ok(v) => {
            st.log.event("model_removed", v.clone());
            Json(v).into_response()
        }
        Err(err) => err.into_response(),
    }
}

/// GET /v1/admin/metrics: RSS, what is loaded, the free space, and the embedding latencies per batch bucket.
pub async fn admin_metrics(State(st): State<Arc<AppState>>, h: HeaderMap) -> Response {
    if let Err(e) = admin_guard(&st, &h).await {
        return e.into_response();
    }
    let models: Vec<Value> = st
        .registry
        .models
        .iter()
        .filter(|e| e.runtime == "onnx")
        .map(|e| {
            // #2217 G4 risk 11: the tokenizer's canary self-check (null before the first check).
            let check = match st.models.self_check(&e.id) {
                None => Value::Null,
                Some(Ok(n)) => json!({ "ok": true, "canaries": n }),
                Some(Err(why)) => json!({ "ok": false, "error": why }),
            };
            json!({ "id": e.id, "installed": st.models.installed(e), "loaded": st.models.is_loaded(&e.id),
                    "installing": st.models.is_pulling(&e.id), "bytes_on_disk": st.models.bytes_on_disk(e), "declared_bytes": e.bytes,
                    "tokenizer_self_check": check })
        })
        .collect();
    let body = json!({
        "rss_kb": crate::models::rss_kb(),
        "models": models,
        "models_volume_free_mb": crate::models::free_bytes(&st.models.root).map(|b| b / 1_048_576),
        "latencies": st.models.latencies.lock().unwrap().report(),
        "uptime_s": st.started.elapsed().as_secs(),
    });
    (StatusCode::OK, Json(body)).into_response()
}
