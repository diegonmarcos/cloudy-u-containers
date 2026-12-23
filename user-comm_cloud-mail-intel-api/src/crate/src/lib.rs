//! #2214 Mail Intelligence service (`cloud-mail-intel-api`).
//!
//! M3 is the skeleton the later slices plug into: four independently
//! switchable modules, each with its OWN SQLite file and its OWN JMAP state
//! token, fed from `Email/changes` so a module that was off catches up without a
//! rescan; the switches; `GET /v1/status`; `GET /v1/taxonomy` (the declared tree,
//! generated from the mail rules data). It holds no model key: every model call
//! of the later slices goes to the C3 ML Routing gateway (#2217).
//!
//! It never files mail. ML decisions become JMAP keywords (M4b, [`keywords`]) and the
//! Stalwart jmap-sorter stays the one writer of mailbox membership: the service's only
//! mailbox write is a `$c3`-keyword-only `Email/set` ([`jmap::Jmap::email_set_keywords`]).

pub mod api;
pub mod auth;
pub mod config;
pub mod feed;
pub mod feedback;
pub mod graph;
pub mod jmap;
pub mod keywords;
pub mod store;
pub mod switches;
pub mod search;
pub mod status;
pub mod pass;
pub mod tier1;

/// The four modules, in display order. Each is one tokio task, one SQLite file,
/// one switch and one failure boundary.
pub const MODULES: &[&str] = &["folders_tier1", "folders_tier2", "search_semantic", "search_graph"];

/// Seconds since the Unix epoch.
pub fn now_epoch() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}
