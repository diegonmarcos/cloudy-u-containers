//! #2214 M4 tier 1 in SHADOW: the sender axis (10 SENDER) learned by the gateway's
//! `tabular/linear-classify`, scored on new mail, recorded in this module's own DB only.
//!
//! * Export: weak labels are the sender groups tier 0 already filed mail under (a mail carries a
//!   sender tag, the tag hangs off its group folder). The fallback group (1Z9 Unknown) is not a
//!   label: it is the absence of one. Each class is capped ([`CLASS_CAP`]) so the big groups do not
//!   drown the rest, the capped subset is chosen by a stable hash of the email id (never by server
//!   order), and a class under [`MIN_CLASS`] examples is left out and reported. Same corpus in,
//!   same rows out: the export is deterministic.
//! * Train: `POST /v1/train` with `promote: false` and a fixed seed. The candidate is promoted only
//!   if its held-out precision (weighted by class size, from the trainer's own metrics) does not
//!   drop below the served model's ([`should_promote`]); promotion retrains the same rows with the
//!   same seed and `promote: true` (the gateway trains deterministically). A worse model is kept
//!   out and the reason is recorded.
//! * Score: every queued mail of the module's change feed is classified by the served version and
//!   the decision is written to `decisions` with the tier 0 group it already has, so the agreement
//!   with the rules is measured per folder. Nothing is written to the mailbox: the JMAP client has
//!   no Email/set, and keywords are M4b.
//!
//! Every call goes to the C3 ML Routing gateway as service `mail-smart-folders`; the classifier
//! runs inside the gateway, so this module spends 0 USD.

use anyhow::{anyhow, bail, Context, Result};
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::time::Duration;

use crate::jmap::{Jmap, MailboxRow};
use crate::store::{Decision, ModuleStore};

/// The gateway classifier name for the sender axis.
pub const MODEL: &str = "mail-sender";
/// The gateway service this module calls as (declared in the gateway's build.json).
pub const SERVICE: &str = "mail-smart-folders";
/// Rows per class at most.
pub const CLASS_CAP: usize = 1500;
/// A class with fewer examples is not trained (and so never auto-applied).
pub const MIN_CLASS: usize = 10;
/// Fixed training seed: a retrain of the same rows is the same model.
pub const SEED: u64 = 42;
/// Seconds between training cycles.
pub const TRAIN_EVERY_S: i64 = 86_400;
/// Mails scored per pass.
pub const SCORE_BATCH: usize = 200;
/// Characters of the JMAP preview used as the body field.
pub const BODY_CHARS: usize = 600;
/// What tier 1 reads of a mail. No body part, no attachment content.
pub const EMAIL_PROPS: &[&str] = &["from", "subject", "preview", "hasAttachment", "mailboxIds"];

/// One sender group of the declared taxonomy.
#[derive(Debug, Clone, PartialEq)]
pub struct Group {
    pub code: String,
    pub name: String,
    pub fallback: bool,
}

/// The sender groups (`kind: sender-group`) of the taxonomy, in declared order.
pub fn sender_groups(taxonomy: &Value) -> Vec<Group> {
    taxonomy
        .get("folders")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter(|f| f.get("kind").and_then(Value::as_str) == Some("sender-group"))
                .filter_map(|f| {
                    Some(Group {
                        code: f.get("code")?.as_str()?.to_string(),
                        name: f.get("name")?.as_str()?.to_string(),
                        fallback: f.get("fallback").and_then(Value::as_bool).unwrap_or(false),
                    })
                })
                .collect()
        })
        .unwrap_or_default()
}

/// The class label of a group: its code, lowercase (`1c1`), the same spelling as the keyword `$c3s_1c1`.
pub fn label_of(code: &str) -> String {
    code.to_ascii_lowercase()
}

/// Sender tags of the live mailbox tree: tag id -> group label, and the tags of each trainable
/// (non-fallback) label.
#[derive(Debug, Default, Clone, PartialEq)]
pub struct TagIndex {
    pub label_of_tag: HashMap<String, String>,
    pub tags_of: BTreeMap<String, Vec<String>>,
    pub fallback: HashSet<String>,
}

pub fn tag_index(mailboxes: &[MailboxRow], groups: &[Group]) -> TagIndex {
    let mut idx = TagIndex::default();
    let mut group_label: HashMap<&str, (String, bool)> = HashMap::new();
    for g in groups {
        if let Some(m) = mailboxes.iter().find(|m| m.name == g.name) {
            group_label.insert(m.id.as_str(), (label_of(&g.code), g.fallback));
        }
        if g.fallback {
            idx.fallback.insert(label_of(&g.code));
        } else {
            idx.tags_of.entry(label_of(&g.code)).or_default();
        }
    }
    for m in mailboxes {
        let Some((label, fallback)) = m.parent_id.as_deref().and_then(|p| group_label.get(p)) else { continue };
        idx.label_of_tag.insert(m.id.clone(), label.clone());
        if !*fallback {
            idx.tags_of.entry(label.clone()).or_default().push(m.id.clone());
        }
    }
    for tags in idx.tags_of.values_mut() {
        tags.sort();
    }
    idx
}

/// The tier 0 sender group of a mail: the group of a sender tag it carries, unless that is the
/// fallback (no rule filed it). Several tags (a duplicate being merged): the first label in order.
pub fn tier0_of(email: &Value, idx: &TagIndex) -> Option<String> {
    let boxes = email.get("mailboxIds").and_then(Value::as_object)?;
    let mut labels: Vec<&String> = boxes
        .iter()
        .filter(|(_, on)| on.as_bool().unwrap_or(false))
        .filter_map(|(id, _)| idx.label_of_tag.get(id))
        .filter(|l| !idx.fallback.contains(*l))
        .collect();
    labels.sort();
    labels.first().map(|l| (*l).clone())
}

/// The classifier fields of a mail: the same four the gateway fixture trains on.
pub fn fields_of(email: &Value) -> Value {
    let addr = email
        .get("from")
        .and_then(Value::as_array)
        .and_then(|a| a.first())
        .and_then(|a| a.get("email"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_ascii_lowercase();
    let domain = addr.rsplit_once('@').map(|(_, d)| d.to_string()).unwrap_or_default();
    let subject = email.get("subject").and_then(Value::as_str).unwrap_or("");
    let body: String = email.get("preview").and_then(Value::as_str).unwrap_or("").chars().take(BODY_CHARS).collect();
    let flags: Vec<&str> = if email.get("hasAttachment").and_then(Value::as_bool) == Some(true) { vec!["attachment"] } else { vec![] };
    json!({ "from_domain": domain, "subject": subject, "body": body, "flags": flags })
}

/// One weak-labelled mail.
#[derive(Debug, Clone, PartialEq)]
pub struct Sample {
    pub email_id: String,
    pub label: String,
    pub fields: Value,
}

/// The training export.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Export {
    pub labels: Vec<String>,
    pub rows: Vec<Value>,
    /// rows per trained class
    pub per_class: BTreeMap<String, usize>,
    /// classes left out, with their example count
    pub too_small: BTreeMap<String, usize>,
    /// mails dropped because tier 0 gave them two different labels
    pub ambiguous: usize,
}

/// FNV-1a: the stable order the cap picks by.
fn stable_hash(s: &str) -> u64 {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for b in s.as_bytes() {
        h ^= *b as u64;
        h = h.wrapping_mul(0x0100_0000_01b3);
    }
    h
}

/// Deterministic export: dedupe, drop mails with two labels, cap each class by stable hash,
/// leave out classes under `min_class`; rows in (label, email id) order.
pub fn export_rows(samples: &[Sample], cap: usize, min_class: usize) -> Export {
    let mut labels_of: BTreeMap<&str, HashSet<&str>> = BTreeMap::new();
    for s in samples {
        labels_of.entry(s.email_id.as_str()).or_default().insert(s.label.as_str());
    }
    let mut by_label: BTreeMap<&str, BTreeMap<&str, &Sample>> = BTreeMap::new();
    let mut ambiguous: HashSet<&str> = HashSet::new();
    for s in samples {
        if labels_of[s.email_id.as_str()].len() > 1 {
            ambiguous.insert(s.email_id.as_str());
            continue;
        }
        by_label.entry(s.label.as_str()).or_default().entry(s.email_id.as_str()).or_insert(s);
    }
    let mut out = Export { labels: vec![], rows: vec![], per_class: BTreeMap::new(), too_small: BTreeMap::new(), ambiguous: ambiguous.len() };
    for (label, mails) in by_label {
        if mails.len() < min_class {
            out.too_small.insert(label.to_string(), mails.len());
            continue;
        }
        let mut picked: Vec<&Sample> = mails.into_values().collect();
        picked.sort_by(|a, b| stable_hash(&a.email_id).cmp(&stable_hash(&b.email_id)).then_with(|| a.email_id.cmp(&b.email_id)));
        picked.truncate(cap);
        picked.sort_by(|a, b| a.email_id.cmp(&b.email_id));
        out.labels.push(label.to_string());
        out.per_class.insert(label.to_string(), picked.len());
        for s in picked {
            out.rows.push(json!({ "fields": s.fields, "label": label, "weight": 1.0 }));
        }
    }
    out
}

/// Held-out precision weighted by class size, from the trainer's `metrics.per_label`.
pub fn weighted_precision(metrics: &Value) -> Option<f64> {
    let per = metrics.get("per_label")?.as_object()?;
    let (mut num, mut den) = (0.0f64, 0.0f64);
    for m in per.values() {
        let p = m.get("precision")?.as_f64()?;
        let n = m.get("n")?.as_f64()?;
        num += p * n;
        den += n;
    }
    if den > 0.0 {
        Some(num / den)
    } else {
        None
    }
}

/// The promotion rule: a first model is promoted; afterwards only one whose held-out precision does
/// not drop. Returns (promote, reason).
pub fn should_promote(current: Option<f64>, candidate: f64) -> (bool, String) {
    match current {
        None => (true, format!("first model (held-out precision {candidate:.4})")),
        Some(c) if candidate + 1e-9 >= c => (true, format!("held-out precision {c:.4} -> {candidate:.4}")),
        Some(c) => (false, format!("kept the served model: held-out precision would drop {c:.4} -> {candidate:.4}")),
    }
}

/// The gateway client (mesh: `http://10.0.0.6:4190`).
pub struct Gateway {
    http: reqwest::Client,
    base: String,
}

impl Gateway {
    pub fn new(base: &str) -> Result<Self> {
        let http = reqwest::Client::builder()
            .timeout(Duration::from_secs(300))
            .connect_timeout(Duration::from_secs(10))
            .build()
            .context("building the gateway HTTP client")?;
        Ok(Self { http, base: base.trim_end_matches('/').to_string() })
    }

    async fn post(&self, path: &str, body: &Value) -> Result<Value> {
        let resp = self
            .http
            .post(format!("{}{path}", self.base))
            .header("x-c3-service", SERVICE)
            .header("x-c3-purpose", "mail-tier1")
            .json(body)
            .send()
            .await
            .with_context(|| format!("gateway {path}"))?;
        let status = resp.status();
        let v: Value = resp.json().await.unwrap_or(Value::Null);
        if !status.is_success() {
            let kind = v.pointer("/error/type").and_then(Value::as_str).unwrap_or("");
            bail!("gateway {path} returned {status} {kind}");
        }
        Ok(v)
    }

    /// Train [`MODEL`] on `export`; the gateway answers {version, metrics, threshold_for_precision, current}.
    pub async fn train(&self, export: &Export, promote: bool) -> Result<Value> {
        self.post(
            "/v1/train",
            &json!({ "name": MODEL, "labels": export.labels, "rows": export.rows, "options": { "promote": promote, "seed": SEED } }),
        )
        .await
    }

    /// Classify one mail with the served version: {label, confidence, margin, probabilities, version}.
    pub async fn classify(&self, fields: &Value) -> Result<Value> {
        let v = self
            .post("/v1/route", &json!({ "task": "tabular/linear-classify", "payload": { "model": MODEL, "fields": fields } }))
            .await?;
        v.get("result").cloned().ok_or_else(|| anyhow!("gateway /v1/route answered without a result"))
    }
}

/// Is a training cycle due?
pub fn train_due(store: &ModuleStore, now: i64) -> bool {
    let last = store.get("last_train").ok().flatten().and_then(|v| v.parse::<i64>().ok());
    let has_model = store.get("model_version").ok().flatten().is_some();
    !has_model || last.map_or(true, |t| now - t >= TRAIN_EVERY_S)
}

/// One training cycle: export, train a candidate, promote it only by [`should_promote`].
/// Returns the outcome (`promoted` | `kept` | `skipped`).
pub async fn train_cycle(jmap: &Jmap, gw: &Gateway, store: &ModuleStore, groups: &[Group], now: i64) -> Result<String> {
    let idx = tag_index(&jmap.mailboxes().await?, groups);
    let mut samples: Vec<Sample> = Vec::new();
    for (label, tags) in &idx.tags_of {
        if tags.is_empty() {
            continue;
        }
        let filter = json!({ "operator": "OR", "conditions": tags.iter().map(|t| json!({ "inMailbox": t })).collect::<Vec<_>>() });
        let ids = jmap.email_query(filter, CLASS_CAP * 2).await?;
        for chunk in ids.chunks(100) {
            for em in jmap.email_get(chunk, EMAIL_PROPS).await? {
                let Some(id) = em.get("id").and_then(Value::as_str) else { continue };
                samples.push(Sample { email_id: id.to_string(), label: label.clone(), fields: fields_of(&em) });
            }
        }
    }
    let ex = export_rows(&samples, CLASS_CAP, MIN_CLASS);
    store.set("last_train", &now.to_string())?;
    store.set("export_per_class", &serde_json::to_string(&ex.per_class)?)?;
    store.set("export_too_small", &serde_json::to_string(&ex.too_small)?)?;
    if ex.labels.len() < 2 {
        store.set("last_train_outcome", "skipped")?;
        store.set("last_train_reason", &format!("{} trainable class(es); 2 are needed", ex.labels.len()))?;
        return Ok("skipped".into());
    }
    let cand = gw.train(&ex, false).await?;
    let cand_p = weighted_precision(&cand["metrics"]).ok_or_else(|| anyhow!("the trainer returned no per-label metrics"))?;
    store.set("candidate_version", &cand["version"].to_string())?;
    store.set("candidate_metrics", &cand["metrics"].to_string())?;
    let current = store.get("model_precision")?.and_then(|v| v.parse::<f64>().ok());
    let (promote, reason) = should_promote(current, cand_p);
    store.set("last_train_reason", &reason)?;
    if !promote {
        store.set("last_train_outcome", "kept")?;
        store.bump("train_kept", 1)?;
        return Ok("kept".into());
    }
    let served = gw.train(&ex, true).await?;
    store.set("model_version", &served["version"].to_string())?;
    store.set("model_metrics", &served["metrics"].to_string())?;
    store.set("model_thresholds", &served["threshold_for_precision"].to_string())?;
    store.set("model_precision", &format!("{}", weighted_precision(&served["metrics"]).unwrap_or(cand_p)))?;
    store.set("last_train_outcome", "promoted")?;
    store.bump("train_promoted", 1)?;
    Ok("promoted".into())
}

/// What one scoring pass did.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct ShadowReport {
    pub outcome: String,
    pub scored: usize,
    pub with_tier0: usize,
    pub agreed: usize,
    pub gone: usize,
    pub error: Option<String>,
}

/// Score the oldest queued mails with the served model and record each decision in the DB only.
/// A gateway failure stops the pass: the rest stays queued (nothing dropped, nothing guessed).
pub async fn score_queue(jmap: &Jmap, gw: &Gateway, store: &ModuleStore, groups: &[Group], batch: usize, now: i64) -> Result<ShadowReport> {
    let mut rep = ShadowReport::default();
    if store.get("model_version")?.is_none() {
        rep.outcome = "no_model".into();
        return Ok(rep);
    }
    let ids = store.peek(batch)?;
    if ids.is_empty() {
        rep.outcome = "idle".into();
        return Ok(rep);
    }
    let idx = tag_index(&jmap.mailboxes().await?, groups);
    let emails = jmap.email_get(&ids, EMAIL_PROPS).await?;
    let by_id: HashMap<&str, &Value> = emails.iter().filter_map(|e| Some((e.get("id")?.as_str()?, e))).collect();
    let mut done: Vec<String> = Vec::new();
    for id in &ids {
        let Some(em) = by_id.get(id.as_str()) else {
            // destroyed since it was queued
            rep.gone += 1;
            done.push(id.clone());
            continue;
        };
        let pred = match gw.classify(&fields_of(em)).await {
            Ok(p) => p,
            Err(e) => {
                rep.error = Some(format!("{e:#}"));
                break;
            }
        };
        let tier0 = tier0_of(em, &idx);
        let label = pred.get("label").and_then(Value::as_str).unwrap_or("").to_string();
        if tier0.is_some() {
            rep.with_tier0 += 1;
            if tier0.as_deref() == Some(label.as_str()) {
                rep.agreed += 1;
            }
        }
        store.record_decision(&Decision {
            email_id: id.clone(),
            label,
            confidence: pred.get("confidence").and_then(Value::as_f64).unwrap_or(0.0),
            margin: pred.get("margin").and_then(Value::as_f64).unwrap_or(0.0),
            version: pred.get("version").and_then(Value::as_u64).unwrap_or(0),
            tier0,
            decided_at: now,
        })?;
        rep.scored += 1;
        done.push(id.clone());
    }
    store.remove(&done)?;
    store.bump("shadow_scored", rep.scored as i64)?;
    store.bump("shadow_with_tier0", rep.with_tier0 as i64)?;
    store.bump("shadow_agree", rep.agreed as i64)?;
    rep.outcome = if rep.error.is_some() { "degraded".into() } else { "scored".into() };
    Ok(rep)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample(id: &str, label: &str) -> Sample {
        Sample { email_id: id.into(), label: label.into(), fields: json!({ "from_domain": format!("{label}.example"), "subject": id }) }
    }

    fn corpus() -> Vec<Sample> {
        let mut v = Vec::new();
        for i in 0..40 {
            v.push(sample(&format!("a{i:03}"), "1a1"));
        }
        for i in 0..12 {
            v.push(sample(&format!("c{i:03}"), "1c1"));
        }
        for i in 0..4 {
            v.push(sample(&format!("s{i:03}"), "1b3"));
        }
        // one mail tier 0 put under two groups (a duplicate tag being merged): never a label
        v.push(sample("dup", "1a1"));
        v.push(sample("dup", "1c1"));
        v
    }

    #[test]
    fn the_export_is_deterministic_whatever_the_input_order() {
        let a = export_rows(&corpus(), 25, 10);
        let mut shuffled = corpus();
        shuffled.reverse();
        shuffled.rotate_left(17);
        let b = export_rows(&shuffled, 25, 10);
        assert_eq!(a, b);
        assert_eq!(serde_json::to_string(&a.rows).unwrap(), serde_json::to_string(&b.rows).unwrap());
        // a duplicate in the input does not change the export
        let mut twice = corpus();
        twice.extend(corpus());
        assert_eq!(export_rows(&twice, 25, 10), a);
    }

    #[test]
    fn each_class_is_capped_small_classes_and_ambiguous_mail_are_left_out() {
        let ex = export_rows(&corpus(), 25, 10);
        assert_eq!(ex.labels, vec!["1a1", "1c1"]);
        assert_eq!(ex.per_class.get("1a1"), Some(&25), "40 capped at 25");
        assert_eq!(ex.per_class.get("1c1"), Some(&12));
        assert_eq!(ex.too_small.get("1b3"), Some(&4), "under MIN_CLASS: reported, not trained");
        assert_eq!(ex.ambiguous, 1);
        assert!(!ex.rows.iter().any(|r| r["fields"]["subject"] == "dup"));
        assert_eq!(ex.rows.len(), 37);
        // Mutant: a cap by input order (take the first N as the server listed them) is order-dependent.
        let by_order = |s: &[Sample]| -> Vec<String> { s.iter().filter(|x| x.label == "1a1").take(25).map(|x| x.email_id.clone()).collect() };
        let mut rev = corpus();
        rev.reverse();
        assert_ne!(by_order(&corpus()), by_order(&rev), "the mutant depends on order; export_rows does not");
    }

    #[test]
    fn a_worse_model_is_not_promoted() {
        assert!(should_promote(None, 0.5).0, "the first model is promoted");
        assert!(should_promote(Some(0.90), 0.92).0);
        assert!(should_promote(Some(0.90), 0.90).0, "equal is not a drop");
        let (p, why) = should_promote(Some(0.90), 0.85);
        assert!(!p && why.contains("drop"), "{why}");
        // Mutant: always promote the latest would serve the worse candidate.
        let always = |_: Option<f64>, _: f64| true;
        assert_ne!(always(Some(0.90), 0.85), should_promote(Some(0.90), 0.85).0);
    }

    #[test]
    fn weighted_precision_weights_by_class_size() {
        let m = json!({ "per_label": { "1a1": { "precision": 1.0, "recall": 1.0, "n": 30 }, "1c1": { "precision": 0.5, "recall": 0.4, "n": 10 } } });
        assert!((weighted_precision(&m).unwrap() - 0.875).abs() < 1e-9);
        assert_eq!(weighted_precision(&json!({})), None);
    }

    fn groups() -> Vec<Group> {
        vec![
            Group { code: "1A1".into(), name: "1A1 Finance".into(), fallback: false },
            Group { code: "1C1".into(), name: "1C1 Dev".into(), fallback: false },
            Group { code: "1Z9".into(), name: "1Z9 Unknown".into(), fallback: true },
        ]
    }

    fn tree() -> Vec<MailboxRow> {
        let mb = |id: &str, name: &str, p: Option<&str>| MailboxRow { id: id.into(), name: name.into(), parent_id: p.map(str::to_string) };
        vec![
            mb("g1", "1A1 Finance", None),
            mb("g2", "1C1 Dev", None),
            mb("g9", "1Z9 Unknown", None),
            mb("t-wise", "wise.com", Some("g1")),
            mb("t-cf", "cloudflare.com", Some("g2")),
            mb("t-cf9", "cloudflare.com", Some("g9")),
            mb("inbox", "Inbox", None),
        ]
    }

    #[test]
    fn tier0_is_the_group_of_the_sender_tag_and_the_fallback_is_no_label() {
        let idx = tag_index(&tree(), &groups());
        assert_eq!(idx.tags_of.get("1a1"), Some(&vec!["t-wise".to_string()]));
        assert!(!idx.tags_of.contains_key("1z9"), "the fallback is never a training class");
        let em = |boxes: &[&str]| json!({ "mailboxIds": boxes.iter().map(|b| (b.to_string(), json!(true))).collect::<serde_json::Map<String, Value>>() });
        assert_eq!(tier0_of(&em(&["inbox", "t-cf"]), &idx).as_deref(), Some("1c1"));
        assert_eq!(tier0_of(&em(&["inbox", "t-cf9"]), &idx), None, "fallback: no rule filed it");
        assert_eq!(tier0_of(&em(&["inbox"]), &idx), None);
    }

    #[test]
    fn the_fields_are_the_four_the_gateway_trains_on() {
        let em = json!({ "from": [{ "email": "Billing@Mail.Stripe.com" }], "subject": "Invoice", "preview": "x".repeat(900), "hasAttachment": true });
        let f = fields_of(&em);
        assert_eq!(f["from_domain"], "mail.stripe.com");
        assert_eq!(f["body"].as_str().unwrap().len(), BODY_CHARS);
        assert_eq!(f["flags"], json!(["attachment"]));
        assert_eq!(sender_groups(&json!({ "folders": [
            { "kind": "sender-group", "code": "1A1", "name": "1A1 Finance", "fallback": false },
            { "kind": "root", "code": "10", "name": "10___ SENDER" } ] })).len(), 1);
    }
}
