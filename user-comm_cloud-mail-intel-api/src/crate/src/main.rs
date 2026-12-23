//! cloud-mail-intel-api: serve the API and run the change feed.
//! `--healthcheck URL` is the container healthcheck (no curl in the image).

use anyhow::{Context, Result};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::RwLock;

use mail_intel::api::{router, AppState};
use mail_intel::config::Config;
use mail_intel::jmap::Jmap;
use mail_intel::store::Stores;
use mail_intel::switches::Switches;

#[tokio::main]
async fn main() -> Result<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.first().map(String::as_str) == Some("--healthcheck") {
        let url = args.get(1).cloned().unwrap_or_else(|| "http://127.0.0.1:4193/health".into());
        let ok = reqwest::Client::new()
            .get(&url)
            .timeout(Duration::from_secs(5))
            .send()
            .await
            .map(|r| r.status().is_success())
            .unwrap_or(false);
        std::process::exit(if ok { 0 } else { 1 });
    }

    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info")),
        )
        .with_target(false)
        .init();

    let cfg = Config::from_env();
    let stores = Stores::open(&cfg.data_dir)?;
    let switches = Switches::load(&cfg.data_dir, &cfg.switch_defaults_json)?;
    let taxonomy = match std::fs::read_to_string(&cfg.taxonomy_path) {
        Ok(raw) => serde_json::from_str(&raw).context("taxonomy.json is not JSON")?,
        Err(e) => {
            tracing::warn!("no taxonomy at {}: {e}", cfg.taxonomy_path.display());
            serde_json::json!({ "error": "taxonomy not mounted" })
        }
    };
    let state = Arc::new(AppState {
        cfg: cfg.clone(),
        stores,
        switches: RwLock::new(switches),
        last_pass: RwLock::new(None),
        jmap_error: RwLock::new(None),
        taxonomy,
        http: reqwest::Client::new(),
        status: mail_intel::status::StatusSnapshots::new(),
    });
    // #2214 the first status snapshots, before the API serves: /v1/status never reads a store itself.
    mail_intel::api::publish_all(&state);

    match (cfg.jmap_user.clone(), cfg.jmap_password.clone()) {
        (Some(user), Some(password)) => {
            let jmap = Jmap::new(&cfg.jmap_url, &user, &password)?;
            let gateway = mail_intel::tier1::Gateway::new(&cfg.gateway_url)?;
            let embedder = mail_intel::search::Embedder::new(&cfg.gateway_url)?;
            let groups = mail_intel::tier1::sender_groups(&state.taxonomy);
            let st = state.clone();
            tokio::spawn(async move {
                loop {
                    // #2214 one pass; each module publishes its status snapshot as its step ends.
                    mail_intel::pass::run_pass(&st, &jmap, &gateway, &embedder, &groups).await;
                    tokio::time::sleep(Duration::from_secs(st.cfg.poll_s.max(10))).await;
                }
            });
        }
        _ => tracing::warn!("no JMAP credential (JMAP_USER / JMAP_PASSWORD): every module reports no_credential"),
    }

    let addr = format!("{}:{}", cfg.bind_host, cfg.port);
    let listener = tokio::net::TcpListener::bind(&addr).await.with_context(|| format!("binding {addr}"))?;
    tracing::info!("cloud-mail-intel-api listening on {addr}");
    axum::serve(listener, router(state)).await?;
    Ok(())
}
