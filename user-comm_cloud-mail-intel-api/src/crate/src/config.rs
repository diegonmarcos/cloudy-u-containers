//! Runtime configuration, from the environment compose.nix renders out of
//! build.json (never baked into the image).

use std::path::PathBuf;

#[derive(Debug, Clone)]
pub struct Config {
    /// Listen address: the oci-apps WireGuard IP (host network, mesh only).
    pub bind_host: String,
    pub port: u16,
    /// Volume root: one SQLite file per module, switches.json.
    pub data_dir: PathBuf,
    /// Stalwart JMAP base (`https://10.0.0.6:2443`), self-signed on the mesh.
    pub jmap_url: String,
    /// The sorter's mail account. Absent credential = every module `no_credential`.
    pub jmap_user: Option<String>,
    pub jmap_password: Option<String>,
    /// Seconds between change-feed passes.
    pub poll_s: u64,
    /// The declared folder tree (generated, mounted read-only).
    pub taxonomy_path: PathBuf,
    /// Default switch per module (build.json runtime.mail_intel.switches).
    pub switch_defaults_json: String,
    /// Fleet bearer verifier for the writes (PUT /v1/switches): 2xx = allowed.
    pub verify_url: String,
    /// Per-module on-disk queue bound. At the bound the module's token stops
    /// advancing (back-pressure): nothing is dropped, nothing is guessed.
    pub queue_max: usize,
    /// #2214 M4 the C3 ML Routing gateway (mesh, plain HTTP on wg0): every model call goes here.
    pub gateway_url: String,
}

fn env(key: &str) -> Option<String> {
    std::env::var(key).ok().filter(|v| !v.trim().is_empty())
}

impl Config {
    pub fn from_env() -> Self {
        Self {
            bind_host: env("BIND_HOST").unwrap_or_else(|| "127.0.0.1".into()),
            port: env("PORT").and_then(|v| v.parse().ok()).unwrap_or(4193),
            data_dir: PathBuf::from(env("MAIL_INTEL_DATA").unwrap_or_else(|| "/data".into())),
            jmap_url: env("JMAP_URL").unwrap_or_else(|| "https://10.0.0.6:2443".into()),
            jmap_user: env("JMAP_USER"),
            jmap_password: env("JMAP_PASSWORD"),
            poll_s: env("POLL_INTERVAL").and_then(|v| v.parse().ok()).unwrap_or(300),
            taxonomy_path: PathBuf::from(env("TAXONOMY_PATH").unwrap_or_else(|| "/assets/taxonomy.json".into())),
            switch_defaults_json: env("MAIL_INTEL_SWITCHES").unwrap_or_else(|| "{}".into()),
            verify_url: env("VERIFY_URL").unwrap_or_else(|| "http://10.0.0.6:4192/auth".into()),
            queue_max: env("QUEUE_MAX").and_then(|v| v.parse().ok()).unwrap_or(20_000),
            gateway_url: env("GATEWAY_URL").unwrap_or_else(|| "http://10.0.0.6:4190".into()),
        }
    }

    pub fn has_credential(&self) -> bool {
        self.jmap_user.is_some() && self.jmap_password.is_some()
    }
}
