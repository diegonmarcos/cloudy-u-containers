//! Admin plane (#2217 plan 4): ALWAYS a fleet bearer, on the mesh too, checked against the fleet verifier.
//! Keys, budgets, switches, the recent ledger and classifier rollback.

use crate::errors::ApiError;
use crate::state::AppState;
use crate::util::now_unix;
use axum::body::Bytes;
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, Uri};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::Arc;
use zeroize::{Zeroize, Zeroizing};

async fn guard(st: &AppState, h: &HeaderMap) -> Result<(), ApiError> {
    st.admin.check(h.get("authorization").and_then(|v| v.to_str().ok())).await
}

fn json_body(b: &Bytes) -> Result<Value, ApiError> {
    serde_json::from_slice(b).map_err(|_| ApiError::BadRequest("the body is not JSON".into()))
}

pub async fn keys_get(State(st): State<Arc<AppState>>, h: HeaderMap) -> Response {
    match guard(&st, &h).await {
        Ok(()) => Json(st.keys.status()).into_response(),
        Err(e) => e.into_response(),
    }
}

#[derive(Deserialize)]
struct KeyBody {
    key: Zeroizing<String>,
}

pub async fn keys_put(State(st): State<Arc<AppState>>, h: HeaderMap, uri: Uri, Path(provider): Path<String>, body: Bytes) -> Response {
    if let Err(e) = guard(&st, &h).await {
        return e.into_response();
    }
    if uri.query().is_some() {
        return ApiError::BadRequest("the key goes in the JSON body, never in a query string".into()).into_response();
    }
    let mut raw = body.to_vec();
    let parsed: Result<KeyBody, _> = serde_json::from_slice(&raw);
    raw.zeroize();
    let Ok(kb) = parsed else {
        return ApiError::BadRequest("body is {\"key\": \"...\"}".into()).into_response();
    };
    match st.keys.put(&provider, kb.key, now_unix()) {
        Ok(v) => {
            st.log.event("key_set", json!({ "provider": provider, "last4": v["last4"] }));
            Json(v).into_response()
        }
        Err(e) => e.into_response(),
    }
}

pub async fn keys_delete(State(st): State<Arc<AppState>>, h: HeaderMap, Path(provider): Path<String>) -> Response {
    if let Err(e) = guard(&st, &h).await {
        return e.into_response();
    }
    match st.keys.delete(&provider) {
        Ok(v) => {
            st.log.event("key_removed", json!({ "provider": provider }));
            Json(v).into_response()
        }
        Err(e) => e.into_response(),
    }
}

pub async fn budgets_get(State(st): State<Arc<AppState>>, h: HeaderMap) -> Response {
    match guard(&st, &h).await {
        Ok(()) => Json(st.budgets.report(&st.ledger, &st.service_ids())).into_response(),
        Err(e) => e.into_response(),
    }
}

pub async fn budgets_put(State(st): State<Arc<AppState>>, h: HeaderMap, body: Bytes) -> Response {
    if let Err(e) = guard(&st, &h).await {
        return e.into_response();
    }
    let res = json_body(&body).and_then(|v| {
        if let Some(s) = v.get("services").and_then(|s| s.as_object()) {
            for k in s.keys() {
                if st.cfg.service(k).is_none() {
                    return Err(ApiError::BadRequest(format!("service {k} is not declared")));
                }
            }
        }
        st.budgets.apply(&v).map(|_| v)
    });
    match res {
        Ok(v) => {
            st.log.event("budgets_set", json!({ "update": v }));
            Json(st.budgets.report(&st.ledger, &st.service_ids())).into_response()
        }
        Err(e) => e.into_response(),
    }
}

pub async fn switches_get(State(st): State<Arc<AppState>>, h: HeaderMap) -> Response {
    match guard(&st, &h).await {
        Ok(()) => Json(st.switches.report(&st.service_ids(), &st.expert_ids())).into_response(),
        Err(e) => e.into_response(),
    }
}

pub async fn switches_put(State(st): State<Arc<AppState>>, h: HeaderMap, body: Bytes) -> Response {
    if let Err(e) = guard(&st, &h).await {
        return e.into_response();
    }
    match json_body(&body).and_then(|v| st.switches.apply(&v, &st.service_ids(), &st.expert_ids()).map(|_| v)) {
        Ok(v) => {
            st.log.event("switches_set", json!({ "update": v }));
            Json(st.switches.report(&st.service_ids(), &st.expert_ids())).into_response()
        }
        Err(e) => e.into_response(),
    }
}

pub async fn ledger_recent(State(st): State<Arc<AppState>>, h: HeaderMap, Query(q): Query<HashMap<String, String>>) -> Response {
    if let Err(e) = guard(&st, &h).await {
        return e.into_response();
    }
    let limit = q.get("limit").and_then(|l| l.parse::<usize>().ok()).unwrap_or(50).min(1000);
    Json(json!({ "rows": st.ledger.recent(limit) })).into_response()
}

pub async fn classifier_rollback(State(st): State<Arc<AppState>>, h: HeaderMap, Path(name): Path<String>) -> Response {
    if let Err(e) = guard(&st, &h).await {
        return e.into_response();
    }
    match st.classifiers.rollback(&name) {
        Ok((from, to)) => {
            st.log.event("classifier_rollback", json!({ "name": name, "from": from, "to": to }));
            Json(json!({ "name": name, "from": from, "current": to })).into_response()
        }
        Err(e) => e.into_response(),
    }
}
