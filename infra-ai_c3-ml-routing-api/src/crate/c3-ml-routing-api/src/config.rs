//! The gateway's declaration: build.json runtime.gateway, rendered by compose.nix into C3ML_CONFIG.

use c3_ml_core::metagate::Thresholds;
use c3_ml_core::pii::Policy;
use serde::Deserialize;
use serde_json::Value;
use std::collections::BTreeMap;

#[derive(Debug, Clone, Deserialize)]
pub struct Upstream {
    pub openrouter_base: String,
    pub timeout_s: u64,
    pub connect_timeout_s: u64,
    pub models_ttl_s: u64,
    pub default_price_per_mtok_usd: f64,
    pub default_completion_tokens: u64,
    pub decisions_est_call_cost_usd: f64,
    /// #2524 where GET /v1/scores reads Artificial Analysis v2 (asked only when its key is held).
    #[serde(default = "artificial_analysis_url")]
    pub artificialanalysis_url: String,
}

fn artificial_analysis_url() -> String {
    "https://artificialanalysis.ai/api/v2/data/llms/models".into()
}

#[derive(Debug, Clone, Deserialize)]
pub struct Admin {
    pub verify_url: String,
    pub cache_s: u64,
    pub timeout_s: u64,
}

#[derive(Debug, Clone, Deserialize)]
pub struct Lanes {
    pub interactive: usize,
    pub bulk: usize,
    pub queue_timeout_s: u64,
}

#[derive(Debug, Clone, Copy, Default, Deserialize, serde::Serialize, PartialEq)]
pub struct Cap {
    #[serde(default)]
    pub daily_usd: Option<f64>,
    #[serde(default)]
    pub monthly_usd: Option<f64>,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct BudgetDecl {
    pub global: Cap,
    #[serde(default)]
    pub services: BTreeMap<String, Cap>,
    #[serde(default)]
    pub models: BTreeMap<String, Cap>,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct SwitchDecl {
    pub external_calls: bool,
    #[serde(default)]
    pub services: BTreeMap<String, bool>,
    #[serde(default)]
    pub experts: BTreeMap<String, bool>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct DefaultFlag {
    pub default: bool,
}
#[derive(Debug, Clone, Deserialize)]
pub struct DefaultMedia {
    pub default: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct Classifiers {
    pub max_artifacts: usize,
    pub max_artifact_mb: usize,
    pub keep_previous: usize,
    pub device_max_bytes: usize,
}

#[derive(Debug, Clone, Deserialize)]
pub struct EmbeddingsApi {
    pub base: String,
    pub timeout_s: u64,
}

#[derive(Debug, Clone, Deserialize)]
pub struct Models {
    pub disk_budget_mb: u64,
    pub ceiling_mb: u64,
    pub min_free_gb: u64,
    pub idle_unload_s: u64,
    pub intra_threads: usize,
    pub max_tokens: usize,
    pub max_inputs: usize,
    pub auto_pull: bool,
    /// #2217 G4 memory: ONNX Runtime's CPU arena, its memory-pattern planner, malloc_trim after an idle unload.
    pub cpu_arena: bool,
    pub memory_pattern: bool,
    pub trim_on_unload: bool,
    /// #2217 G4 risk 11: ONNX Runtime weight prepacking (false = session.disable_prepacking). Absent = off.
    #[serde(default)]
    pub prepacking: bool,
    pub embeddings_api: EmbeddingsApi,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ServiceDecl {
    pub label: String,
    pub pii: String,
    pub media: String,
    #[serde(default)]
    pub free_models: Option<bool>,
    /// #2390: every external call of this service goes to a `:free` model, whatever the caller asks and whatever the
    /// caps say (a runtime budget override cannot open it).
    #[serde(default)]
    pub free_only: bool,
    /// #2390: the `:free` chat model that answers this service's Decisions calls (no free Decisions model exists).
    #[serde(default)]
    pub decisions_model: Option<String>,
    /// #2390: X-C3-Purpose values whose answers act on their own; refused until the free model is validated for them.
    #[serde(default)]
    pub refused_purposes: Vec<String>,
}

/// #2524 the monthly-cap alert to the fleet bot: the c3bot relay's POST /send, once per month and cap.
#[derive(Debug, Clone, Deserialize)]
pub struct AlertDecl {
    pub at_pct: f64,
    pub relay_url: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct Config {
    pub upstream: Upstream,
    pub admin: Admin,
    pub lanes: Lanes,
    pub budgets: BudgetDecl,
    pub switches: SwitchDecl,
    pub free_models: DefaultFlag,
    pub media: DefaultMedia,
    pub meta_gate: Thresholds,
    pub classifiers: Classifiers,
    pub models: Models,
    #[serde(default)]
    pub aliases: BTreeMap<String, Value>,
    pub services: BTreeMap<String, ServiceDecl>,
    pub rules: crate::rules::Rules,
    #[serde(default)]
    pub alert: Option<AlertDecl>,
}

impl Config {
    pub fn parse(s: &str) -> Result<Config, String> {
        let c: Config = serde_json::from_str(s).map_err(|e| format!("C3ML_CONFIG: {e}"))?;
        c.validate()?;
        Ok(c)
    }

    fn validate(&self) -> Result<(), String> {
        if self.services.is_empty() {
            return Err("C3ML_CONFIG: no services declared (every call must be attributed)".into());
        }
        for (id, s) in &self.services {
            if Policy::parse(&s.pii).is_none() {
                return Err(format!("service {id}: pii must be reversible, mask or block"));
            }
            if s.media != "allow" && s.media != "block" {
                return Err(format!("service {id}: media must be allow or block"));
            }
            if s.decisions_model.as_deref().is_some_and(|m| !m.ends_with(":free")) {
                return Err(format!("service {id}: decisions_model must be a :free model"));
            }
            if s.free_only && s.free_models != Some(true) {
                return Err(format!("service {id}: free_only needs free_models true"));
            }
        }
        if !self.rules.rule.contains_key(&self.rules.default) {
            return Err("rules: the default rule is not declared".into());
        }
        if self.lanes.interactive == 0 || self.lanes.bulk == 0 {
            return Err("lanes: both lanes need at least one permit".into());
        }
        let caps = std::iter::once(&self.budgets.global).chain(self.budgets.services.values()).chain(self.budgets.models.values());
        for c in caps {
            for v in [c.daily_usd, c.monthly_usd].into_iter().flatten() {
                if !(v >= 0.0 && v.is_finite()) {
                    return Err("budgets: caps are finite and >= 0".into());
                }
            }
        }
        Ok(())
    }

    pub fn alias(&self, model: &str) -> String {
        // #2524 the self-hosted experts under their provider name: cloudy-xai/<id> is local/<id>.
        if let Some(id) = model.strip_prefix("cloudy-xai/") {
            return format!("local/{id}");
        }
        match self.aliases.get(model) {
            Some(Value::String(s)) if !model.starts_with('_') => s.clone(),
            _ => model.to_string(),
        }
    }

    pub fn service(&self, id: &str) -> Option<&ServiceDecl> {
        self.services.get(id)
    }

    pub fn policy(&self, id: &str) -> Policy {
        self.service(id).and_then(|s| Policy::parse(&s.pii)).unwrap_or(Policy::Block)
    }

    pub fn media_allowed(&self, id: &str) -> bool {
        self.service(id).map(|s| s.media == "allow").unwrap_or(self.media.default == "allow")
    }

    pub fn free_only(&self, id: &str) -> bool {
        self.service(id).map(|s| s.free_only).unwrap_or(false)
    }

    pub fn free_allowed(&self, id: &str) -> bool {
        self.service(id).and_then(|s| s.free_models).unwrap_or(self.free_models.default)
    }
}
