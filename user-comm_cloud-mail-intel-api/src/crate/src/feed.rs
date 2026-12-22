//! The per-module JMAP change feed.
//!
//! Each module keeps its OWN `Email` state token. A pass, for every module
//! that is switched on:
//!
//! * no token yet: record the account's CURRENT state and enqueue nothing (a
//!   new module starts from now; history is an explicit, estimated job of its
//!   own, `POST /v1/reindex`, never an implicit rescan);
//! * a token: page through `Email/changes` and enqueue every created or updated
//!   id, advancing the token page by page (a crash mid-way resumes there);
//! * `cannotCalculateChanges`: the server lost that history. The module
//!   records the gap (`gaps` counter, health `degraded`), re-anchors on the
//!   current state and says so; it does not guess and does not rescan;
//! * the on-disk queue at its bound: the token stops advancing (back-pressure),
//!   so nothing is dropped; the changes are read once the queue drains.
//!
//! A module that is OFF is not touched, so turning it on later catches up from
//! its own token without a rescan.

use anyhow::Result;
use std::collections::BTreeMap;

use crate::jmap::{ChangesError, Jmap};
use crate::store::{ModuleStore, Stores};
use crate::switches::Switches;

/// `Email/changes` page size.
pub const PAGE: usize = 500;

#[derive(Debug, Clone, Default, PartialEq, serde::Serialize)]
pub struct ModuleReport {
    /// `initialized` | `caught_up` | `backpressure` | `resynced` | `off` | `error`
    pub outcome: String,
    pub enqueued: usize,
    pub pages: usize,
    pub error: Option<String>,
}

/// One pass of one module.
pub async fn poll_module(jmap: &Jmap, store: &ModuleStore, queue_max: usize, now: i64) -> Result<ModuleReport> {
    let mut rep = ModuleReport::default();
    let Some(mut since) = store.email_state()? else {
        let state = jmap.email_state().await?;
        store.set_email_state(&state)?;
        store.bump("initialized", 1)?;
        rep.outcome = "initialized".into();
        return Ok(rep);
    };
    loop {
        if store.backlog()? >= queue_max {
            store.bump("backpressure", 1)?;
            rep.outcome = "backpressure".into();
            return Ok(rep);
        }
        match jmap.email_changes(&since, PAGE).await? {
            Ok(page) => {
                let mut ids: Vec<String> = page.created.clone();
                ids.extend(page.updated.iter().cloned());
                rep.enqueued += store.enqueue(&ids, now)?;
                rep.pages += 1;
                store.set_email_state(&page.new_state)?;
                store.bump("changes", (page.created.len() + page.updated.len()) as i64)?;
                since = page.new_state;
                if !page.has_more {
                    rep.outcome = "caught_up".into();
                    return Ok(rep);
                }
            }
            Err(ChangesError::CannotCalculate) => {
                let state = jmap.email_state().await?;
                store.set_email_state(&state)?;
                store.bump("gaps", 1)?;
                store.set("last_gap_at", &now.to_string())?;
                rep.outcome = "resynced".into();
                return Ok(rep);
            }
            Err(ChangesError::Other(e)) => {
                rep.outcome = "error".into();
                rep.error = Some(e);
                return Ok(rep);
            }
        }
    }
}

/// One pass of every module. A module's failure is its own: the others run.
pub async fn poll_all(jmap: &Jmap, stores: &Stores, switches: &Switches, queue_max: usize, now: i64) -> BTreeMap<String, ModuleReport> {
    let mut out = BTreeMap::new();
    for m in crate::MODULES {
        let Some(store) = stores.get(m) else { continue };
        let rep = if !switches.is_on(m) {
            ModuleReport { outcome: "off".into(), ..Default::default() }
        } else {
            match poll_module(jmap, store, queue_max, now).await {
                Ok(r) => r,
                Err(e) => ModuleReport { outcome: "error".into(), error: Some(format!("{e:#}")), ..Default::default() },
            }
        };
        if rep.outcome != "off" {
            let _ = store.set("last_run", &now.to_string());
            let _ = store.set("last_outcome", &rep.outcome);
            if let Some(e) = &rep.error {
                let _ = store.set("last_error", e);
            }
        }
        out.insert(m.to_string(), rep);
    }
    out
}
