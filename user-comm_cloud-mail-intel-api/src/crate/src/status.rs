//! #2214 the status snapshots behind `GET /v1/status`.
//!
//! A module's status block (backlog, state token, last run and outcome, counters, and its slice's
//! block: the semantic index, the graph stats, the tier 1 model) is computed from the module's store
//! by the one that just changed it: the main loop after each pass (the change feed, the graph build,
//! the index run, the tier 1 training and scoring) and a handler that changed a store (a rollback, a
//! resume, a refile, a reindex). It is then published here as an immutable snapshot, an `Arc` swapped
//! in one pointer write. `GET /v1/status` reads ONLY the latest snapshots: it takes no store lock at
//! all, so a graph build or a training pass that holds a store for seconds (or a refresh that never
//! returns) can never block it. What can go stale is said: every module reports the `as_of` of its
//! snapshot and its `age_s`, and the status is `stale` when any snapshot is older than
//! [`STALE_AFTER_PASSES`] poll intervals.

use serde_json::Value;
use std::collections::BTreeMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, RwLock};

/// A snapshot older than this many poll intervals makes the status `stale` (a pass is one interval plus
/// its own work: the graph build is bounded by its budget, a training cycle by the gateway's).
pub const STALE_AFTER_PASSES: u64 = 3;

/// One module's published status block. Immutable once published.
#[derive(Debug, Clone)]
pub struct ModuleSnapshot {
    /// Epoch seconds at which the block was read from the store.
    pub as_of: i64,
    /// Publication order: a block read earlier never replaces one read later.
    pub seq: u64,
    /// The block: every per-module status field but `switch` and `health`, which the handler derives
    /// from the live switches and the snapshot's own outcome and token.
    pub block: Value,
}

/// The latest snapshot per module. Readers clone an `Arc` under a lock held for one pointer copy;
/// a writer holds it for one pointer swap. Nothing here ever waits on a module store.
pub struct StatusSnapshots {
    seq: AtomicU64,
    cells: BTreeMap<String, RwLock<Option<Arc<ModuleSnapshot>>>>,
}

impl Default for StatusSnapshots {
    fn default() -> Self {
        Self::new()
    }
}

impl StatusSnapshots {
    pub fn new() -> Self {
        Self {
            seq: AtomicU64::new(0),
            cells: crate::MODULES.iter().map(|m| (m.to_string(), RwLock::new(None))).collect(),
        }
    }

    /// The order ticket of a block about to be read; take it BEFORE reading the store.
    pub fn next_seq(&self) -> u64 {
        self.seq.fetch_add(1, Ordering::SeqCst) + 1
    }

    /// Publish `snap` for `module` unless a block read later is already published. Returns whether it
    /// was published.
    pub fn publish(&self, module: &str, snap: ModuleSnapshot) -> bool {
        let Some(cell) = self.cells.get(module) else { return false };
        let snap = Arc::new(snap);
        let mut cur = cell.write().unwrap_or_else(|e| e.into_inner());
        if cur.as_ref().is_some_and(|c| c.seq > snap.seq) {
            return false;
        }
        *cur = Some(snap);
        true
    }

    /// The latest snapshot of `module` (none before its first publication).
    pub fn latest(&self, module: &str) -> Option<Arc<ModuleSnapshot>> {
        self.cells.get(module).and_then(|c| c.read().unwrap_or_else(|e| e.into_inner()).clone())
    }
}

/// A module's health, from its switch, the credential, the feed's last error and the module's last
/// outcome and state token. The one rule both the snapshot status and [`crate::api::status_json`] use.
pub fn health(on: bool, credential: bool, jmap_error: bool, outcome: Option<&str>, token: bool) -> &'static str {
    if !on {
        "off"
    } else if !credential {
        "no_credential"
    } else if jmap_error || outcome == Some("error") {
        "degraded"
    } else if outcome == Some("resynced") || outcome == Some("backpressure") {
        "degraded"
    } else if token {
        "ok"
    } else {
        "starting"
    }
}
