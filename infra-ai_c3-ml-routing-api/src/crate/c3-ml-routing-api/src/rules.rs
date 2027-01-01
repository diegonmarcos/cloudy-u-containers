//! The routing rules (#2524): build.json runtime.gateway.rules, the ones Cloud SuperIntel shows. A caller names one in
//! X-C3-Rule; without it the declared default applies. A rule decides whether the request may leave the fleet and which
//! models are tried, in which order. A later model is tried only when the one before it fails with a declared status,
//! cannot be reached, or does not fit under a cost cap; every candidate still passes the model rules and the budgets.

use crate::errors::ApiError;
use axum::http::HeaderMap;
use serde::Deserialize;
use std::collections::BTreeMap;

pub const RULE_HEADER: &str = "x-c3-rule";

#[derive(Debug, Clone, Copy, Default, Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum Order {
    /// The caller's model first, then the declared fallbacks that cost less than it, in declared order.
    #[default]
    Cheaper,
    /// The caller's model and the declared fallbacks, cheapest estimate first.
    Cheapest,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct Rule {
    /// false = fleet or on-device only: nothing of such a request reaches a public API.
    pub external: bool,
    #[serde(default)]
    pub order: Order,
    #[serde(default)]
    pub fallback: Vec<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct Rules {
    pub default: String,
    /// Upstream statuses that move a request to the next model (a transport failure always does).
    pub fallback_on: Vec<u16>,
    pub rule: BTreeMap<String, Rule>,
}

impl Rules {
    pub fn pick(&self, h: &HeaderMap) -> Result<(String, Rule), ApiError> {
        let name = h.get(RULE_HEADER).and_then(|v| v.to_str().ok()).map(str::trim).filter(|s| !s.is_empty()).unwrap_or(&self.default);
        match self.rule.get(name) {
            Some(r) => Ok((name.to_string(), r.clone())),
            None => Err(ApiError::BadRequest(format!("unknown rule: {}", name.chars().take(32).collect::<String>()))),
        }
    }
}

/// The models to try, in order. `estimate` is a model's pre-estimate in USD, None when the catalogue does not price it:
/// an unpriced fallback is never tried, an unpriced requested model keeps its place under `cheaper` and goes last
/// under `cheapest`. `ceiling` is what the requested model is estimated at.
pub fn candidates(rule: &Rule, requested: &str, ceiling: f64, estimate: &dyn Fn(&str) -> Option<f64>) -> Vec<String> {
    let mut priced: Vec<(String, f64)> = Vec::new();
    for m in &rule.fallback {
        if m != requested && !priced.iter().any(|(p, _)| p == m) {
            if let Some(e) = estimate(m) {
                priced.push((m.clone(), e));
            }
        }
    }
    match rule.order {
        Order::Cheaper => std::iter::once(requested.to_string()).chain(priced.into_iter().filter(|(_, e)| *e < ceiling).map(|(m, _)| m)).collect(),
        Order::Cheapest => {
            priced.push((requested.to_string(), estimate(requested).unwrap_or(f64::INFINITY)));
            priced.sort_by(|a, b| a.1.total_cmp(&b.1));
            priced.into_iter().map(|(m, _)| m).collect()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rule(order: Order) -> Rule {
        Rule { external: true, order, fallback: vec!["mid".into(), "low".into(), "unpriced".into(), "high".into()] }
    }
    fn price(m: &str) -> Option<f64> {
        match m {
            "low" => Some(1.0),
            "mid" => Some(2.0),
            "asked" => Some(3.0),
            "high" => Some(4.0),
            _ => None,
        }
    }

    #[test]
    fn cheaper_keeps_the_asked_model_first_and_falls_back_only_downwards() {
        assert_eq!(candidates(&rule(Order::Cheaper), "asked", 3.0, &price), ["asked", "mid", "low"]);
    }

    #[test]
    fn cheapest_orders_by_the_estimate() {
        assert_eq!(candidates(&rule(Order::Cheapest), "asked", 3.0, &price), ["low", "mid", "asked", "high"]);
    }
}
