//! c3-ml-routing-api (#2217): the fleet's AI gateway. See build.json and the plan (cloud-me-pvt-tasks
//! 4___ASSETS___/2217/plan.md) for the contract; data/openapi.json lists every route.

pub mod admin;
pub mod alert;
pub mod bench;
pub mod api;
pub mod budgets;
pub mod chat;
pub mod classifiers;
pub mod config;
pub mod embed;
pub mod emulate;
pub mod errors;
pub mod keys;
pub mod ledger;
pub mod log;
pub mod models;
pub mod redact;
pub mod rules;
pub mod state;
pub mod scores;
pub mod switches;
pub mod unigram;
pub mod upstream;
pub mod util;

use axum::routing::{get, post, put};
use axum::Router;
use c3_ml_core::guard::Guard;
use c3_ml_core::pii::{Redactor, SecretRules};
use c3_ml_core::registry::Registry;
use c3_ml_core::route::Experts;
use std::collections::{BTreeMap, HashMap};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::Semaphore;
use zeroize::Zeroizing;

pub struct Settings {
    pub config_json: String,
    pub redact_json: String,
    /// None = in-memory ledger and no persistence (tests).
    pub data_dir: Option<PathBuf>,
    /// The model files volume (/models); None = <data_dir or temp>/models.
    pub models_dir: Option<PathBuf>,
    pub kek_b64: Option<Zeroizing<String>>,
    pub bootstrap_openrouter: Option<Zeroizing<String>>,
    /// #2524 the c3bot relay bearer of the cap alert (C3ML_ALERT_RELAY_TOKEN); None = the alert is not sent.
    pub alert_token: Option<Zeroizing<String>>,
    pub log: log::Logger,
}

/// #2217 A3 what Cloud SI's on-device tiny specialists read (GET /v1/experts/device): the SAME declared inputs as this
/// gateway's own experts, the prompt-guard rules, the fleet secret patterns (C3ML_REDACT_JSON, `patterns` only) and the
/// meta-gate thresholds, so the phone answers what the gateway answers (route-cases.json binds both).
pub fn device_bundle(redact_json: &str, cfg: &config::Config) -> Result<serde_json::Value, String> {
    let redact: serde_json::Value = serde_json::from_str(redact_json).map_err(|e| format!("C3ML_REDACT_JSON: {e}"))?;
    let guard: serde_json::Value = serde_json::from_str(c3_ml_core::guard::RULES_JSON).map_err(|e| format!("prompt-guard.json: {e}"))?;
    Ok(serde_json::json!({
        "version": 1,
        "prompt_guard": guard,
        "redact": { "patterns": redact.get("patterns").cloned().unwrap_or_else(|| serde_json::json!([])) },
        "meta_gate": serde_json::to_value(&cfg.meta_gate).map_err(|e| e.to_string())?,
    }))
}

pub fn build_state(s: Settings) -> Result<Arc<state::AppState>, String> {
    let cfg = config::Config::parse(&s.config_json)?;
    let rules: SecretRules = serde_json::from_str(&s.redact_json).map_err(|e| format!("C3ML_REDACT_JSON: {e}"))?;
    let device_bundle = device_bundle(&s.redact_json, &cfg)?;
    let redactor = Arc::new(Redactor::new(&rules)?);
    let guard = Arc::new(Guard::from_declaration()?);
    let registry = Registry::declared();
    if let Some(d) = &s.data_dir {
        std::fs::create_dir_all(d).map_err(|e| format!("data dir {}: {e}", d.display()))?;
    }
    let file = |n: &str| s.data_dir.as_ref().map(|d| d.join(n));
    let ledger = match file("ledger.db") {
        Some(p) => ledger::Ledger::open(&p)?,
        None => ledger::Ledger::memory(),
    };
    let kek = match s.kek_b64.as_ref() {
        None => None,
        Some(b) if b.trim().is_empty() => None,
        Some(b) => match keys::parse_kek(b) {
            Ok(k) => Some(k),
            Err(e) => {
                s.log.event("kek_invalid", serde_json::json!({ "error": e }));
                None
            }
        },
    };
    let mut boot = BTreeMap::new();
    if let Some(k) = s.bootstrap_openrouter {
        boot.insert("openrouter".to_string(), k);
    }
    // #2524 optional: not in the vault yet; the owner can also enter it through the admin keys plane.
    if let Some(k) = std::env::var("C3ML_AA_API_KEY").ok().filter(|k| !k.trim().is_empty()) {
        boot.insert("artificialanalysis".to_string(), Zeroizing::new(k));
    }
    let keys = keys::KeyStore::open(kek, file("keys.sealed"), boot);
    if let Some(e) = &keys.load_error {
        s.log.event("key_store_error", serde_json::json!({ "error": e }));
    }
    let classifiers_root = s.data_dir.clone().unwrap_or_else(|| std::env::temp_dir().join(format!("c3ml-{}", util::request_id()))).join("classifiers");
    let admin_http = reqwest::Client::builder().timeout(Duration::from_secs(cfg.admin.timeout_s)).build().map_err(|e| e.to_string())?;
    let st = state::AppState {
        budgets: budgets::Budgets::new(cfg.budgets.clone(), file("budgets.json")),
        switches: switches::Switches::new(cfg.switches.clone(), file("switches.json")),
        upstream: upstream::Upstream::new(&cfg.upstream, file("models-cache.json")),
        experts: Experts { redactor: redactor.clone(), guard: guard.clone(), meta: cfg.meta_gate.clone() },
        classifiers: classifiers::Store::new(classifiers_root, cfg.classifiers.clone()),
        models: models::Models::new(
            s.models_dir.clone().unwrap_or_else(|| s.data_dir.clone().unwrap_or_else(std::env::temp_dir).join("models")),
            cfg.models.min_free_gb,
            cfg.models.idle_unload_s,
            cfg.models.intra_threads,
            cfg.models.max_tokens,
        )
        .with_memory(models::MemoryOptions {
            cpu_arena: cfg.models.cpu_arena,
            memory_pattern: cfg.models.memory_pattern,
            trim_on_unload: cfg.models.trim_on_unload,
            prepacking: cfg.models.prepacking,
        }),
        lanes: state::Lanes {
            interactive: Arc::new(Semaphore::new(cfg.lanes.interactive)),
            bulk: Arc::new(Semaphore::new(cfg.lanes.bulk)),
            interactive_size: cfg.lanes.interactive,
            bulk_size: cfg.lanes.bulk,
            timeout: Duration::from_secs(cfg.lanes.queue_timeout_s),
        },
        admin: state::AdminAuth { verify_url: cfg.admin.verify_url.clone(), cache: Mutex::new(HashMap::new()), ttl: Duration::from_secs(cfg.admin.cache_s), http: admin_http },
        keys,
        ledger,
        redactor,
        guard,
        registry,
        log: s.log,
        started: Instant::now(),
        device_bundle,
        data_dir: s.data_dir,
        scores: tokio::sync::Mutex::new(None),
        alert_token: s.alert_token.filter(|t| !t.trim().is_empty()),
        cfg,
    };
    Ok(Arc::new(st))
}

/// Every route. data/openapi.json documents exactly these (test: openapi_lists_every_route).
pub const ROUTES: &[(&str, &str)] = &[
    ("GET", "/health"),
    ("GET", "/ready"),
    ("GET", "/openapi.json"),
    ("POST", "/v1/chat/completions"),
    ("GET", "/v1/models"),
    ("POST", "/v1/decisions"),
    ("GET", "/v1/key"),
    ("POST", "/v1/route"),
    ("GET", "/v1/experts"),
    ("GET", "/v1/experts/device"),
    ("POST", "/v1/train"),
    ("GET", "/v1/classifiers/{name}/artifact"),
    ("GET", "/v1/usage"),
    ("GET", "/v1/activity"),
    ("GET", "/v1/scores"),
    ("POST", "/v1/embeddings"),
    ("GET", "/v1/experts/models/{id}/file"),
    ("POST", "/v1/admin/models/{id}/pull"),
    ("DELETE", "/v1/admin/models/{id}"),
    ("GET", "/v1/admin/metrics"),
    ("GET", "/v1/admin/keys"),
    ("PUT", "/v1/admin/keys/{provider}"),
    ("DELETE", "/v1/admin/keys/{provider}"),
    ("GET", "/v1/admin/budgets"),
    ("PUT", "/v1/admin/budgets"),
    ("GET", "/v1/admin/switches"),
    ("PUT", "/v1/admin/switches"),
    ("GET", "/v1/admin/ledger"),
    ("POST", "/v1/admin/classifiers/{name}/rollback"),
];

/// Background housekeeping: drop idle model sessions (RAM back; files stay).
pub fn spawn_housekeeping(st: Arc<state::AppState>) {
    // #2217 G4 risk 11 startup self-check: every installed onnx model's tokenizer against the canaries baked at
    // build time, before any call; the result is in /v1/experts, /ready and /v1/admin/metrics.
    let st0 = st.clone();
    tokio::spawn(async move {
        let st1 = st0.clone();
        let checks = tokio::task::spawn_blocking(move || {
            st1.registry.models.iter().filter_map(|e| st1.models.check_tokenizer(e).map(|r| (e.id.clone(), r))).collect::<Vec<_>>()
        })
        .await
        .unwrap_or_default();
        for (id, r) in checks {
            match r {
                Ok(n) => st0.log.event("tokenizer_self_check", serde_json::json!({ "id": id, "ok": true, "canaries": n })),
                Err(why) => st0.log.event("tokenizer_self_check", serde_json::json!({ "id": id, "ok": false, "error": why })),
            }
        }
    });
    tokio::spawn(async move {
        let mut tick = tokio::time::interval(Duration::from_secs(60));
        loop {
            tick.tick().await;
            for id in st.models.unload_idle() {
                st.log.event("model_unloaded", serde_json::json!({ "id": id, "reason": "idle" }));
            }
        }
    });
}

pub fn router(st: Arc<state::AppState>) -> Router {
    Router::new()
        .route("/health", get(api::health))
        .route("/ready", get(api::ready))
        .route("/openapi.json", get(api::openapi))
        .route("/v1/chat/completions", post(chat::chat))
        .route("/v1/models", get(chat::models))
        .route("/v1/decisions", post(chat::decisions))
        .route("/v1/key", get(chat::key))
        .route("/v1/route", post(api::route))
        .route("/v1/experts", get(api::experts))
        .route("/v1/experts/device", get(api::device_bundle))
        .route("/v1/train", post(api::train_handler))
        .route("/v1/classifiers/{name}/artifact", get(api::artifact))
        .route("/v1/usage", get(api::usage))
        .route("/v1/activity", get(api::activity))
        .route("/v1/scores", get(scores::scores))
        .route("/v1/embeddings", post(embed::embeddings))
        .route("/v1/experts/models/{id}/file", get(embed::model_file))
        .route("/v1/admin/models/{id}/pull", post(embed::admin_pull))
        .route("/v1/admin/models/{id}", axum::routing::delete(embed::admin_remove))
        .route("/v1/admin/metrics", get(embed::admin_metrics))
        .route("/v1/admin/keys", get(admin::keys_get))
        .route("/v1/admin/keys/{provider}", put(admin::keys_put).delete(admin::keys_delete))
        .route("/v1/admin/budgets", get(admin::budgets_get).put(admin::budgets_put))
        .route("/v1/admin/switches", get(admin::switches_get).put(admin::switches_put))
        .route("/v1/admin/ledger", get(admin::ledger_recent))
        .route("/v1/admin/classifiers/{name}/rollback", post(admin::classifier_rollback))
        .layer(axum::extract::DefaultBodyLimit::max(64 * 1024 * 1024))
        .with_state(st)
}
