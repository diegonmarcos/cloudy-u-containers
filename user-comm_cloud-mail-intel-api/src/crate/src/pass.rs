//! #2214 one pass of the main loop: the change feed of every module, then the knowledge graph build,
//! the semantic index run and tier 1 (train when due, score the queue), each when its switch is on.
//! After each step the module it changed publishes its status snapshot ([`crate::status`]), so
//! `GET /v1/status` always serves the latest complete read and never reads a store itself.

use std::time::Duration;

use crate::api::{publish_all, publish_module, AppState};
use crate::jmap::Jmap;
use crate::search::Embedder;
use crate::tier1::{Gateway, Group};

/// One pass at `now`. The loop in `main` calls it every poll interval.
pub async fn run_pass(st: &AppState, jmap: &Jmap, gateway: &Gateway, embedder: &Embedder, groups: &[Group]) {
    let sw = st.switches.read().await.clone();
    let now = crate::now_epoch();
    let reports = crate::feed::poll_all(jmap, &st.stores, &sw, st.cfg.queue_max, now).await;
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
    // #2214 the feed moved every module's token and queue: every module publishes its snapshot.
    publish_all(st);
    // #2214 M7 the knowledge graph: its queue, then the one-off history backfill, bounded per pass.
    if sw.is_on("search_graph") {
        if let Some(store) = st.stores.get("search_graph") {
            let own = crate::graph::own_domains(&st.cfg.own_domains);
            let budget = Duration::from_secs(crate::graph::PASS_BUDGET_S);
            let no_merge = crate::graph::no_person_merge(&st.cfg.graph_no_person_merge);
            match crate::graph::build_pass_with(jmap, store, &st.taxonomy, &own, &no_merge, budget).await {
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
            publish_module(st, "search_graph");
        }
    }
    // #2214 M6 semantic index: queued mail, a bounded time per pass.
    if sw.is_on("search_semantic") {
        if let Some(store) = st.stores.get("search_semantic") {
            let t0 = std::time::Instant::now();
            loop {
                match crate::search::index_queue(jmap, embedder, store, &st.taxonomy, crate::search::INDEX_BATCH).await {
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
            publish_module(st, "search_semantic");
        }
    }
    // #2214 M4 tier 1: train when due, score the queue, record every decision (M4b: apply when declared).
    if sw.is_on("folders_tier1") {
        if let Some(store) = st.stores.get("folders_tier1") {
            if crate::tier1::train_due(store, now) {
                match crate::tier1::train_cycle(jmap, gateway, store, groups, now).await {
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
                publish_module(st, "folders_tier1");
            }
            // #2214 M4b apply only when build.json declares it and no rollback halted it
            let mode = crate::tier1::effective_mode(st.cfg.tier1_applies(), &st.cfg.tier1_target_precision, store);
            let _ = store.set("mode", crate::tier1::mode_word(st.cfg.tier1_applies(), store));
            let _ = store.set("apply_target", &st.cfg.tier1_target_precision);
            let _ = store.set("apply_min_holdout", &st.cfg.tier1_min_holdout);
            let _ = store.set("apply_daily_cap", &st.cfg.tier1_daily_cap);
            let _ = store.set("apply_ood", if st.cfg.tier1_ood.trim() == "off" { "off" } else { "sender_domain_seen" });
            let _ = store.set("apply_label_cap", &st.cfg.tier1_label_cap);
            let _ = store.set("apply_min_unfiled_n", &st.cfg.tier1_min_unfiled_n);
            let _ = store.set("apply_collapse_min_domains", &st.cfg.tier1_collapse_min_domains);
            let _ = store.set("apply_collapse_max_sd", &st.cfg.tier1_collapse_max_sd);
            match crate::tier1::score_queue_mode(jmap, gateway, store, groups, crate::tier1::SCORE_BATCH, now, &mode).await {
                Ok(r) => {
                    if r.scored > 0 || r.error.is_some() {
                        tracing::info!(
                            "tier1 {}: {} scored={} with_tier0={} agreed={} gone={} written={} not_updated={} skipped={:?} {}",
                            if mode == crate::tier1::Mode::Shadow { "shadow" } else { "apply" },
                            r.outcome, r.scored, r.with_tier0, r.agreed, r.gone, r.written, r.not_updated, r.skipped,
                            r.error.unwrap_or_default()
                        );
                    }
                }
                Err(e) => tracing::warn!("tier1 shadow failed: {e:#}"),
            }
            publish_module(st, "folders_tier1");
        }
    }
}
