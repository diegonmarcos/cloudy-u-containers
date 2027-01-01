//! The cost ledger (#2217 plan 6.3): SQLite /data/ledger.db, one row per call. Never a prompt, an answer or a key.

use rusqlite::{params, Connection};
use serde::Serialize;
use serde_json::{json, Value};
use std::path::Path;
use std::sync::Mutex;

pub const SCHEMA_VERSION: i64 = 1;

#[derive(Debug, Clone, Serialize, Default)]
pub struct Row {
    pub ts: u64,
    pub request_id: String,
    pub service: String,
    pub purpose: String,
    pub route: String,
    pub provider: String,
    pub model: String,
    pub prompt_tokens: u64,
    pub completion_tokens: u64,
    pub cost_usd: f64,
    pub cost_source: String,
    pub latency_ms: u64,
    pub status: String,
    pub redactions: u64,
    pub media: bool,
    /// #2524 the routing rule applied; the models that failed before this one and their codes (empty = no fallback).
    pub rule: String,
    pub fallback_from: String,
    pub fallback_code: String,
}

pub struct Ledger {
    conn: Mutex<Connection>,
}

impl Ledger {
    pub fn open(path: &Path) -> Result<Ledger, String> {
        let conn = Connection::open(path).map_err(|e| format!("ledger open: {e}"))?;
        Ledger::init(conn)
    }
    pub fn memory() -> Ledger {
        Ledger::init(Connection::open_in_memory().unwrap()).unwrap()
    }
    fn init(conn: Connection) -> Result<Ledger, String> {
        conn.execute_batch(
            "PRAGMA journal_mode=WAL;
             CREATE TABLE IF NOT EXISTS calls(
               id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, request_id TEXT NOT NULL, service TEXT NOT NULL,
               purpose TEXT NOT NULL, route TEXT NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL,
               prompt_tokens INTEGER NOT NULL, completion_tokens INTEGER NOT NULL, cost_usd REAL NOT NULL,
               cost_source TEXT NOT NULL, latency_ms INTEGER NOT NULL, status TEXT NOT NULL,
               redactions INTEGER NOT NULL, media INTEGER NOT NULL);
             CREATE INDEX IF NOT EXISTS calls_ts ON calls(ts);
             CREATE INDEX IF NOT EXISTS calls_service_ts ON calls(service, ts);
             CREATE INDEX IF NOT EXISTS calls_model_ts ON calls(model, ts);
             CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT NOT NULL);",
        )
        .map_err(|e| format!("ledger schema: {e}"))?;
        // #2524 columns added to a ledger that already exists on the volume.
        for col in ["rule", "fallback_from", "fallback_code"] {
            let has: i64 = conn
                .query_row("SELECT COUNT(*) FROM pragma_table_info('calls') WHERE name = ?1", params![col], |r| r.get(0))
                .map_err(|e| format!("ledger columns: {e}"))?;
            if has == 0 {
                conn.execute_batch(&format!("ALTER TABLE calls ADD COLUMN {col} TEXT NOT NULL DEFAULT ''")).map_err(|e| format!("ledger column {col}: {e}"))?;
            }
        }
        conn.execute("INSERT OR IGNORE INTO meta(k, v) VALUES('schema_version', ?1)", params![SCHEMA_VERSION.to_string()])
            .map_err(|e| format!("ledger meta: {e}"))?;
        Ok(Ledger { conn: Mutex::new(conn) })
    }

    pub fn insert(&self, r: &Row) -> Result<(), String> {
        let c = self.conn.lock().map_err(|_| "ledger lock".to_string())?;
        c.execute(
            "INSERT INTO calls(ts, request_id, service, purpose, route, provider, model, prompt_tokens, completion_tokens,
               cost_usd, cost_source, latency_ms, status, redactions, media, rule, fallback_from, fallback_code)
             VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18)",
            params![
                r.ts as i64, r.request_id, r.service, r.purpose, r.route, r.provider, r.model, r.prompt_tokens as i64,
                r.completion_tokens as i64, r.cost_usd, r.cost_source, r.latency_ms as i64, r.status, r.redactions as i64, r.media as i64, r.rule, r.fallback_from, r.fallback_code
            ],
        )
        .map(|_| ())
        .map_err(|e| format!("ledger insert: {e}"))
    }

    /// Spend since `from` (unix) for a scope: "global", "service:<id>" or "model:<slug>".
    pub fn spent(&self, scope: &str, from: u64) -> f64 {
        let c = match self.conn.lock() {
            Ok(c) => c,
            Err(_) => return f64::INFINITY, // fail closed: an unreadable ledger blocks spend
        };
        let q = |sql: &str, p: &dyn rusqlite::ToSql| -> f64 {
            c.query_row(sql, params![from as i64, p], |r| r.get::<_, Option<f64>>(0)).ok().flatten().unwrap_or(0.0)
        };
        if scope == "global" {
            c.query_row("SELECT SUM(cost_usd) FROM calls WHERE ts >= ?1", params![from as i64], |r| r.get::<_, Option<f64>>(0))
                .ok()
                .flatten()
                .unwrap_or(0.0)
        } else if let Some(s) = scope.strip_prefix("service:") {
            q("SELECT SUM(cost_usd) FROM calls WHERE ts >= ?1 AND service = ?2", &s.to_string())
        } else if let Some(m) = scope.strip_prefix("model:") {
            q("SELECT SUM(cost_usd) FROM calls WHERE ts >= ?1 AND model = ?2", &m.to_string())
        } else {
            f64::INFINITY
        }
    }

    pub fn meta(&self, k: &str) -> Option<String> {
        self.conn.lock().ok()?.query_row("SELECT v FROM meta WHERE k = ?1", params![k], |r| r.get(0)).ok()
    }

    /// True when this call wrote `k` (it was not held yet).
    pub fn claim(&self, k: &str, v: &str) -> bool {
        self.conn.lock().map(|c| c.execute("INSERT OR IGNORE INTO meta(k, v) VALUES(?1, ?2)", params![k, v]).map(|n| n == 1).unwrap_or(false)).unwrap_or(false)
    }

    pub fn release(&self, k: &str) {
        if let Ok(c) = self.conn.lock() {
            let _ = c.execute("DELETE FROM meta WHERE k = ?1", params![k]);
        }
    }

    pub fn ok(&self) -> bool {
        self.conn.lock().map(|c| c.query_row("SELECT COUNT(*) FROM meta", [], |r| r.get::<_, i64>(0)).is_ok()).unwrap_or(false)
    }

    /// GET /v1/usage: grouped sums between [from, to).
    pub fn usage(&self, group: &str, from: u64, to: u64) -> Result<Vec<Value>, String> {
        let key = match group {
            "service" => "service",
            "model" => "model",
            "route" => "route",
            "rule" => "rule",
            "day" => "date(ts, 'unixepoch')",
            "service_model" => "service || ' ' || model",
            _ => return Err("group is service, model, day, service_model, route or rule".into()),
        };
        let c = self.conn.lock().map_err(|_| "ledger lock".to_string())?;
        let sql = format!(
            "SELECT {key} AS k, COUNT(*), SUM(cost_usd), SUM(prompt_tokens), SUM(completion_tokens),
                    SUM(CASE WHEN provider = 'local' THEN 1 ELSE 0 END), SUM(CASE WHEN status = 'ok' THEN 0 ELSE 1 END),
                    SUM(redactions), AVG(latency_ms), SUM(CASE WHEN fallback_code = '' THEN 0 ELSE 1 END)
             FROM calls WHERE ts >= ?1 AND ts < ?2 GROUP BY k ORDER BY k"
        );
        let mut st = c.prepare(&sql).map_err(|e| e.to_string())?;
        let rows = st
            .query_map(params![from as i64, to as i64], |r| {
                Ok(json!({
                    group: r.get::<_, String>(0)?,
                    "calls": r.get::<_, i64>(1)?,
                    "cost_usd": r.get::<_, Option<f64>>(2)?.unwrap_or(0.0),
                    "prompt_tokens": r.get::<_, Option<i64>>(3)?.unwrap_or(0),
                    "completion_tokens": r.get::<_, Option<i64>>(4)?.unwrap_or(0),
                    "local_calls": r.get::<_, Option<i64>>(5)?.unwrap_or(0),
                    "not_ok": r.get::<_, Option<i64>>(6)?.unwrap_or(0),
                    "redactions": r.get::<_, Option<i64>>(7)?.unwrap_or(0),
                    "avg_latency_ms": r.get::<_, Option<f64>>(8)?.unwrap_or(0.0),
                    "fallbacks": r.get::<_, Option<i64>>(9)?.unwrap_or(0),
                }))
            })
            .map_err(|e| e.to_string())?;
        rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
    }

    pub fn recent(&self, limit: usize) -> Vec<Value> {
        let c = match self.conn.lock() {
            Ok(c) => c,
            Err(_) => return vec![],
        };
        let mut st = match c.prepare(
            "SELECT ts, request_id, service, purpose, route, provider, model, prompt_tokens, completion_tokens, cost_usd,
                    cost_source, latency_ms, status, redactions, media, rule, fallback_from, fallback_code FROM calls ORDER BY id DESC LIMIT ?1",
        ) {
            Ok(s) => s,
            Err(_) => return vec![],
        };
        st.query_map(params![limit as i64], |r| {
            Ok(json!({
                "ts": r.get::<_, i64>(0)?, "request_id": r.get::<_, String>(1)?, "service": r.get::<_, String>(2)?,
                "purpose": r.get::<_, String>(3)?, "route": r.get::<_, String>(4)?, "provider": r.get::<_, String>(5)?,
                "model": r.get::<_, String>(6)?, "prompt_tokens": r.get::<_, i64>(7)?, "completion_tokens": r.get::<_, i64>(8)?,
                "cost_usd": r.get::<_, f64>(9)?, "cost_source": r.get::<_, String>(10)?, "latency_ms": r.get::<_, i64>(11)?,
                "status": r.get::<_, String>(12)?, "redactions": r.get::<_, i64>(13)?, "media": r.get::<_, i64>(14)? == 1,
                "rule": r.get::<_, String>(15)?, "fallback_from": r.get::<_, String>(16)?, "fallback_code": r.get::<_, String>(17)?,
            }))
        })
        .map(|it| it.filter_map(|x| x.ok()).collect())
        .unwrap_or_default()
    }
}
