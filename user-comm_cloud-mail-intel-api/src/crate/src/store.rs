//! One SQLite file per module (`<data>/<module>.db`): its JMAP state token, its
//! bounded on-disk work queue and its counters. Separate files are separate
//! failure boundaries: a corrupt or locked index never stops another module.

use anyhow::{Context, Result};
use rusqlite::{params, Connection, OptionalExtension};
use std::collections::BTreeMap;
use std::path::Path;
use std::sync::Mutex;

pub struct ModuleStore {
    pub module: String,
    conn: Mutex<Connection>,
}

impl ModuleStore {
    pub fn open(dir: &Path, module: &str) -> Result<Self> {
        std::fs::create_dir_all(dir).with_context(|| format!("creating {}", dir.display()))?;
        let path = dir.join(format!("{module}.db"));
        let conn = Connection::open(&path).with_context(|| format!("opening {}", path.display()))?;
        conn.execute_batch(
            "PRAGMA journal_mode=WAL;
             CREATE TABLE IF NOT EXISTS state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
             CREATE TABLE IF NOT EXISTS queue (email_id TEXT PRIMARY KEY, enqueued_at INTEGER NOT NULL);
             CREATE TABLE IF NOT EXISTS counters (key TEXT PRIMARY KEY, value INTEGER NOT NULL);
             CREATE TABLE IF NOT EXISTS decisions (email_id TEXT PRIMARY KEY, label TEXT NOT NULL,
                 confidence REAL NOT NULL, margin REAL NOT NULL, version INTEGER NOT NULL,
                 tier0 TEXT, decided_at INTEGER NOT NULL);",
        )?;
        Ok(Self { module: module.to_string(), conn: Mutex::new(conn) })
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Connection> {
        // A poisoned lock means a panic mid-statement; SQLite itself is still
        // consistent (each statement is atomic), so keep serving.
        self.conn.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// The module's own connection, for the tables of its slice (the search index of M6, the graph of
    /// M7). Same file, same failure boundary.
    pub fn sql(&self) -> std::sync::MutexGuard<'_, Connection> {
        self.lock()
    }

    /// Size of the module's SQLite file (and its WAL), bytes.
    pub fn file_bytes(&self, dir: &Path) -> u64 {
        ["db", "db-wal"]
            .iter()
            .filter_map(|ext| std::fs::metadata(dir.join(format!("{}.{ext}", self.module))).ok())
            .map(|m| m.len())
            .sum()
    }

    pub fn get(&self, key: &str) -> Result<Option<String>> {
        Ok(self
            .lock()
            .query_row("SELECT value FROM state WHERE key = ?1", params![key], |r| r.get(0))
            .optional()?)
    }

    pub fn set(&self, key: &str, value: &str) -> Result<()> {
        self.lock().execute(
            "INSERT INTO state (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![key, value],
        )?;
        Ok(())
    }

    /// The JMAP `Email` state this module has consumed up to.
    pub fn email_state(&self) -> Result<Option<String>> {
        self.get("email_state")
    }

    pub fn set_email_state(&self, state: &str) -> Result<()> {
        self.set("email_state", state)
    }

    /// Enqueue ids (idempotent: a mail changed twice is queued once). Returns
    /// how many were new.
    pub fn enqueue(&self, ids: &[String], now: i64) -> Result<usize> {
        let mut conn = self.lock();
        let tx = conn.transaction()?;
        let mut added = 0usize;
        {
            let mut stmt = tx.prepare("INSERT OR IGNORE INTO queue (email_id, enqueued_at) VALUES (?1, ?2)")?;
            for id in ids {
                added += stmt.execute(params![id, now])?;
            }
        }
        tx.commit()?;
        Ok(added)
    }

    pub fn backlog(&self) -> Result<usize> {
        let n: i64 = self.lock().query_row("SELECT COUNT(*) FROM queue", [], |r| r.get(0))?;
        Ok(n as usize)
    }

    /// Oldest-first ids, for the module worker of a later slice.
    pub fn peek(&self, limit: usize) -> Result<Vec<String>> {
        let conn = self.lock();
        let mut stmt = conn.prepare("SELECT email_id FROM queue ORDER BY enqueued_at, email_id LIMIT ?1")?;
        let rows = stmt.query_map(params![limit as i64], |r| r.get::<_, String>(0))?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    }

    /// Drop handled ids from the queue (the worker of a slice, after recording its result).
    pub fn remove(&self, ids: &[String]) -> Result<usize> {
        let mut conn = self.lock();
        let tx = conn.transaction()?;
        let mut n = 0usize;
        {
            let mut stmt = tx.prepare("DELETE FROM queue WHERE email_id = ?1")?;
            for id in ids {
                n += stmt.execute(params![id])?;
            }
        }
        tx.commit()?;
        Ok(n)
    }

    /// #2214 M4 record (or replace) the module's decision for one mail. In shadow this table is the
    /// ONLY place a tier 1 decision goes.
    pub fn record_decision(&self, d: &Decision) -> Result<()> {
        self.lock().execute(
            "INSERT INTO decisions (email_id, label, confidence, margin, version, tier0, decided_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
             ON CONFLICT(email_id) DO UPDATE SET label = excluded.label, confidence = excluded.confidence,
                 margin = excluded.margin, version = excluded.version, tier0 = excluded.tier0,
                 decided_at = excluded.decided_at",
            params![d.email_id, d.label, d.confidence, d.margin, d.version as i64, d.tier0, d.decided_at],
        )?;
        Ok(())
    }

    pub fn decision(&self, email_id: &str) -> Result<Option<Decision>> {
        Ok(self
            .lock()
            .query_row(
                "SELECT email_id, label, confidence, margin, version, tier0, decided_at FROM decisions WHERE email_id = ?1",
                params![email_id],
                |r| {
                    Ok(Decision {
                        email_id: r.get(0)?,
                        label: r.get(1)?,
                        confidence: r.get(2)?,
                        margin: r.get(3)?,
                        version: r.get::<_, i64>(4)? as u64,
                        tier0: r.get(5)?,
                        decided_at: r.get(6)?,
                    })
                },
            )
            .optional()?)
    }

    /// #2214 M4 shadow agreement per tier 0 folder: label -> (decided, of which tier 1 agrees).
    /// Only mail a rule already files (a tier 0 label) is counted.
    pub fn agreement(&self) -> Result<BTreeMap<String, (i64, i64)>> {
        let conn = self.lock();
        let mut stmt = conn.prepare(
            "SELECT tier0, COUNT(*), SUM(CASE WHEN label = tier0 THEN 1 ELSE 0 END) FROM decisions
             WHERE tier0 IS NOT NULL GROUP BY tier0 ORDER BY tier0",
        )?;
        let rows = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, (r.get::<_, i64>(1)?, r.get::<_, i64>(2)?))))?;
        Ok(rows.collect::<Result<BTreeMap<_, _>, _>>()?)
    }

    pub fn bump(&self, key: &str, by: i64) -> Result<()> {
        self.lock().execute(
            "INSERT INTO counters (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = value + excluded.value",
            params![key, by],
        )?;
        Ok(())
    }

    pub fn counters(&self) -> Result<BTreeMap<String, i64>> {
        let conn = self.lock();
        let mut stmt = conn.prepare("SELECT key, value FROM counters ORDER BY key")?;
        let rows = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)))?;
        Ok(rows.collect::<Result<BTreeMap<_, _>, _>>()?)
    }
}

/// #2214 M4 one module decision about one mail.
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
pub struct Decision {
    pub email_id: String,
    pub label: String,
    pub confidence: f64,
    pub margin: f64,
    pub version: u64,
    /// The sender group tier 0 filed it under, when a rule did (agreement is measured on these).
    pub tier0: Option<String>,
    pub decided_at: i64,
}

/// Every module's store, opened once at start.
pub struct Stores {
    pub modules: BTreeMap<String, ModuleStore>,
}

impl Stores {
    pub fn open(dir: &Path) -> Result<Self> {
        let mut modules = BTreeMap::new();
        for m in crate::MODULES {
            modules.insert(m.to_string(), ModuleStore::open(dir, m)?);
        }
        Ok(Self { modules })
    }

    pub fn get(&self, module: &str) -> Option<&ModuleStore> {
        self.modules.get(module)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn state_queue_and_counters_survive_a_reopen() {
        let dir = tempfile::tempdir().unwrap();
        {
            let s = ModuleStore::open(dir.path(), "search_graph").unwrap();
            assert_eq!(s.email_state().unwrap(), None);
            s.set_email_state("s42").unwrap();
            assert_eq!(s.enqueue(&["a".into(), "b".into(), "a".into()], 1).unwrap(), 2);
            s.bump("changes", 3).unwrap();
            s.bump("changes", 2).unwrap();
        }
        let s = ModuleStore::open(dir.path(), "search_graph").unwrap();
        assert_eq!(s.email_state().unwrap().as_deref(), Some("s42"));
        assert_eq!(s.backlog().unwrap(), 2);
        assert_eq!(s.peek(10).unwrap(), vec!["a".to_string(), "b".to_string()]);
        assert_eq!(s.counters().unwrap().get("changes"), Some(&5));
    }

    #[test]
    fn each_module_has_its_own_file() {
        let dir = tempfile::tempdir().unwrap();
        let st = Stores::open(dir.path()).unwrap();
        st.get("folders_tier1").unwrap().set_email_state("x").unwrap();
        assert_eq!(st.get("search_semantic").unwrap().email_state().unwrap(), None);
        for m in crate::MODULES {
            assert!(dir.path().join(format!("{m}.db")).exists(), "{m}.db");
        }
    }
}
