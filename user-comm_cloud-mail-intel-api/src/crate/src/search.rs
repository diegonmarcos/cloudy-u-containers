//! #2214 M6 semantic and hybrid search (module `search_semantic`), default model local.
//!
//! * Text: subject plus the cleaned text body (HTML stripped, quoted replies and the signature
//!   removed). Alerts (mail in the 2B2 folder) are indexed by subject only (decision 6).
//! * Chunks: one chunk up to [`CHUNK_WORDS`] words, then windows of that size overlapping by
//!   [`OVERLAP_WORDS`], at most [`MAX_CHUNKS`] per mail. Words stand in for the plan's 400 / 50
//!   tokens (about 1.33 e5 tokens per word), so a chunk stays inside the model's 512-token window.
//! * Embedding: gateway `/v1/embeddings`, model `local/e5-small` (384 dimensions, 0 USD), with the
//!   `passage: ` and `query: ` prefixes that model expects.
//! * Store: this module's own SQLite file: `docs` (one row per mail: headers and the clean text),
//!   an FTS5 index over it for BM25, and `vectors` (INT8-quantised, one scale per vector, keyed by
//!   model namespace). Queries score the INT8 matrix of the active namespace in memory.
//! * Query: semantic (best chunk per mail by cosine), keyword (BM25) or hybrid (reciprocal rank
//!   fusion of the two), with folder, from and date filters.
//! * Model switch: one namespace per model. A switch builds the new namespace beside the old one
//!   (history re-queued) and only when its queue has drained does it become active; the old
//!   namespace is dropped after that, never before. Paid embedding models are refused while the
//!   spend is 0 USD.

use anyhow::{anyhow, bail, Context, Result};
use rusqlite::{params, Connection, OptionalExtension};
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::time::Duration;

use crate::jmap::Jmap;
use crate::store::ModuleStore;

pub const DEFAULT_MODEL: &str = "local/e5-small";
/// The local models a namespace may be built with (0 USD). Anything else is a paid model.
pub const LOCAL_MODELS: &[&str] = &["local/e5-small", "local/bge-m3"];
pub const CHUNK_WORDS: usize = 300;
pub const OVERLAP_WORDS: usize = 38;
pub const MAX_CHUNKS: usize = 8;
/// Bytes of each text part read from the server.
pub const BODY_BYTES: usize = 16_384;
/// Mails indexed per pass.
pub const INDEX_BATCH: usize = 32;
/// Inputs per embeddings call (the gateway accepts 256).
pub const EMBED_BATCH: usize = 128;
/// Reciprocal rank fusion constant.
pub const RRF_K: f64 = 60.0;
/// Candidates each ranker contributes to the fusion.
pub const FUSE_DEPTH: usize = 100;
/// The service the embeddings are called as (declared in the gateway's build.json).
pub const SERVICE: &str = "mail-search-semantic";

pub fn init(conn: &Connection) -> Result<()> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS docs (email_id TEXT PRIMARY KEY, subject TEXT NOT NULL, sender TEXT NOT NULL,
             received_at TEXT NOT NULL, mailboxes TEXT NOT NULL, body TEXT NOT NULL, subject_only INTEGER NOT NULL);
         CREATE VIRTUAL TABLE IF NOT EXISTS docs_fts USING fts5(email_id UNINDEXED, subject, body);
         CREATE TABLE IF NOT EXISTS vectors (email_id TEXT NOT NULL, ord INTEGER NOT NULL, ns TEXT NOT NULL,
             scale REAL NOT NULL, q BLOB NOT NULL, PRIMARY KEY (email_id, ord, ns));
         CREATE INDEX IF NOT EXISTS vectors_ns ON vectors (ns);",
    )?;
    Ok(())
}

// ── text ────────────────────────────────────────────────────────────────

/// Strip tags and decode the common entities of an HTML part.
pub fn strip_html(html: &str) -> String {
    let mut out = String::with_capacity(html.len());
    let lower = html.to_ascii_lowercase();
    let mut i = 0usize;
    let b = html.as_bytes();
    while i < b.len() {
        if b[i] == b'<' {
            // drop <style> and <script> blocks whole
            let mut skipped = false;
            for tag in ["style", "script"] {
                if lower[i..].starts_with(&format!("<{tag}")) {
                    if let Some(end) = lower[i..].find(&format!("</{tag}>")) {
                        i += end + tag.len() + 3;
                        skipped = true;
                        break;
                    }
                }
            }
            if skipped {
                continue;
            }
            match html[i..].find('>') {
                Some(end) => {
                    let t = &lower[i..i + end];
                    if t.starts_with("<br") || t.starts_with("<p") || t.starts_with("</p") || t.starts_with("<div") || t.starts_with("</div") || t.starts_with("<tr") {
                        out.push('\n');
                    }
                    i += end + 1;
                }
                None => break,
            }
        } else {
            let ch = html[i..].chars().next().unwrap();
            out.push(ch);
            i += ch.len_utf8();
        }
    }
    out.replace("&nbsp;", " ").replace("&amp;", "&").replace("&lt;", "<").replace("&gt;", ">").replace("&quot;", "\"").replace("&#39;", "'")
}

/// Remove quoted replies (`>` lines and everything from an "On ... wrote:" / "-----Original
/// Message-----" header down) and the signature (from a `-- ` line down); collapse whitespace.
pub fn clean_body(text: &str) -> String {
    let mut kept: Vec<&str> = Vec::new();
    for line in text.lines() {
        let t = line.trim();
        if line == "-- " || t == "--" {
            break;
        }
        let l = t.to_ascii_lowercase();
        if l.starts_with("-----original message-----") || (l.starts_with("on ") && l.ends_with("wrote:")) || (l.starts_with("el ") && l.ends_with("escribió:")) {
            break;
        }
        if t.starts_with('>') {
            continue;
        }
        kept.push(t);
    }
    kept.join(" ").split_whitespace().collect::<Vec<_>>().join(" ")
}

/// The chunks of one mail's text: one up to `CHUNK_WORDS` words, then overlapping windows, at most
/// `MAX_CHUNKS`. An empty text has no chunk.
pub fn chunks(text: &str) -> Vec<String> {
    let words: Vec<&str> = text.split_whitespace().collect();
    if words.is_empty() {
        return vec![];
    }
    let step = CHUNK_WORDS - OVERLAP_WORDS;
    let mut out = Vec::new();
    let mut start = 0usize;
    loop {
        let end = (start + CHUNK_WORDS).min(words.len());
        out.push(words[start..end].join(" "));
        if end == words.len() || out.len() == MAX_CHUNKS {
            break;
        }
        start += step;
    }
    out
}

/// One indexed mail.
#[derive(Debug, Clone, PartialEq)]
pub struct Doc {
    pub email_id: String,
    pub subject: String,
    pub sender: String,
    pub received_at: String,
    pub mailboxes: Vec<String>,
    pub body: String,
    pub subject_only: bool,
}

impl Doc {
    /// The text that is chunked: subject first, then the body (none for an alert).
    pub fn text(&self) -> String {
        if self.subject_only || self.body.is_empty() {
            self.subject.clone()
        } else {
            format!("{}. {}", self.subject, self.body)
        }
    }
}

/// A JMAP `Email/get` (with text bodies) into a [`Doc`]. `alert_boxes`: mailbox ids of 2B2.
pub fn doc_of(em: &Value, alert_boxes: &HashSet<String>) -> Option<Doc> {
    let id = em.get("id")?.as_str()?.to_string();
    let mailboxes: Vec<String> = em
        .get("mailboxIds")
        .and_then(Value::as_object)
        .map(|m| m.iter().filter(|(_, v)| v.as_bool() == Some(true)).map(|(k, _)| k.clone()).collect())
        .unwrap_or_default();
    let subject_only = mailboxes.iter().any(|m| alert_boxes.contains(m));
    let mut raw = String::new();
    if !subject_only {
        let values = em.get("bodyValues").and_then(Value::as_object);
        for part in em.get("textBody").and_then(Value::as_array).into_iter().flatten() {
            let Some(pid) = part.get("partId").and_then(Value::as_str) else { continue };
            let Some(v) = values.and_then(|vs| vs.get(pid)).and_then(|v| v.get("value")).and_then(Value::as_str) else { continue };
            let html = part.get("type").and_then(Value::as_str).is_some_and(|t| t.eq_ignore_ascii_case("text/html"));
            raw.push_str(&if html { strip_html(v) } else { v.to_string() });
            raw.push('\n');
        }
    }
    let sender = em
        .get("from")
        .and_then(Value::as_array)
        .and_then(|a| a.first())
        .and_then(|a| a.get("email"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_ascii_lowercase();
    Some(Doc {
        email_id: id,
        subject: em.get("subject").and_then(Value::as_str).unwrap_or("").to_string(),
        sender,
        received_at: em.get("receivedAt").and_then(Value::as_str).unwrap_or("").to_string(),
        mailboxes,
        body: clean_body(&raw),
        subject_only,
    })
}

// ── vectors ─────────────────────────────────────────────────────────────

/// L2-normalise, then INT8 with one scale per vector.
pub fn quantize(v: &[f32]) -> (f32, Vec<i8>) {
    let norm = v.iter().map(|x| x * x).sum::<f32>().sqrt().max(1e-12);
    let unit: Vec<f32> = v.iter().map(|x| x / norm).collect();
    let max = unit.iter().fold(0f32, |m, x| m.max(x.abs())).max(1e-12);
    let scale = max / 127.0;
    (scale, unit.iter().map(|x| (x / scale).round().clamp(-127.0, 127.0) as i8).collect())
}

/// Cosine of a unit query with a quantised unit vector.
pub fn cosine_q(query: &[f32], scale: f32, q: &[i8]) -> f32 {
    query.iter().zip(q).map(|(a, b)| a * (*b as f32)).sum::<f32>() * scale
}

pub fn unit(v: &[f32]) -> Vec<f32> {
    let norm = v.iter().map(|x| x * x).sum::<f32>().sqrt().max(1e-12);
    v.iter().map(|x| x / norm).collect()
}

/// Mails ranked by their best chunk.
pub fn rank_semantic(query: &[f32], rows: &[(String, f32, Vec<i8>)], depth: usize) -> Vec<(String, f32)> {
    let q = unit(query);
    let mut best: HashMap<&str, f32> = HashMap::new();
    for (id, scale, v) in rows {
        let s = cosine_q(&q, *scale, v);
        let e = best.entry(id.as_str()).or_insert(f32::MIN);
        if s > *e {
            *e = s;
        }
    }
    let mut out: Vec<(String, f32)> = best.into_iter().map(|(k, v)| (k.to_string(), v)).collect();
    out.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal).then_with(|| a.0.cmp(&b.0)));
    out.truncate(depth);
    out
}

/// Reciprocal rank fusion of ranked id lists: score = sum 1 / (k + rank), rank from 1.
pub fn rrf(lists: &[Vec<String>], k: f64) -> Vec<(String, f64)> {
    let mut score: BTreeMap<String, f64> = BTreeMap::new();
    for list in lists {
        for (i, id) in list.iter().enumerate() {
            *score.entry(id.clone()).or_default() += 1.0 / (k + (i + 1) as f64);
        }
    }
    let mut out: Vec<(String, f64)> = score.into_iter().collect();
    out.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal).then_with(|| a.0.cmp(&b.0)));
    out
}

/// An FTS5 MATCH expression from free text: every word quoted, ORed (BM25 ranks the overlap).
pub fn fts_query(q: &str) -> Option<String> {
    let words: Vec<String> = q
        .split(|c: char| !c.is_alphanumeric())
        .filter(|w| w.chars().count() >= 2)
        .map(|w| format!("\"{}\"", w.to_lowercase()))
        .collect();
    if words.is_empty() {
        None
    } else {
        Some(words.join(" OR "))
    }
}

// ── index ───────────────────────────────────────────────────────────────

/// Write one mail: its doc row, its FTS row and its vectors in namespace `ns`.
pub fn put_doc(conn: &Connection, d: &Doc, ns: &str, vectors: &[Vec<f32>]) -> Result<()> {
    conn.execute(
        "INSERT INTO docs (email_id, subject, sender, received_at, mailboxes, body, subject_only) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
         ON CONFLICT(email_id) DO UPDATE SET subject = excluded.subject, sender = excluded.sender, received_at = excluded.received_at,
             mailboxes = excluded.mailboxes, body = excluded.body, subject_only = excluded.subject_only",
        params![d.email_id, d.subject, d.sender, d.received_at, d.mailboxes.join(" "), d.body, d.subject_only as i64],
    )?;
    conn.execute("DELETE FROM docs_fts WHERE email_id = ?1", params![d.email_id])?;
    conn.execute("INSERT INTO docs_fts (email_id, subject, body) VALUES (?1, ?2, ?3)", params![d.email_id, d.subject, if d.subject_only { "" } else { d.body.as_str() }])?;
    conn.execute("DELETE FROM vectors WHERE email_id = ?1 AND ns = ?2", params![d.email_id, ns])?;
    for (ord, v) in vectors.iter().enumerate() {
        let (scale, q) = quantize(v);
        let bytes: Vec<u8> = q.iter().map(|x| *x as u8).collect();
        conn.execute("INSERT INTO vectors (email_id, ord, ns, scale, q) VALUES (?1, ?2, ?3, ?4, ?5)", params![d.email_id, ord as i64, ns, scale as f64, bytes])?;
    }
    Ok(())
}

/// Forget a destroyed mail in every namespace.
pub fn drop_doc(conn: &Connection, email_id: &str) -> Result<()> {
    conn.execute("DELETE FROM docs WHERE email_id = ?1", params![email_id])?;
    conn.execute("DELETE FROM docs_fts WHERE email_id = ?1", params![email_id])?;
    conn.execute("DELETE FROM vectors WHERE email_id = ?1", params![email_id])?;
    Ok(())
}

pub fn load_vectors(conn: &Connection, ns: &str) -> Result<Vec<(String, f32, Vec<i8>)>> {
    let mut stmt = conn.prepare("SELECT email_id, scale, q FROM vectors WHERE ns = ?1")?;
    let rows = stmt.query_map(params![ns], |r| {
        let b: Vec<u8> = r.get(2)?;
        Ok((r.get::<_, String>(0)?, r.get::<_, f64>(1)? as f32, b.into_iter().map(|x| x as i8).collect()))
    })?;
    Ok(rows.collect::<Result<Vec<_>, _>>()?)
}

pub fn bm25(conn: &Connection, q: &str, depth: usize) -> Result<Vec<String>> {
    let Some(expr) = fts_query(q) else { return Ok(vec![]) };
    let mut stmt = conn.prepare("SELECT email_id FROM docs_fts WHERE docs_fts MATCH ?1 ORDER BY bm25(docs_fts) LIMIT ?2")?;
    let rows = stmt.query_map(params![expr, depth as i64], |r| r.get::<_, String>(0))?;
    Ok(rows.collect::<Result<Vec<_>, _>>()?)
}

/// The namespaces: (active, building). The active one defaults to [`DEFAULT_MODEL`].
pub fn namespaces(store: &ModuleStore) -> (String, Option<String>) {
    let active = store.get("active_ns").ok().flatten().unwrap_or_else(|| DEFAULT_MODEL.to_string());
    (active, store.get("building_ns").ok().flatten())
}

/// A building namespace whose history has drained becomes active; only then is the old one dropped.
/// Returns the namespace that was retired.
pub fn finish_build(store: &ModuleStore) -> Result<Option<String>> {
    let (active, building) = namespaces(store);
    let Some(next) = building else { return Ok(None) };
    if store.backlog()? > 0 {
        return Ok(None);
    }
    store.set("active_ns", &next)?;
    store.sql().execute("DELETE FROM state WHERE key = 'building_ns'", [])?;
    if active != next {
        store.sql().execute("DELETE FROM vectors WHERE ns = ?1", params![active])?;
    }
    Ok(Some(active))
}

// ── gateway ─────────────────────────────────────────────────────────────

pub struct Embedder {
    http: reqwest::Client,
    base: String,
}

impl Embedder {
    pub fn new(base: &str) -> Result<Self> {
        let http = reqwest::Client::builder()
            .timeout(Duration::from_secs(180))
            .connect_timeout(Duration::from_secs(10))
            .build()
            .context("building the gateway HTTP client")?;
        Ok(Self { http, base: base.trim_end_matches('/').to_string() })
    }

    /// Embed `inputs` (already prefixed) with `model`.
    pub async fn embed(&self, model: &str, inputs: &[String]) -> Result<Vec<Vec<f32>>> {
        if !LOCAL_MODELS.contains(&model) {
            bail!("{model} is a paid embedding model and the spend is 0 USD");
        }
        let resp = self
            .http
            .post(format!("{}/v1/embeddings", self.base))
            .header("x-c3-service", SERVICE)
            .header("x-c3-purpose", "mail-search")
            .json(&json!({ "model": model, "input": inputs }))
            .send()
            .await
            .context("gateway /v1/embeddings")?;
        let status = resp.status();
        let v: Value = resp.json().await.unwrap_or(Value::Null);
        if !status.is_success() {
            bail!("gateway /v1/embeddings returned {status} {}", v.pointer("/error/type").and_then(Value::as_str).unwrap_or(""));
        }
        let mut data: Vec<(usize, Vec<f32>)> = v["data"]
            .as_array()
            .ok_or_else(|| anyhow!("embeddings answer has no data"))?
            .iter()
            .map(|d| {
                let idx = d["index"].as_u64().unwrap_or(0) as usize;
                (idx, d["embedding"].as_array().map(|a| a.iter().filter_map(Value::as_f64).map(|x| x as f32).collect()).unwrap_or_default())
            })
            .collect();
        data.sort_by_key(|(i, _)| *i);
        if data.len() != inputs.len() {
            bail!("embeddings answered {} vectors for {} inputs", data.len(), inputs.len());
        }
        Ok(data.into_iter().map(|(_, v)| v).collect())
    }
}

/// Mailbox ids of the alert folder (taxonomy code 2B2): indexed by subject only.
pub fn alert_boxes(mailboxes: &[crate::jmap::MailboxRow], taxonomy: &Value) -> HashSet<String> {
    let names: HashSet<&str> = taxonomy
        .get("folders")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter(|f| f.get("code").and_then(Value::as_str) == Some("2B2"))
        .filter_map(|f| f.get("name").and_then(Value::as_str))
        .collect();
    mailboxes.iter().filter(|m| names.contains(m.name.as_str())).map(|m| m.id.clone()).collect()
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct IndexReport {
    pub outcome: String,
    pub indexed: usize,
    pub chunks: usize,
    pub gone: usize,
    pub ms: u64,
    pub error: Option<String>,
}

/// Index the oldest queued mails into the active namespace and, while a switch is building, the new
/// one too. A gateway failure stops the pass with the mail still queued.
pub async fn index_queue(jmap: &Jmap, emb: &Embedder, store: &ModuleStore, taxonomy: &Value, batch: usize) -> Result<IndexReport> {
    let t0 = std::time::Instant::now();
    let mut rep = IndexReport::default();
    {
        init(&store.sql())?;
    }
    let ids = store.peek(batch)?;
    if ids.is_empty() {
        if let Some(old) = finish_build(store)? {
            rep.outcome = format!("switched (retired {old})");
        } else {
            rep.outcome = "idle".into();
        }
        return Ok(rep);
    }
    let alerts = alert_boxes(&jmap.mailboxes().await?, taxonomy);
    let emails = jmap.email_get_text(&ids, BODY_BYTES).await?;
    let docs: HashMap<String, Doc> = emails.iter().filter_map(|e| doc_of(e, &alerts)).map(|d| (d.email_id.clone(), d)).collect();
    let (active, building) = namespaces(store);
    let mut spaces = vec![active];
    if let Some(b) = building {
        if b != spaces[0] {
            spaces.push(b);
        }
    }
    let mut done: Vec<String> = Vec::new();
    'mails: for id in &ids {
        let Some(d) = docs.get(id) else {
            drop_doc(&store.sql(), id)?;
            rep.gone += 1;
            done.push(id.clone());
            continue;
        };
        let parts: Vec<String> = chunks(&d.text()).into_iter().map(|c| format!("passage: {c}")).collect();
        let mut per_ns: Vec<(String, Vec<Vec<f32>>)> = Vec::new();
        for ns in &spaces {
            let mut vecs = Vec::new();
            for batch in parts.chunks(EMBED_BATCH) {
                match emb.embed(ns, batch).await {
                    Ok(v) => vecs.extend(v),
                    Err(e) => {
                        rep.error = Some(format!("{e:#}"));
                        break 'mails;
                    }
                }
            }
            per_ns.push((ns.clone(), vecs));
        }
        {
            let conn = store.sql();
            for (ns, vecs) in &per_ns {
                put_doc(&conn, d, ns, vecs)?;
            }
        }
        rep.indexed += 1;
        rep.chunks += parts.len();
        done.push(id.clone());
    }
    store.remove(&done)?;
    rep.ms = t0.elapsed().as_millis() as u64;
    store.bump("indexed", rep.indexed as i64)?;
    store.bump("chunks", rep.chunks as i64)?;
    store.bump("index_ms", rep.ms as i64)?;
    rep.outcome = if rep.error.is_some() { "degraded".into() } else { "indexed".into() };
    Ok(rep)
}

// ── query ───────────────────────────────────────────────────────────────

#[derive(Debug, Clone, Default)]
pub struct Query {
    pub q: String,
    pub mode: String,
    pub folder: Option<String>,
    pub from: Option<String>,
    pub after: Option<String>,
    pub limit: usize,
}

fn passes(conn: &Connection, id: &str, q: &Query) -> Result<Option<Value>> {
    let row = conn
        .query_row(
            "SELECT subject, sender, received_at, mailboxes, body FROM docs WHERE email_id = ?1",
            params![id],
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?, r.get::<_, String>(3)?, r.get::<_, String>(4)?)),
        )
        .optional()?;
    let Some((subject, sender, received_at, boxes, body)) = row else { return Ok(None) };
    if let Some(f) = &q.folder {
        if !boxes.split(' ').any(|b| b == f) {
            return Ok(None);
        }
    }
    if let Some(f) = &q.from {
        if !sender.contains(&f.to_ascii_lowercase()) {
            return Ok(None);
        }
    }
    if let Some(a) = &q.after {
        if received_at.as_str() < a.as_str() {
            return Ok(None);
        }
    }
    let snippet: String = body.chars().take(200).collect();
    Ok(Some(json!({ "email_id": id, "subject": subject, "from": sender, "received_at": received_at, "snippet": snippet })))
}

/// Run a query. Semantic and hybrid need the embedder; keyword does not.
pub async fn search(emb: &Embedder, store: &ModuleStore, q: &Query) -> Result<Value> {
    {
        init(&store.sql())?;
    }
    let limit = q.limit.clamp(1, 100);
    let (active, _) = namespaces(store);
    let mode = if q.mode.is_empty() { "hybrid" } else { q.mode.as_str() };
    let semantic = |v: &[f32]| -> Result<Vec<(String, f32)>> { Ok(rank_semantic(v, &load_vectors(&store.sql(), &active)?, FUSE_DEPTH * 4)) };
    let ranked: Vec<(String, f64)> = match mode {
        "keyword" => {
            let ids = bm25(&store.sql(), &q.q, FUSE_DEPTH * 4)?;
            ids.into_iter().enumerate().map(|(i, id)| (id, 1.0 / (i + 1) as f64)).collect()
        }
        "semantic" | "hybrid" => {
            let qv = emb.embed(&active, &[format!("query: {}", q.q)]).await?.pop().ok_or_else(|| anyhow!("no query vector"))?;
            let sem = semantic(&qv)?;
            if mode == "semantic" {
                sem.into_iter().map(|(id, s)| (id, s as f64)).collect()
            } else {
                let kw = bm25(&store.sql(), &q.q, FUSE_DEPTH)?;
                let sv: Vec<String> = sem.into_iter().take(FUSE_DEPTH).map(|(id, _)| id).collect();
                rrf(&[kw, sv], RRF_K)
            }
        }
        other => bail!("mode is keyword, semantic or hybrid, not {other:?}"),
    };
    let conn = store.sql();
    let mut results = Vec::new();
    for (id, score) in ranked {
        if let Some(mut row) = passes(&conn, &id, q)? {
            row["score"] = json!(score);
            results.push(row);
            if results.len() == limit {
                break;
            }
        }
    }
    Ok(json!({ "mode": mode, "model": active, "results": results }))
}

/// Index size and state for /v1/status.
pub fn index_json(store: &ModuleStore, dir: &std::path::Path, p95_ms: Option<u64>) -> Value {
    let _ = init(&store.sql());
    let (active, building) = namespaces(store);
    let conn = store.sql();
    let count = |sql: &str| -> i64 { conn.query_row(sql, [], |r| r.get(0)).unwrap_or(0) };
    let per_ns: BTreeMap<String, i64> = (|| -> rusqlite::Result<BTreeMap<String, i64>> {
        let mut stmt = conn.prepare("SELECT ns, COUNT(*) FROM vectors GROUP BY ns")?;
        let rows = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)))?;
        let out = rows.collect::<rusqlite::Result<BTreeMap<_, _>>>();
        out
    })()
    .unwrap_or_default();
    let mails = count("SELECT COUNT(*) FROM docs");
    let subject_only = count("SELECT COUNT(*) FROM docs WHERE subject_only = 1");
    drop(conn);
    json!({
        "active_model": active,
        "building_model": building,
        "mails": mails,
        "subject_only_mails": subject_only,
        "chunks_per_model": per_ns,
        "bytes": store.file_bytes(dir),
        "query_p95_ms": p95_ms,
        "beta": true,
    })
}

/// The reindex estimate: every mail in the account, its chunks at the measured rate.
pub fn reindex_estimate(mails: usize, chunks_per_mail: f64, ms_per_chunk: f64, model: &str) -> Value {
    let chunks = (mails as f64 * chunks_per_mail).ceil();
    json!({
        "model": model,
        "mails": mails,
        "chunks_estimate": chunks as u64,
        "seconds_estimate": (chunks * ms_per_chunk / 1000.0).ceil() as u64,
        "cost_usd": 0.0,
        "paid": !LOCAL_MODELS.contains(&model),
    })
}

/// The last query latencies (ms), for the p95 in /v1/status.
pub static QUERY_MS: std::sync::Mutex<Vec<u64>> = std::sync::Mutex::new(Vec::new());

pub fn record_query_ms(ms: u64) {
    let mut v = QUERY_MS.lock().unwrap_or_else(|e| e.into_inner());
    v.push(ms);
    if v.len() > 200 {
        let drop_n = v.len() - 200;
        v.drain(..drop_n);
    }
}

pub fn query_p95() -> Option<u64> {
    p95(&QUERY_MS.lock().unwrap_or_else(|e| e.into_inner()))
}

/// p95 of the recorded query latencies.
pub fn p95(samples: &[u64]) -> Option<u64> {
    if samples.is_empty() {
        return None;
    }
    let mut s = samples.to_vec();
    s.sort_unstable();
    let i = ((s.len() as f64) * 0.95).ceil() as usize;
    Some(s[i.saturating_sub(1).min(s.len() - 1)])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn chunker_golden_cases() {
        assert!(chunks("   ").is_empty());
        assert_eq!(chunks("hello world"), vec!["hello world"]);
        let w = |n: usize| (0..n).map(|i| format!("w{i}")).collect::<Vec<_>>().join(" ");
        assert_eq!(chunks(&w(300)).len(), 1, "exactly one chunk of 300 words");
        let c = chunks(&w(301));
        assert_eq!(c.len(), 2);
        assert!(c[1].starts_with("w262 "), "the second window starts 300 - 38 words in: {}", &c[1][..20]);
        assert!(c[1].ends_with("w300"));
        assert_eq!(chunks(&w(100_000)).len(), MAX_CHUNKS, "at most 8 chunks");
    }

    #[test]
    fn quotes_signatures_and_html_are_cleaned() {
        let t = "Hi Ana,\nthe invoice is attached.\n> old quoted line\nOn Mon, 1 Dec 2026, Bob wrote:\n> more\n";
        assert_eq!(clean_body(t), "Hi Ana, the invoice is attached.");
        assert_eq!(clean_body("Thanks\n-- \nDiego\n+49 123"), "Thanks");
        let h = "<html><style>p{color:red}</style><p>Your&nbsp;order</p><div>is <b>ready</b></div></html>";
        assert_eq!(clean_body(&strip_html(h)), "Your order is ready");
    }

    #[test]
    fn an_alert_is_indexed_by_subject_only() {
        let alerts: HashSet<String> = ["box-alerts".to_string()].into();
        let em = |boxes: &[&str]| json!({ "id": "e1", "subject": "CPU high", "from": [{ "email": "Mon@X.io" }], "receivedAt": "2026-12-01T00:00:00Z",
            "mailboxIds": boxes.iter().map(|b| (b.to_string(), json!(true))).collect::<serde_json::Map<String, Value>>(),
            "textBody": [{ "partId": "1", "type": "text/plain" }], "bodyValues": { "1": { "value": "load 9.9 on host a" } } });
        let d = doc_of(&em(&["inbox", "box-alerts"]), &alerts).unwrap();
        assert!(d.subject_only);
        assert_eq!(d.text(), "CPU high");
        let d = doc_of(&em(&["inbox"]), &alerts).unwrap();
        assert_eq!(d.text(), "CPU high. load 9.9 on host a");
        assert_eq!(d.sender, "mon@x.io");
    }

    #[test]
    fn int8_keeps_the_cosine_order() {
        let a = vec![1.0f32, 0.0, 0.0, 0.2];
        let b = vec![0.6f32, 0.8, 0.0, 0.0];
        let (sa, qa) = quantize(&a);
        let (sb, qb) = quantize(&b);
        let q = unit(&[1.0, 0.1, 0.0, 0.1]);
        assert!(cosine_q(&q, sa, &qa) > cosine_q(&q, sb, &qb));
        assert!((cosine_q(&unit(&a), sa, &qa) - 1.0).abs() < 0.02, "self-similarity survives quantisation");
    }

    /// Ranking on a fixture corpus with a hashed bag-of-words embedder (deterministic, no model).
    fn bow(text: &str) -> Vec<f32> {
        let mut v = vec![0f32; 64];
        for w in text.to_lowercase().split(|c: char| !c.is_alphanumeric()).filter(|w| !w.is_empty()) {
            let h = w.bytes().fold(7u64, |h, b| h.wrapping_mul(31).wrapping_add(b as u64));
            v[(h % 64) as usize] += 1.0;
        }
        v
    }

    #[test]
    fn ranking_on_a_fixture_corpus_and_the_fusion() {
        let corpus = [
            ("m-invoice", "invoice payment due amount euros"),
            ("m-flight", "flight booking confirmed gate boarding"),
            ("m-ci", "build failed workflow pipeline error"),
            ("m-invoice2", "payment reminder invoice overdue"),
        ];
        let rows: Vec<(String, f32, Vec<i8>)> = corpus
            .iter()
            .map(|(id, t)| {
                let (s, q) = quantize(&bow(t));
                (id.to_string(), s, q)
            })
            .collect();
        let r = rank_semantic(&bow("invoice payment"), &rows, 10);
        let top2: HashSet<&str> = r.iter().take(2).map(|(id, _)| id.as_str()).collect();
        assert_eq!(top2, ["m-invoice", "m-invoice2"].into_iter().collect());
        assert_eq!(rank_semantic(&bow("boarding gate flight"), &rows, 1)[0].0, "m-flight");
        // RRF: an id high in both lists wins over one first in a single list
        let f = rrf(&[vec!["a".into(), "b".into(), "c".into()], vec!["b".into(), "d".into(), "a".into()]], RRF_K);
        assert_eq!(f[0].0, "b");
        assert_eq!(f[1].0, "a");
        // Mutant: concatenating the lists (keyword first) instead of fusing ranks puts "a" first.
        let concat: Vec<&str> = vec!["a", "b", "c", "d"];
        assert_ne!(concat[0], f[0].0.as_str(), "the fusion is not the keyword order");
        assert_eq!(fts_query("Invoice, 77!").as_deref(), Some("\"invoice\" OR \"77\""));
        assert_eq!(fts_query("a ."), None);
    }

    #[test]
    fn bm25_and_put_doc_on_a_real_fts5_table() {
        let conn = Connection::open_in_memory().unwrap();
        init(&conn).unwrap();
        let doc = |id: &str, s: &str, b: &str| Doc { email_id: id.into(), subject: s.into(), sender: "a@x.io".into(), received_at: "2026-12-01".into(), mailboxes: vec!["inbox".into()], body: b.into(), subject_only: false };
        put_doc(&conn, &doc("e1", "Invoice 77", "amount due 9 EUR"), "local/e5-small", &[bow("invoice 77 amount due")]).unwrap();
        put_doc(&conn, &doc("e2", "Flight", "gate 12 boarding"), "local/e5-small", &[bow("flight gate")]).unwrap();
        assert_eq!(bm25(&conn, "invoice amount", 10).unwrap(), vec!["e1"]);
        // re-indexing a mail replaces its rows, never duplicates them
        put_doc(&conn, &doc("e1", "Invoice 77", "amount due 9 EUR"), "local/e5-small", &[bow("invoice"), bow("amount")]).unwrap();
        assert_eq!(load_vectors(&conn, "local/e5-small").unwrap().len(), 3);
        assert_eq!(bm25(&conn, "invoice", 10).unwrap(), vec!["e1"]);
        drop_doc(&conn, "e1").unwrap();
        assert!(bm25(&conn, "invoice", 10).unwrap().is_empty());
    }

    #[test]
    fn a_model_switch_keeps_the_old_namespace_until_the_new_one_is_complete() {
        let dir = tempfile::tempdir().unwrap();
        let store = ModuleStore::open(dir.path(), "search_semantic").unwrap();
        init(&store.sql()).unwrap();
        let d = Doc { email_id: "e1".into(), subject: "s".into(), sender: "a@x".into(), received_at: "t".into(), mailboxes: vec![], body: "b".into(), subject_only: false };
        put_doc(&store.sql(), &d, "local/e5-small", &[bow("s b")]).unwrap();
        store.set("building_ns", "local/bge-m3").unwrap();
        store.enqueue(&["e1".into()], 1).unwrap();
        assert_eq!(finish_build(&store).unwrap(), None, "history still queued: the old namespace stays active");
        assert_eq!(namespaces(&store).0, "local/e5-small");
        assert_eq!(load_vectors(&store.sql(), "local/e5-small").unwrap().len(), 1);
        put_doc(&store.sql(), &d, "local/bge-m3", &[bow("s b")]).unwrap();
        store.remove(&["e1".into()]).unwrap();
        assert_eq!(finish_build(&store).unwrap().as_deref(), Some("local/e5-small"));
        assert_eq!(namespaces(&store), ("local/bge-m3".to_string(), None));
        assert!(load_vectors(&store.sql(), "local/e5-small").unwrap().is_empty(), "retired only after the switch");
        assert_eq!(load_vectors(&store.sql(), "local/bge-m3").unwrap().len(), 1);
    }

    #[test]
    fn the_estimate_and_p95() {
        let e = reindex_estimate(1000, 1.5, 10.0, "local/e5-small");
        assert_eq!(e["chunks_estimate"], 1500);
        assert_eq!(e["seconds_estimate"], 15);
        assert_eq!(e["paid"], false);
        assert_eq!(reindex_estimate(1, 1.0, 1.0, "openai/text-embedding-3-small")["paid"], true);
        assert_eq!(p95(&[]), None);
        let s: Vec<u64> = (1..=100).collect();
        assert_eq!(p95(&s), Some(95));
    }
}
