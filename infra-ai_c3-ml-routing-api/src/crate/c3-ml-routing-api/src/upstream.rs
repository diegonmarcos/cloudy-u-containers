//! The OpenRouter client: one reqwest client (rustls), the public model catalogue cached for models_ttl_s (in memory
//! and in /data/models-cache.json, so a restart or an upstream outage still prices calls and serves GET /v1/models).

use crate::config::Upstream as Decl;
use crate::errors::ApiError;
use serde_json::Value;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::RwLock;

pub struct Upstream {
    pub http: reqwest::Client,
    pub base: String,
    ttl: Duration,
    cache: RwLock<Option<(Instant, Arc<Value>)>>,
    cache_path: Option<PathBuf>,
}

impl Upstream {
    pub fn new(d: &Decl, cache_path: Option<PathBuf>) -> Upstream {
        let http = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(d.connect_timeout_s))
            .timeout(Duration::from_secs(d.timeout_s))
            .user_agent("c3-ml-routing-api/0.1")
            .build()
            .expect("http client");
        let disk = cache_path.as_ref().and_then(|p| std::fs::read(p).ok()).and_then(|b| serde_json::from_slice::<Value>(&b).ok());
        // A disk copy counts as stale (refreshed on first use) but is served if the upstream is down.
        let cache = disk.map(|v| (Instant::now() - Duration::from_secs(d.models_ttl_s + 1), Arc::new(v)));
        Upstream { http, base: d.openrouter_base.trim_end_matches('/').to_string(), ttl: Duration::from_secs(d.models_ttl_s), cache: RwLock::new(cache), cache_path }
    }

    pub fn url(&self, path: &str) -> String {
        format!("{}{}", self.base, path)
    }

    pub async fn catalogue(&self) -> Result<Arc<Value>, ApiError> {
        if let Some((at, v)) = self.cache.read().await.as_ref() {
            if at.elapsed() < self.ttl {
                return Ok(v.clone());
            }
        }
        let fetched = async {
            let r = self.http.get(self.url("/v1/models")).send().await.map_err(|e| ApiError::UpstreamError { status: 0, message: transport(&e) })?;
            let st = r.status().as_u16();
            if !(200..300).contains(&st) {
                return Err(ApiError::UpstreamError { status: st, message: "model catalogue".into() });
            }
            r.json::<Value>().await.map_err(|_| ApiError::UpstreamError { status: st, message: "model catalogue is not JSON".into() })
        }
        .await;
        match fetched {
            Ok(v) if v.get("data").map(|d| d.is_array()).unwrap_or(false) => {
                let v = Arc::new(v);
                if let Some(p) = &self.cache_path {
                    let tmp = p.with_extension("json.tmp");
                    if std::fs::write(&tmp, serde_json::to_vec(&*v).unwrap_or_default()).is_ok() {
                        let _ = std::fs::rename(&tmp, p);
                    }
                }
                *self.cache.write().await = Some((Instant::now(), v.clone()));
                Ok(v)
            }
            Ok(_) => self.stale_or(ApiError::UpstreamError { status: 200, message: "model catalogue has no data array".into() }).await,
            Err(e) => self.stale_or(e).await,
        }
    }

    async fn stale_or(&self, e: ApiError) -> Result<Arc<Value>, ApiError> {
        match self.cache.read().await.as_ref() {
            Some((_, v)) => Ok(v.clone()),
            None => Err(e),
        }
    }

    /// USD per token (prompt, completion) from the catalogue, when it prices the model.
    pub async fn price(&self, model: &str) -> Option<(f64, f64)> {
        let cat = self.catalogue().await.ok()?;
        let m = cat["data"].as_array()?.iter().find(|m| m["id"].as_str() == Some(model))?;
        let f = |k: &str| m["pricing"][k].as_str().and_then(|s| s.parse::<f64>().ok()).or_else(|| m["pricing"][k].as_f64());
        // #2390: router models are priced -1 ("varies"); a negative price would estimate under every cap.
        Some((f("prompt")?, f("completion")?)).filter(|(p, c)| *p >= 0.0 && *c >= 0.0)
    }
}

/// A transport error described without its URL (never leaks a query string or a host detail it should not).
pub fn transport(e: &reqwest::Error) -> String {
    if e.is_timeout() {
        "timeout".into()
    } else if e.is_connect() {
        "connect failed".into()
    } else if e.is_body() || e.is_decode() {
        "body error".into()
    } else {
        "transport error".into()
    }
}
