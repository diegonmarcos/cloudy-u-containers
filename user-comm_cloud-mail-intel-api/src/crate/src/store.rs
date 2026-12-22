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
             CREATE TABLE IF NOT EXISTS counters (key TEXT PRIMARY KEY, value INTEGER NOT NULL);",
        )?;
        Ok(Self { module: module.to_string(), conn: Mutex::new(conn) })
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Connection> {
        // A poisoned lock means a panic mid-statement; SQLite itself is still
        // consistent (each statement is atomic), so keep serving.
        self.conn.lock().unwrap_or_else(|e| e.into_inner())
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
