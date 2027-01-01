//! Shared state, the two concurrency lanes and the admin bearer check.

use crate::budgets::Budgets;
use crate::classifiers::Store;
use crate::config::Config;
use crate::errors::ApiError;
use crate::keys::KeyStore;
use crate::ledger::{Ledger, Row};
use crate::log::Logger;
use crate::switches::Switches;
use crate::upstream::Upstream;
use c3_ml_core::guard::Guard;
use c3_ml_core::pii::Redactor;
use c3_ml_core::registry::Registry;
use c3_ml_core::route::Experts;
use serde_json::json;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::{OwnedSemaphorePermit, Semaphore};

pub struct Lanes {
    pub interactive: Arc<Semaphore>,
    pub bulk: Arc<Semaphore>,
    pub interactive_size: usize,
    pub bulk_size: usize,
    pub timeout: Duration,
}

#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Lane {
    Interactive,
    Bulk,
}

impl Lanes {
    pub async fn acquire(&self, lane: Lane) -> Result<OwnedSemaphorePermit, ApiError> {
        let (sem, name) = match lane {
            Lane::Interactive => (self.interactive.clone(), "interactive"),
            Lane::Bulk => (self.bulk.clone(), "bulk"),
        };
        match tokio::time::timeout(self.timeout, sem.acquire_owned()).await {
            Ok(Ok(p)) => Ok(p),
            _ => Err(ApiError::LaneBusy(name)),
        }
    }
}

pub struct AdminAuth {
    pub verify_url: String,
    pub cache: Mutex<HashMap<[u8; 32], (Instant, bool)>>,
    pub ttl: Duration,
    pub http: reqwest::Client,
}

impl AdminAuth {
    /// Fail closed: only a 2xx from the fleet verifier admits; no answer is 503, anything else 401.
    pub async fn check(&self, authorization: Option<&str>) -> Result<(), ApiError> {
        let token = match authorization.and_then(|h| h.strip_prefix("Bearer ")).map(|t| t.trim()) {
            Some(t) if !t.is_empty() => t.to_string(),
            _ => return Err(ApiError::Unauthorized),
        };
        let digest: [u8; 32] = Sha256::digest(token.as_bytes()).into();
        if let Some((at, ok)) = self.cache.lock().unwrap().get(&digest) {
            if at.elapsed() < self.ttl {
                return if *ok { Ok(()) } else { Err(ApiError::Unauthorized) };
            }
        }
        let r = self.http.get(&self.verify_url).header("Authorization", format!("Bearer {token}")).send().await;
        let ok = match r {
            Ok(resp) if resp.status().is_success() => true,
            Ok(resp) if resp.status().as_u16() == 503 || resp.status().is_server_error() => return Err(ApiError::AuthUnavailable),
            Ok(_) => false,
            Err(_) => return Err(ApiError::AuthUnavailable),
        };
        let mut c = self.cache.lock().unwrap();
        if c.len() > 1024 {
            c.clear();
        }
        c.insert(digest, (Instant::now(), ok));
        if ok { Ok(()) } else { Err(ApiError::Unauthorized) }
    }
}

pub struct AppState {
    pub cfg: Config,
    pub log: Logger,
    pub ledger: Ledger,
    pub budgets: Budgets,
    pub switches: Switches,
    pub keys: KeyStore,
    pub upstream: Upstream,
    pub redactor: Arc<Redactor>,
    pub guard: Arc<Guard>,
    pub experts: Experts,
    pub registry: Registry,
    pub classifiers: Store,
    pub models: crate::models::Models,
    pub lanes: Lanes,
    pub admin: AdminAuth,
    pub started: Instant,
    pub data_dir: Option<std::path::PathBuf>,
    /// GET /v1/experts/device (#2217 A3), built once at start from the same inputs as the experts.
    pub device_bundle: serde_json::Value,
    /// #2524 the last good GET /v1/scores answer and when it was read.
    pub scores: tokio::sync::Mutex<Option<(Instant, serde_json::Value)>>,
    /// #2524 the c3bot relay bearer of the cap alert.
    pub alert_token: Option<zeroize::Zeroizing<String>>,
}

impl AppState {
    pub fn service_ids(&self) -> Vec<String> {
        self.cfg.services.keys().cloned().collect()
    }
    pub fn expert_ids(&self) -> Vec<String> {
        self.registry.models.iter().map(|e| e.id.clone()).collect()
    }

    /// The ledger row and its stdout twin (the same fields, for the log shipper).
    pub fn record(self: &Arc<Self>, row: &Row) {
        if let Err(e) = self.ledger.insert(row) {
            self.log.event("ledger_error", json!({ "error": e, "request_id": row.request_id }));
        }
        self.log.event("call", serde_json::to_value(row).unwrap_or_default());
        if row.cost_usd > 0.0 {
            crate::alert::check(self);
        }
    }
}
