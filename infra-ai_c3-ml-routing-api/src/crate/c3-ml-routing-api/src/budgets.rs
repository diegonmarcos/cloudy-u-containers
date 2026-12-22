//! Budgets (#2217 plan 6.3): global, per service and per model caps over the UTC day and the calendar month.
//! A call whose pre-estimate would cross ANY applicable cap is refused before a byte leaves. Declared caps start at
//! 0 USD; a service with no entry has caps of 0 (fail closed); a model cap applies only where one exists.
//! Overrides from PUT /v1/admin/budgets live in /data/budgets.json. In-flight estimates are reserved, so two
//! concurrent calls cannot both squeeze under the same cap.

use crate::config::{BudgetDecl, Cap};
use crate::errors::ApiError;
use crate::ledger::Ledger;
use crate::util::{day_start, month_start, now_unix};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct Overrides {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub global: Option<Cap>,
    #[serde(default)]
    pub services: BTreeMap<String, Cap>,
    #[serde(default)]
    pub models: BTreeMap<String, Cap>,
}

pub struct Budgets {
    declared: BudgetDecl,
    overrides: Mutex<Overrides>,
    path: Option<PathBuf>,
    inflight: Arc<Mutex<HashMap<String, f64>>>,
}

/// Released on drop: the estimate stops counting once the call has its real cost in the ledger.
pub struct Reservation {
    inflight: Arc<Mutex<HashMap<String, f64>>>,
    scopes: Vec<String>,
    amount: f64,
}
impl Drop for Reservation {
    fn drop(&mut self) {
        if let Ok(mut m) = self.inflight.lock() {
            for s in &self.scopes {
                if let Some(v) = m.get_mut(s) {
                    *v -= self.amount;
                    if *v <= 1e-12 {
                        m.remove(s);
                    }
                }
            }
        }
    }
}

fn merge(base: Cap, over: Option<&Cap>) -> Cap {
    match over {
        None => base,
        Some(o) => Cap { daily_usd: o.daily_usd.or(base.daily_usd), monthly_usd: o.monthly_usd.or(base.monthly_usd) },
    }
}

fn valid(c: &Cap) -> bool {
    [c.daily_usd, c.monthly_usd].into_iter().flatten().all(|v| v >= 0.0 && v.is_finite())
}

impl Budgets {
    pub fn new(declared: BudgetDecl, path: Option<PathBuf>) -> Budgets {
        let overrides = path
            .as_ref()
            .and_then(|p| std::fs::read_to_string(p).ok())
            .and_then(|s| serde_json::from_str::<Overrides>(&s).ok())
            .unwrap_or_default();
        Budgets { declared, overrides: Mutex::new(overrides), path, inflight: Arc::new(Mutex::new(HashMap::new())) }
    }

    pub fn global(&self) -> Cap {
        let o = self.overrides.lock().unwrap();
        merge(self.declared.global, o.global.as_ref())
    }
    pub fn service(&self, id: &str) -> Cap {
        let o = self.overrides.lock().unwrap();
        let base = self.declared.services.get(id).copied().unwrap_or(Cap { daily_usd: Some(0.0), monthly_usd: Some(0.0) });
        let base = Cap { daily_usd: base.daily_usd.or(Some(0.0)), monthly_usd: base.monthly_usd.or(Some(0.0)) };
        merge(base, o.services.get(id))
    }
    pub fn model(&self, slug: &str) -> Option<Cap> {
        let o = self.overrides.lock().unwrap();
        match (self.declared.models.get(slug), o.models.get(slug)) {
            (None, None) => None,
            (d, ov) => Some(merge(d.copied().unwrap_or_default(), ov)),
        }
    }

    /// Reserve `estimate` against every applicable cap, or say which cap it would cross.
    pub fn reserve(&self, ledger: &Ledger, service: &str, model: &str, estimate: f64) -> Result<Reservation, ApiError> {
        let now = now_unix();
        let (d0, m0) = (day_start(now), month_start(now));
        let mut checks: Vec<(String, Cap)> = vec![("global".into(), self.global()), (format!("service:{service}"), self.service(service))];
        if let Some(c) = self.model(model) {
            checks.push((format!("model:{model}"), c));
        }
        let mut inflight = self.inflight.lock().unwrap();
        for (scope, cap) in &checks {
            let pending = inflight.get(scope).copied().unwrap_or(0.0);
            for (period, from, limit) in [("daily", d0, cap.daily_usd), ("monthly", m0, cap.monthly_usd)] {
                if let Some(limit) = limit {
                    let spent = ledger.spent(scope, from) + pending;
                    if spent + estimate > limit + 1e-12 {
                        return Err(ApiError::OverBudget {
                            scope: scope.clone(),
                            period: period.into(),
                            cap_usd: limit,
                            spent_usd: (spent * 1e6).round() / 1e6,
                            estimate_usd: (estimate * 1e6).round() / 1e6,
                        });
                    }
                }
            }
        }
        let scopes: Vec<String> = checks.into_iter().map(|(s, _)| s).collect();
        for s in &scopes {
            *inflight.entry(s.clone()).or_insert(0.0) += estimate;
        }
        Ok(Reservation { inflight: self.inflight.clone(), scopes, amount: estimate })
    }

    /// PUT /v1/admin/budgets: merge the body into the overrides and persist them.
    pub fn apply(&self, body: &Value) -> Result<(), ApiError> {
        let upd: Overrides = serde_json::from_value(body.clone()).map_err(|e| ApiError::BadRequest(format!("budgets: {e}")))?;
        if let Some(g) = &upd.global {
            if !valid(g) {
                return Err(ApiError::BadRequest("caps are finite and >= 0".into()));
            }
        }
        if !upd.services.values().chain(upd.models.values()).all(valid) {
            return Err(ApiError::BadRequest("caps are finite and >= 0".into()));
        }
        let mut o = self.overrides.lock().unwrap();
        if let Some(g) = upd.global {
            o.global = Some(merge(o.global.unwrap_or_default(), Some(&g)));
        }
        for (k, v) in upd.services {
            let cur = o.services.get(&k).copied().unwrap_or_default();
            o.services.insert(k, merge(cur, Some(&v)));
        }
        for (k, v) in upd.models {
            let cur = o.models.get(&k).copied().unwrap_or_default();
            o.models.insert(k, merge(cur, Some(&v)));
        }
        if let Some(p) = &self.path {
            let tmp = p.with_extension("json.tmp");
            std::fs::write(&tmp, serde_json::to_vec_pretty(&*o).unwrap()).map_err(|e| ApiError::Internal(format!("budgets write: {e}")))?;
            std::fs::rename(&tmp, p).map_err(|e| ApiError::Internal(format!("budgets rename: {e}")))?;
        }
        Ok(())
    }

    pub fn report(&self, ledger: &Ledger, services: &[String]) -> Value {
        let now = now_unix();
        let (d0, m0) = (day_start(now), month_start(now));
        let row = |scope: &str, cap: Cap| {
            json!({ "cap": cap, "spent_today_usd": ledger.spent(scope, d0), "spent_month_usd": ledger.spent(scope, m0) })
        };
        let o = self.overrides.lock().unwrap().clone();
        let mut svc = serde_json::Map::new();
        for s in services {
            svc.insert(s.clone(), row(&format!("service:{s}"), self.service(s)));
        }
        let mut models = serde_json::Map::new();
        let names: std::collections::BTreeSet<&String> = self.declared.models.keys().chain(o.models.keys()).collect();
        for m in names {
            if let Some(c) = self.model(m) {
                models.insert(m.clone(), row(&format!("model:{m}"), c));
            }
        }
        json!({
            "global": row("global", self.global()),
            "services": svc,
            "models": models,
            "declared": { "global": self.declared.global, "services": self.declared.services, "models": self.declared.models },
            "overrides": o,
            "rule": "A call is refused (over_budget) when its estimate would cross any applicable cap. A service without a cap has 0 USD.",
        })
    }
}
