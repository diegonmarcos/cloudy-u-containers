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
    /// #2214 M4b tier 1 mode (build.json runtime.mail_intel.tier1.mode): `shadow` records decisions
    /// in the module DB only; `apply` also writes the sender keyword (`$c3s_<code>` + `$c3s_t1`) of a
    /// decision that clears the calibrated threshold. Anything else reads as `shadow`.
    pub tier1_mode: String,
    /// #2214 M4b the held-out precision tier 1 must reach to auto-apply: a key of the trainer's
    /// `threshold_for_precision` (`0.95`).
    pub tier1_target_precision: String,
    /// #2214 the minimum hold-out mails per label before tier 1 may write it (build.json tier1.min_holdout).
    pub tier1_min_holdout: String,
    /// #2214 the daily cap on tier 1 keyword writes; at it apply pauses for the UTC day (build.json tier1.daily_write_cap).
    pub tier1_daily_cap: String,
    /// #2214 out-of-distribution abstention (tier1.ood: sender_domain_seen | off), the per-label daily cap and the
    /// collapse gate (tier1.label_daily_write_cap, min_unfiled_n, collapse_min_domains, collapse_max_sd).
    pub tier1_ood: String,
    pub tier1_label_cap: String,
    pub tier1_min_unfiled_n: String,
    pub tier1_collapse_min_domains: String,
    pub tier1_collapse_max_sd: String,
    /// #2214 M7 the owner's mail domains (build.json runtime.mail_intel.own_domains), comma-separated:
    /// a thread whose last message is from one of them is `awaiting_them`, else `awaiting_me`.
    pub own_domains: String,
    /// #2214 the local-part patterns of notification-style addresses that never become a person (build.json
    /// runtime.mail_intel.graph.no_person_merge), comma-separated.
    pub graph_no_person_merge: String,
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
            tier1_mode: env("TIER1_MODE").unwrap_or_else(|| "shadow".into()),
            tier1_target_precision: env("TIER1_TARGET_PRECISION").unwrap_or_else(|| "0.95".into()),
            tier1_min_holdout: env("TIER1_MIN_HOLDOUT").unwrap_or_else(|| crate::tier1::DEFAULT_MIN_HOLDOUT.to_string()),
            tier1_daily_cap: env("TIER1_DAILY_WRITE_CAP").unwrap_or_else(|| crate::tier1::DEFAULT_DAILY_CAP.to_string()),
            tier1_ood: env("TIER1_OOD").unwrap_or_else(|| "sender_domain_seen".into()),
            tier1_label_cap: env("TIER1_LABEL_DAILY_WRITE_CAP").unwrap_or_else(|| crate::tier1::DEFAULT_LABEL_DAILY_CAP.to_string()),
            tier1_min_unfiled_n: env("TIER1_MIN_UNFILED_N").unwrap_or_else(|| crate::tier1::DEFAULT_MIN_UNFILED_N.to_string()),
            tier1_collapse_min_domains: env("TIER1_COLLAPSE_MIN_DOMAINS").unwrap_or_else(|| crate::tier1::DEFAULT_COLLAPSE_MIN_DOMAINS.to_string()),
            tier1_collapse_max_sd: env("TIER1_COLLAPSE_MAX_SD").unwrap_or_else(|| crate::tier1::DEFAULT_COLLAPSE_MAX_SD.to_string()),
            own_domains: env("OWN_DOMAINS").unwrap_or_else(|| "diegonmarcos.com".into()),
            graph_no_person_merge: env("GRAPH_NO_PERSON_MERGE").unwrap_or_default(),
        }
    }

    /// Is tier 1 declared to write keywords? Only the exact word `apply` turns it on.
    pub fn tier1_applies(&self) -> bool {
        self.tier1_mode.trim() == "apply"
    }

    pub fn has_credential(&self) -> bool {
        self.jmap_user.is_some() && self.jmap_password.is_some()
    }
}
