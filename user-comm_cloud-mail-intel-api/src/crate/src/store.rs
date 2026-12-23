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
                 tier0 TEXT, decided_at INTEGER NOT NULL);
             CREATE TABLE IF NOT EXISTS tier1_writes (email_id TEXT PRIMARY KEY, keyword TEXT NOT NULL,
                 written_at INTEGER NOT NULL);
             CREATE TABLE IF NOT EXISTS manual_labels (email_id TEXT NOT NULL, axis TEXT NOT NULL,
                 keyword TEXT NOT NULL, labelled_at INTEGER NOT NULL, PRIMARY KEY (email_id, axis));",
        )?;
        // #2214 M4b the apply outcome of a decision; added in place to an M4 database (no rebuild).
        let has_applied: bool = conn
            .prepare("SELECT 1 FROM pragma_table_info('decisions') WHERE name = 'applied'")?
            .exists([])?;
        if !has_applied {
            conn.execute_batch("ALTER TABLE decisions ADD COLUMN applied TEXT;")?;
        }
        // #2214 the sender domain of a decision, for the collapse gate; added in place (no rebuild).
        let has_domain: bool = conn.prepare("SELECT 1 FROM pragma_table_info('decisions') WHERE name = 'from_domain'")?.exists([])?;
        if !has_domain {
            conn.execute_batch("ALTER TABLE decisions ADD COLUMN from_domain TEXT;")?;
        }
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

    /// #2214 M4b the apply outcome of the decision on one mail: `written`, `skip:<reason>`,
    /// `not_updated:<SetError>` or `rolled_back`. Kept apart from [`Self::record_decision`], which
    /// leaves it as it was.
    pub fn set_applied(&self, email_id: &str, outcome: &str) -> Result<()> {
        self.lock().execute("UPDATE decisions SET applied = ?2 WHERE email_id = ?1", params![email_id, outcome])?;
        Ok(())
    }

    pub fn applied(&self, email_id: &str) -> Result<Option<String>> {
        Ok(self
            .lock()
            .query_row("SELECT applied FROM decisions WHERE email_id = ?1", params![email_id], |r| r.get::<_, Option<String>>(0))
            .optional()?
            .flatten())
    }

    /// #2214 M4b apply outcomes: outcome -> mails.
    pub fn applied_counts(&self) -> Result<BTreeMap<String, i64>> {
        let conn = self.lock();
        let mut stmt = conn.prepare("SELECT COALESCE(applied, 'shadow'), COUNT(*) FROM decisions GROUP BY 1 ORDER BY 1")?;
        let rows = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)))?;
        Ok(rows.collect::<Result<BTreeMap<_, _>, _>>()?)
    }

    /// #2214 M4b every keyword tier 1 wrote and has not rolled back (the rollback's worklist).
    pub fn record_write(&self, email_id: &str, keyword: &str, now: i64) -> Result<()> {
        self.lock().execute(
            "INSERT INTO tier1_writes (email_id, keyword, written_at) VALUES (?1, ?2, ?3)
             ON CONFLICT(email_id) DO UPDATE SET keyword = excluded.keyword, written_at = excluded.written_at",
            params![email_id, keyword, now],
        )?;
        Ok(())
    }

    pub fn forget_write(&self, email_id: &str) -> Result<()> {
        self.lock().execute("DELETE FROM tier1_writes WHERE email_id = ?1", params![email_id])?;
        Ok(())
    }

    /// (email id, keyword, written at), oldest first, one page.
    pub fn writes(&self, offset: usize, limit: usize) -> Result<Vec<(String, String, i64)>> {
        let conn = self.lock();
        let mut stmt = conn.prepare("SELECT email_id, keyword, written_at FROM tier1_writes ORDER BY written_at, email_id LIMIT ?1 OFFSET ?2")?;
        let rows = stmt.query_map(params![limit as i64, offset as i64], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    }

    /// #2214 tier 1's confidence distribution per label, split by whether a tier 0 rule files the mail (`filed`) or not
    /// (`unfiled`, where tier 1 would apply and no rule gives ground truth): (n, mean, [<0.5, <0.8, <0.95, >=0.95]).
    pub fn score_distribution(&self) -> Result<BTreeMap<(bool, String), (i64, f64, [i64; 4])>> {
        let conn = self.lock();
        let mut stmt = conn.prepare(
            "SELECT tier0 IS NULL, label, COUNT(*), AVG(confidence),
                    SUM(confidence < 0.5), SUM(confidence >= 0.5 AND confidence < 0.8),
                    SUM(confidence >= 0.8 AND confidence < 0.95), SUM(confidence >= 0.95)
             FROM decisions GROUP BY tier0 IS NULL, label ORDER BY label",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok(((r.get::<_, bool>(0)?, r.get::<_, String>(1)?), (r.get::<_, i64>(2)?, r.get::<_, f64>(3)?, [r.get(4)?, r.get(5)?, r.get(6)?, r.get(7)?])))
        })?;
        Ok(rows.collect::<Result<BTreeMap<_, _>, _>>()?)
    }

    /// #2214 the sender domain of a decision (the collapse gate groups unfiled predictions by it).
    pub fn set_decision_domain(&self, email_id: &str, domain: Option<&str>) -> Result<()> {
        self.lock().execute("UPDATE decisions SET from_domain = ?2 WHERE email_id = ?1", params![email_id, domain.map(str::to_lowercase)])?;
        Ok(())
    }

    /// #2214 per label, tier 1's unfiled predictions (no tier 0 rule): their count, and per sender domain (n, mean
    /// confidence). A decision recorded before domains were kept counts in n under no domain.
    pub fn unfiled_by_domain(&self) -> Result<BTreeMap<String, (usize, Vec<(String, usize, f64)>)>> {
        let conn = self.lock();
        let mut stmt = conn.prepare(
            "SELECT label, from_domain, COUNT(*), AVG(confidence) FROM decisions WHERE tier0 IS NULL GROUP BY label, from_domain ORDER BY label, from_domain",
        )?;
        let rows = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?, r.get::<_, i64>(2)? as usize, r.get::<_, f64>(3)?)))?;
        let mut out: BTreeMap<String, (usize, Vec<(String, usize, f64)>)> = BTreeMap::new();
        for row in rows {
            let (label, dom, n, mean) = row?;
            let e = out.entry(label).or_default();
            e.0 += n;
            if let Some(d) = dom {
                e.1.push((d, n, mean));
            }
        }
        Ok(out)
    }

    /// Tier 1 writes per keyword, and how many since `since`.
    pub fn write_counts(&self, since: i64) -> Result<BTreeMap<String, (i64, i64)>> {
        let conn = self.lock();
        let mut stmt = conn.prepare(
            "SELECT keyword, COUNT(*), SUM(CASE WHEN written_at >= ?1 THEN 1 ELSE 0 END) FROM tier1_writes GROUP BY keyword ORDER BY keyword",
        )?;
        let rows = stmt.query_map(params![since], |r| Ok((r.get::<_, String>(0)?, (r.get::<_, i64>(1)?, r.get::<_, i64>(2)?))))?;
        Ok(rows.collect::<Result<BTreeMap<_, _>, _>>()?)
    }

    /// #2214 M4b a human decision (Refile): one per mail and axis, the latest wins.
    pub fn record_manual(&self, email_id: &str, axis: &str, keyword: &str, now: i64) -> Result<()> {
        self.lock().execute(
            "INSERT INTO manual_labels (email_id, axis, keyword, labelled_at) VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(email_id, axis) DO UPDATE SET keyword = excluded.keyword, labelled_at = excluded.labelled_at",
            params![email_id, axis, keyword, now],
        )?;
        Ok(())
    }

    /// The manual labels of one axis: (email id, keyword), in email id order.
    pub fn manual_labels(&self, axis: &str) -> Result<Vec<(String, String)>> {
        let conn = self.lock();
        let mut stmt = conn.prepare("SELECT email_id, keyword FROM manual_labels WHERE axis = ?1 ORDER BY email_id")?;
        let rows = stmt.query_map(params![axis], |r| Ok((r.get(0)?, r.get(1)?)))?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    }

    /// Manual labels per axis.
    pub fn manual_counts(&self) -> Result<BTreeMap<String, i64>> {
        let conn = self.lock();
        let mut stmt = conn.prepare("SELECT axis, COUNT(*) FROM manual_labels GROUP BY axis ORDER BY axis")?;
        let rows = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)))?;
        Ok(rows.collect::<Result<BTreeMap<_, _>, _>>()?)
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
    fn an_m4_decisions_table_gains_the_apply_column_in_place() {
        let dir = tempfile::tempdir().unwrap();
        {
            let c = Connection::open(dir.path().join("folders_tier1.db")).unwrap();
            c.execute_batch(
                "CREATE TABLE decisions (email_id TEXT PRIMARY KEY, label TEXT NOT NULL, confidence REAL NOT NULL,
                     margin REAL NOT NULL, version INTEGER NOT NULL, tier0 TEXT, decided_at INTEGER NOT NULL);
                 INSERT INTO decisions VALUES ('e1', '1a1', 0.9, 0.5, 2, NULL, 1);",
            )
            .unwrap();
        }
        let s = ModuleStore::open(dir.path(), "folders_tier1").unwrap();
        assert_eq!(s.decision("e1").unwrap().unwrap().label, "1a1", "the M4 decisions are kept");
        assert_eq!(s.applied("e1").unwrap(), None);
        s.set_applied("e1", "written").unwrap();
        // a rescoring replaces the decision but leaves its apply outcome
        let mut d = s.decision("e1").unwrap().unwrap();
        d.confidence = 0.95;
        s.record_decision(&d).unwrap();
        assert_eq!(s.applied("e1").unwrap().as_deref(), Some("written"));
        assert_eq!(s.applied_counts().unwrap().get("written"), Some(&1));
        drop(s);
        let s = ModuleStore::open(dir.path(), "folders_tier1").unwrap();
        assert_eq!(s.applied("e1").unwrap().as_deref(), Some("written"), "a reopen does not migrate twice");
        s.record_write("e1", "$c3s_1a1", 10).unwrap();
        s.record_write("e2", "$c3s_1c1", 20).unwrap();
        assert_eq!(s.write_counts(15).unwrap().get("$c3s_1c1"), Some(&(1, 1)));
        assert_eq!(s.write_counts(15).unwrap().get("$c3s_1a1"), Some(&(1, 0)));
        s.forget_write("e1").unwrap();
        assert_eq!(s.writes(0, 10).unwrap().len(), 1);
        assert!(s.writes(1, 10).unwrap().is_empty());
        s.record_manual("e3", "s", "$c3s_1a1", 1).unwrap();
        s.record_manual("e3", "s", "$c3s_1b2", 2).unwrap();
        assert_eq!(s.manual_labels("s").unwrap(), vec![("e3".to_string(), "$c3s_1b2".to_string())], "the latest refile wins");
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
