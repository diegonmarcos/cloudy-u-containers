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
//!   with the rules is measured per folder. In SHADOW (M4) nothing is written to the mailbox.
//! * Apply (M4b, build.json `tier1.mode: apply`): a decision is written as the sender keyword
//!   `$c3s_<code>` with its provenance `$c3s_t1` only when [`ApplyGate`] lets it through: no tier 0
//!   rule filed the mail (tier 1 is for senders no rule names; the sorter would rank the rule first
//!   anyway), the confidence clears the trainer's calibrated threshold for the target precision, the
//!   label's held-out precision reaches that target, and the label was trained on at least
//!   [`MIN_CLASS`] mails. [`crate::keywords::plan`] keeps a manual or tier 2 axis untouched and is
//!   idempotent. The jmap-sorter files by the keyword; this service never sets `mailboxIds`.
//! * Manual labels (Refile through `POST /v1/feedback`) override the weak label of their mail and
//!   weigh [`MANUAL_WEIGHT`] times in training. [`rollback`] removes every keyword tier 1 wrote and
//!   halts applying until it is resumed: the mailbox is back to what tier 0 alone produces.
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
/// #2214 the declared minimum hold-out size per label (build.json tier1.min_holdout, `apply_min_holdout`): a 0.95
/// precision measured on 2, 5 or 6 hold-out mails is not an estimate, so such a label stays shadow-only.
pub const DEFAULT_MIN_HOLDOUT: usize = 20;
/// #2214 the declared daily cap on tier 1 keyword writes (build.json tier1.daily_write_cap, `apply_daily_cap`).
pub const DEFAULT_DAILY_CAP: usize = 200;
/// #2214 the declared per-label daily cap on tier 1 keyword writes (build.json tier1.label_daily_write_cap).
pub const DEFAULT_LABEL_DAILY_CAP: usize = 20;
/// #2214 unfiled mail tier 1 must have scored for a label before the label may be written (tier1.min_unfiled_n).
pub const DEFAULT_MIN_UNFILED_N: usize = 10;
/// #2214 the collapse gate (tier1.collapse_min_domains, tier1.collapse_max_sd): a label whose unfiled predictions come
/// from at least this many distinct sender domains ...
pub const DEFAULT_COLLAPSE_MIN_DOMAINS: usize = 5;
/// ... while the standard deviation of their per-domain mean confidence is under this, is many different senders
/// funnelled into one label at near-certain confidence, and is refused (label_collapse). One correct sender is not.
pub const DEFAULT_COLLAPSE_MAX_SD: f64 = 0.05;

/// #2214 the sender domains each label was trained on (the export's rows), stored with the promoted model: the
/// out-of-distribution abstention writes a label only for a sender domain the label has seen.
pub fn label_domains(ex: &Export) -> BTreeMap<String, std::collections::BTreeSet<String>> {
    let mut m: BTreeMap<String, std::collections::BTreeSet<String>> = BTreeMap::new();
    for r in &ex.rows {
        if let (Some(l), Some(d)) = (r["label"].as_str(), r["fields"]["from_domain"].as_str()) {
            if !d.is_empty() {
                m.entry(l.to_string()).or_default().insert(d.to_lowercase());
            }
        }
    }
    m
}
/// Fixed training seed: a retrain of the same rows is the same model.
pub const SEED: u64 = 42;
/// Seconds between training cycles.
pub const TRAIN_EVERY_S: i64 = 86_400;
/// Mails scored per pass.
pub const SCORE_BATCH: usize = 200;
/// A manual label weighs this many weak ones (plan 4.3).
pub const MANUAL_WEIGHT: f64 = 5.0;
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
    /// a human refile (M4b): it replaces every weak label of its mail and weighs [`MANUAL_WEIGHT`]
    pub manual: bool,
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
    /// rows from manual labels
    pub manual: usize,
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

/// Deterministic export: dedupe, drop mails with two weak labels, cap each class by stable hash,
/// leave out classes under `min_class`; rows in (label, email id) order. A manual label replaces
/// the weak labels of its mail (never ambiguous), survives the cap first and weighs
/// [`MANUAL_WEIGHT`]; two manual labels for one mail: the smallest label (the store keeps one per
/// axis, so this is only a guard).
pub fn export_rows(samples: &[Sample], cap: usize, min_class: usize) -> Export {
    let mut manual_of: BTreeMap<&str, &Sample> = BTreeMap::new();
    for s in samples.iter().filter(|s| s.manual) {
        let e = manual_of.entry(s.email_id.as_str()).or_insert(s);
        if s.label < e.label {
            *e = s;
        }
    }
    let mut labels_of: BTreeMap<&str, HashSet<&str>> = BTreeMap::new();
    for s in samples.iter().filter(|s| !s.manual) {
        labels_of.entry(s.email_id.as_str()).or_default().insert(s.label.as_str());
    }
    let mut by_label: BTreeMap<&str, BTreeMap<&str, &Sample>> = BTreeMap::new();
    let mut ambiguous: HashSet<&str> = HashSet::new();
    for s in samples.iter().filter(|s| !s.manual) {
        if manual_of.contains_key(s.email_id.as_str()) {
            continue;
        }
        if labels_of[s.email_id.as_str()].len() > 1 {
            ambiguous.insert(s.email_id.as_str());
            continue;
        }
        by_label.entry(s.label.as_str()).or_default().entry(s.email_id.as_str()).or_insert(s);
    }
    for (id, s) in &manual_of {
        by_label.entry(s.label.as_str()).or_default().insert(id, s);
    }
    let mut out = Export { labels: vec![], rows: vec![], per_class: BTreeMap::new(), too_small: BTreeMap::new(), ambiguous: ambiguous.len(), manual: 0 };
    for (label, mails) in by_label {
        if mails.len() < min_class {
            out.too_small.insert(label.to_string(), mails.len());
            continue;
        }
        let mut picked: Vec<&Sample> = mails.into_values().collect();
        picked.sort_by(|a, b| {
            b.manual
                .cmp(&a.manual)
                .then_with(|| stable_hash(&a.email_id).cmp(&stable_hash(&b.email_id)))
                .then_with(|| a.email_id.cmp(&b.email_id))
        });
        picked.truncate(cap);
        picked.sort_by(|a, b| a.email_id.cmp(&b.email_id));
        out.labels.push(label.to_string());
        out.per_class.insert(label.to_string(), picked.len());
        for s in picked {
            let weight = if s.manual { MANUAL_WEIGHT } else { 1.0 };
            out.manual += s.manual as usize;
            out.rows.push(json!({ "fields": s.fields, "label": label, "weight": weight }));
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
    // #2214 a served model with no record of its training domains abstains on every mail (OOD): retrain within the hour
    // so the promoted model records them (at most hourly, so a kept candidate does not retrain on every pass)
    let no_domains = has_model && store.get("model_label_domains").ok().flatten().is_none();
    !has_model || last.map_or(true, |t| now - t >= TRAIN_EVERY_S || (no_domains && now - t >= 3_600))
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
                samples.push(Sample { email_id: id.to_string(), label: label.clone(), fields: fields_of(&em), manual: false });
            }
        }
    }
    // #2214 M4b manual sender labels (Refile): the label of a declared, non-fallback sender group
    let trainable: HashSet<String> = groups.iter().filter(|g| !g.fallback).map(|g| label_of(&g.code)).collect();
    let manual: Vec<(String, String)> = store
        .manual_labels(crate::keywords::SENDER_AXIS)?
        .into_iter()
        .filter_map(|(id, kw)| crate::keywords::parse(&kw).map(|(_, code)| (id, code)))
        .filter(|(_, code)| trainable.contains(code))
        .collect();
    let manual_ids: Vec<String> = manual.iter().map(|(id, _)| id.clone()).collect();
    let label_by_id: HashMap<&str, &str> = manual.iter().map(|(id, c)| (id.as_str(), c.as_str())).collect();
    for chunk in manual_ids.chunks(100) {
        for em in jmap.email_get(chunk, EMAIL_PROPS).await? {
            let Some(id) = em.get("id").and_then(Value::as_str) else { continue };
            let Some(label) = label_by_id.get(id) else { continue };
            samples.push(Sample { email_id: id.to_string(), label: label.to_string(), fields: fields_of(&em), manual: true });
        }
    }
    let ex = export_rows(&samples, CLASS_CAP, MIN_CLASS);
    store.set("last_train", &now.to_string())?;
    store.set("export_manual", &ex.manual.to_string())?;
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
    // #2214 M4b the per-class sizes the SERVED model was trained on (the apply gate reads these, not
    // the last export, which may belong to a candidate that was kept out)
    store.set("model_per_class", &serde_json::to_string(&ex.per_class)?)?;
    store.set("model_label_domains", &serde_json::to_string(&label_domains(&ex))?)?;
    store.set("last_train_outcome", "promoted")?;
    store.bump("train_promoted", 1)?;
    Ok("promoted".into())
}

/// #2214 M4b may a decision be written as a keyword? Built from the served model's own record.
#[derive(Debug, Clone, PartialEq, Default)]
pub struct ApplyGate {
    /// the target held-out precision, as the trainer's key (`0.95`)
    pub target_key: String,
    pub target: f64,
    /// the trainer's calibrated confidence threshold for the target (None: the target is unreachable)
    pub threshold: Option<f64>,
    /// held-out precision per label of the served model
    pub precision: BTreeMap<String, f64>,
    /// training rows per label of the served model
    pub trained: BTreeMap<String, usize>,
    /// hold-out mails per label the precision was measured on (`per_label[].n`)
    pub holdout: BTreeMap<String, usize>,
    /// the declared minimum hold-out size
    pub min_holdout: usize,
    /// #2214 out-of-distribution abstention (tier1.ood = sender_domain_seen): write only a sender domain the label trained on
    pub ood: bool,
    /// the sender domains each label of the served model trained on (None: the served model has no record, abstain)
    pub label_domains: Option<BTreeMap<String, std::collections::BTreeSet<String>>>,
    /// unfiled predictions per label: (n, per sender domain (domain, n, mean confidence))
    pub unfiled: BTreeMap<String, (usize, Vec<(String, usize, f64)>)>,
    pub min_unfiled_n: usize,
    pub collapse_min_domains: usize,
    pub collapse_max_sd: f64,
}

impl ApplyGate {
    pub fn from_store(store: &ModuleStore, target_key: &str) -> Self {
        let j = |k: &str| store.get(k).ok().flatten().and_then(|v| serde_json::from_str::<Value>(&v).ok());
        let threshold = j("model_thresholds").and_then(|t| t.get(target_key).and_then(Value::as_f64));
        let precision = j("model_metrics")
            .and_then(|m| m.get("per_label").and_then(Value::as_object).cloned())
            .map(|o| o.into_iter().filter_map(|(l, v)| Some((l, v.get("precision")?.as_f64()?))).collect())
            .unwrap_or_default();
        let trained = j("model_per_class")
            .or_else(|| j("export_per_class"))
            .and_then(|v| serde_json::from_value::<BTreeMap<String, usize>>(v).ok())
            .unwrap_or_default();
        let holdout = j("model_metrics")
            .and_then(|m| m.get("per_label").and_then(Value::as_object).cloned())
            .map(|o| o.into_iter().filter_map(|(l, v)| Some((l, v.get("n")?.as_f64()? as usize))).collect())
            .unwrap_or_default();
        let min_holdout = store.get("apply_min_holdout").ok().flatten().and_then(|v| v.parse().ok()).unwrap_or(DEFAULT_MIN_HOLDOUT);
        let kv = |k: &str| store.get(k).ok().flatten();
        let ood = kv("apply_ood").map(|v| v.trim() != "off").unwrap_or(true);
        let label_domains = j("model_label_domains").and_then(|v| serde_json::from_value(v).ok());
        let unfiled = store.unfiled_by_domain().unwrap_or_default();
        let min_unfiled_n = kv("apply_min_unfiled_n").and_then(|v| v.parse().ok()).unwrap_or(DEFAULT_MIN_UNFILED_N);
        let collapse_min_domains = kv("apply_collapse_min_domains").and_then(|v| v.parse().ok()).unwrap_or(DEFAULT_COLLAPSE_MIN_DOMAINS);
        let collapse_max_sd = kv("apply_collapse_max_sd").and_then(|v| v.parse().ok()).unwrap_or(DEFAULT_COLLAPSE_MAX_SD);
        Self {
            target_key: target_key.to_string(), target: target_key.parse().unwrap_or(0.95), threshold, precision, trained, holdout, min_holdout,
            ood, label_domains, unfiled, min_unfiled_n, collapse_min_domains, collapse_max_sd,
        }
    }

    /// Ok, or the reason the decision stays a suggestion.
    pub fn check(&self, label: &str, confidence: f64, tier0: Option<&str>) -> std::result::Result<(), &'static str> {
        if tier0.is_some() {
            return Err("tier0_decided");
        }
        if self.trained.get(label).copied().unwrap_or(0) < MIN_CLASS {
            return Err("label_untrained");
        }
        if self.holdout.get(label).copied().unwrap_or(0) < self.min_holdout {
            return Err("label_holdout_too_small");
        }
        if self.precision.get(label).copied().unwrap_or(0.0) + 1e-9 < self.target {
            return Err("label_precision_below_target");
        }
        let Some(t) = self.threshold else { return Err("no_threshold") };
        if confidence + 1e-9 < t {
            return Err("below_threshold");
        }
        Ok(())
    }
}

impl ApplyGate {
    /// #2214 the evidence that a label applies to THIS unfiled mail, checked after [`ApplyGate::check`]: the sender domain is
    /// one the label trained on (out-of-distribution abstention), the label has been scored on enough unfiled mail, and
    /// its unfiled predictions are not a collapse (many sender domains funnelled into it at the same confidence).
    pub fn check_unfiled(&self, label: &str, from_domain: Option<&str>) -> std::result::Result<(), &'static str> {
        if self.ood {
            let seen = match (&self.label_domains, from_domain) {
                (Some(m), Some(d)) if !d.is_empty() => m.get(label).is_some_and(|set| set.contains(&d.to_lowercase())),
                _ => false,
            };
            if !seen {
                return Err("ood_sender_unseen");
            }
        }
        let (n, domains) = self.unfiled.get(label).map(|(n, d)| (*n, d.as_slice())).unwrap_or((0, &[]));
        if n < self.min_unfiled_n {
            return Err("label_unfiled_unmeasured");
        }
        if collapsed(domains, self.collapse_min_domains, self.collapse_max_sd) {
            return Err("label_collapse");
        }
        Ok(())
    }
}

/// #2214 a collapse: at least `min_domains` distinct sender domains whose per-domain mean confidence has a standard
/// deviation under `max_sd` (unweighted: each sender counts once, however much mail it sends).
pub fn collapsed(domains: &[(String, usize, f64)], min_domains: usize, max_sd: f64) -> bool {
    if domains.len() < min_domains.max(1) {
        return false;
    }
    let k = domains.len() as f64;
    let mean = domains.iter().map(|d| d.2).sum::<f64>() / k;
    let sd = (domains.iter().map(|d| (d.2 - mean).powi(2)).sum::<f64>() / k).sqrt();
    sd < max_sd
}

/// The declared per-label daily cap on tier 1 keyword writes.
pub fn label_daily_cap(store: &ModuleStore) -> usize {
    store.get("apply_label_cap").ok().flatten().and_then(|v| v.parse().ok()).unwrap_or(DEFAULT_LABEL_DAILY_CAP)
}

/// How a scoring pass treats a decision.
#[derive(Debug, Clone, PartialEq)]
pub enum Mode {
    /// record in the module DB only (M4)
    Shadow,
    /// also write the keyword of a decision the gate lets through (M4b); `target` is the trainer's
    /// threshold key
    Apply { target: String },
}

/// The effective mode: `apply` only when declared AND not halted by a rollback.
pub fn effective_mode(declared_apply: bool, target: &str, store: &ModuleStore) -> Mode {
    let halted = store.get("apply_halted").ok().flatten().is_some_and(|v| !v.is_empty());
    if declared_apply && !halted {
        Mode::Apply { target: target.to_string() }
    } else {
        Mode::Shadow
    }
}

/// The declared daily cap on tier 1 keyword writes.
pub fn daily_cap(store: &ModuleStore) -> usize {
    store.get("apply_daily_cap").ok().flatten().and_then(|v| v.parse().ok()).unwrap_or(DEFAULT_DAILY_CAP)
}

/// Is apply paused by the daily cap on the UTC day of `now`?
pub fn paused_by_cap(store: &ModuleStore, now: i64) -> bool {
    let day = now - now.rem_euclid(86_400);
    store.get("apply_paused_day").ok().flatten().is_some_and(|v| v == day.to_string())
}

/// The mode word /v1/status shows: `shadow`, `apply` or `apply_halted`.
pub fn mode_word(declared_apply: bool, store: &ModuleStore) -> &'static str {
    let halted = store.get("apply_halted").ok().flatten().is_some_and(|v| !v.is_empty());
    match (declared_apply, halted) {
        (false, _) => "shadow",
        (true, false) => "apply",
        (true, true) => "apply_halted",
    }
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
    /// M4b keywords written this pass
    pub written: usize,
    /// M4b the server refused the patch of these
    pub not_updated: usize,
    /// M4b decisions left as suggestions, per reason
    pub skipped: BTreeMap<String, usize>,
}

/// Score the oldest queued mails with the served model and record each decision in the DB only.
/// A gateway failure stops the pass: the rest stays queued (nothing dropped, nothing guessed).
pub async fn score_queue(jmap: &Jmap, gw: &Gateway, store: &ModuleStore, groups: &[Group], batch: usize, now: i64) -> Result<ShadowReport> {
    score_queue_mode(jmap, gw, store, groups, batch, now, &Mode::Shadow).await
}

/// [`score_queue`] in a given [`Mode`]. In `Apply`, the keyword patches of the pass go in ONE
/// `Email/set`; if that call fails, every mail of those patches stays queued and is rescored next pass
/// (the plan is idempotent), and the pass reports `degraded`.
pub async fn score_queue_mode(jmap: &Jmap, gw: &Gateway, store: &ModuleStore, groups: &[Group], batch: usize, now: i64, mode: &Mode) -> Result<ShadowReport> {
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
    let gate = match mode {
        Mode::Apply { target } => Some(ApplyGate::from_store(store, target)),
        Mode::Shadow => None,
    };
    let mut props: Vec<&str> = EMAIL_PROPS.to_vec();
    if gate.is_some() {
        props.push("keywords");
    }
    let idx = tag_index(&jmap.mailboxes().await?, groups);
    let emails = jmap.email_get(&ids, &props).await?;
    let by_id: HashMap<&str, &Value> = emails.iter().filter_map(|e| Some((e.get("id")?.as_str()?, e))).collect();
    let mut done: Vec<String> = Vec::new();
    let mut patches: BTreeMap<String, serde_json::Map<String, Value>> = BTreeMap::new();
    let mut patch_kw: BTreeMap<String, String> = BTreeMap::new();
    // #2214 the declared daily write cap: today's writes (UTC day) plus this pass' patches never exceed it; at the cap
    // apply pauses itself for the rest of the day and every decision is still scored and recorded (shadow).
    let day = now - now.rem_euclid(86_400);
    let cap = daily_cap(store);
    let today_by_kw: BTreeMap<String, usize> =
        if gate.is_some() { store.write_counts(day)?.into_iter().map(|(k, (_, d))| (k, d as usize)).collect() } else { BTreeMap::new() };
    let written_today: usize = today_by_kw.values().sum();
    let label_cap = label_daily_cap(store);
    let skip = |rep: &mut ShadowReport, id: &str, reason: &str| -> Result<()> {
        *rep.skipped.entry(reason.to_string()).or_default() += 1;
        // the echo of our own write comes back as "already": the mail stays counted as written
        if !(reason == "already" && store.applied(id)?.as_deref() == Some("written")) {
            store.set_applied(id, &format!("skip:{reason}"))?;
        }
        Ok(())
    };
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
        let confidence = pred.get("confidence").and_then(Value::as_f64).unwrap_or(0.0);
        if tier0.is_some() {
            rep.with_tier0 += 1;
            if tier0.as_deref() == Some(label.as_str()) {
                rep.agreed += 1;
            }
        }
        store.record_decision(&Decision {
            email_id: id.clone(),
            label: label.clone(),
            confidence,
            margin: pred.get("margin").and_then(Value::as_f64).unwrap_or(0.0),
            version: pred.get("version").and_then(Value::as_u64).unwrap_or(0),
            tier0: tier0.clone(),
            decided_at: now,
        })?;
        rep.scored += 1;
        let domain = fields_of(em)["from_domain"].as_str().filter(|d| !d.is_empty()).map(str::to_string);
        store.set_decision_domain(id, domain.as_deref())?;
        if let Some(g) = &gate {
            match g.check(&label, confidence, tier0.as_deref()).and_then(|()| g.check_unfiled(&label, domain.as_deref())) {
                Err(reason) => skip(&mut rep, id, reason)?,
                Ok(()) => {
                    let kw = format!("$c3{}_{}", crate::keywords::SENDER_AXIS, label);
                    match crate::keywords::plan(&crate::keywords::keywords_of(em), &kw, crate::keywords::Tier::Tier1) {
                        crate::keywords::Plan::Skip(reason) => skip(&mut rep, id, reason)?,
                        crate::keywords::Plan::Write(_) if written_today + patches.len() >= cap => {
                            store.set("apply_paused_day", &day.to_string())?;
                            skip(&mut rep, id, "daily_cap")?;
                        }
                        crate::keywords::Plan::Write(_)
                            if today_by_kw.get(&kw).copied().unwrap_or(0) + patch_kw.values().filter(|k| **k == kw).count() >= label_cap =>
                        {
                            skip(&mut rep, id, "label_daily_cap")?;
                        }
                        crate::keywords::Plan::Write(p) => {
                            patches.insert(id.clone(), p);
                            patch_kw.insert(id.clone(), kw);
                            continue; // dequeued only once the write is answered
                        }
                    }
                }
            }
        }
        done.push(id.clone());
    }
    if !patches.is_empty() {
        match jmap.email_set_keywords(&patches).await {
            Ok(out) => {
                for id in &out.updated {
                    store.set_applied(id, "written")?;
                    if let Some(kw) = patch_kw.get(id) {
                        store.record_write(id, kw, now)?;
                    }
                    rep.written += 1;
                    done.push(id.clone());
                }
                for (id, kind) in &out.not_updated {
                    store.set_applied(id, &format!("not_updated:{kind}"))?;
                    rep.not_updated += 1;
                    done.push(id.clone());
                }
                // an id the server neither updated nor refused stays queued
            }
            Err(e) => {
                let msg = format!("keyword write: {e:#}");
                rep.error = Some(match rep.error.take() {
                    Some(prev) => format!("{prev}; {msg}"),
                    None => msg,
                });
            }
        }
    }
    store.remove(&done)?;
    store.bump("shadow_scored", rep.scored as i64)?;
    store.bump("shadow_with_tier0", rep.with_tier0 as i64)?;
    store.bump("shadow_agree", rep.agreed as i64)?;
    if gate.is_some() {
        store.bump("tier1_written", rep.written as i64)?;
        store.bump("tier1_not_updated", rep.not_updated as i64)?;
        for (r, n) in &rep.skipped {
            store.bump(&format!("tier1_skip_{r}"), *n as i64)?;
        }
    }
    rep.outcome = if rep.error.is_some() { "degraded".into() } else { "scored".into() };
    Ok(rep)
}

/// What a rollback did (or, dry run, would do).
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct RollbackReport {
    pub dry_run: bool,
    pub considered: usize,
    pub removed: usize,
    pub gone: usize,
    pub skipped: BTreeMap<String, usize>,
    pub not_updated: usize,
    pub halted: bool,
    /// the keywords the rollback removes (dry run: would remove), with how many mails carry each
    pub keywords: BTreeMap<String, usize>,
}

/// Remove every keyword tier 1 wrote (its `tier1_writes` ledger), except where a human or tier 2
/// owns the axis now, and HALT applying (a halted module scores in shadow until [`resume`]): without
/// the halt, the Email/changes echo of the removal would re-queue the mail and tier 1 would write the
/// keyword again. A dry run (the default of the API) changes nothing and reports the counts.
pub async fn rollback(jmap: &Jmap, store: &ModuleStore, dry_run: bool, now: i64) -> Result<RollbackReport> {
    let mut rep = RollbackReport { dry_run, ..Default::default() };
    if !dry_run {
        store.set("apply_halted", &format!("rollback at {now}"))?;
        rep.halted = true;
    }
    let mut offset = 0usize;
    loop {
        let page = store.writes(offset, 100)?;
        if page.is_empty() {
            break;
        }
        let ids: Vec<String> = page.iter().map(|(id, _, _)| id.clone()).collect();
        let emails = jmap.email_get(&ids, &["keywords"]).await?;
        let by_id: HashMap<&str, &Value> = emails.iter().filter_map(|e| Some((e.get("id")?.as_str()?, e))).collect();
        let mut patches: BTreeMap<String, serde_json::Map<String, Value>> = BTreeMap::new();
        let mut forget: Vec<String> = Vec::new();
        for (id, kw, _) in &page {
            rep.considered += 1;
            let Some(em) = by_id.get(id.as_str()) else {
                rep.gone += 1;
                forget.push(id.clone());
                continue;
            };
            match crate::keywords::plan_rollback(&crate::keywords::keywords_of(em), kw) {
                crate::keywords::Plan::Write(p) => {
                    *rep.keywords.entry(kw.clone()).or_default() += 1;
                    patches.insert(id.clone(), p);
                }
                crate::keywords::Plan::Skip(reason) => {
                    *rep.skipped.entry(reason.to_string()).or_default() += 1;
                    forget.push(id.clone()); // no longer tier 1's to remove
                }
            }
        }
        if dry_run {
            rep.removed += patches.len();
            offset += page.len();
            continue;
        }
        let mut kept = page.len();
        for id in &forget {
            store.forget_write(id)?;
            kept -= 1;
        }
        if !patches.is_empty() {
            let out = jmap.email_set_keywords(&patches).await?;
            for id in &out.updated {
                store.forget_write(id)?;
                store.set_applied(id, "rolled_back")?;
                rep.removed += 1;
                kept -= 1;
            }
            rep.not_updated += out.not_updated.len();
        }
        // refused writes stay in the ledger (a later rollback retries them); page past them
        offset += kept;
    }
    if !dry_run {
        store.bump("tier1_rolled_back", rep.removed as i64)?;
    }
    Ok(rep)
}

/// Lift a rollback's halt: a module declared `apply` writes keywords again from its next pass.
pub fn resume(store: &ModuleStore) -> Result<()> {
    store.set("apply_halted", "")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample(id: &str, label: &str) -> Sample {
        Sample { email_id: id.into(), label: label.into(), fields: json!({ "from_domain": format!("{label}.example"), "subject": id }), manual: false }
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
    fn a_manual_label_replaces_the_weak_ones_survives_the_cap_and_weighs_five() {
        let mut c = corpus();
        // a human refiled a finance mail as dev, and settled the ambiguous one
        c.push(Sample { manual: true, ..sample("a007", "1c1") });
        c.push(Sample { manual: true, ..sample("dup", "1a1") });
        let ex = export_rows(&c, 12, 10);
        assert_eq!(ex.ambiguous, 0, "a manual label is never ambiguous");
        assert_eq!(ex.manual, 2);
        let row = |subj: &str| ex.rows.iter().find(|r| r["fields"]["subject"] == subj).cloned();
        let a7 = row("a007").expect("the manual row survives the cap");
        assert_eq!(a7["label"], "1c1", "the manual label wins over the weak one");
        assert_eq!(a7["weight"], MANUAL_WEIGHT);
        assert_eq!(ex.rows.iter().filter(|r| r["fields"]["subject"] == "a007").count(), 1, "one row per mail");
        assert_eq!(row("dup").unwrap()["label"], "1a1");
        assert_eq!(ex.per_class.get("1c1"), Some(&12), "capped at 12 with the manual row inside");
        assert!(ex.rows.iter().filter(|r| r["weight"] == 1.0).count() > 0);
        // still deterministic
        let mut rev = c.clone();
        rev.reverse();
        assert_eq!(export_rows(&rev, 12, 10), ex);
    }

    fn gate() -> ApplyGate {
        ApplyGate {
            target_key: "0.95".into(),
            target: 0.95,
            threshold: Some(0.8),
            precision: [("1a1".to_string(), 0.97), ("1c1".to_string(), 0.90)].into_iter().collect(),
            trained: [("1a1".to_string(), 40), ("1c1".to_string(), 40), ("1b3".to_string(), 4), ("1a2".to_string(), 40)].into_iter().collect(),
            holdout: [("1a1".to_string(), 25), ("1c1".to_string(), 25), ("1b3".to_string(), 25), ("1a2".to_string(), 19)].into_iter().collect(),
            min_holdout: DEFAULT_MIN_HOLDOUT,
            ..Default::default()
        }
    }

    #[test]
    fn the_apply_gate_lets_through_only_confident_decisions_on_mail_no_rule_files() {
        let g = gate();
        assert_eq!(g.check("1a1", 0.85, None), Ok(()));
        assert_eq!(g.check("1a1", 0.85, Some("1a1")), Err("tier0_decided"), "a rule already files it");
        assert_eq!(g.check("1a1", 0.79, None), Err("below_threshold"));
        assert_eq!(g.check("1a1", 0.80, None), Ok(()), "the threshold itself passes");
        assert_eq!(g.check("1c1", 0.99, None), Err("label_precision_below_target"));
        assert_eq!(g.check("1b3", 0.99, None), Err("label_untrained"), "under MIN_CLASS: never auto-applied");
        assert_eq!(g.check("1z9", 0.99, None), Err("label_untrained"));
        // #2214 a label measured on fewer than 20 hold-out mails is never written, whatever its precision
        let mut tiny = g.clone();
        tiny.precision.insert("1a2".into(), 1.0);
        assert_eq!(tiny.check("1a2", 0.99, None), Err("label_holdout_too_small"));
        tiny.holdout.insert("1a2".into(), 20);
        assert_eq!(tiny.check("1a2", 0.99, None), Ok(()), "20 hold-out mails is enough");
        let unreachable = ApplyGate { threshold: None, ..gate() };
        assert_eq!(unreachable.check("1a1", 1.0, None), Err("no_threshold"));
        // Mutant: a fixed 0.80 cut with no per-label check would apply the 0.90-precision label.
        let fixed = |c: f64| c >= 0.80;
        assert_ne!(fixed(0.99), g.check("1c1", 0.99, None).is_ok());
    }

    fn unfiled(st: &ModuleStore, id: &str, label: &str, c: f64, domain: &str) {
        st.record_decision(&Decision { email_id: id.into(), label: label.into(), confidence: c, margin: 0.5, version: 2, tier0: None, decided_at: 1 }).unwrap();
        st.set_decision_domain(id, Some(domain)).unwrap();
    }

    /// #2214 replay of the 24 unfiled mails of 2026-12-23 (shadow, model v2): all from github.com, all predicted 1c1 at
    /// 0.99991..1.0. One sender is not a collapse; the label still abstains on OOD until a retrain records its domains.
    #[test]
    fn todays_24_unfiled_mails_replayed_pass_the_collapse_gate_and_abstain_on_ood() {
        let dir = tempfile::tempdir().unwrap();
        let st = ModuleStore::open(dir.path(), "folders_tier1").unwrap();
        for i in 0..24 {
            unfiled(&st, &format!("u{i}"), "1c1", 0.99991 + (i as f64) * 0.0000039, "GitHub.com");
        }
        // rule-filed mail does not count
        st.record_decision(&Decision { email_id: "f1".into(), label: "1c1".into(), confidence: 0.2, margin: 0.1, version: 2, tier0: Some("1c1".into()), decided_at: 1 }).unwrap();
        let g = ApplyGate::from_store(&st, "0.95");
        assert!(g.ood, "abstention is on unless declared off");
        assert_eq!(g.unfiled["1c1"].0, 24);
        assert_eq!(g.unfiled["1c1"].1.iter().map(|d| d.0.as_str()).collect::<Vec<_>>(), vec!["github.com"], "one sender domain, stored lowercase");
        assert!(!collapsed(&g.unfiled["1c1"].1, DEFAULT_COLLAPSE_MIN_DOMAINS, DEFAULT_COLLAPSE_MAX_SD), "one correct sender is not a collapse");
        // the served model v2 has no record of its training domains: abstain
        assert_eq!(g.check_unfiled("1c1", Some("github.com")), Err("ood_sender_unseen"));
        // once a retrain records them, the replay passes the unfiled gates (the caps still apply)
        st.set("model_label_domains", r#"{"1c1": ["github.com", "gitlab.com"], "1a1": ["wise.com"]}"#).unwrap();
        let g = ApplyGate::from_store(&st, "0.95");
        assert_eq!(g.check_unfiled("1c1", Some("github.com")), Ok(()));
        assert_eq!(g.check_unfiled("1c1", Some("unknown.example")), Err("ood_sender_unseen"));
        assert_eq!(g.check_unfiled("1c1", None), Err("ood_sender_unseen"));
        assert_eq!(g.check_unfiled("1a1", Some("wise.com")), Err("label_unfiled_unmeasured"), "fewer than 10 unfiled mails");
    }

    #[test]
    fn a_six_domain_collapse_is_refused_and_a_varied_six_domain_set_passes() {
        let dir = tempfile::tempdir().unwrap();
        let st = ModuleStore::open(dir.path(), "folders_tier1").unwrap();
        let six = ["a.example", "b.example", "c.example", "d.example", "e.example", "f.example"];
        for (i, d) in six.iter().enumerate() {
            for k in 0..2 {
                // collapse: six different senders all at ~0.999 in 1b3
                unfiled(&st, &format!("c{i}{k}"), "1b3", 0.998 + (i as f64) * 0.0002, d);
                // varied: six senders in 1b2 from 0.55 to 0.99
                unfiled(&st, &format!("v{i}{k}"), "1b2", 0.55 + (i as f64) * 0.088, d);
            }
        }
        st.set("apply_ood", "off").unwrap();
        let g = ApplyGate::from_store(&st, "0.95");
        assert_eq!((g.unfiled["1b3"].0, g.unfiled["1b3"].1.len()), (12, 6));
        assert_eq!(g.check_unfiled("1b3", Some("a.example")), Err("label_collapse"));
        assert_eq!(g.check_unfiled("1b2", Some("a.example")), Ok(()));
        // the boundary: 4 collapsed domains are left to OOD and the caps, 5 are a collapse
        let four: Vec<(String, usize, f64)> = six[..4].iter().map(|d| (d.to_string(), 2, 0.999)).collect();
        assert!(!collapsed(&four, 5, 0.05));
        let five: Vec<(String, usize, f64)> = six[..5].iter().map(|d| (d.to_string(), 2, 0.999)).collect();
        assert!(collapsed(&five, 5, 0.05));
        // a mutant that ignores the domain count would refuse the single correct sender
        assert!(!collapsed(&[("github.com".into(), 24, 0.99999)], 5, 0.05));
    }

    #[test]
    fn a_served_model_without_its_training_domains_is_retrained_within_the_hour() {
        let dir = tempfile::tempdir().unwrap();
        let st = ModuleStore::open(dir.path(), "folders_tier1").unwrap();
        st.set("model_version", "2").unwrap();
        st.set("last_train", "1000").unwrap();
        assert!(!train_due(&st, 1000 + 3_599));
        assert!(train_due(&st, 1000 + 3_600), "no domain record: due after an hour");
        st.set("model_label_domains", "{}").unwrap();
        assert!(!train_due(&st, 1000 + 3_600), "with the record: the daily cycle again");
        assert!(train_due(&st, 1000 + TRAIN_EVERY_S));
    }

    #[test]
    fn the_training_domains_are_recorded_per_label() {
        let ex = Export {
            labels: vec!["1a1".into(), "1c1".into()],
            rows: vec![
                json!({ "label": "1a1", "fields": { "from_domain": "Wise.com" }, "weight": 1.0 }),
                json!({ "label": "1c1", "fields": { "from_domain": "github.com" }, "weight": 1.0 }),
                json!({ "label": "1c1", "fields": { "from_domain": "" }, "weight": 1.0 }),
            ],
            per_class: BTreeMap::new(), too_small: BTreeMap::new(), ambiguous: 0, manual: 0,
        };
        let d = label_domains(&ex);
        assert_eq!(d["1a1"].iter().collect::<Vec<_>>(), vec!["wise.com"]);
        assert_eq!(d["1c1"].iter().collect::<Vec<_>>(), vec!["github.com"]);
    }

    #[test]
    fn the_gate_reads_the_served_model_and_a_rollback_halts_apply() {
        let dir = tempfile::tempdir().unwrap();
        let st = ModuleStore::open(dir.path(), "folders_tier1").unwrap();
        st.set("model_thresholds", r#"{"0.9": 0.5, "0.95": 0.8}"#).unwrap();
        st.set("model_metrics", r#"{"per_label": {"1a1": {"precision": 0.97, "recall": 0.9, "n": 9}}}"#).unwrap();
        st.set("export_per_class", r#"{"1a1": 3}"#).unwrap();
        st.set("model_per_class", r#"{"1a1": 40}"#).unwrap();
        let g = ApplyGate::from_store(&st, "0.95");
        assert_eq!(g.threshold, Some(0.8));
        assert_eq!(g.trained.get("1a1"), Some(&40), "the served model's classes, not the last export's");
        assert_eq!(ApplyGate::from_store(&st, "0.9").threshold, Some(0.5));
        assert_eq!(effective_mode(true, "0.95", &st), Mode::Apply { target: "0.95".into() });
        assert_eq!(effective_mode(false, "0.95", &st), Mode::Shadow);
        assert_eq!(mode_word(true, &st), "apply");
        st.set("apply_halted", "rollback at 1").unwrap();
        assert_eq!(effective_mode(true, "0.95", &st), Mode::Shadow);
        assert_eq!(mode_word(true, &st), "apply_halted");
        resume(&st).unwrap();
        assert_eq!(mode_word(true, &st), "apply");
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
