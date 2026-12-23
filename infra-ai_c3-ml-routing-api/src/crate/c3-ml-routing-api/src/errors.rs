//! Typed errors (#2217 plan 4): JSON {error: {type, message, ...}}. A caller can tell "fall back to the device"
//! (switched_off, over_budget, lane_busy, a transport failure) from "do not retry" (blocked_pii, a 4xx about the request).

use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::{json, Value};

#[derive(Debug, Clone, PartialEq)]
pub enum ApiError {
    BadRequest(String),
    UnknownService(String),
    MissingService,
    Unauthorized,
    AuthUnavailable,
    OverBudget { scope: String, period: String, cap_usd: f64, spent_usd: f64, estimate_usd: f64 },
    SwitchedOff(String),
    NoKey(String),
    NoKek,
    BlockedPii(usize),
    BlockedMedia,
    ModelNotAllowed(String),
    ExpertNotInstalled(String),
    UnknownTask(String),
    UpstreamError { status: u16, message: String },
    LaneBusy(&'static str),
    NotFound,
    Conflict(String),
    /// #2217 G4 risk 11: the e5 tokenizer did not reproduce the canary ids baked at build time; the model is refused
    /// (fail closed: wrong ids would be wrong vectors).
    TokenizerSelfCheck(String),
    Internal(String),
}

impl ApiError {
    pub fn kind(&self) -> &'static str {
        match self {
            ApiError::BadRequest(_) => "bad_request",
            ApiError::UnknownService(_) | ApiError::MissingService => "unknown_service",
            ApiError::Unauthorized => "unauthorized",
            ApiError::AuthUnavailable => "auth_unavailable",
            ApiError::OverBudget { .. } => "over_budget",
            ApiError::SwitchedOff(_) => "switched_off",
            ApiError::NoKey(_) => "no_key",
            ApiError::NoKek => "no_kek",
            ApiError::BlockedPii(_) => "blocked_pii",
            ApiError::BlockedMedia => "blocked_media",
            ApiError::ModelNotAllowed(_) => "model_not_allowed",
            ApiError::ExpertNotInstalled(_) => "expert_not_installed",
            ApiError::UnknownTask(_) => "unknown_task",
            ApiError::UpstreamError { .. } => "upstream_error",
            ApiError::LaneBusy(_) => "lane_busy",
            ApiError::NotFound => "not_found",
            ApiError::Conflict(_) => "conflict",
            ApiError::TokenizerSelfCheck(_) => "tokenizer_self_check_failed",
            ApiError::Internal(_) => "internal",
        }
    }

    pub fn status(&self) -> StatusCode {
        match self {
            ApiError::BadRequest(_) | ApiError::UnknownService(_) | ApiError::MissingService | ApiError::UnknownTask(_) => StatusCode::BAD_REQUEST,
            ApiError::Unauthorized => StatusCode::UNAUTHORIZED,
            ApiError::OverBudget { .. } => StatusCode::PAYMENT_REQUIRED,
            ApiError::ModelNotAllowed(_) => StatusCode::FORBIDDEN,
            ApiError::NotFound => StatusCode::NOT_FOUND,
            ApiError::ExpertNotInstalled(_) | ApiError::Conflict(_) => StatusCode::CONFLICT,
            ApiError::BlockedPii(_) | ApiError::BlockedMedia => StatusCode::UNPROCESSABLE_ENTITY,
            ApiError::NoKey(_) => StatusCode::FAILED_DEPENDENCY,
            ApiError::UpstreamError { .. } => StatusCode::BAD_GATEWAY,
            ApiError::SwitchedOff(_) | ApiError::LaneBusy(_) | ApiError::AuthUnavailable | ApiError::NoKek | ApiError::TokenizerSelfCheck(_) => {
                StatusCode::SERVICE_UNAVAILABLE
            }
            ApiError::Internal(_) => StatusCode::INTERNAL_SERVER_ERROR,
        }
    }

    pub fn message(&self) -> String {
        match self {
            ApiError::BadRequest(m) => m.clone(),
            ApiError::UnknownService(s) => format!("X-C3-Service '{s}' is not a declared service of the gateway (build.json runtime.gateway.services)"),
            ApiError::MissingService => "X-C3-Service is required: every call is attributed to a declared service".into(),
            ApiError::Unauthorized => "a fleet bearer is required for the admin plane".into(),
            ApiError::AuthUnavailable => "the fleet bearer verifier did not answer; refused (fail closed)".into(),
            ApiError::OverBudget { scope, period, cap_usd, spent_usd, estimate_usd } => format!(
                "the {period} cap of {scope} is {cap_usd} USD; spent {spent_usd} USD, this call is estimated at {estimate_usd} USD. Caps are set on the OpenRouter page."
            ),
            ApiError::SwitchedOff(what) => format!("{what} is switched off"),
            ApiError::NoKey(p) => format!("no {p} key is held by the gateway; enter it in the AI keys screen of the Decisions Engine"),
            ApiError::NoKek => "the gateway has no sealing key (C3ML_KEK), so it cannot store a provider key".into(),
            ApiError::BlockedPii(n) => format!("{n} personal data item(s) found and this service's policy is block"),
            ApiError::BlockedMedia => "images and audio cannot be redacted; this service is declared media block".into(),
            ApiError::ModelNotAllowed(m) => format!("model {m} is not allowed for this service (free models need the service's opt-in)"),
            ApiError::ExpertNotInstalled(e) => format!("expert {e} is not installed"),
            ApiError::UnknownTask(t) => format!("task {t} is not served by this gateway"),
            ApiError::UpstreamError { status, message } => format!("upstream answered {status}: {message}"),
            ApiError::LaneBusy(l) => format!("the {l} lane is full; try again or fall back"),
            ApiError::NotFound => "not found".into(),
            ApiError::Conflict(m) => m.clone(),
            ApiError::TokenizerSelfCheck(m) => m.clone(),
            ApiError::Internal(m) => m.clone(),
        }
    }

    pub fn body(&self) -> Value {
        let mut e = json!({ "type": self.kind(), "message": self.message() });
        match self {
            ApiError::UpstreamError { status, .. } => e["upstream_status"] = json!(status),
            ApiError::OverBudget { scope, period, cap_usd, spent_usd, estimate_usd } => {
                e["scope"] = json!(scope);
                e["period"] = json!(period);
                e["cap_usd"] = json!(cap_usd);
                e["spent_usd"] = json!(spent_usd);
                e["estimate_usd"] = json!(estimate_usd);
            }
            ApiError::ExpertNotInstalled(id) => e["expert"] = json!(id),
            ApiError::BlockedPii(n) => e["count"] = json!(n),
            _ => {}
        }
        json!({ "error": e })
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        (self.status(), Json(self.body())).into_response()
    }
}
