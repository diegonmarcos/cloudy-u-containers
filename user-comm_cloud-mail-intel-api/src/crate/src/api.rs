//! HTTP API (mesh: `http://cloud-mail-intel-api.mesh.diegonmarcos.com:4193`).
//!
//! M3 serves `/health`, `GET /v1/status`, `GET|PUT /v1/switches` and
//! `GET /v1/taxonomy`. The routes of the later slices are declared now and
//! answer a typed `not_implemented` naming their slice, so a caller can tell
//! "not built yet" from "broken".

use axum::extract::State;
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
}

pub fn router(state: Arc<AppState>) -> Router {
    Router::new()
        .route("/health", get(|| async { "ok" }))
        .route("/v1/status", get(status))
        .route("/v1/switches", get(get_switches).put(put_switches))
        .route("/v1/taxonomy", get(taxonomy))
        .route("/v1/messages/:id/classification", get(|| later("M4")))
        .route("/v1/feedback", post(|| later("M4b")))
        .route("/v1/search", get(|| later("M6")))
        .route("/v1/graph/*rest", get(|| later("M7")))
        .route("/v1/reindex", post(|| later("M6")))
        .route("/v1/costs", get(|| later("M11")))
        .with_state(state)
}

fn err(code: StatusCode, kind: &str, message: &str) -> Response {
    (code, Json(json!({ "error": { "type": kind, "message": message } }))).into_response()
}

async fn later(slice: &'static str) -> Response {
    err(StatusCode::NOT_IMPLEMENTED, "not_implemented", &format!("this endpoint ships with #2214 slice {slice}"))
}

/// Per module: switch, health, backlog, last run and outcome, counters.
pub async fn status_json(st: &AppState) -> Value {
    let switches = st.switches.read().await.clone();
    let jmap_error = st.jmap_error.read().await.clone();
    let mut modules = serde_json::Map::new();
    for m in crate::MODULES {
        let Some(store) = st.stores.get(m) else { continue };
        let on = switches.is_on(m);
        let backlog = store.backlog().ok();
        let token = store.email_state().ok().flatten().is_some();
        let outcome = store.get("last_outcome").ok().flatten();
        let health = if !on {
            "off"
        } else if !st.cfg.has_credential() {
            "no_credential"
        } else if jmap_error.is_some() || outcome.as_deref() == Some("error") {
            "degraded"
        } else if outcome.as_deref() == Some("resynced") || outcome.as_deref() == Some("backpressure") {
            "degraded"
        } else if token {
            "ok"
        } else {
            "starting"
        };
        modules.insert(
            m.to_string(),
            json!({
                "switch": on,
                "health": health,
                "backlog": backlog,
                "has_state_token": token,
                "last_run": store.get("last_run").ok().flatten().and_then(|v| v.parse::<i64>().ok()),
                "last_outcome": outcome,
                "last_error": store.get("last_error").ok().flatten(),
                "counters": store.counters().unwrap_or_default(),
            }),
        );
    }
    json!({
        "service": "cloud-mail-intel-api",
        "version": env!("CARGO_PKG_VERSION"),
        "jmap": { "credential": st.cfg.has_credential(), "url": st.cfg.jmap_url, "last_error": jmap_error },
        "spend_usd": 0,
        "modules": modules,
    })
}

async fn status(State(st): State<Arc<AppState>>) -> Json<Value> {
    Json(status_json(&st).await)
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

async fn taxonomy(State(st): State<Arc<AppState>>) -> Json<Value> {
    Json(st.taxonomy.clone())
}
