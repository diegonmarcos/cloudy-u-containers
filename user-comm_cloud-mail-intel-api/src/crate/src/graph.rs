//! #2214 M7 the knowledge graph (module `search_graph`), built deterministically from JMAP headers
//! alone (`From`, `To`, `Cc`, `Message-ID`, `In-Reply-To`, `threadId`, mailboxes): no body, no
//! model, 0 USD, and it works with every other module off.
//!
//! Nodes: `address`, `person` (an address's display name), `domain`, `thread`, `message`, `folder`
//! (the declared code a mailbox maps to). Edges, directed as read:
//!
//! | edge | from -> to | |
//! |---|---|---|
//! | `sent` | address -> message | |
//! | `to`, `cc` | message -> address | received |
//! | `replied_to` | message -> message | by `In-Reply-To`, resolved in either arrival order |
//! | `in_thread` | message -> thread | |
//! | `filed_as` | message -> folder | replaced when the mail moves |
//! | `at` | address -> domain | |
//! | `uses` | person -> address | |
//! | `introduced` | address -> address | the sender of the first message of a thread that a recipient appears in, when that sender was already in the thread |
//!
//! Two tables (nodes, edges) plus a message sidecar for thread listings. Ingest is idempotent (a mail
//! queued twice adds nothing). The history is read once by a BACKFILL cursor (oldest first, apart
//! from the change-feed queue, so it never back-pressures the feed); after that the feed's queue
//! keeps the graph current.
//!
//! Walks are breadth-first over the indexed edge lookups with a depth cap ([`MAX_DEPTH`]) and a
//! fan-out cap per node ([`FANOUT`]): a recursive SQL query over an undirected edge set has no such
//! cap and explodes on a hub (one domain with 30,000 mails at depth 3).

use anyhow::{Context, Result};
use rusqlite::{params, Connection, OptionalExtension};
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};

use crate::jmap::{Jmap, MailboxRow};
use crate::store::ModuleStore;

/// Mails read per JMAP call.
pub const GRAPH_BATCH: usize = 500;
/// Deepest walk a caller may ask for.
pub const MAX_DEPTH: usize = 3;
/// Deepest path search (a person-to-person path passes through messages: 2 hops per mail).
pub const MAX_PATH_DEPTH: usize = 6;
/// Edges followed per node and hop.
pub const FANOUT: usize = 200;
/// Nodes visited per walk at most.
pub const VISIT_CAP: usize = 5000;
/// #2214 bumped when the ingest changes what it derives (2: no person merge across notification-style addresses): a
/// running service re-reads its history once, idempotently (edges are keyed, nodes are upserted).
pub const GRAPH_EPOCH: &str = "2";
/// #2214 the declared default of build.json runtime.mail_intel.graph.no_person_merge (GRAPH_NO_PERSON_MERGE): an address
/// whose local part contains one of these is automated, and its display name (often the account holder's own, as on
/// GitHub notifications) never makes it a person, so it can never join a sender to the owner.
pub const DEFAULT_NO_PERSON_MERGE: &[&str] =
    &["noreply", "no-reply", "no_reply", "donotreply", "do-not-reply", "do_not_reply", "notification", "notify", "mailer-daemon", "bounce", "postmaster"];

/// The no-merge patterns from `GRAPH_NO_PERSON_MERGE` (comma-separated), lowercase; empty means the declared default.
pub fn no_person_merge(raw: &str) -> Vec<String> {
    let v: Vec<String> = raw.split(',').map(|s| s.trim().to_lowercase()).filter(|s| !s.is_empty()).collect();
    if v.is_empty() { DEFAULT_NO_PERSON_MERGE.iter().map(|s| s.to_string()).collect() } else { v }
}

/// Is `addr` a notification-style address (its local part contains a no-merge pattern)?
pub fn is_automated(addr: &str, patterns: &[String]) -> bool {
    let local = addr.rsplit_once('@').map(|(l, _)| l).unwrap_or(addr).to_lowercase();
    patterns.iter().any(|p| !p.is_empty() && local.contains(p.as_str()))
}
/// Seconds of building per pass.
pub const PASS_BUDGET_S: u64 = 60;
/// What the graph reads of a mail: headers only.
pub const PROPS: &[&str] = &["from", "to", "cc", "messageId", "inReplyTo", "threadId", "receivedAt", "subject", "mailboxIds"];

pub const NODE_KINDS: &[&str] = &["address", "person", "domain", "thread", "message", "folder"];
pub const EDGE_KINDS: &[&str] = &["sent", "to", "cc", "replied_to", "in_thread", "filed_as", "at", "uses", "introduced"];

pub fn init(conn: &Connection) -> Result<()> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS g_nodes (id INTEGER PRIMARY KEY, kind TEXT NOT NULL, key TEXT NOT NULL,
             label TEXT NOT NULL DEFAULT '', UNIQUE (kind, key));
         CREATE TABLE IF NOT EXISTS g_edges (src INTEGER NOT NULL, dst INTEGER NOT NULL, kind TEXT NOT NULL,
             email_id TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (src, kind, dst, email_id)) WITHOUT ROWID;
         CREATE INDEX IF NOT EXISTS g_edges_dst ON g_edges (dst, kind);
         CREATE INDEX IF NOT EXISTS g_edges_mail ON g_edges (email_id, kind);
         CREATE TABLE IF NOT EXISTS g_messages (email_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL,
             message_id TEXT, in_reply_to TEXT, subject TEXT NOT NULL, received_at INTEGER NOT NULL,
             from_addr TEXT NOT NULL, own INTEGER NOT NULL);
         CREATE INDEX IF NOT EXISTS g_messages_mid ON g_messages (message_id);
         CREATE INDEX IF NOT EXISTS g_messages_irt ON g_messages (in_reply_to);
         CREATE INDEX IF NOT EXISTS g_messages_thread ON g_messages (thread_id, received_at);",
    )
    .context("creating the graph tables")?;
    Ok(())
}

/// `2026-12-23T01:02:03Z` (or with a numeric offset / fraction) -> Unix seconds.
pub fn parse_utc(s: &str) -> Option<i64> {
    let b = s.as_bytes();
    if b.len() < 19 || b[4] != b'-' || b[7] != b'-' || (b[10] != b'T' && b[10] != b't' && b[10] != b' ') {
        return None;
    }
    let n = |r: std::ops::Range<usize>| s.get(r)?.parse::<i64>().ok();
    let (y, mo, d, h, mi, se) = (n(0..4)?, n(5..7)?, n(8..10)?, n(11..13)?, n(14..16)?, n(17..19)?);
    if !(1..=12).contains(&mo) || !(1..=31).contains(&d) || h > 23 || mi > 59 || se > 60 {
        return None;
    }
    // days from civil (Howard Hinnant)
    let y2 = if mo <= 2 { y - 1 } else { y };
    let era = y2.div_euclid(400);
    let yoe = y2 - era * 400;
    let mp = (mo + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    let mut t = days * 86_400 + h * 3600 + mi * 60 + se;
    let mut rest = &s[19..];
    if let Some(r) = rest.strip_prefix('.') {
        rest = r.trim_start_matches(|c: char| c.is_ascii_digit());
    }
    match rest.as_bytes().first() {
        None | Some(b'Z') | Some(b'z') => {}
        Some(sign @ (b'+' | b'-')) => {
            let oh = rest.get(1..3)?.parse::<i64>().ok()?;
            let om = rest.get(4..6).or_else(|| rest.get(3..5))?.parse::<i64>().ok()?;
            let off = oh * 3600 + om * 60;
            t -= if *sign == b'+' { off } else { -off };
        }
        _ => return None,
    }
    Some(t)
}

/// One address of a JMAP `EmailAddress[]`: (lowercase email, display name).
fn addrs(em: &Value, field: &str) -> Vec<(String, String)> {
    em.get(field)
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(|x| {
                    let e = x.get("email")?.as_str()?.trim().to_ascii_lowercase();
                    if !e.contains('@') {
                        return None;
                    }
                    let name = x.get("name").and_then(Value::as_str).unwrap_or("").trim().to_string();
                    Some((e, name))
                })
                .collect()
        })
        .unwrap_or_default()
}

fn first_str(em: &Value, field: &str) -> Option<String> {
    match em.get(field)? {
        Value::Array(a) => a.first()?.as_str().map(|s| s.trim().to_string()),
        Value::String(s) => Some(s.trim().to_string()),
        _ => None,
    }
    .filter(|s| !s.is_empty())
}

/// mailbox id -> declared folder code: a mailbox named as a taxonomy folder, or a sender tag under a
/// sender group (filed as its group).
pub fn folder_codes(mailboxes: &[MailboxRow], taxonomy: &Value) -> HashMap<String, String> {
    let mut code_of_name: HashMap<&str, (&str, bool)> = HashMap::new();
    if let Some(a) = taxonomy.get("folders").and_then(Value::as_array) {
        for f in a {
            if let (Some(n), Some(c)) = (f.get("name").and_then(Value::as_str), f.get("code").and_then(Value::as_str)) {
                let group = f.get("kind").and_then(Value::as_str) == Some("sender-group");
                code_of_name.insert(n, (c, group));
            }
        }
    }
    let mut out = HashMap::new();
    let mut group_of_box: HashMap<&str, &str> = HashMap::new();
    for m in mailboxes {
        if let Some((c, group)) = code_of_name.get(m.name.as_str()) {
            out.insert(m.id.clone(), c.to_string());
            if *group {
                group_of_box.insert(m.id.as_str(), *c);
            }
        }
    }
    for m in mailboxes {
        if out.contains_key(&m.id) {
            continue;
        }
        if let Some(c) = m.parent_id.as_deref().and_then(|p| group_of_box.get(p)) {
            out.insert(m.id.clone(), c.to_string());
        }
    }
    out
}

fn node(conn: &Connection, kind: &str, key: &str, label: &str) -> Result<i64> {
    conn.execute(
        "INSERT INTO g_nodes (kind, key, label) VALUES (?1, ?2, ?3)
         ON CONFLICT(kind, key) DO UPDATE SET label = CASE WHEN excluded.label != '' THEN excluded.label ELSE g_nodes.label END",
        params![kind, key, label],
    )?;
    Ok(conn.query_row("SELECT id FROM g_nodes WHERE kind = ?1 AND key = ?2", params![kind, key], |r| r.get(0))?)
}

fn edge(conn: &Connection, src: i64, kind: &str, dst: i64, email_id: &str, at: i64) -> Result<()> {
    conn.execute(
        "INSERT OR IGNORE INTO g_edges (src, dst, kind, email_id, at) VALUES (?1, ?2, ?3, ?4, ?5)",
        params![src, dst, kind, email_id, at],
    )?;
    Ok(())
}

fn domain_of(addr: &str) -> &str {
    addr.rsplit_once('@').map(|(_, d)| d).unwrap_or("")
}

/// Is `addr` one of the owner's (its domain or a parent domain of it is in `own`)?
pub fn is_own(addr: &str, own: &[String]) -> bool {
    let d = domain_of(addr);
    own.iter().any(|o| d == o || d.ends_with(&format!(".{o}")))
}

/// Add one mail to the graph. Idempotent; a mail that moved has its `filed_as` edges replaced.
/// Returns false for a row without an id or thread.
pub fn ingest(conn: &mut Connection, em: &Value, folders: &HashMap<String, String>, own: &[String]) -> Result<bool> {
    let defaults: Vec<String> = DEFAULT_NO_PERSON_MERGE.iter().map(|s| s.to_string()).collect();
    ingest_with(conn, em, folders, own, &defaults)
}

/// [`ingest`] with the declared no-merge patterns.
pub fn ingest_with(conn: &mut Connection, em: &Value, folders: &HashMap<String, String>, own: &[String], no_merge: &[String]) -> Result<bool> {
    let Some(id) = em.get("id").and_then(Value::as_str) else { return Ok(false) };
    let Some(thread) = em.get("threadId").and_then(Value::as_str) else { return Ok(false) };
    let at = em.get("receivedAt").and_then(Value::as_str).and_then(parse_utc).unwrap_or(0);
    let subject = em.get("subject").and_then(Value::as_str).unwrap_or("").to_string();
    let mid = first_str(em, "messageId");
    let irt = first_str(em, "inReplyTo");
    let from = addrs(em, "from");
    let from_addr = from.first().map(|(e, _)| e.clone()).unwrap_or_default();
    let own_flag = !from_addr.is_empty() && is_own(&from_addr, own);
    let tx = conn.transaction()?;
    tx.execute(
        "INSERT INTO g_messages (email_id, thread_id, message_id, in_reply_to, subject, received_at, from_addr, own)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
         ON CONFLICT(email_id) DO UPDATE SET thread_id = excluded.thread_id, message_id = excluded.message_id,
             in_reply_to = excluded.in_reply_to, subject = excluded.subject, received_at = excluded.received_at,
             from_addr = excluded.from_addr, own = excluded.own",
        params![id, thread, mid, irt, subject, at, from_addr, own_flag as i64],
    )?;
    let m = node(&tx, "message", id, &subject)?;
    let t = node(&tx, "thread", thread, "")?;
    edge(&tx, m, "in_thread", t, id, at)?;
    tx.execute("DELETE FROM g_edges WHERE email_id = ?1 AND kind = 'filed_as'", params![id])?;
    let mut codes: Vec<&String> = em
        .get("mailboxIds")
        .and_then(Value::as_object)
        .map(|o| o.iter().filter(|(_, on)| on.as_bool().unwrap_or(false)).filter_map(|(b, _)| folders.get(b)).collect())
        .unwrap_or_default();
    codes.sort();
    codes.dedup();
    for c in codes {
        let f = node(&tx, "folder", c, "")?;
        edge(&tx, m, "filed_as", f, id, at)?;
    }
    let address = |e: &str, name: &str| -> Result<i64> {
        let a = node(&tx, "address", e, name)?;
        let d = domain_of(e);
        if !d.is_empty() {
            let dn = node(&tx, "domain", d, "")?;
            edge(&tx, a, "at", dn, "", 0)?;
        }
        if is_automated(e, no_merge) {
            // #2214 a notification address is no one's: drop a merge an earlier ingest made
            tx.execute("DELETE FROM g_edges WHERE kind = 'uses' AND dst = ?1", params![a])?;
        } else if !name.is_empty() && !name.eq_ignore_ascii_case(e) {
            let p = node(&tx, "person", &name.to_lowercase(), name)?;
            edge(&tx, p, "uses", a, "", 0)?;
        }
        Ok(a)
    };
    let mut senders: Vec<i64> = Vec::new();
    for (e, n) in &from {
        let a = address(e, n)?;
        edge(&tx, a, "sent", m, id, at)?;
        senders.push(a);
    }
    let mut recipients: Vec<i64> = Vec::new();
    for field in ["to", "cc"] {
        for (e, n) in addrs(em, field) {
            let a = address(&e, &n)?;
            edge(&tx, m, field, a, id, at)?;
            recipients.push(a);
        }
    }
    // replied_to, in either arrival order
    if let Some(irt) = &irt {
        let parent: Option<String> = tx
            .query_row("SELECT email_id FROM g_messages WHERE message_id = ?1 AND email_id != ?2 LIMIT 1", params![irt, id], |r| r.get(0))
            .optional()?;
        if let Some(p) = parent {
            let pn = node(&tx, "message", &p, "")?;
            edge(&tx, m, "replied_to", pn, id, at)?;
        }
    }
    if let Some(mid) = &mid {
        let children: Vec<(String, i64)> = {
            let mut st = tx.prepare("SELECT email_id, received_at FROM g_messages WHERE in_reply_to = ?1 AND email_id != ?2")?;
            let rows = st.query_map(params![mid, id], |r| Ok((r.get(0)?, r.get(1)?)))?;
            rows.collect::<Result<Vec<_>, _>>()?
        };
        for (c, cat) in children {
            let cn = node(&tx, "message", &c, "")?;
            edge(&tx, cn, "replied_to", m, &c, cat)?;
        }
    }
    // introduced: earlier participants of the thread
    let prior: HashSet<i64> = {
        let mut st = tx.prepare(
            "SELECT CASE WHEN e.kind = 'sent' THEN e.src ELSE e.dst END FROM g_messages gm
             JOIN g_edges e ON e.email_id = gm.email_id AND e.kind IN ('sent', 'to', 'cc')
             WHERE gm.thread_id = ?1 AND gm.received_at < ?2 AND gm.email_id != ?3",
        )?;
        let rows = st.query_map(params![thread, at, id], |r| r.get::<_, i64>(0))?;
        rows.collect::<Result<HashSet<_>, _>>()?
    };
    if !prior.is_empty() {
        for s in senders.iter().filter(|s| prior.contains(*s)) {
            for r in recipients.iter().filter(|r| !prior.contains(*r) && **r != *s) {
                edge(&tx, *s, "introduced", *r, id, at)?;
            }
        }
    }
    tx.commit()?;
    Ok(true)
}

/// What one build pass did.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct GraphReport {
    pub outcome: String,
    pub ingested: usize,
    pub gone: usize,
    pub backfilled: usize,
    pub backfill_done: bool,
    pub ms: u64,
    pub error: Option<String>,
}

/// The owner's domains, from `OWN_DOMAINS` (comma-separated).
pub fn own_domains(raw: &str) -> Vec<String> {
    raw.split(',').map(|s| s.trim().to_ascii_lowercase()).filter(|s| !s.is_empty()).collect()
}

fn ingest_all(store: &ModuleStore, emails: &[Value], folders: &HashMap<String, String>, own: &[String], no_merge: &[String]) -> Result<usize> {
    let mut conn = store.sql();
    init(&conn)?;
    let mut n = 0usize;
    for em in emails {
        if ingest_with(&mut conn, em, folders, own, no_merge)? {
            n += 1;
        }
    }
    Ok(n)
}

/// One pass: drain the change-feed queue, then advance the backfill cursor, within `budget`.
pub async fn build_pass(jmap: &Jmap, store: &ModuleStore, taxonomy: &Value, own: &[String], budget: std::time::Duration) -> Result<GraphReport> {
    let defaults: Vec<String> = DEFAULT_NO_PERSON_MERGE.iter().map(|s| s.to_string()).collect();
    build_pass_with(jmap, store, taxonomy, own, &defaults, budget).await
}

/// [`build_pass`] with the declared no-merge patterns. A store built by an earlier [`GRAPH_EPOCH`] re-reads its history once.
pub async fn build_pass_with(jmap: &Jmap, store: &ModuleStore, taxonomy: &Value, own: &[String], no_merge: &[String], budget: std::time::Duration) -> Result<GraphReport> {
    if store.get("graph_epoch")?.as_deref() != Some(GRAPH_EPOCH) {
        store.set("graph_backfill", "pos:0")?;
        store.set("graph_epoch", GRAPH_EPOCH)?;
    }
    let t0 = std::time::Instant::now();
    let mut rep = GraphReport::default();
    {
        let conn = store.sql();
        init(&conn)?;
    }
    let folders = folder_codes(&jmap.mailboxes().await?, taxonomy);
    // 1. the queue (new and changed mail)
    while t0.elapsed() < budget {
        let ids = store.peek(GRAPH_BATCH)?;
        if ids.is_empty() {
            break;
        }
        let emails = match jmap.email_get(&ids, PROPS).await {
            Ok(e) => e,
            Err(e) => {
                rep.error = Some(format!("{e:#}"));
                break;
            }
        };
        let n = ingest_all(store, &emails, &folders, own, no_merge)?;
        rep.ingested += n;
        rep.gone += ids.len().saturating_sub(emails.len());
        store.remove(&ids)?;
    }
    // 2. the history, oldest first, once
    let mut state = store.get("graph_backfill")?.unwrap_or_else(|| "pos:0".into());
    while rep.error.is_none() && t0.elapsed() < budget {
        let Some(pos) = state.strip_prefix("pos:").and_then(|p| p.parse::<usize>().ok()) else { break };
        let ids = match jmap.email_query_page(json!({}), pos, GRAPH_BATCH, true).await {
            Ok(i) => i,
            Err(e) => {
                rep.error = Some(format!("{e:#}"));
                break;
            }
        };
        if ids.is_empty() {
            state = format!("done:{}", crate::now_epoch());
            store.set("graph_backfill", &state)?;
            // persons left without an address (an earlier merge across a notification address) go
            store.sql().execute("DELETE FROM g_nodes WHERE kind = 'person' AND id NOT IN (SELECT src FROM g_edges WHERE kind = 'uses')", [])?;
            break;
        }
        let emails = match jmap.email_get(&ids, PROPS).await {
            Ok(e) => e,
            Err(e) => {
                rep.error = Some(format!("{e:#}"));
                break;
            }
        };
        rep.backfilled += ingest_all(store, &emails, &folders, own, no_merge)?;
        state = format!("pos:{}", pos + ids.len());
        store.set("graph_backfill", &state)?;
    }
    rep.backfill_done = state.starts_with("done:");
    rep.ms = t0.elapsed().as_millis() as u64;
    store.bump("graph_ingested", (rep.ingested + rep.backfilled) as i64)?;
    store.bump("graph_build_ms", rep.ms as i64)?;
    rep.outcome = if rep.error.is_some() { "degraded".into() } else { "built".into() };
    Ok(rep)
}

// ---- queries -------------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Node {
    pub id: i64,
    pub kind: String,
    pub key: String,
    pub label: String,
}

fn node_by_id(conn: &Connection, id: i64) -> Result<Option<Node>> {
    Ok(conn
        .query_row("SELECT id, kind, key, label FROM g_nodes WHERE id = ?1", params![id], |r| {
            Ok(Node { id: r.get(0)?, kind: r.get(1)?, key: r.get(2)?, label: r.get(3)? })
        })
        .optional()?)
}

/// `kind:key`, or a bare value: an address when it has `@`, else a domain, a person, a thread or a
/// message, the first that exists.
pub fn resolve(conn: &Connection, s: &str) -> Result<Option<Node>> {
    let s = s.trim();
    let find = |kind: &str, key: &str| -> Result<Option<Node>> {
        Ok(conn
            .query_row("SELECT id, kind, key, label FROM g_nodes WHERE kind = ?1 AND key = ?2", params![kind, key], |r| {
                Ok(Node { id: r.get(0)?, kind: r.get(1)?, key: r.get(2)?, label: r.get(3)? })
            })
            .optional()?)
    };
    if let Some((kind, key)) = s.split_once(':') {
        if NODE_KINDS.contains(&kind) {
            let key = match kind {
                "address" | "domain" | "person" => key.trim().to_lowercase(),
                "folder" => key.trim().to_ascii_uppercase(),
                _ => key.trim().to_string(),
            };
            return find(kind, &key);
        }
    }
    if s.contains('@') {
        return find("address", &s.to_ascii_lowercase());
    }
    for kind in ["domain", "person"] {
        if let Some(n) = find(kind, &s.to_lowercase())? {
            return Ok(Some(n));
        }
    }
    for kind in ["thread", "message"] {
        if let Some(n) = find(kind, s)? {
            return Ok(Some(n));
        }
    }
    find("folder", &s.to_ascii_uppercase())
}

/// (neighbour, edge kind, outgoing?) of one node, at most `cap` per direction, newest edges first.
fn adjacent(conn: &Connection, id: i64, edge: Option<&str>, cap: usize) -> Result<Vec<(i64, String, bool)>> {
    let mut out = Vec::new();
    for (sql, outgoing) in [
        ("SELECT dst, kind, MAX(at) FROM g_edges WHERE src = ?1 AND (?2 IS NULL OR kind = ?2) GROUP BY dst, kind ORDER BY 3 DESC, 1 LIMIT ?3", true),
        ("SELECT src, kind, MAX(at) FROM g_edges WHERE dst = ?1 AND (?2 IS NULL OR kind = ?2) GROUP BY src, kind ORDER BY 3 DESC, 1 LIMIT ?3", false),
    ] {
        let mut st = conn.prepare_cached(sql)?;
        let rows = st.query_map(params![id, edge, cap as i64], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)))?;
        for row in rows {
            let (n, k) = row?;
            out.push((n, k, outgoing));
        }
    }
    Ok(out)
}

/// Nodes within `depth` (capped at [`MAX_DEPTH`]) of `start`, breadth first: each with its depth and
/// the edge it was reached by. `edge` restricts the walk to one edge kind.
pub fn neighbors(conn: &Connection, start: i64, edge: Option<&str>, depth: usize, limit: usize) -> Result<Value> {
    let depth = depth.clamp(1, MAX_DEPTH);
    let mut seen: HashMap<i64, (usize, i64, String, bool)> = HashMap::new();
    let mut q: VecDeque<(i64, usize)> = VecDeque::from([(start, 0)]);
    let mut visited = HashSet::from([start]);
    let mut truncated = false;
    while let Some((n, d)) = q.pop_front() {
        if d >= depth {
            continue;
        }
        for (m, kind, outgoing) in adjacent(conn, n, edge, FANOUT)? {
            if visited.len() >= VISIT_CAP {
                truncated = true;
                break;
            }
            if visited.insert(m) {
                seen.insert(m, (d + 1, n, kind, outgoing));
                q.push_back((m, d + 1));
            }
        }
    }
    let mut rows: Vec<(usize, Node, i64, String, bool)> = Vec::new();
    for (id, (d, via, kind, outgoing)) in seen {
        if let Some(nd) = node_by_id(conn, id)? {
            rows.push((d, nd, via, kind, outgoing));
        }
    }
    rows.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.kind.cmp(&b.1.kind)).then_with(|| a.1.key.cmp(&b.1.key)));
    let total = rows.len();
    rows.truncate(limit.max(1));
    let list: Vec<Value> = rows
        .into_iter()
        .map(|(d, n, via, kind, outgoing)| json!({ "node": n, "depth": d, "via": via, "edge": kind, "direction": if outgoing { "out" } else { "in" } }))
        .collect();
    Ok(json!({ "start": node_by_id(conn, start)?, "depth": depth, "edge": edge, "total": total, "truncated": truncated || total > list.len(), "neighbors": list }))
}

/// The shortest path between two nodes (both directions of every edge), at most `max_depth` hops
/// (capped at [`MAX_PATH_DEPTH`]). None when there is none within the cap.
pub fn path(conn: &Connection, a: i64, b: i64, max_depth: usize) -> Result<Option<Value>> {
    // #2214 bidirectional breadth-first search, the smaller frontier first, under the same caps (fan-out 200 per node,
    // 5000 nodes visited over both sides): a one-sided walk spent its budget on message and folder hubs before it reached
    // a 4-hop domain-to-domain path; two sides meet at the addresses in the middle.
    let max_depth = max_depth.clamp(1, MAX_PATH_DEPTH);
    if a == b {
        return Ok(Some(json!({ "length": 0, "hops": [] })));
    }
    // node -> (the node it was reached from, edge kind, outgoing from that node)
    let mut pa: HashMap<i64, (i64, String, bool)> = HashMap::new();
    let mut pb: HashMap<i64, (i64, String, bool)> = HashMap::new();
    let mut seen_a: HashSet<i64> = HashSet::from([a]);
    let mut seen_b: HashSet<i64> = HashSet::from([b]);
    let (mut fa, mut fb) = (vec![a], vec![b]);
    let (mut depth_a, mut depth_b) = (0usize, 0usize);
    let mut meet: Option<i64> = None;
    'bfs: while depth_a + depth_b < max_depth && !fa.is_empty() && !fb.is_empty() {
        let from_a = fa.len() <= fb.len();
        let mut next = Vec::new();
        let frontier = if from_a { std::mem::take(&mut fa) } else { std::mem::take(&mut fb) };
        for n in frontier {
            for (m, kind, outgoing) in adjacent(conn, n, None, FANOUT)? {
                if seen_a.len() + seen_b.len() >= VISIT_CAP {
                    break 'bfs;
                }
                let (seen, prev, other) = if from_a { (&mut seen_a, &mut pa, &seen_b) } else { (&mut seen_b, &mut pb, &seen_a) };
                if seen.insert(m) {
                    prev.insert(m, (n, kind, outgoing));
                    if other.contains(&m) {
                        meet = Some(m);
                        break 'bfs;
                    }
                    next.push(m);
                }
            }
        }
        if from_a {
            fa = next;
            depth_a += 1;
        } else {
            fb = next;
            depth_b += 1;
        }
    }
    let Some(m) = meet else { return Ok(None) };
    let mut hops: Vec<Value> = Vec::new();
    // a .. m, walked back from m
    let mut cur = m;
    while cur != a {
        let (p, kind, outgoing) = pa[&cur].clone();
        hops.push(json!({ "from": node_by_id(conn, p)?, "edge": kind, "direction": if outgoing { "out" } else { "in" }, "to": node_by_id(conn, cur)? }));
        cur = p;
    }
    hops.reverse();
    // m .. b: the b side was walked towards m, so each hop is read the other way round
    let mut cur = m;
    while cur != b {
        let (p, kind, outgoing) = pb[&cur].clone();
        hops.push(json!({ "from": node_by_id(conn, cur)?, "edge": kind, "direction": if outgoing { "in" } else { "out" }, "to": node_by_id(conn, p)? }));
        cur = p;
    }
    if hops.len() > max_depth {
        return Ok(None);
    }
    Ok(Some(json!({ "length": hops.len(), "hops": hops })))
}

/// The addresses a node stands for: itself (address), its addresses (person), every address at it (domain).
fn addresses_of(conn: &Connection, n: &Node) -> Result<Vec<i64>> {
    let sql = match n.kind.as_str() {
        "address" => return Ok(vec![n.id]),
        "person" => "SELECT dst FROM g_edges WHERE src = ?1 AND kind = 'uses' LIMIT 500",
        "domain" => "SELECT src FROM g_edges WHERE dst = ?1 AND kind = 'at' LIMIT 500",
        _ => return Ok(vec![]),
    };
    let mut st = conn.prepare(sql)?;
    let rows = st.query_map(params![n.id], |r| r.get::<_, i64>(0))?;
    Ok(rows.collect::<Result<Vec<_>, _>>()?)
}

/// Threads a person, address or domain took part in, newest first. `state`: `awaiting_me` (the last
/// message is not the owner's), `awaiting_them` (it is), or any.
pub fn threads(conn: &Connection, n: &Node, state: Option<&str>, limit: usize) -> Result<Value> {
    let addrs = addresses_of(conn, n)?;
    let mut by_thread: BTreeMap<String, (i64, i64)> = BTreeMap::new();
    {
        let mut st = conn.prepare_cached(
            "SELECT gm.thread_id, gm.received_at FROM g_edges e JOIN g_messages gm ON gm.email_id = e.email_id
             WHERE (e.src = ?1 AND e.kind = 'sent') OR (e.dst = ?1 AND e.kind IN ('to', 'cc'))",
        )?;
        for a in &addrs {
            let rows = st.query_map(params![a], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)))?;
            for row in rows {
                let (t, at) = row?;
                let e = by_thread.entry(t).or_insert((0, 0));
                e.0 += 1;
                e.1 = e.1.max(at);
            }
        }
    }
    let mut list: Vec<(i64, Value)> = Vec::new();
    let mut last_st = conn.prepare_cached(
        "SELECT email_id, subject, from_addr, own, received_at, (SELECT COUNT(*) FROM g_messages WHERE thread_id = ?1)
         FROM g_messages WHERE thread_id = ?1 ORDER BY received_at DESC, email_id DESC LIMIT 1",
    )?;
    for (t, (_, newest)) in &by_thread {
        let last = last_st
            .query_row(params![t], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?, r.get::<_, i64>(3)? != 0, r.get::<_, i64>(4)?, r.get::<_, i64>(5)?))
            })
            .optional()?;
        let Some((eid, subject, from, own, at, count)) = last else { continue };
        let st_word = if own { "awaiting_them" } else { "awaiting_me" };
        if state.is_some_and(|s| s != st_word) {
            continue;
        }
        list.push((
            (*newest).max(at),
            json!({ "thread_id": t, "messages": count, "last_email_id": eid, "last_subject": subject, "last_from": from, "last_at": at, "state": st_word }),
        ));
    }
    list.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1["thread_id"].as_str().cmp(&b.1["thread_id"].as_str())));
    let total = list.len();
    list.truncate(limit.max(1));
    Ok(json!({ "node": n, "state": state, "total": total, "threads": list.into_iter().map(|(_, v)| v).collect::<Vec<_>>() }))
}

/// One thread: its messages oldest first, with sender and recipients (ids and headers only; a body
/// is read by the existing mail tools).
pub fn thread(conn: &Connection, thread_id: &str) -> Result<Option<Value>> {
    let msgs: Vec<(String, String, String, i64, Option<String>)> = {
        let mut st = conn.prepare(
            "SELECT email_id, subject, from_addr, received_at, in_reply_to FROM g_messages WHERE thread_id = ?1 ORDER BY received_at, email_id",
        )?;
        let rows = st.query_map(params![thread_id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)))?;
        rows.collect::<Result<Vec<_>, _>>()?
    };
    if msgs.is_empty() {
        return Ok(None);
    }
    let mut rcpt = conn.prepare_cached(
        "SELECT e.kind, n.key FROM g_edges e JOIN g_nodes n ON n.id = e.dst WHERE e.email_id = ?1 AND e.kind IN ('to', 'cc') ORDER BY e.kind DESC, n.key",
    )?;
    let mut out = Vec::new();
    for (id, subject, from, at, irt) in msgs {
        let mut to = Vec::new();
        let mut cc = Vec::new();
        for row in rcpt.query_map(params![id], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))? {
            let (k, a) = row?;
            if k == "to" { to.push(a) } else { cc.push(a) }
        }
        out.push(json!({ "email_id": id, "subject": subject, "from": from, "to": to, "cc": cc, "received_at": at, "in_reply_to": irt }));
    }
    Ok(Some(json!({ "thread_id": thread_id, "messages": out })))
}

/// Node and edge counts per kind.
pub fn stats(conn: &Connection) -> Result<Value> {
    init(conn)?;
    let count = |sql: &str| -> Result<BTreeMap<String, i64>> {
        let mut st = conn.prepare(sql)?;
        let rows = st.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)))?;
        Ok(rows.collect::<Result<BTreeMap<_, _>, _>>()?)
    };
    let nodes = count("SELECT kind, COUNT(*) FROM g_nodes GROUP BY kind")?;
    let edges = count("SELECT kind, COUNT(*) FROM g_edges GROUP BY kind")?;
    let messages: i64 = conn.query_row("SELECT COUNT(*) FROM g_messages", [], |r| r.get(0))?;
    Ok(json!({
        "nodes": nodes.values().sum::<i64>(), "edges": edges.values().sum::<i64>(), "messages": messages,
        "nodes_by_kind": nodes, "edges_by_kind": edges,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn utc_timestamps_parse() {
        assert_eq!(parse_utc("1970-01-01T00:00:00Z"), Some(0));
        assert_eq!(parse_utc("2026-12-23T01:02:03Z"), Some(1_797_987_723));
        assert_eq!(parse_utc("2026-12-23T02:02:03+01:00"), Some(1_797_987_723));
        assert_eq!(parse_utc("2026-12-23T01:02:03.250Z"), Some(1_797_987_723));
        assert_eq!(parse_utc("2000-02-29T12:00:00Z"), Some(951_825_600));
        assert_eq!(parse_utc("yesterday"), None);
    }

    #[test]
    fn own_domains_include_subdomains_only() {
        let own = own_domains("diegonmarcos.com, Example.org");
        assert!(is_own("me@diegonmarcos.com", &own));
        assert!(is_own("ci@bots.diegonmarcos.com", &own));
        assert!(!is_own("x@notdiegonmarcos.com", &own));
        assert!(is_own("a@example.org", &own));
    }

    #[test]
    fn mailboxes_map_to_declared_codes_and_tags_to_their_group() {
        let t = json!({ "folders": [
            { "code": "1A1", "name": "1A1 Finance", "kind": "sender-group" },
            { "code": "2B2", "name": "2B2 Alerts", "kind": "view" } ] });
        let mb = |id: &str, name: &str, p: Option<&str>| MailboxRow { id: id.into(), name: name.into(), parent_id: p.map(str::to_string) };
        let f = folder_codes(&[mb("g", "1A1 Finance", None), mb("t", "wise.com", Some("g")), mb("a", "2B2 Alerts", None), mb("i", "Inbox", None)], &t);
        assert_eq!(f.get("t").map(String::as_str), Some("1A1"));
        assert_eq!(f.get("a").map(String::as_str), Some("2B2"));
        assert!(!f.contains_key("i"));
    }
}
