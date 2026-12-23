//! #2214 M4b corrections: Cloud Mail's Refile (`POST /v1/feedback`) is a HUMAN decision on one axis
//! of one mail. It is written as the axis keyword plus the axis-scoped manual provenance
//! (`$c3<axis>_m`), which no tier ever overwrites and the jmap-sorter ranks first, and it is kept as a
//! manual label that tier 1 trains on with [`crate::tier1::MANUAL_WEIGHT`] (sender axis).
//!
//! Only a keyword the taxonomy declares is accepted (`folders[].keyword`), so a refile can only name
//! a real folder; the write is the same `$c3`-keyword-only `Email/set` as tier 1's.

use serde::Serialize;
use serde_json::Value;
use std::collections::BTreeMap;

use crate::jmap::Jmap;
use crate::keywords::{parse, plan, Plan, Tier};
use crate::store::ModuleStore;

#[derive(Debug)]
pub enum RefileError {
    /// the keyword is not one the taxonomy declares
    Undeclared(String),
    /// no such mail
    NotFound,
    /// the server refused the patch (its SetError type)
    Refused(String),
    Other(anyhow::Error),
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct RefileOutcome {
    pub email_id: String,
    pub axis: String,
    pub keyword: String,
    pub folder: String,
    /// false when the mail already carried exactly this manual decision
    pub written: bool,
}

/// Refile `email_id` on the axis of `keyword` as a human decision.
pub async fn refile(
    jmap: &Jmap,
    store: &ModuleStore,
    declared: &BTreeMap<String, String>,
    email_id: &str,
    keyword: &str,
    now: i64,
) -> Result<RefileOutcome, RefileError> {
    let kw = keyword.trim().to_ascii_lowercase();
    let Some(folder) = declared.get(&kw).cloned() else { return Err(RefileError::Undeclared(keyword.to_string())) };
    let Some((axis, _)) = parse(&kw) else { return Err(RefileError::Undeclared(keyword.to_string())) };
    let ids = vec![email_id.to_string()];
    let emails = jmap.email_get(&ids, &["keywords"]).await.map_err(RefileError::Other)?;
    let Some(em) = emails.iter().find(|e| e.get("id").and_then(Value::as_str) == Some(email_id)) else {
        return Err(RefileError::NotFound);
    };
    let written = match plan(&crate::keywords::keywords_of(em), &kw, Tier::Manual) {
        Plan::Skip(_) => false,
        Plan::Write(p) => {
            let patches: BTreeMap<String, serde_json::Map<String, Value>> = [(email_id.to_string(), p)].into_iter().collect();
            let out = jmap.email_set_keywords(&patches).await.map_err(RefileError::Other)?;
            if let Some(kind) = out.not_updated.get(email_id) {
                return Err(RefileError::Refused(kind.clone()));
            }
            if !out.updated.iter().any(|i| i == email_id) {
                return Err(RefileError::Refused("no answer for the mail".into()));
            }
            true
        }
    };
    store.record_manual(email_id, &axis, &kw, now).map_err(RefileError::Other)?;
    store.bump("manual_refiles", 1).map_err(RefileError::Other)?;
    Ok(RefileOutcome { email_id: email_id.to_string(), axis, keyword: kw, folder, written })
}
