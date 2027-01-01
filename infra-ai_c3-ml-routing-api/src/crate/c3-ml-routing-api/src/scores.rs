//! GET /v1/scores (#2524): Artificial Analysis v2's indices per model, keyed by the model slug (lowercase, "." as "-").
//! No key held = "key needed"; no number is ever made up. LMArena has no wired export yet.

use crate::errors::ApiError;
use crate::chat::service_of;
use crate::state::AppState;
use axum::extract::State;
use axum::http::HeaderMap;
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::{json, Map, Value};
use std::sync::Arc;
use std::time::{Duration, Instant};

const TTL: Duration = Duration::from_secs(24 * 3600);

fn answer(aa: &str, models: Map<String, Value>) -> Value {
    json!({ "aa": { "status": aa }, "arena": { "status": "no export yet" }, "models": models })
}

fn models_of(v: &Value) -> Map<String, Value> {
    let mut out = Map::new();
    for m in v["data"].as_array().into_iter().flatten() {
        let Some(slug) = m["slug"].as_str() else { continue };
        let mut row = Map::new();
        for (ours, theirs) in [("intelligence", "intelligence"), ("coding", "coding"), ("math", "math")] {
            if let Some(n) = m["evaluations"][format!("artificial_analysis_{theirs}_index")].as_f64() {
                row.insert(ours.into(), json!(n));
            }
        }
        if !row.is_empty() {
            out.insert(slug.to_lowercase().replace('.', "-"), Value::Object(row));
        }
    }
    out
}

pub async fn scores(State(st): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    if let Err(e) = service_of(&st, &headers, false) {
        return <ApiError as IntoResponse>::into_response(e);
    }
    let Some(key) = st.keys.get("artificialanalysis") else {
        return Json(answer("key needed", Map::new())).into_response();
    };
    let mut held = st.scores.lock().await;
    if let Some((at, v)) = held.as_ref() {
        if at.elapsed() < TTL {
            return Json(v.clone()).into_response();
        }
    }
    let read = async {
        let r = st.upstream.http.get(&st.cfg.upstream.artificialanalysis_url).header("x-api-key", key.as_str()).send().await.ok()?;
        if !r.status().is_success() {
            return None;
        }
        r.json::<Value>().await.ok()
    }
    .await;
    match read.as_ref().map(models_of).filter(|m| !m.is_empty()) {
        Some(m) => {
            let v = answer("ok", m);
            *held = Some((Instant::now(), v.clone()));
            Json(v).into_response()
        }
        None => Json(held.as_ref().map(|(_, v)| v.clone()).unwrap_or_else(|| answer("unavailable", Map::new()))).into_response(),
    }
}
