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
        status_cache: Default::default(),
    });

    match (cfg.jmap_user.clone(), cfg.jmap_password.clone()) {
        (Some(user), Some(password)) => {
            let jmap = Jmap::new(&cfg.jmap_url, &user, &password)?;
            let gateway = mail_intel::tier1::Gateway::new(&cfg.gateway_url)?;
            let embedder = mail_intel::search::Embedder::new(&cfg.gateway_url)?;
            let groups = mail_intel::tier1::sender_groups(&state.taxonomy);
            let st = state.clone();
            tokio::spawn(async move {
                loop {
                    let sw = st.switches.read().await.clone();
                    let now = mail_intel::now_epoch();
                    let reports = mail_intel::feed::poll_all(&jmap, &st.stores, &sw, st.cfg.queue_max, now).await;
                    let failed: Vec<String> = reports
                        .iter()
                        .filter_map(|(m, r)| r.error.as_ref().map(|e| format!("{m}: {e}")))
                        .collect();
                    for (m, r) in &reports {
                        if r.outcome != "off" {
                            tracing::info!("feed {m}: {} (+{} queued, {} page(s))", r.outcome, r.enqueued, r.pages);
                        }
                    }
                    *st.jmap_error.write().await = if failed.is_empty() { None } else { Some(failed.join("; ")) };
                    *st.last_pass.write().await = Some((now, reports));
                    // #2214 M7 the knowledge graph: its queue, then the one-off history backfill, bounded per pass.
                    if sw.is_on("search_graph") {
                        if let Some(store) = st.stores.get("search_graph") {
                            let own = mail_intel::graph::own_domains(&st.cfg.own_domains);
                            let budget = Duration::from_secs(mail_intel::graph::PASS_BUDGET_S);
                            let no_merge = mail_intel::graph::no_person_merge(&st.cfg.graph_no_person_merge);
                            match mail_intel::graph::build_pass_with(&jmap, store, &st.taxonomy, &own, &no_merge, budget).await {
                                Ok(r) => {
                                    if r.ingested > 0 || r.backfilled > 0 || r.error.is_some() {
                                        tracing::info!(
                                            "graph: {} ingested={} backfilled={} gone={} backfill_done={} {}ms {}",
                                            r.outcome, r.ingested, r.backfilled, r.gone, r.backfill_done, r.ms, r.error.clone().unwrap_or_default()
                                        );
                                    }
                                }
                                Err(e) => tracing::warn!("graph build failed: {e:#}"),
                            }
                        }
                    }
                    // #2214 M6 semantic index: queued mail, a bounded time per pass.
                    if sw.is_on("search_semantic") {
                        if let Some(store) = st.stores.get("search_semantic") {
                            let t0 = std::time::Instant::now();
                            loop {
                                match mail_intel::search::index_queue(&jmap, &embedder, store, &st.taxonomy, mail_intel::search::INDEX_BATCH).await {
                                    Ok(r) => {
                                        if r.indexed > 0 || r.error.is_some() || r.outcome.starts_with("switched") {
                                            tracing::info!(
                                                "search index: {} indexed={} chunks={} gone={} {}ms {}",
                                                r.outcome, r.indexed, r.chunks, r.gone, r.ms, r.error.clone().unwrap_or_default()
                                            );
                                        }
                                        if r.indexed == 0 || r.error.is_some() || t0.elapsed() > Duration::from_secs(120) {
                                            break;
                                        }
                                    }
                                    Err(e) => {
                                        tracing::warn!("search index failed: {e:#}");
                                        break;
                                    }
                                }
                            }
                        }
                    }
                    // #2214 M4 tier 1: train when due, score the queue, record every decision (M4b: apply when declared).
                    if sw.is_on("folders_tier1") {
                        if let Some(store) = st.stores.get("folders_tier1") {
                            if mail_intel::tier1::train_due(store, now) {
                                match mail_intel::tier1::train_cycle(&jmap, &gateway, store, &groups, now).await {
                                    Ok(o) => tracing::info!(
                                        "tier1 train: {o} ({})",
                                        store.get("last_train_reason").ok().flatten().unwrap_or_default()
                                    ),
                                    Err(e) => {
                                        let _ = store.set("last_train_outcome", "error");
                                        let _ = store.set("last_train_reason", &format!("{e:#}"));
                                        tracing::warn!("tier1 train failed: {e:#}");
                                    }
                                }
                            }
                            // #2214 M4b apply only when build.json declares it and no rollback halted it
                            let mode = mail_intel::tier1::effective_mode(st.cfg.tier1_applies(), &st.cfg.tier1_target_precision, store);
                            let _ = store.set("mode", mail_intel::tier1::mode_word(st.cfg.tier1_applies(), store));
                            let _ = store.set("apply_target", &st.cfg.tier1_target_precision);
                            let _ = store.set("apply_min_holdout", &st.cfg.tier1_min_holdout);
                            let _ = store.set("apply_daily_cap", &st.cfg.tier1_daily_cap);
                            let _ = store.set("apply_ood", if st.cfg.tier1_ood.trim() == "off" { "off" } else { "sender_domain_seen" });
                            let _ = store.set("apply_label_cap", &st.cfg.tier1_label_cap);
                            let _ = store.set("apply_min_unfiled_n", &st.cfg.tier1_min_unfiled_n);
                            let _ = store.set("apply_collapse_min_domains", &st.cfg.tier1_collapse_min_domains);
                            let _ = store.set("apply_collapse_max_sd", &st.cfg.tier1_collapse_max_sd);
                            match mail_intel::tier1::score_queue_mode(&jmap, &gateway, store, &groups, mail_intel::tier1::SCORE_BATCH, now, &mode).await {
                                Ok(r) => {
                                    if r.scored > 0 || r.error.is_some() {
                                        tracing::info!(
                                            "tier1 {}: {} scored={} with_tier0={} agreed={} gone={} written={} not_updated={} skipped={:?} {}",
                                            if mode == mail_intel::tier1::Mode::Shadow { "shadow" } else { "apply" },
                                            r.outcome, r.scored, r.with_tier0, r.agreed, r.gone, r.written, r.not_updated, r.skipped,
                                            r.error.unwrap_or_default()
                                        );
                                    }
                                }
                                Err(e) => tracing::warn!("tier1 shadow failed: {e:#}"),
                            }
                        }
                    }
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
