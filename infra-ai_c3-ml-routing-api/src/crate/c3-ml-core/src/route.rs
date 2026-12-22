//! The typed envelope of POST /v1/route and Cloud SI's binder `route()` (#2217 plan 4 and 8.3): the same request and
//! the same answer on both sides; `data/route-cases.json` is the shared golden file both implementations run.

use crate::classifier::Model;
use crate::guard::Guard;
use crate::metagate::{self, Thresholds};
use crate::pii::{Policy, Redactor, Session};
use serde::Deserialize;
use serde_json::{json, Value};
use std::sync::Arc;

pub const ROUTE_CASES_JSON: &str = include_str!("../../data/route-cases.json");

#[derive(Debug, Clone, Deserialize)]
pub struct RouteRequest {
    pub task: String,
    #[serde(default)]
    pub payload: Value,
    #[serde(default)]
    pub options: Value,
}

#[derive(Debug, Clone, PartialEq)]
pub enum RouteError {
    BadRequest(String),
    NotInstalled(String),
    UnknownTask(String),
    BlockedPii(usize),
}

pub struct Experts {
    pub redactor: Arc<Redactor>,
    pub guard: Arc<Guard>,
    pub meta: Thresholds,
}

fn text_of(payload: &Value) -> Result<&str, RouteError> {
    payload.get("text").and_then(|t| t.as_str()).ok_or_else(|| RouteError::BadRequest("payload.text (string) is required".into()))
}

fn strings(v: Option<&Value>) -> Vec<String> {
    v.and_then(|x| x.as_array()).map(|a| a.iter().filter_map(|s| s.as_str().map(String::from)).collect()).unwrap_or_default()
}

impl Experts {
    /// Run one local expert. `classifier(name, version)` resolves a trained artifact. Answer: (result, expert id).
    pub fn run(
        &self,
        task: &str,
        payload: &Value,
        classifier: &dyn Fn(&str, Option<u64>) -> Option<Arc<Model>>,
    ) -> Result<(Value, &'static str), RouteError> {
        match task {
            "nlp/lang-detect" => {
                let t = text_of(payload)?;
                Ok((
                    match crate::lang::detect(t) {
                        Some(d) => serde_json::to_value(d).unwrap(),
                        None => json!({"lang": null, "iso639_1": null, "script": null, "confidence": 0.0, "reliable": false}),
                    },
                    "lang-detect",
                ))
            }
            "nlp/pii-redact" => {
                let t = text_of(payload)?;
                let policy = match payload.get("policy").and_then(|p| p.as_str()) {
                    None => Policy::Mask,
                    Some(p) => Policy::parse(p).ok_or_else(|| RouteError::BadRequest("policy is reversible, mask or block".into()))?,
                };
                let known = strings(payload.get("known_entities"));
                let mut s = Session::new();
                let text = s.redact(&self.redactor, t, &known);
                if policy == Policy::Block && s.count > 0 {
                    return Err(RouteError::BlockedPii(s.count));
                }
                let mut out = json!({
                    "text": text,
                    "count": s.count,
                    "entities": s.found,
                    "policy": match policy { Policy::Reversible => "reversible", Policy::Mask => "mask", Policy::Block => "block" },
                });
                if policy == Policy::Reversible {
                    out["map"] = serde_json::to_value(s.map()).unwrap();
                }
                Ok((out, "pii-redact"))
            }
            "nlp/prompt-guard" => {
                let t = text_of(payload)?;
                Ok((serde_json::to_value(self.guard.score(t)).unwrap(), "prompt-guard"))
            }
            "tabular/meta-gate" => {
                let f: metagate::Features = serde_json::from_value(payload.clone())
                    .map_err(|e| RouteError::BadRequest(format!("payload: {e}")))?;
                if !(0.0..=1.0).contains(&f.confidence) {
                    return Err(RouteError::BadRequest("confidence must be in [0, 1]".into()));
                }
                Ok((serde_json::to_value(metagate::decide(&self.meta, &f)).unwrap(), "meta-gate"))
            }
            "tabular/linear-classify" => {
                let name = payload.get("model").and_then(|m| m.as_str())
                    .ok_or_else(|| RouteError::BadRequest("payload.model (classifier name) is required".into()))?;
                let fields = payload.get("fields").and_then(|f| f.as_object())
                    .ok_or_else(|| RouteError::BadRequest("payload.fields (object) is required".into()))?;
                let version = payload.get("version").and_then(|v| v.as_u64());
                let m = classifier(name, version).ok_or_else(|| RouteError::NotInstalled(format!("linear-classify:{name}")))?;
                let p = m.predict(fields);
                let mut v = serde_json::to_value(p).unwrap();
                v["model"] = json!(name);
                v["version"] = json!(m.header.version);
                Ok((v, "linear-classify"))
            }
            other => Err(RouteError::UnknownTask(other.to_string())),
        }
    }
}
