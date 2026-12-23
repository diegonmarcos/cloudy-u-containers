//! #2214 the READ-ONLY plan of a staged candidate tree (`Rules::preview_next`).
//!
//! A folder-tree migration renames the live mailboxes, so it is previewed
//! first. The #2180 way (`apply_mode: preview`) paused all live filing for as
//! long as the preview stood, and the regenerated Sieve already filed new mail
//! into the new names. Here the live rules keep running unchanged and this
//! module only READS: it simulates, against the real mailbox, what the
//! candidate would do (the rename/merge plan exactly as `apply_renames` runs
//! it, the routing backfill, every view, the sender groups) and logs it as
//! `PREVIEW-NEXT ...` lines:
//!
//! * `before`: every live mailbox with its count and its ONE fate (kept,
//!   renamed, merged, retired, system, sender-tag; `UNMAPPED` must not occur);
//! * `after`: every candidate folder with its projected count;
//! * `partition`: mails in zero or in several folders of each exclusive axis;
//! * `regroup`: sender tags that change category beyond the declared rename;
//! * `totals`: scanned, in scope, routing membership lost (must be 0).
//!
//! Nothing here writes: no Mailbox/set, no Email/set.

use anyhow::Result;
use regex::Regex;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

use crate::filters::{
    body_attachment_types, email_matches, fill_sender_seen, headers_referenced, sender_tag_counts,
    uses_attach_type, uses_first_time, uses_recipients, AttachTypeCache, EMAIL_PROPS,
};
use crate::jmap::{Client, Mailbox};
use crate::rules::{PredicateNode, Rules, View};
use crate::senders::{all_groups, claim_of, home_groups, sender_label, Claim};

/// Run the plan on the first pass and then every Nth one.
pub const EVERY_POLLS: u64 = 20;

/// Axes whose folders must hold each in-scope mail exactly once, with the view
/// axes that make them up (priority and the 2C2 Spam view are one partition).
pub const EXCLUSIVE_AXES: &[(&str, &[&str])] = &[
    ("size", &["size"]),
    ("content", &["content"]),
    ("priority+spam", &["priority", "junk"]),
    ("relationship", &["relationship"]),
    ("authn", &["authn"]),
];

/// What the candidate does with one live mailbox.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Fate {
    /// Same name, declared in the candidate.
    Kept,
    /// `Mailbox/set` name update in place: mail and children kept.
    Renamed(String),
    /// Mail moved onto an existing (or earlier-renamed) mailbox, then destroyed.
    Merged(String),
    /// Declared retired (a derived view, an empty header), with the reason.
    Retired(String),
    /// A server role mailbox (Inbox, Sent ...): untouched.
    System,
    /// A per-sender tag: moves with its category folder.
    SenderTag,
    /// Nothing declares it: cleanup would reap it (mail to Inbox).
    Unmapped,
}

impl Fate {
    pub fn label(&self) -> &'static str {
        match self {
            Fate::Kept => "kept",
            Fate::Renamed(_) => "renamed",
            Fate::Merged(_) => "merged",
            Fate::Retired(_) => "retired",
            Fate::System => "system",
            Fate::SenderTag => "sender-tag",
            Fate::Unmapped => "UNMAPPED",
        }
    }
}

/// The rename plan exactly as `mailboxes::apply_renames` runs it, over the live
/// names: `old -> (new, in_place)`. In place when the new name is free and no
/// earlier entry already took it; otherwise a MERGE into that mailbox.
pub fn rename_plan(map: &BTreeMap<String, String>, live_names: &HashSet<&str>) -> BTreeMap<String, (String, bool)> {
    let mut out = BTreeMap::new();
    let mut pending: HashSet<&str> = HashSet::new();
    for (old, new) in map {
        if old == new || !live_names.contains(old.as_str()) {
            continue;
        }
        let in_place = !live_names.contains(new.as_str()) && !pending.contains(new.as_str());
        if in_place {
            pending.insert(new.as_str());
        }
        out.insert(old.clone(), (new.clone(), in_place));
    }
    out
}

/// The one fate of a live mailbox under the candidate. Order matters: a role
/// mailbox and a sender tag are never renamed; a rename beats "kept".
pub fn fate_of(
    name: &str,
    has_role: bool,
    is_sender_tag: bool,
    plan: &BTreeMap<String, (String, bool)>,
    next: &Rules,
    next_valid: &HashSet<String>,
) -> Fate {
    if has_role {
        return Fate::System;
    }
    if is_sender_tag {
        return Fate::SenderTag;
    }
    if let Some((target, in_place)) = plan.get(name) {
        return if *in_place { Fate::Renamed(target.clone()) } else { Fate::Merged(target.clone()) };
    }
    if next_valid.contains(name) {
        return Fate::Kept;
    }
    if let Some(reason) = next.folder_renames.retired.get(name) {
        return Fate::Retired(reason.clone());
    }
    Fate::Unmapped
}

/// Per exclusive axis: how many matched view hits a mail has.
pub fn axis_verdict(axis_hits: &HashMap<String, usize>, members: &[&str]) -> usize {
    members.iter().map(|a| axis_hits.get(*a).copied().unwrap_or(0)).sum()
}

/// `name` (a candidate folder) is in the candidate's view scope: it, or its
/// declared parent, matches the source regex (the sorter's own rule).
pub fn in_scope(name: &str, next: &Rules, src: &Regex) -> bool {
    src.is_match(name) || next.folder_parents.get(name).is_some_and(|p| src.is_match(p))
}

fn path_of(m: &Mailbox, by_id: &HashMap<&str, &Mailbox>) -> String {
    let mut segs = vec![m.name.clone()];
    let mut cur = m.parent_id.clone();
    for _ in 0..16 {
        let Some(pid) = cur else { break };
        let Some(p) = by_id.get(pid.as_str()) else { break };
        segs.push(p.name.clone());
        cur = p.parent_id.clone();
    }
    segs.reverse();
    segs.join("/")
}

/// Log the whole plan. Read-only.
/// #2214 one message's sender facts, gathered during the scan.
#[derive(Debug, Clone)]
pub struct SenderFact {
    pub claim: Claim,
    pub label: String,
    /// (retired folder it is in, that folder's declared home group)
    pub retired: Vec<(String, String)>,
    /// (live sender group of its current tag, the group that is expected to become)
    pub live_group: Option<(String, String)>,
}

/// Group counts, tags per group (by name)
pub type GroupCounts = BTreeMap<String, (usize, HashSet<String>)>;
/// retired folder -> (home, its mails, of which in that home)
pub type Homed = BTreeMap<String, (String, usize, usize)>;
/// (label, from group, to group) -> mails
pub type Regroup = BTreeMap<(String, String, String), usize>;

/// #2214 the PREVIEW-NEXT sender tallies. Every message counts under its label's home
/// ([`home_groups`], the same precedence `maintain_sender_tags` files by), never under its own
/// per-message group, so the preview shows what the apply pass will produce. Pure: the tests run it.
pub fn tally_senders(facts: &[SenderFact], next_groups: &[String]) -> (GroupCounts, Homed, Regroup) {
    let homes = home_groups(facts.iter().map(|f| (f.label.as_str(), f.claim)));
    let mut group_counts: GroupCounts = BTreeMap::new();
    let mut homed: Homed = BTreeMap::new();
    let mut regroup: Regroup = BTreeMap::new();
    for f in facts {
        let gname = next_groups[homes[&f.label]].clone();
        let e = group_counts.entry(gname.clone()).or_default();
        e.0 += 1;
        e.1.insert(f.label.clone());
        for (folder, home) in &f.retired {
            let h = homed.entry(folder.clone()).or_insert_with(|| (home.clone(), 0, 0));
            h.1 += 1;
            if *home == gname {
                h.2 += 1;
            }
        }
        if let Some((lg, expected)) = &f.live_group {
            if *expected != gname {
                *regroup.entry((f.label.clone(), lg.clone(), gname.clone())).or_default() += 1;
            }
        }
    }
    (group_counts, homed, regroup)
}

pub fn run(client: &Client, live: &Rules, next: &Rules, attach_cache: &mut AttachTypeCache) -> Result<()> {
    let started = std::time::Instant::now();
    let mailboxes = client.mailbox_get()?;
    let by_id: HashMap<&str, &Mailbox> = mailboxes.iter().map(|m| (m.id.as_str(), m)).collect();
    let live_group_names: Vec<&str> = all_groups(&live.sender_tags).into_iter().map(|g| g.name.as_str()).collect();
    let group_ids: HashSet<&str> = mailboxes
        .iter()
        .filter(|m| live_group_names.contains(&m.name.as_str()))
        .map(|m| m.id.as_str())
        .collect();
    let is_tag = |m: &Mailbox| m.parent_id.as_deref().is_some_and(|p| group_ids.contains(p));
    let live_names: HashSet<&str> = mailboxes.iter().map(|m| m.name.as_str()).collect();
    let plan = rename_plan(&next.folder_renames.map, &live_names);
    let next_valid = crate::mailboxes::valid_names(next);

    // ── BEFORE: every live mailbox, its count and its one fate ─────────
    let mut fates: HashMap<&str, Fate> = HashMap::new();
    let mut tally: BTreeMap<&'static str, usize> = BTreeMap::new();
    let mut group_tags: BTreeMap<String, (usize, u64)> = BTreeMap::new();
    let mut merged_mails = 0u64;
    for m in &mailboxes {
        let tag = is_tag(m);
        let fate = fate_of(&m.name, m.role.is_some(), tag, &plan, next, &next_valid);
        *tally.entry(fate.label()).or_default() += 1;
        if tag {
            let g = m
                .parent_id
                .as_deref()
                .and_then(|p| by_id.get(p))
                .map(|g| g.name.clone())
                .unwrap_or_default();
            let e = group_tags.entry(g).or_default();
            e.0 += 1;
            e.1 += m.total_emails;
        } else {
            let target = match &fate {
                Fate::Renamed(t) | Fate::Merged(t) | Fate::Retired(t) => t.as_str(),
                _ => "",
            };
            if let Fate::Merged(_) = fate {
                merged_mails += m.total_emails;
            }
            tracing::info!(
                "PREVIEW-NEXT before folder={:?} count={} fate={} target={:?}",
                path_of(m, &by_id),
                m.total_emails,
                fate.label(),
                target
            );
        }
        fates.insert(m.id.as_str(), fate);
    }
    for (g, (tags, mails)) in &group_tags {
        let to = plan.get(g).map(|(t, _)| t.as_str()).unwrap_or(g.as_str());
        tracing::info!("PREVIEW-NEXT before sender-group={g:?} tags={tags} mails={mails} moves_to={to:?}");
    }
    tracing::info!(
        "PREVIEW-NEXT fates {}",
        tally.iter().map(|(k, v)| format!("{k}={v}")).collect::<Vec<_>>().join(" ")
    );

    // Candidate name of a live mailbox's membership (None: a tag, retired or unmapped).
    let next_name = |id: &str| -> Option<String> {
        let m = by_id.get(id)?;
        match fates.get(id)? {
            Fate::Kept | Fate::System => Some(m.name.clone()),
            Fate::Renamed(t) | Fate::Merged(t) => Some(t.clone()),
            _ => None,
        }
    };

    // ── the mail: Inbox plus every live folder that is not a candidate view ──
    let next_views: Vec<&View> = next.filters.views.iter().filter(|v| !v.internal).collect();
    let view_names: HashSet<&str> = next_views.iter().map(|v| v.folder.as_str()).collect();
    let Some(inbox) = crate::mailboxes::find_inbox_id(&mailboxes).map(str::to_string) else {
        tracing::warn!("PREVIEW-NEXT: no inbox mailbox");
        return Ok(());
    };
    let mut scan: Vec<String> = vec![inbox.clone()];
    for m in &mailboxes {
        if m.role.is_some() || is_tag(m) || m.total_emails == 0 {
            continue;
        }
        if let Some(n) = next_name(m.id.as_str()) {
            if !view_names.contains(n.as_str()) {
                scan.push(m.id.clone());
            }
        }
    }
    let ids = client.email_query_in(&scan, None)?;

    let mut preds: Vec<&PredicateNode> = next.filters.views.iter().map(|v| &v.predicate).collect();
    preds.extend(next.routing.iter().map(|r| &r.predicate));
    preds.extend(next.filters.views.iter().filter_map(|v| v.unless.as_ref()));
    preds.extend(next.sender_tags.groups.iter().filter_map(|g| g.predicate.as_ref()));
    let mut props: Vec<String> = EMAIL_PROPS.iter().map(|s| s.to_string()).collect();
    props.extend(headers_referenced(preds.iter().copied()));
    if preds.iter().any(|p| uses_recipients(p)) {
        props.push("to".into());
        props.push("cc".into());
    }
    props.sort();
    props.dedup();
    let props_ref: Vec<&str> = props.iter().map(String::as_str).collect();
    let need_types = preds.iter().any(|p| uses_attach_type(p));
    let tag_counts = if preds.iter().any(|p| uses_first_time(p)) {
        Some(sender_tag_counts(&mailboxes, &live_group_names))
    } else {
        None
    };

    let src_re = Regex::new(&next.filters.source_folder_regex)?;
    let routing_folders: HashSet<&str> = next
        .routing
        .iter()
        .map(|r| r.folder.as_str())
        .chain(next.folders.get("junk").map(String::as_str))
        .chain(next.routing_keywords.iter().map(|k| k.folder.as_str()))
        .collect();
    let declared_routing = |rules: &Rules| -> HashSet<String> {
        let mut s: HashSet<String> = rules.folders.values().cloned().collect();
        for g in &rules.folder_groups {
            s.extend(g.children.values().cloned());
        }
        s
    };
    let next_routing_decl = declared_routing(next);
    let live_routing_decl = declared_routing(live);
    let live_routing_ids: HashSet<&str> = mailboxes
        .iter()
        .filter(|m| live_routing_decl.contains(&m.name) && !is_tag(*m))
        .map(|m| m.id.as_str())
        .collect();
    let next_groups: Vec<String> = all_groups(&next.sender_tags).iter().map(|g| g.name.clone()).collect();

    let now = crate::now_epoch();
    let mut after_counts: BTreeMap<String, usize> = BTreeMap::new();
    let mut view_counts: BTreeMap<String, usize> = BTreeMap::new();
    let mut sender_facts: Vec<SenderFact> = Vec::new();
    let mut axis_bad: BTreeMap<&str, (usize, usize)> = BTreeMap::new();
    let mut attach_uncovered = 0usize;
    let mut moves: BTreeMap<(String, String), usize> = BTreeMap::new();
    let mut lost_by: BTreeMap<String, usize> = BTreeMap::new();
    // Raw inputs of the 4E relationship axis, so its counts can be read against them.
    let (mut d_from, mut d_first, mut d_rcpt2, mut d_cc) = (0usize, 0usize, 0usize, 0usize);
    let (mut scanned, mut in_scope_n, mut routing_lost) = (0usize, 0usize, 0usize);

    for batch in ids.chunks(100) {
        let mut emails = client.email_get(batch, &props_ref)?;
        if need_types {
            let missing = attach_cache.missing(emails.iter());
            if !missing.is_empty() {
                for full in client.email_get(&missing, &["bodyStructure"])? {
                    let types = body_attachment_types(&full);
                    attach_cache.insert(full.id, types);
                }
            }
            for em in emails.iter_mut() {
                em.attach_types = attach_cache.get(&em.id).cloned();
            }
        }
        if let Some(counts) = &tag_counts {
            for em in emails.iter_mut() {
                fill_sender_seen(em, counts, &next.sender_tags);
            }
        }
        for em in &emails {
            scanned += 1;
            let mut after: HashSet<String> = em.mailbox_ids.keys().filter_map(|id| next_name(id.as_str())).collect();
            // The routing folders this mail is in today, under their candidate names.
            let routing_before: BTreeSet<String> =
                after.iter().filter(|n| next_routing_decl.contains(*n)).cloned().collect();
            after.retain(|n| !view_names.contains(n.as_str()));
            let in_src = after.iter().any(|n| in_scope(n, next, &src_re));
            if in_src {
                in_scope_n += 1;
                let hdr = |h: &str| em.headers.get(&format!("header:{h}:asText")).and_then(|v| v.as_str()).is_some();
                d_from += usize::from(hdr("From"));
                d_cc += usize::from(hdr("Cc"));
                d_first += usize::from(em.sender_seen.is_some_and(|n| n <= 1));
                d_rcpt2 += usize::from(em.to.len() + em.cc.len() >= 2);
                if let Some(f) = crate::routing::chosen_folder(next, em, now) {
                    after.retain(|n| !routing_folders.contains(n.as_str()));
                    after.insert(f.to_string());
                }
                let mut axis_hits: HashMap<String, usize> = HashMap::new();
                let wants = crate::keywords::view_wants(em, &next_views, now);
                for (vi, v) in next_views.iter().enumerate() {
                    if wants[vi] {
                        // A view kept ON a routing folder (2C2 Spam): its membership is the view's.
                        if next_routing_decl.contains(&v.folder) {
                            after.insert(v.folder.clone());
                        }
                        *view_counts.entry(v.folder.clone()).or_default() += 1;
                        if let Some(a) = v.axis.as_deref() {
                            *axis_hits.entry(a.to_string()).or_default() += 1;
                        }
                    }
                }
                for (name, members) in EXCLUSIVE_AXES {
                    let n = axis_verdict(&axis_hits, members);
                    let e = axis_bad.entry(*name).or_default();
                    if n == 0 {
                        e.0 += 1;
                    } else if n > 1 {
                        e.1 += 1;
                    }
                }
                if axis_hits.get("attach").copied().unwrap_or(0) == 0 {
                    attach_uncovered += 1;
                }
            }
            let had_routing = em.mailbox_ids.keys().any(|id| live_routing_ids.contains(id.as_str()));
            let routing_after: BTreeSet<String> =
                after.iter().filter(|n| next_routing_decl.contains(*n)).cloned().collect();
            if had_routing && routing_after.is_empty() {
                routing_lost += 1;
                let from: Vec<String> = em
                    .mailbox_ids
                    .keys()
                    .filter(|id| live_routing_ids.contains(id.as_str()))
                    .filter_map(|id| by_id.get(id.as_str()).map(|m| m.name.clone()))
                    .collect();
                *lost_by.entry(from.join(" + ")).or_default() += 1;
            }
            if routing_before != routing_after {
                let j = |s: &BTreeSet<String>| if s.is_empty() { "(none)".to_string() } else { s.iter().cloned().collect::<Vec<_>>().join(" + ") };
                *moves.entry((j(&routing_before), j(&routing_after))).or_default() += 1;
            }
            for n in &after {
                *after_counts.entry(n.clone()).or_default() += 1;
            }
            if let Some(claim) = claim_of(em, &next.sender_tags, &next.filters.views, now) {
                let addr = em.from.first().and_then(|a| a.email.as_deref()).unwrap_or("").to_ascii_lowercase();
                let label = sender_label(&addr, &next.sender_tags);
                let retired: Vec<(String, String)> = em
                    .mailbox_ids
                    .keys()
                    .filter_map(|id| by_id.get(id.as_str()))
                    .filter_map(|m| next.folder_renames.homes.get(&m.name).map(|h| (m.name.clone(), h.clone())))
                    .collect();
                let live_group = em.mailbox_ids.keys().find_map(|id| {
                    let m = by_id.get(id.as_str())?;
                    if !is_tag(*m) {
                        return None;
                    }
                    m.parent_id.as_deref().and_then(|p| by_id.get(p)).map(|g| g.name.clone())
                });
                let live_group = live_group.map(|lg| {
                    let expected = plan.get(&lg).map(|(t, _)| t.clone()).unwrap_or_else(|| lg.clone());
                    (lg, expected)
                });
                sender_facts.push(SenderFact { claim, label, retired, live_group });
            }
        }
    }
    // #2214 the sender tallies follow each label's ONE home, exactly as maintain_sender_tags files it.
    let (group_counts, homed, regroup) = tally_senders(&sender_facts, &next_groups);

    // ── AFTER: every candidate folder ───────────────────────────────────
    let role_names: HashSet<&str> = mailboxes.iter().filter(|m| m.role.is_some()).map(|m| m.name.as_str()).collect();
    let parents: HashSet<&str> = next.folder_parents.values().map(String::as_str).collect();
    let mut names: Vec<&String> = next_valid.iter().filter(|n| !role_names.contains(n.as_str())).collect();
    names.sort();
    for n in names {
        let (kind, count) = if view_names.contains(n.as_str()) {
            ("view", view_counts.get(n).copied().unwrap_or(0))
        } else if next_groups.contains(n) {
            ("sender-group", group_counts.get(n).map(|g| g.0).unwrap_or(0))
        } else if next_routing_decl.contains(n) {
            ("routing", after_counts.get(n).copied().unwrap_or(0))
        } else if parents.contains(n.as_str()) {
            ("header", after_counts.get(n).copied().unwrap_or(0))
        } else {
            ("folder", after_counts.get(n).copied().unwrap_or(0))
        };
        if kind == "sender-group" {
            let tags = group_counts.get(n).map(|g| g.1.len()).unwrap_or(0);
            tracing::info!("PREVIEW-NEXT after folder={n:?} kind={kind} count={count} tags={tags}");
        } else {
            tracing::info!("PREVIEW-NEXT after folder={n:?} kind={kind} count={count}");
        }
    }
    for (axis, (none, many)) in &axis_bad {
        tracing::info!("PREVIEW-NEXT partition axis={axis} in_scope={in_scope_n} in_none={none} in_many={many}");
    }
    tracing::info!("PREVIEW-NEXT partition axis=attach-coverage in_scope={in_scope_n} in_none={attach_uncovered}");
    let mut regroups: Vec<(&(String, String, String), &usize)> = regroup.iter().collect();
    regroups.sort_by(|a, b| b.1.cmp(a.1).then_with(|| a.0.cmp(b.0)));
    for ((label, from, to), n) in regroups.iter().take(60) {
        tracing::info!("PREVIEW-NEXT regroup tag={label:?} from={from:?} to={to:?} mails={n}");
    }
    // Routing membership that changes beyond the declared renames (the backfill re-filing).
    let mut moved: Vec<(&(String, String), &usize)> = moves.iter().collect();
    moved.sort_by(|a, b| b.1.cmp(a.1).then_with(|| a.0.cmp(b.0)));
    for ((from, to), n) in moved.iter().take(40) {
        tracing::info!("PREVIEW-NEXT move from={from:?} to={to:?} mails={n}");
    }
    tracing::info!(
        "PREVIEW-NEXT diag relationship-inputs in_scope={in_scope_n} from_header={d_from} cc_header={d_cc} recipients_2plus={d_rcpt2} sender_tag_at_most_1={d_first}"
    );
    for (folder, (home, n, ok)) in &homed {
        tracing::info!("PREVIEW-NEXT home folder={folder:?} home={home:?} mails={n} in_home={ok} outside_home={}", n - ok);
    }
    for (from, n) in &lost_by {
        tracing::warn!("PREVIEW-NEXT lost from={from:?} mails={n}");
    }
    let in_place = plan.values().filter(|(_, p)| *p).count();
    tracing::info!(
        "PREVIEW-NEXT totals scanned={scanned} in_scope={in_scope_n} routing_lost={routing_lost} routing_moved={} unmapped={} renames_in_place={in_place} merges={} merged_mails={merged_mails} regrouped_tags={} took={:.0}s",
        moves.values().sum::<usize>(),
        tally.get("UNMAPPED").copied().unwrap_or(0),
        plan.len() - in_place,
        regroup.len(),
        started.elapsed().as_secs_f64()
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn next_rules() -> Rules {
        serde_json::from_value(json!({
            "account": "me",
            "folders": { "proj_me": "2A1 Me", "junk": "2C2 Spam" },
            "root_folders": ["20___ PROJ"],
            "folder_parents": { "2A1 Me": "2A___ Proj", "2A___ Proj": "20___ PROJ", "2C2 Spam": "2C___ Bulk" },
            "folder_renames": {
                "map": { "10 Me": "2A1 Me", "11 Admin": "2A1 Me", "VPS Oracle": "2A3C-1 Host", "VPS Git": "2A3C-1 Host" },
                "retired": { "Bd Older": "derived view" }
            },
            "filters": { "views": [
                { "folder": "4A1 Tiny", "axis": "size", "predicate": { "type": "size_max", "bytes": 10 } },
                { "folder": "Fa Gov", "axis": "sender", "internal": true, "predicate": { "type": "from_domain", "values": ["bund.de"] } }
            ] }
        }))
        .unwrap()
    }

    fn names<'a>(v: &[&'a str]) -> HashSet<&'a str> {
        v.iter().copied().collect()
    }

    #[test]
    fn rename_plan_is_in_place_first_then_merges_like_apply_renames() {
        let r = next_rules();
        let plan = rename_plan(&r.folder_renames.map, &names(&["10 Me", "11 Admin", "VPS Git", "VPS Oracle"]));
        // BTreeMap order: "10 Me" first (in place), "11 Admin" folds into it.
        assert_eq!(plan.get("10 Me"), Some(&("2A1 Me".to_string(), true)));
        assert_eq!(plan.get("11 Admin"), Some(&("2A1 Me".to_string(), false)));
        // "VPS Git" < "VPS Oracle": Git renamed in place, Oracle merged.
        assert_eq!(plan.get("VPS Git"), Some(&("2A3C-1 Host".to_string(), true)));
        assert_eq!(plan.get("VPS Oracle"), Some(&("2A3C-1 Host".to_string(), false)));
    }

    #[test]
    fn rename_onto_an_existing_folder_is_a_merge_and_absent_olds_are_skipped() {
        let r = next_rules();
        let plan = rename_plan(&r.folder_renames.map, &names(&["11 Admin", "2A1 Me"]));
        assert_eq!(plan.get("11 Admin"), Some(&("2A1 Me".to_string(), false)));
        assert!(!plan.contains_key("10 Me"));
        assert_eq!(plan.len(), 1);
    }

    #[test]
    fn every_live_mailbox_gets_exactly_one_fate() {
        let r = next_rules();
        let valid = crate::mailboxes::valid_names(&r);
        let plan = rename_plan(&r.folder_renames.map, &names(&["10 Me", "11 Admin", "Bd Older", "Stray"]));
        assert_eq!(fate_of("Inbox", true, false, &plan, &r, &valid), Fate::System);
        assert_eq!(fate_of("ryanair.com", false, true, &plan, &r, &valid), Fate::SenderTag);
        assert_eq!(fate_of("10 Me", false, false, &plan, &r, &valid), Fate::Renamed("2A1 Me".into()));
        assert_eq!(fate_of("11 Admin", false, false, &plan, &r, &valid), Fate::Merged("2A1 Me".into()));
        assert_eq!(fate_of("2C2 Spam", false, false, &plan, &r, &valid), Fate::Kept);
        assert_eq!(fate_of("Bd Older", false, false, &plan, &r, &valid), Fate::Retired("derived view".into()));
        assert_eq!(fate_of("Stray", false, false, &plan, &r, &valid), Fate::Unmapped);
        // An internal view has no mailbox: a live folder of that name is NOT kept.
        assert_eq!(fate_of("Fa Gov", false, false, &plan, &r, &valid), Fate::Unmapped);
    }

    #[test]
    fn scope_follows_the_name_or_the_declared_parent() {
        let r = next_rules();
        let re = Regex::new("^(Inbox$|2A|2C2 )").unwrap();
        assert!(in_scope("Inbox", &r, &re));
        assert!(in_scope("2A1 Me", &r, &re));
        assert!(in_scope("2C2 Spam", &r, &re));
        assert!(!in_scope("4A1 Tiny", &r, &re));
        assert!(!in_scope("2B2 Alerts", &r, &re));
    }

    #[test]
    fn axis_verdict_sums_the_member_axes() {
        let hits: HashMap<String, usize> = [("priority".to_string(), 1), ("junk".to_string(), 1)].into_iter().collect();
        assert_eq!(axis_verdict(&hits, &["priority", "junk"]), 2);
        assert_eq!(axis_verdict(&hits, &["size"]), 0);
    }

    /// The COMMITTED asset (what the container mounts) and its staged candidate
    /// load with THIS binary: an atom the generator emits but the sorter does not
    /// know would be a startup crash on the host, so it fails here first.
    fn committed_asset() -> Rules {
        let path = concat!(env!("CARGO_MANIFEST_DIR"), "/../../dist/assets/mail-rules.json");
        Rules::load(path).expect("committed mail-rules.json loads")
    }

    #[test]
    fn the_committed_asset_and_its_candidate_load() {
        let live = committed_asset();
        if let Some(next) = live.preview_next.as_deref() {
            assert_eq!(next.account, live.account);
            assert!(next.preview_next.is_none(), "a candidate never nests another");
            assert!(!next.is_preview(), "the candidate is the apply-mode target state");
        }
    }

    /// #2214 the candidate keeps the live rules' invariants: every live mailbox
    /// the live rules DECLARE has one fate (renamed, merged, kept or retired),
    /// the size axis tiles, and no candidate name carries the IMAP separator.
    #[test]
    fn the_candidate_maps_every_declared_live_folder_and_tiles_size() {
        let live = committed_asset();
        let Some(next) = live.preview_next.as_deref() else { return };
        let live_declared = crate::mailboxes::valid_names(&live);
        let names: HashSet<&str> = live_declared.iter().map(String::as_str).collect();
        let plan = rename_plan(&next.folder_renames.map, &names);
        let next_valid = crate::mailboxes::valid_names(next);
        let mut unmapped: Vec<&str> = Vec::new();
        for n in &names {
            // System folders are role mailboxes on the server; the declaration lists them too.
            if crate::mailboxes::SYSTEM_FOLDERS.contains(n) {
                continue;
            }
            if fate_of(n, false, false, &plan, next, &next_valid) == Fate::Unmapped {
                unmapped.push(*n);
            }
        }
        unmapped.sort();
        assert!(unmapped.is_empty(), "live folders with no fate in the candidate: {unmapped:?}");
        for (old, (new, _)) in &plan {
            assert!(next_valid.contains(new), "rename {old:?} -> {new:?} names no declared candidate folder");
        }
        for n in &next_valid {
            assert!(!n.contains('/'), "candidate folder {n:?} carries the IMAP hierarchy separator");
        }
        let size: Vec<&View> = next.filters.views.iter().filter(|v| v.axis.as_deref() == Some("size")).collect();
        assert_eq!(size.len(), 4, "4A SIZE has four buckets");
        for bytes in [0u64, 51199, 51200, 51201, 1048575, 1048576, 10485759, 10485760, 1 << 31] {
            let em: crate::jmap::Email = serde_json::from_value(json!({"id": "e", "size": bytes})).unwrap();
            let n = size.iter().filter(|v| email_matches(&em, &v.predicate, 0.0)).count();
            assert_eq!(n, 1, "a {bytes}-byte mail lands in {n} size buckets");
        }
    }

    /// #2214 cloudflare.com: 24 mails nothing claims (fallback), 2 claimed by 1C1. The preview must count
    /// all 26 under the label's ONE home (1C1), as maintain_sender_tags files them.
    fn cloudflare_facts() -> (Vec<SenderFact>, Vec<String>) {
        let groups: Vec<String> = ["1C1 Dev", "1Z9 Unknown"].iter().map(|s| s.to_string()).collect();
        let mut facts = Vec::new();
        for _ in 0..24 {
            facts.push(SenderFact {
                claim: (crate::senders::RANK_FALLBACK, 1),
                label: "cloudflare.com".into(),
                retired: vec![],
                live_group: Some(("1Z9 Unknown".into(), "1Z9 Unknown".into())),
            });
        }
        for _ in 0..2 {
            facts.push(SenderFact {
                claim: (crate::senders::RANK_RULE, 0),
                label: "cloudflare.com".into(),
                retired: vec![("Fe Dev".into(), "1C1 Dev".into())],
                live_group: Some(("1C1 Dev".into(), "1C1 Dev".into())),
            });
        }
        (facts, groups)
    }

    /// What the apply pass produces: every label in exactly one group, the one home_groups picks.
    fn counts_follow_homes(facts: &[SenderFact], groups: &[String], gc: &GroupCounts) -> Result<(), String> {
        let homes = home_groups(facts.iter().map(|f| (f.label.as_str(), f.claim)));
        for (label, gi) in &homes {
            let holders: Vec<&String> = gc.iter().filter(|(_, (_, tags))| tags.contains(label)).map(|(g, _)| g).collect();
            if holders != vec![&groups[*gi]] {
                return Err(format!("{label} counted under {holders:?}, home {}", groups[*gi]));
            }
        }
        let total: usize = gc.values().map(|(n, _)| *n).sum();
        if total != facts.len() {
            return Err(format!("{total} counted of {}", facts.len()));
        }
        Ok(())
    }

    #[test]
    fn the_sender_tallies_count_every_mail_under_its_label_home() {
        let (facts, groups) = cloudflare_facts();
        let (gc, homed, regroup) = tally_senders(&facts, &groups);
        assert_eq!(gc.get("1C1 Dev").map(|g| g.0), Some(26));
        assert!(gc.get("1Z9 Unknown").is_none(), "{gc:?}");
        assert!(counts_follow_homes(&facts, &groups, &gc).is_ok());
        // the 24 tagged under 1Z9 today regroup into the home
        assert_eq!(regroup.get(&("cloudflare.com".to_string(), "1Z9 Unknown".to_string(), "1C1 Dev".to_string())), Some(&24));
        assert_eq!(regroup.len(), 1);
        assert_eq!(homed.get("Fe Dev"), Some(&("1C1 Dev".to_string(), 2, 2)));
    }

    /// Mutant: the pre-#2214 per-message tally (each mail under its own claim) is caught.
    #[test]
    fn the_per_message_tally_is_caught() {
        let (facts, groups) = cloudflare_facts();
        let mut mutant: GroupCounts = BTreeMap::new();
        for f in &facts {
            let e = mutant.entry(groups[f.claim.1].clone()).or_default();
            e.0 += 1;
            e.1.insert(f.label.clone());
        }
        assert!(counts_follow_homes(&facts, &groups, &mutant).unwrap_err().contains("cloudflare.com"));
    }
}
