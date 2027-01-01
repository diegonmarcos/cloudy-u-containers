//! The OpenRouter front door (#2217 slice G2): POST /v1/chat/completions (whole and SSE), POST /v1/decisions,
//! GET /v1/key, GET /v1/models.
//!
//! Order of an external call (plan 6.2): service attribution, lane, switches, model rules, redaction (which also
//! finds media and sizes the prompt), media and block policies, budget pre-check with a reservation, prompt guard
//! (advisory header), key, upstream, ledger. A refused call is ledgered with its error type and 0 USD.

use crate::errors::ApiError;
use crate::ledger::Row;
use crate::redact;
use crate::state::{AppState, Lane};
use crate::upstream::transport;
use crate::util::{now_unix, request_id};
use axum::body::{Body, Bytes};
use axum::extract::State;
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use c3_ml_core::pii::{Policy, Rehydrator, Session};
use futures_util::StreamExt;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::Instant;

pub const SERVICE_HEADER: &str = "x-c3-service";
pub const PURPOSE_HEADER: &str = "x-c3-purpose";

/// The declared service of a request. `required`: POSTs that can spend; optional on catalogue reads, but an
/// undeclared id is refused everywhere.
pub fn service_of(st: &AppState, h: &HeaderMap, required: bool) -> Result<Option<String>, ApiError> {
    match h.get(SERVICE_HEADER).and_then(|v| v.to_str().ok()).map(|s| s.trim().to_string()) {
        Some(s) if !s.is_empty() => {
            if st.cfg.service(&s).is_some() {
                Ok(Some(s))
            } else {
                Err(ApiError::UnknownService(s.chars().take(64).collect()))
            }
        }
        _ if required => Err(ApiError::MissingService),
        _ => Ok(None),
    }
}

pub fn purpose_of(h: &HeaderMap, default: &str) -> String {
    h.get(PURPOSE_HEADER)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.chars().filter(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | ':')).take(64).collect::<String>())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| default.to_string())
}

fn hv(s: &str) -> HeaderValue {
    HeaderValue::from_str(s).unwrap_or_else(|_| HeaderValue::from_static("-"))
}

struct Call {
    rid: String,
    service: String,
    purpose: String,
    model: String,
    t0: Instant,
    rule: String,
    fallback_from: String,
    fallback_code: String,
}

impl Call {
    fn row(&self, status: &str) -> Row {
        Row {
            ts: now_unix(),
            request_id: self.rid.clone(),
            service: self.service.clone(),
            purpose: self.purpose.clone(),
            route: "gateway:openrouter".into(),
            provider: "openrouter".into(),
            model: self.model.clone(),
            rule: self.rule.clone(),
            fallback_from: self.fallback_from.clone(),
            fallback_code: self.fallback_code.clone(),
            cost_source: "none".into(),
            latency_ms: self.t0.elapsed().as_millis() as u64,
            status: status.into(),
            ..Default::default()
        }
    }
}

fn known_entities(c3: Option<&Value>) -> Vec<String> {
    c3.and_then(|c| c.get("known_entities")).and_then(|k| k.as_array()).map(|a| a.iter().filter_map(|s| s.as_str().map(String::from)).collect()).unwrap_or_default()
}

/// An upstream error body, reduced to its message and redacted (never echoes a secret back).
async fn upstream_error(st: &AppState, resp: reqwest::Response) -> ApiError {
    let status = resp.status().as_u16();
    let text = resp.text().await.unwrap_or_default();
    let msg = serde_json::from_str::<Value>(&text)
        .ok()
        .and_then(|v| v["error"]["message"].as_str().map(String::from))
        .unwrap_or_else(|| text.chars().take(300).collect());
    let mut s = Session::new();
    ApiError::UpstreamError { status, message: s.redact(&st.redactor, &msg.chars().take(500).collect::<String>(), &[]) }
}

fn usage_of(v: &Value) -> (u64, u64, Option<f64>) {
    let u = &v["usage"];
    (u["prompt_tokens"].as_u64().unwrap_or(0), u["completion_tokens"].as_u64().unwrap_or(0), u["cost"].as_f64())
}

fn cost(actual: Option<f64>, pt: u64, ct: u64, price: (f64, f64)) -> (f64, &'static str) {
    match actual {
        Some(c) => (c, "actual"),
        None => (pt as f64 * price.0 + ct as f64 * price.1, "estimate"),
    }
}

pub async fn chat(State(st): State<Arc<AppState>>, headers: HeaderMap, body: Bytes) -> Response {
    let t0 = Instant::now();
    let rid = request_id();
    let service = match service_of(&st, &headers, true) {
        Ok(s) => s.unwrap(),
        Err(e) => {
            st.log.event("refused", json!({ "request_id": rid, "path": "/v1/chat/completions", "error": e.kind() }));
            return with_rid(e.into_response(), &rid);
        }
    };
    let mut call = Call { rid: rid.clone(), service, purpose: purpose_of(&headers, "chat"), model: String::new(), t0, rule: String::new(), fallback_from: String::new(), fallback_code: String::new() };
    match chat_inner(&st, &headers, &mut call, body).await {
        Ok(r) => with_rid(r, &rid),
        Err(e) => {
            st.record(&call.row(e.kind()));
            with_rid(e.into_response(), &rid)
        }
    }
}

fn with_rid(mut r: Response, rid: &str) -> Response {
    r.headers_mut().insert("x-c3-request-id", hv(rid));
    r
}

async fn chat_inner(st: &Arc<AppState>, headers: &HeaderMap, call: &mut Call, body: Bytes) -> Result<Response, ApiError> {
    let permit = st.lanes.acquire(Lane::Interactive).await?;
    let mut body: Value = serde_json::from_slice(&body).map_err(|_| ApiError::BadRequest("the body is not JSON".into()))?;
    if !body.is_object() {
        return Err(ApiError::BadRequest("the body is a JSON object".into()));
    }
    let model_in = body.get("model").and_then(|m| m.as_str()).ok_or_else(|| ApiError::BadRequest("model is required".into()))?.to_string();
    let model = st.cfg.alias(&model_in);
    call.model = model.clone();
    body["model"] = json!(model);
    // #2524 a self-hosted expert is not a chat model: never forwarded to OpenRouter.
    if model_in.starts_with("cloudy-xai/") {
        return Err(ApiError::ModelNotAllowed(format!("{model_in} (a self-hosted expert answers /v1/route or /v1/embeddings)")));
    }
    let (rule_name, rule) = st.cfg.rules.pick(headers)?;
    call.rule = rule_name;
    if !rule.external {
        return Err(ApiError::ModelNotAllowed(format!("{model} (rule {}: fleet or on-device only)", call.rule)));
    }
    st.switches.check_external(&call.service)?;
    check_model(st, &call.service, &model)?;
    let free_only = st.cfg.free_only(&call.service);
    if free_only {
        // #2390: request fields that can route to, or bill, something else than `model`.
        let o = body.as_object_mut().unwrap();
        for k in ["models", "route", "plugins", "web_search_options", "provider"] {
            o.remove(k);
        }
    }
    let c3 = body.as_object_mut().unwrap().remove("c3");
    let known = known_entities(c3.as_ref());
    let stream = body.get("stream").and_then(|s| s.as_bool()).unwrap_or(false);
    let policy = st.cfg.policy(&call.service);

    let mut sess = Session::new();
    let walk = redact::chat_request(&mut body, &st.redactor, &mut sess, &known);
    if walk.media && !st.cfg.media_allowed(&call.service) {
        return Err(ApiError::BlockedMedia);
    }
    if policy == Policy::Block && sess.count > 0 {
        return Err(ApiError::BlockedPii(sess.count));
    }

    let max_out = body.get("max_tokens").or_else(|| body.get("max_completion_tokens")).and_then(|m| m.as_u64()).unwrap_or(st.cfg.upstream.default_completion_tokens);
    let prompt_est = (walk.chars as u64) / 4 + 1 + walk.media_parts as u64 * 1000;
    let dflt = st.cfg.upstream.default_price_per_mtok_usd / 1e6;
    let verdict = st.guard.score(&walk.user_text);
    let estimate_of = |p: (f64, f64)| prompt_est as f64 * p.0 + max_out as f64 * p.1;

    // #2524 the rule's models in order. A picture or audio request keeps the caller's model: a fallback may not read it.
    let price = st.upstream.price(&model).await;
    let mut prices: BTreeMap<String, (f64, f64)> = BTreeMap::new();
    if !walk.media {
        for m in &rule.fallback {
            if let Some(p) = st.upstream.price(m).await {
                prices.insert(m.clone(), p);
            }
        }
    }
    if let Some(p) = price {
        prices.insert(model.clone(), p);
    }
    let plan = if walk.media {
        vec![model.clone()]
    } else {
        crate::rules::candidates(&rule, &model, estimate_of(price.unwrap_or((dflt, dflt))), &|m| prices.get(m).map(|p| estimate_of(*p)))
    };

    {
        let provider = body.as_object_mut().unwrap().entry("provider").or_insert_with(|| json!({}));
        if !provider.is_object() {
            *provider = json!({});
        }
        provider["data_collection"] = json!("deny");
        if free_only {
            provider["max_price"] = json!({ "prompt": 0, "completion": 0 });
        }
    }
    body["usage"] = json!({ "include": true });

    let mut failed: Vec<(String, String)> = Vec::new();
    let mut first_error: Option<ApiError> = None;
    let mut answered = None;
    for cand in plan {
        if check_model(st, &call.service, &cand).is_err() {
            continue;
        }
        let price = prices.get(&cand).copied().unwrap_or((dflt, dflt));
        let reservation = match st.budgets.reserve(&st.ledger, &call.service, &cand, estimate_of(price)) {
            Ok(r) => r,
            Err(e) => {
                failed.push((cand, e.kind().into()));
                first_error.get_or_insert(e);
                continue;
            }
        };
        let key = st.keys.get("openrouter").ok_or_else(|| ApiError::NoKey("OpenRouter".into()))?;
        call.fallback_from = failed.iter().map(|f| f.0.as_str()).collect::<Vec<_>>().join(",");
        call.fallback_code = failed.iter().map(|f| f.1.as_str()).collect::<Vec<_>>().join(",");
        body["model"] = json!(cand);
        let sent = st
            .upstream
            .http
            .post(st.upstream.url("/v1/chat/completions"))
            .bearer_auth(key.as_str())
            .header("X-Title", "C3 ML Routing")
            .json(&body)
            .send()
            .await;
        drop(key);
        let (code, error) = match sent {
            Ok(r) if r.status().is_success() => {
                call.model = cand;
                answered = Some((r, reservation, price));
                break;
            }
            Ok(r) => {
                let status = r.status().as_u16();
                let error = upstream_error(st, r).await;
                if !st.cfg.rules.fallback_on.contains(&status) {
                    return Err(error);
                }
                (status.to_string(), error)
            }
            Err(e) => (transport(&e).replace(' ', "_"), ApiError::UpstreamError { status: 0, message: transport(&e) }),
        };
        failed.push((cand, code));
        first_error.get_or_insert(error);
    }
    // Nothing answered: the caller gets the first failure (its own model's, under the default rule).
    let Some((resp, reservation, price)) = answered else {
        return Err(first_error.unwrap_or_else(|| ApiError::ModelNotAllowed(model.clone())));
    };
    let model = call.model.clone();
    let redactions = sess.count as u64;
    let guard_header = format!("{};{}", verdict.score, verdict.verdict);
    let media = walk.media;

    if !stream {
        let mut v: Value = resp.json().await.map_err(|_| ApiError::UpstreamError { status: 200, message: "answer is not JSON".into() })?;
        if policy == Policy::Reversible {
            redact::chat_answer(&mut v, &st.redactor, &sess);
        }
        let (pt, ct, actual) = usage_of(&v);
        let (c, src) = cost(actual, pt, ct, price);
        let mut row = call.row("ok");
        row.prompt_tokens = pt;
        row.completion_tokens = ct;
        row.cost_usd = c;
        row.cost_source = src.into();
        row.redactions = redactions;
        row.media = media;
        st.record(&row);
        drop(reservation);
        drop(permit);
        v["c3"] = json!({ "request_id": call.rid, "route_taken": "gateway:openrouter", "cost_usd": c, "cost_source": src, "redactions": redactions,
                          "rule": call.rule, "model": model, "fallback_from": call.fallback_from, "fallback_code": call.fallback_code });
        let mut r = (StatusCode::OK, Json(v)).into_response();
        r.headers_mut().insert("x-c3-route", hv("gateway:openrouter"));
        r.headers_mut().insert("x-c3-rule", hv(&call.rule));
        r.headers_mut().insert("x-c3-model", hv(&model));
        r.headers_mut().insert("x-c3-prompt-guard", hv(&guard_header));
        r.headers_mut().insert("x-c3-redactions", hv(&redactions.to_string()));
        return Ok(r);
    }

    // ── SSE passthrough with the placeholder rehydrator ──
    let (tx, rx) = tokio::sync::mpsc::channel::<Bytes>(64);
    let st2 = st.clone();
    let base_row = call.row("ok");
    let t0 = call.t0;
    let sess = Arc::new(sess);
    tokio::spawn(async move {
        let _permit = permit;
        let _reservation = reservation;
        let mut s = SseRewriter::new(policy == Policy::Reversible).with_session(sess);
        let mut up = resp.bytes_stream();
        let mut buf: Vec<u8> = Vec::new();
        let mut status = "ok".to_string();
        'outer: while let Some(chunk) = up.next().await {
            match chunk {
                Err(e) => {
                    status = "upstream_stream_error".into();
                    let ev = format!("data: {}\n\n", json!({ "error": { "type": "upstream_error", "message": transport(&e) }, "choices": [] }));
                    let _ = tx.send(Bytes::from(s.flush_all(&st2) + &ev)).await;
                    break;
                }
                Ok(b) => buf.extend_from_slice(&b),
            }
            let mut out = String::new();
            while let Some(pos) = buf.iter().position(|c| *c == b'\n') {
                let line: Vec<u8> = buf.drain(..=pos).collect();
                let l = String::from_utf8_lossy(&line[..line.len() - 1]).trim_end_matches('\r').to_string();
                out.push_str(&s.line(&st2, &l));
            }
            if !out.is_empty() && tx.send(Bytes::from(out)).await.is_err() {
                status = "client_closed".into();
                break 'outer;
            }
        }
        if status == "ok" {
            let mut tail = String::new();
            if !buf.is_empty() {
                let l = String::from_utf8_lossy(&buf).trim_end_matches('\r').to_string();
                tail.push_str(&s.line(&st2, &l));
            }
            tail.push_str(&s.flush_all(&st2));
            if !tail.is_empty() {
                let _ = tx.send(Bytes::from(tail)).await;
            }
            if s.midstream_error {
                status = "upstream_error_midstream".into();
            }
        }
        let (pt, ct, actual) = s.usage.as_ref().map(|u| usage_of(&json!({ "usage": u }))).unwrap_or((0, 0, None));
        let (c, src) = cost(actual, pt, ct, price);
        let mut row = base_row;
        row.status = status;
        row.prompt_tokens = pt;
        row.completion_tokens = ct;
        row.cost_usd = c;
        row.cost_source = src.into();
        row.redactions = redactions;
        row.media = media;
        row.latency_ms = t0.elapsed().as_millis() as u64;
        st2.record(&row);
    });
    let body = Body::from_stream(futures_util::stream::unfold(rx, |mut rx| async move { rx.recv().await.map(|b| (Ok::<_, std::convert::Infallible>(b), rx)) }));
    let mut r = Response::new(body);
    let h = r.headers_mut();
    h.insert(header::CONTENT_TYPE, hv("text/event-stream"));
    h.insert(header::CACHE_CONTROL, hv("no-cache"));
    h.insert("x-c3-route", hv("gateway:openrouter"));
    h.insert("x-c3-rule", hv(&call.rule));
    h.insert("x-c3-model", hv(&model));
    h.insert("x-c3-prompt-guard", hv(&guard_header));
    h.insert("x-c3-redactions", hv(&redactions.to_string()));
    Ok(r)
}

/// Rewrites one SSE line at a time: comments (keep-alives) and unknown lines pass through untouched; `data:` JSON
/// events get their delta content and tool-call arguments rehydrated; a finish_reason (including `error`) or
/// [DONE] flushes what is held for that choice first, so no text is ever lost.
pub struct SseRewriter {
    restore: bool,
    held: BTreeMap<(u64, String), Rehydrator>,
    pub usage: Option<Value>,
    pub midstream_error: bool,
    sess: Option<Arc<Session>>,
}

impl SseRewriter {
    pub fn new(restore: bool) -> SseRewriter {
        SseRewriter { restore, held: BTreeMap::new(), usage: None, midstream_error: false, sess: None }
    }
    pub fn with_session(mut self, s: Arc<Session>) -> SseRewriter {
        self.sess = Some(s);
        self
    }

    pub fn line(&mut self, st: &AppState, l: &str) -> String {
        let empty = Session::new();
        if l.is_empty() {
            return "\n".into();
        }
        if l.starts_with(':') {
            return format!("{l}\n");
        }
        let Some(payload) = l.strip_prefix("data:") else {
            return format!("{l}\n");
        };
        let payload = payload.trim_start();
        if payload == "[DONE]" {
            return format!("{}data: [DONE]\n", self.flush_all(st));
        }
        let Ok(mut v) = serde_json::from_str::<Value>(payload) else {
            return format!("{l}\n");
        };
        if v.get("usage").map(|u| u.is_object()).unwrap_or(false) {
            self.usage = Some(v["usage"].clone());
        }
        if v.get("error").is_some() {
            self.midstream_error = true;
        }
        if self.restore {
            let sess_owned = self.sess.clone();
            let sess: &Session = sess_owned.as_deref().unwrap_or(&empty);
            if let Some(choices) = v.get_mut("choices").and_then(|c| c.as_array_mut()) {
                for (pos, c) in choices.iter_mut().enumerate() {
                    let idx = c.get("index").and_then(|i| i.as_u64()).unwrap_or(pos as u64);
                    let finished = c.get("finish_reason").map(|f| !f.is_null()).unwrap_or(false);
                    if let Some(delta) = c.get_mut("delta") {
                        if let Some(Value::String(t)) = delta.get_mut("content") {
                            let r = self.held.entry((idx, "c".into())).or_default();
                            *t = r.push(&st.redactor, sess, t);
                        }
                        if let Some(calls) = delta.get_mut("tool_calls").and_then(|x| x.as_array_mut()) {
                            for (tpos, tc) in calls.iter_mut().enumerate() {
                                let ti = tc.get("index").and_then(|i| i.as_u64()).unwrap_or(tpos as u64);
                                if let Some(Value::String(a)) = tc.get_mut("function").and_then(|f| f.get_mut("arguments")) {
                                    let r = self.held.entry((idx, format!("t{ti}"))).or_default();
                                    *a = r.push(&st.redactor, sess, a);
                                }
                            }
                        }
                    }
                    if finished {
                        let keys: Vec<(u64, String)> = self.held.keys().filter(|(i, _)| *i == idx).cloned().collect();
                        for k in keys {
                            let rest = self.held.get_mut(&k).unwrap().flush(&st.redactor, sess);
                            self.held.remove(&k);
                            if rest.is_empty() {
                                continue;
                            }
                            let delta = c.as_object_mut().unwrap().entry("delta").or_insert_with(|| json!({}));
                            if k.1 == "c" {
                                let cur = delta.get("content").and_then(|x| x.as_str()).unwrap_or("").to_string();
                                delta["content"] = json!(cur + &rest);
                            } else {
                                let ti: u64 = k.1[1..].parse().unwrap_or(0);
                                let calls = delta.as_object_mut().unwrap().entry("tool_calls").or_insert_with(|| json!([]));
                                if let Some(arr) = calls.as_array_mut() {
                                    match arr.iter_mut().find(|t| t.get("index").and_then(|i| i.as_u64()) == Some(ti)) {
                                        Some(t) => {
                                            let cur = t["function"]["arguments"].as_str().unwrap_or("").to_string();
                                            t["function"]["arguments"] = json!(cur + &rest);
                                        }
                                        None => arr.push(json!({ "index": ti, "function": { "arguments": rest } })),
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
        format!("data: {v}\n")
    }

    /// Whatever is still held (a stream that ended without a finish_reason) as synthetic delta events.
    pub fn flush_all(&mut self, st: &AppState) -> String {
        let empty = Session::new();
        let sess_owned = self.sess.clone();
        let sess: &Session = sess_owned.as_deref().unwrap_or(&empty);
        let mut out = String::new();
        let held = std::mem::take(&mut self.held);
        for ((idx, kind), mut r) in held {
            let rest = r.flush(&st.redactor, sess);
            if rest.is_empty() {
                continue;
            }
            let ev = if kind == "c" {
                json!({ "choices": [{ "index": idx, "delta": { "content": rest } }] })
            } else {
                let ti: u64 = kind[1..].parse().unwrap_or(0);
                json!({ "choices": [{ "index": idx, "delta": { "tool_calls": [{ "index": ti, "function": { "arguments": rest } }] } }] })
            };
            out.push_str(&format!("data: {ev}\n\n"));
        }
        out
    }
}

/// The model rules of every external call: `:free` needs the service's opt-in, and a free_only service gets nothing else.
pub fn check_model(st: &AppState, service: &str, model: &str) -> Result<(), ApiError> {
    let free = model.ends_with(":free");
    if (free && !st.cfg.free_allowed(service)) || (!free && st.cfg.free_only(service)) {
        return Err(ApiError::ModelNotAllowed(model.to_string()));
    }
    Ok(())
}

pub async fn decisions(State(st): State<Arc<AppState>>, headers: HeaderMap, body: Bytes) -> Response {
    let t0 = Instant::now();
    let rid = request_id();
    let service = match service_of(&st, &headers, true) {
        Ok(s) => s.unwrap(),
        Err(e) => return with_rid(e.into_response(), &rid),
    };
    let mut call = Call { rid: rid.clone(), service, purpose: purpose_of(&headers, "decisions"), model: String::new(), t0, rule: String::new(), fallback_from: String::new(), fallback_code: String::new() };
    match decisions_inner(&st, &headers, &mut call, body).await {
        Ok(r) => with_rid(r, &rid),
        Err(e) => {
            st.record(&call.row(e.kind()));
            with_rid(e.into_response(), &rid)
        }
    }
}

async fn decisions_inner(st: &Arc<AppState>, headers: &HeaderMap, call: &mut Call, body: Bytes) -> Result<Response, ApiError> {
    let _permit = st.lanes.acquire(Lane::Interactive).await?;
    let mut body: Value = serde_json::from_slice(&body).map_err(|_| ApiError::BadRequest("the body is not JSON".into()))?;
    if !body.is_object() {
        return Err(ApiError::BadRequest("the body is a JSON object".into()));
    }
    let mut model = st.cfg.alias(body.get("model").and_then(|m| m.as_str()).unwrap_or("typesafe/jev-1.13"));
    let decl = st.cfg.service(&call.service).cloned();
    let free_only = st.cfg.free_only(&call.service);
    if free_only && !model.ends_with(":free") {
        // #2390: the caller pins a paid Decisions model; this service's lane answers with its declared free one.
        if let Some(m) = decl.as_ref().and_then(|d| d.decisions_model.clone()) {
            model = m;
        }
    }
    call.model = model.clone();
    body["model"] = json!(model);
    let (rule_name, rule) = st.cfg.rules.pick(headers)?;
    call.rule = rule_name;
    if !rule.external {
        return Err(ApiError::ModelNotAllowed(format!("{model} (rule {}: fleet or on-device only)", call.rule)));
    }
    st.switches.check_external(&call.service)?;
    check_model(st, &call.service, &model)?;
    if decl.as_ref().is_some_and(|d| d.refused_purposes.contains(&call.purpose)) {
        // Not a fall-through type: a caller gets no opinion here and never tries a paid road of its own.
        return Err(ApiError::ModelNotAllowed(format!("{model} (not validated for {})", call.purpose)));
    }
    let c3 = body.as_object_mut().unwrap().remove("c3");
    let known = known_entities(c3.as_ref());
    let policy = st.cfg.policy(&call.service);
    let mut sess = Session::new();
    let mut walk = redact::Walk::default();
    if let Some(state) = body.get_mut("state") {
        redact::all_strings(state, &st.redactor, &mut sess, &known, &mut walk);
    }
    if policy == Policy::Block && sess.count > 0 {
        return Err(ApiError::BlockedPii(sess.count));
    }
    let estimate = if free_only { 0.0 } else { st.cfg.upstream.decisions_est_call_cost_usd };
    let reservation = st.budgets.reserve(&st.ledger, &call.service, &model, estimate)?;
    let key = st.keys.get("openrouter").ok_or_else(|| ApiError::NoKey("OpenRouter".into()))?;
    let provider = body.as_object_mut().unwrap().entry("provider").or_insert_with(|| json!({}));
    if !provider.is_object() {
        *provider = json!({});
    }
    provider["data_collection"] = json!("deny");
    let questions = body.get("questions").cloned().unwrap_or(Value::Null);
    let (path, body) = if free_only {
        ("/v1/chat/completions", crate::emulate::request(&model, body.get("state").unwrap_or(&Value::Null), &questions))
    } else {
        ("/alpha/decisions", body)
    };
    let resp = st
        .upstream
        .http
        .post(st.upstream.url(path))
        .bearer_auth(key.as_str())
        .header("X-Title", "C3 ML Routing")
        .json(&body)
        .send()
        .await
        .map_err(|e| ApiError::UpstreamError { status: 0, message: transport(&e) })?;
    drop(key);
    if !resp.status().is_success() {
        return Err(upstream_error(st, resp).await);
    }
    let mut v: Value = resp.json().await.map_err(|_| ApiError::UpstreamError { status: 200, message: "answer is not JSON".into() })?;
    if free_only {
        v = crate::emulate::answer(&v, &model, &questions).ok_or_else(|| ApiError::UpstreamError { status: 200, message: "the free model gave no usable answers".into() })?;
    }
    if policy == Policy::Reversible {
        redact::restore_all(&mut v, &st.redactor, &sess);
    }
    let (pt, ct, actual) = usage_of(&v);
    let (c, src) = match actual {
        Some(c) => (c, "actual"),
        None => (estimate, "estimate"),
    };
    let mut row = call.row("ok");
    row.prompt_tokens = pt;
    row.completion_tokens = ct;
    row.cost_usd = c;
    row.cost_source = src.into();
    row.redactions = sess.count as u64;
    st.record(&row);
    drop(reservation);
    if v.is_object() {
        v["c3"] = json!({ "request_id": call.rid, "route_taken": "gateway:openrouter", "cost_usd": c, "cost_source": src, "redactions": sess.count });
    }
    Ok((StatusCode::OK, Json(v)).into_response())
}

fn mask_label(s: &str) -> String {
    let c: Vec<char> = s.chars().collect();
    if c.len() <= 10 {
        return "***".into();
    }
    format!("{}...{}", c[..6].iter().collect::<String>(), c[c.len() - 4..].iter().collect::<String>())
}

/// GET /v1/key: OpenRouter's /api/v1/key shape (label masked), so the existing "Test" buttons keep working.
pub async fn key(State(st): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    let rid = request_id();
    let t0 = Instant::now();
    let service = match service_of(&st, &headers, true) {
        Ok(s) => s.unwrap(),
        Err(e) => return with_rid(e.into_response(), &rid),
    };
    let call = Call { rid: rid.clone(), service, purpose: "key".into(), model: "-".into(), t0, rule: String::new(), fallback_from: String::new(), fallback_code: String::new() };
    let res: Result<Response, ApiError> = async {
        let key = st.keys.get("openrouter").ok_or_else(|| ApiError::NoKey("OpenRouter".into()))?;
        let resp = st.upstream.http.get(st.upstream.url("/v1/key")).bearer_auth(key.as_str()).send().await.map_err(|e| ApiError::UpstreamError { status: 0, message: transport(&e) })?;
        drop(key);
        if !resp.status().is_success() {
            return Err(upstream_error(&st, resp).await);
        }
        let mut v: Value = resp.json().await.map_err(|_| ApiError::UpstreamError { status: 200, message: "answer is not JSON".into() })?;
        if let Some(l) = v["data"]["label"].as_str().map(mask_label) {
            v["data"]["label"] = json!(l);
        }
        v["c3"] = json!({ "request_id": rid, "route_taken": "gateway:openrouter", "key_status": st.keys.status() });
        st.record(&call.row("ok"));
        Ok((StatusCode::OK, Json(v)).into_response())
    }
    .await;
    match res {
        Ok(r) => with_rid(r, &rid),
        Err(e) => {
            st.record(&call.row(e.kind()));
            with_rid(e.into_response(), &rid)
        }
    }
}

/// GET /v1/models: OpenRouter's public catalogue (cached), same shape, plus the local experts as `local/<id>`.
pub async fn models(State(st): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    if let Err(e) = service_of(&st, &headers, false) {
        return e.into_response();
    }
    let (mut data, catalogue) = match st.upstream.catalogue().await {
        Ok(v) => (v["data"].as_array().cloned().unwrap_or_default(), "ok"),
        Err(_) => (Vec::new(), "unavailable"),
    };
    for e in &st.registry.models {
        data.push(json!({
            "id": format!("local/{}", e.id),
            "name": format!("{} (C3 local, {})", e.label, e.tier),
            "created": 0,
            "description": format!("Self-hosted {} expert for {} (runtime {}, licence {}).", e.tier, e.task, e.runtime, e.licence),
            "context_length": Value::Null,
            "pricing": { "prompt": "0", "completion": "0", "request": "0" },
            "c3": { "local": true, "tier": e.tier, "task": e.task, "device": e.device, "state": crate::api::expert_state(&st, e) },
        }));
    }
    Json(json!({ "data": data, "c3": { "catalogue": catalogue, "local_experts": st.registry.models.len() } })).into_response()
}
