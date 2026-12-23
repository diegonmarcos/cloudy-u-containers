//! The `a___ SENDER` family (#2180): a tag per sender, grouped into category
//! folders, plus the read-only PREVIEW of the whole redesign.
//!
//! A sender tag is a JMAP mailbox named after the sender (`skyscanner.net`),
//! parented under its category folder (`aa ✈️ Travel`), which hangs off the
//! section title (`a___ SENDER`). Like every other view here it is a LABEL:
//! the message keeps Inbox, gains the sender mailbox, and nothing is copied or
//! moved. The category comes from a declared mapping (`sender_tags` in the
//! rules: the F0 sender views plus extra domains), never from code, and a
//! sender nothing claims lands in the fallback group.
//!
//! Auto-create: every poll the messages that carry no sender tag yet are read,
//! each distinct (group, sender) that has no mailbox gets one in a single
//! `Mailbox/set`, then membership is added. Every `full_rescan_every` polls ALL
//! mail is re-evaluated, so an edited mapping regroups history too.
//!
//! Nothing here removes a message from any mailbox other than a sender tag it
//! is moving away from, so no mail can be lost by this pass.

use anyhow::Result;
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, HashMap, HashSet};

use crate::filters::{email_matches, headers_referenced, EMAIL_PROPS};
use crate::jmap::{Client, Email, Mailbox};
use crate::rules::{Rules, SenderGroup, SenderTags, View};

/// Mailbox creations per `Mailbox/set`.
const CREATE_CHUNK: usize = 50;

/// Registrable-ish domain of `domain`: the last two labels, or three when the
/// last two form a declared multi-part suffix (`co.uk`).
pub fn registrable(domain: &str, multi: &[String]) -> String {
    let labels: Vec<&str> = domain.split('.').filter(|l| !l.is_empty()).collect();
    if labels.len() <= 2 {
        return labels.join(".");
    }
    let last_two = format!("{}.{}", labels[labels.len() - 2], labels[labels.len() - 1]);
    let take = if multi.iter().any(|m| m.eq_ignore_ascii_case(&last_two)) { 3 } else { 2 };
    labels[labels.len() - take..].join(".")
}

/// The tag name for the sender of `addr` (a full, lowercase address).
pub fn sender_label(addr: &str, st: &SenderTags) -> String {
    let addr = addr.trim().to_ascii_lowercase();
    let domain = addr.rsplit('@').next().unwrap_or("");
    if addr.is_empty() || !addr.contains('@') || domain.is_empty() {
        return "unknown sender".to_string();
    }
    if st.personal_domains.iter().any(|d| d.eq_ignore_ascii_case(domain)) {
        return addr.replace('/', "-");
    }
    let reg = registrable(domain, &st.multi_part_suffixes);
    match st.label_overrides.get(&reg) {
        Some(label) if !label.trim().is_empty() => label.replace('/', "-"),
        _ => reg.replace('/', "-"),
    }
}

/// Every group in match order, the fallback last.
pub fn all_groups(st: &SenderTags) -> Vec<&SenderGroup> {
    st.groups.iter().chain(st.fallback.iter()).collect()
}

fn address_of(em: &Email) -> String {
    em.from.first().and_then(|a| a.email.as_deref()).unwrap_or("").to_ascii_lowercase()
}

/// #2214 the claim that puts a message in a group: `(rank, group index)`,
/// lowest wins. Rank is the precedence [`group_of`] applies: 0 a manual
/// keyword, 1 the tier 0 rules, 2 tier 2, 3 tier 1, 4 the fallback; within a
/// rank the first declared group wins.
pub type Claim = (u8, usize);

pub const RANK_MANUAL: u8 = 0;
pub const RANK_RULE: u8 = 1;
pub const RANK_TIER2: u8 = 2;
pub const RANK_TIER1: u8 = 3;
pub const RANK_FALLBACK: u8 = 4;

/// Index into [`all_groups`] of the group `em`'s sender belongs to. The first
/// group that claims it wins; a sender nothing claims gets the fallback (the
/// last entry), or `None` if no fallback is declared.
pub fn group_of(em: &Email, st: &SenderTags, views: &[View], now: f64) -> Option<usize> {
    claim_of(em, st, views, now).map(|(_, gi)| gi)
}

/// [`group_of`] with the rank of the claim that decided it.
pub fn claim_of(em: &Email, st: &SenderTags, views: &[View], now: f64) -> Option<Claim> {
    // #2214 M2 keyword precedence: manual, then the rules below, then tier 2, then tier 1.
    let by_keyword = |tier: crate::keywords::Tier| -> Option<usize> {
        if st.keyword_prefix.is_empty() {
            return None;
        }
        let kws: Vec<String> = all_groups(st)
            .iter()
            .map(|g| format!("{}{}", st.keyword_prefix, g.code.to_ascii_lowercase()))
            .collect();
        crate::keywords::first_at(em, kws.iter().enumerate().map(|(i, k)| (i, Some(k.as_str()))), tier)
    };
    if let Some(i) = by_keyword(crate::keywords::Tier::Manual) {
        return Some((RANK_MANUAL, i));
    }
    if let Some(i) = rule_group_of(em, st, views, now) {
        return Some((RANK_RULE, i));
    }
    if let Some(i) = by_keyword(crate::keywords::Tier::Tier2) {
        return Some((RANK_TIER2, i));
    }
    if let Some(i) = by_keyword(crate::keywords::Tier::Tier1) {
        return Some((RANK_TIER1, i));
    }
    st.fallback.as_ref().map(|_| (RANK_FALLBACK, st.groups.len()))
}

/// #2214 ONE home category per sender tag. A tag is per sender (domain), but a
/// claim is per message, so the mail of one domain used to fall into several
/// categories and every one of them got its own copy of the tag (cloudflare.com
/// under both 1Z9 and 1C1). The home is the best claim ANY of the label's
/// messages makes, by the precedence of [`group_of`]: a lower rank wins, then
/// the first declared group. Message counts never outvote a claim.
pub fn home_groups<'a>(claims: impl IntoIterator<Item = (&'a str, Claim)>) -> HashMap<String, usize> {
    let mut best: HashMap<String, Claim> = HashMap::new();
    for (label, c) in claims {
        best.entry(label.to_string()).and_modify(|b| if c < *b { *b = c }).or_insert(c);
    }
    best.into_iter().map(|(l, (_, gi))| (l, gi)).collect()
}

/// #2214 the group a label's tag goes in on this pass. A full rescan reads all
/// Inbox mail, so its home is authoritative. An incremental pass reads only
/// untagged mail, so its "home" is a partial view: a label that already has a
/// copy keeps using one (the home copy if it exists, else the copy in the first
/// declared group) and the pass never creates a second copy. The next full
/// rescan moves the tag if the precedence says otherwise.
pub fn pass_group(home: usize, full: bool, copies: &BTreeMap<usize, String>) -> usize {
    if full || copies.is_empty() || copies.contains_key(&home) {
        return home;
    }
    *copies.keys().next().expect("non-empty")
}

/// #2214 what a full rescan does with one existing copy of a sender tag.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TagCopy {
    /// The label's home copy: untouched.
    Home,
    /// A copy outside the label's home category: every message in it is MERGED
    /// into the home copy (this one membership moves, Inbox, every other
    /// mailbox and every keyword stay), then the copy is destroyed only once it
    /// is empty, with the polite destroy (never onDestroyRemoveEmails).
    Merge(String),
    /// No home was decided this pass (no Inbox mail of that sender) or the home
    /// copy does not exist: left alone, never emptied.
    Keep,
}

/// #2214 every existing sender-tag copy (`(group id, label) -> id`) and its
/// fate. Pure: the unit tests execute it.
pub fn plan_tag_copies(
    homes: &HashMap<String, usize>,
    gids: &[String],
    by_key: &HashMap<(String, String), String>,
) -> BTreeMap<String, TagCopy> {
    let mut out = BTreeMap::new();
    for ((gid, label), id) in by_key {
        let fate = match homes.get(label).and_then(|h| gids.get(*h)) {
            None => TagCopy::Keep,
            Some(home_gid) if home_gid == gid => TagCopy::Home,
            Some(home_gid) => match by_key.get(&(home_gid.clone(), label.clone())) {
                Some(home_id) if home_id != id => TagCopy::Merge(home_id.clone()),
                _ => TagCopy::Keep,
            },
        };
        out.insert(id.clone(), fate);
    }
    out
}

/// #2214 a copy is destroyed only when it is a declared-stale duplicate
/// ([`TagCopy::Merge`]), its merge drained it, and a fresh query finds it empty.
pub fn destroy_allowed(fate: &TagCopy, drained: bool, left: usize) -> bool {
    matches!(fate, TagCopy::Merge(_)) && drained && left == 0
}

/// #2214 merge every [`TagCopy::Merge`] copy into its home copy, page by page
/// (bounded), then destroy it ONLY once a fresh query shows it empty. A page
/// with a rejected update stops that copy, which then stays. Returns
/// (messages merged, copies removed).
fn merge_tag_copies(client: &Client, plan: &BTreeMap<String, TagCopy>, names: &HashMap<String, String>) -> (usize, usize) {
    let mut merged = 0usize;
    let mut removed = 0usize;
    for (copy, fate) in plan {
        let TagCopy::Merge(home) = fate else { continue };
        let name = names.get(copy).map(String::as_str).unwrap_or("?");
        let moved = (|| -> Result<(usize, bool)> {
            let mut total = 0usize;
            for _ in 0..1000 {
                let eids = client.email_query_in(&[copy.clone()], Some(crate::jmap::PAGE))?;
                if eids.is_empty() {
                    return Ok((total, true));
                }
                let mut updates: Map<String, Value> = Map::new();
                for eid in &eids {
                    updates.insert(
                        eid.clone(),
                        Value::Object(crate::inbox_guard::membership_patch(&[home.as_str()], &[copy.as_str()])),
                    );
                }
                let res = client.email_set(updates)?;
                total += res.updated.len();
                // Every update must be confirmed; a rejected or silently dropped one stops this copy.
                if !res.not_updated.is_empty() || res.updated.len() < eids.len() {
                    for (eid, err) in res.not_updated.iter().take(3) {
                        tracing::warn!("sender tags: merge of {name:?} ({copy}) rejected {eid}: {err}");
                    }
                    return Ok((total, false));
                }
            }
            Ok((total, false))
        })();
        let (n, drained) = match moved {
            Ok(v) => v,
            Err(e) => {
                tracing::warn!("sender tags: merge of {name:?} ({copy}) failed: {e}");
                continue;
            }
        };
        merged += n;
        if n > 0 {
            tracing::info!("sender tags: merged duplicate {name:?} ({copy}) into its home copy {home} ({n} message(s))");
        }
        if !drained {
            continue;
        }
        // Empty AND declared stale: the same polite destroy cleanup_stale uses.
        let left = match client.email_query_in(&[copy.clone()], Some(1)) {
            Ok(left) => left.len(),
            Err(e) => {
                tracing::warn!("sender tags: recheck of {name:?} ({copy}) failed: {e}");
                continue;
            }
        };
        if !destroy_allowed(fate, drained, left) {
            continue;
        }
        match client.mailbox_set(None, None, Some(vec![copy.clone()]), false) {
            Ok(r) if r.destroyed.iter().any(|d| d == copy) => {
                removed += 1;
                tracing::info!("sender tags: removed the emptied duplicate {name:?} ({copy})");
            }
            Ok(r) => tracing::warn!("sender tags: not removing {name:?} ({copy}) yet: {:?}", r.not_destroyed.get(copy)),
            Err(e) => tracing::warn!("sender tags: destroy of {name:?} ({copy}) failed: {e}"),
        }
    }
    (merged, removed)
}

/// The tier 0 claim: the first group whose domains, views or predicate claim
/// the sender; None when only the fallback would.
fn rule_group_of(em: &Email, st: &SenderTags, views: &[View], now: f64) -> Option<usize> {
    let addr = address_of(em);
    let domain = addr.rsplit('@').next().unwrap_or("").to_string();
    for (i, g) in st.groups.iter().enumerate() {
        let by_domain = g.domains.iter().any(|d| {
            let d = d.to_ascii_lowercase();
            domain == d || domain.ends_with(&format!(".{d}"))
        });
        let by_view = g.from_views.iter().any(|name| {
            views
                .iter()
                .find(|v| &v.folder == name)
                .is_some_and(|v| email_matches(em, &v.predicate, now))
        });
        // #2214 a group may claim through its own resolved predicate (1C4 own_domains).
        let by_predicate = g.predicate.as_ref().is_some_and(|p| email_matches(em, p, now));
        if by_domain || by_view || by_predicate {
            return Some(i);
        }
    }
    None
}

/// Membership patch for one message: add `wanted`, drop every OTHER sender-tag
/// mailbox it currently carries. `None` when it already is exactly right.
/// Never names Inbox or any non-sender mailbox.
pub fn sender_patch(wanted: &str, have: &[String]) -> Option<Map<String, Value>> {
    let remove: Vec<&str> = have.iter().filter(|h| h.as_str() != wanted).map(String::as_str).collect();
    let already = have.iter().any(|h| h == wanted);
    if already && remove.is_empty() {
        return None;
    }
    let add: Vec<&str> = if already { vec![] } else { vec![wanted] };
    Some(crate::inbox_guard::membership_patch(&add, &remove))
}

/// Every sender-tag mailbox id (children of a group folder) and the
/// `(group id, name) -> id` lookup.
fn tag_index(mailboxes: &[Mailbox], group_ids: &[String]) -> (HashSet<String>, HashMap<(String, String), String>) {
    let groups: HashSet<&str> = group_ids.iter().map(String::as_str).collect();
    let mut ids = HashSet::new();
    let mut by_key = HashMap::new();
    for mb in mailboxes {
        if let Some(p) = mb.parent_id.as_deref() {
            if groups.contains(p) {
                ids.insert(mb.id.clone());
                by_key.insert((p.to_string(), mb.name.clone()), mb.id.clone());
            }
        }
    }
    (ids, by_key)
}

fn group_ids(st: &SenderTags, mailboxes: &[Mailbox]) -> Option<Vec<String>> {
    let mut out = Vec::new();
    for g in all_groups(st) {
        out.push(mailboxes.iter().find(|m| m.name == g.name)?.id.clone());
    }
    Some(out)
}

fn props_for(rules: &Rules) -> Vec<String> {
    let st = &rules.sender_tags;
    let used: Vec<&View> = rules
        .filters
        .views
        .iter()
        .filter(|v| st.groups.iter().any(|g| g.from_views.contains(&v.folder)))
        .collect();
    let mut props: Vec<String> = EMAIL_PROPS.iter().map(|s| s.to_string()).collect();
    props.extend(headers_referenced(used.iter().map(|v| &v.predicate)));
    props.extend(headers_referenced(st.groups.iter().filter_map(|g| g.predicate.as_ref())));
    props
}

/// Create the missing sender tags, tag the messages. Returns messages updated.
pub fn maintain_sender_tags(client: &Client, rules: &Rules, mailboxes: &[Mailbox], poll: u64) -> Result<usize> {
    let st = &rules.sender_tags;
    if st.groups.is_empty() && st.fallback.is_none() {
        return Ok(0);
    }
    let Some(gids) = group_ids(st, mailboxes) else {
        tracing::warn!("sender tags: a category folder does not exist yet -- skipping");
        return Ok(0);
    };
    let Some(inbox) = crate::mailboxes::find_inbox_id(mailboxes).map(str::to_string) else {
        return Ok(0);
    };
    let (tag_ids, mut by_key) = tag_index(mailboxes, &gids);

    let rescan = if st.full_rescan_every == 0 { 120 } else { st.full_rescan_every };
    let full = poll % rescan == 0 || tag_ids.len() > 300;
    let ids = if full || tag_ids.is_empty() {
        client.email_query_in(&[inbox.clone()], None)?
    } else {
        let none_of: Vec<Value> = tag_ids.iter().map(|id| json!({ "inMailbox": id })).collect();
        client.email_query_filter(&json!({
            "operator": "AND",
            "conditions": [
                { "inMailbox": inbox },
                { "operator": "NOT", "conditions": none_of },
            ],
        }))?
    };
    if ids.is_empty() {
        return Ok(0);
    }

    let props_owned = props_for(rules);
    let props: Vec<&str> = props_owned.iter().map(String::as_str).collect();
    let now = crate::now_epoch();
    // (email id, claim, label, sender tags it has now)
    let mut claims: Vec<(String, Claim, String, Vec<String>)> = Vec::new();
    for batch in ids.chunks(100) {
        for em in client.email_get(batch, &props)? {
            let Some(claim) = claim_of(&em, st, &rules.filters.views, now) else { continue };
            let label = sender_label(&address_of(&em), st);
            let have: Vec<String> = em.mailbox_ids.keys().filter(|k| tag_ids.contains(*k)).cloned().collect();
            claims.push((em.id, claim, label, have));
        }
    }
    // #2214 one home per sender label, never one copy per category its mail fell into.
    let homes = home_groups(claims.iter().map(|(_, c, l, _)| (l.as_str(), *c)));
    let gi_of: HashMap<&str, usize> = gids.iter().enumerate().map(|(i, g)| (g.as_str(), i)).collect();
    let mut copies_of: HashMap<String, BTreeMap<usize, String>> = HashMap::new();
    for ((gid, label), id) in &by_key {
        if let Some(gi) = gi_of.get(gid.as_str()) {
            copies_of.entry(label.clone()).or_default().insert(*gi, id.clone());
        }
    }
    let empty = BTreeMap::new();
    let plan: Vec<(String, usize, String, Vec<String>)> = claims
        .into_iter()
        .map(|(id, _, label, have)| {
            let gi = pass_group(homes[&label], full, copies_of.get(&label).unwrap_or(&empty));
            (id, gi, label, have)
        })
        .collect();

    // Auto-create every (group, sender) that has no mailbox yet.
    let mut missing: BTreeMap<(usize, String), ()> = BTreeMap::new();
    for (_, gi, label, _) in &plan {
        if !by_key.contains_key(&(gids[*gi].clone(), label.clone())) {
            missing.insert((*gi, label.clone()), ());
        }
    }
    if !missing.is_empty() {
        let wanted: Vec<(usize, String)> = missing.into_keys().collect();
        let mut created = 0usize;
        for chunk in wanted.chunks(CREATE_CHUNK) {
            let mut creates: Map<String, Value> = Map::new();
            for (n, (gi, label)) in chunk.iter().enumerate() {
                creates.insert(
                    format!("s{n}"),
                    json!({
                        "name": label,
                        "parentId": gids[*gi],
                        "isSubscribed": st.subscribed,
                    }),
                );
            }
            let res = client.mailbox_set(Some(creates), None, None, false)?;
            for (n, (gi, label)) in chunk.iter().enumerate() {
                let id = res
                    .created
                    .get(&format!("s{n}"))
                    .and_then(|v| v.get("id"))
                    .and_then(Value::as_str);
                if let Some(id) = id {
                    by_key.insert((gids[*gi].clone(), label.clone()), id.to_string());
                    created += 1;
                }
            }
            for (r, err) in res.not_created.iter().take(3) {
                tracing::warn!("sender tag create failed {r}: {err}");
            }
        }
        tracing::info!("sender tags: created {created} tag(s)");
    }

    let mut updates: Map<String, Value> = Map::new();
    for (id, gi, label, have) in &plan {
        let Some(tag) = by_key.get(&(gids[*gi].clone(), label.clone())) else { continue };
        if let Some(patch) = sender_patch(tag, have) {
            updates.insert(id.clone(), Value::Object(patch));
        }
    }
    let mut ok = 0usize;
    if !updates.is_empty() {
        let n = updates.len();
        let (done, bad) = client.email_set_chunked(updates)?;
        if bad > 0 {
            tracing::warn!("sender tags: {bad} of {n} updates rejected");
        }
        tracing::info!("sender tags: tagged {done} message(s) ({} scanned, full={full})", ids.len());
        ok = done;
    }

    // #2214 a full rescan decided every home from all Inbox mail: merge the other
    // copies of each label into its home copy, remove the ones left empty.
    if full {
        let copy_plan = plan_tag_copies(&homes, &gids, &by_key);
        let names: HashMap<String, String> = by_key.iter().map(|((_, l), id)| (id.clone(), l.clone())).collect();
        let dups = copy_plan.values().filter(|f| matches!(f, TagCopy::Merge(_))).count();
        let mut per_label: HashMap<&str, usize> = HashMap::new();
        for (_, l) in by_key.keys() {
            *per_label.entry(l.as_str()).or_default() += 1;
        }
        let kept = by_key
            .iter()
            .filter(|((_, l), id)| per_label[l.as_str()] > 1 && copy_plan.get(*id) == Some(&TagCopy::Keep))
            .count();
        let (merged, removed) = if dups > 0 { merge_tag_copies(client, &copy_plan, &names) } else { (0, 0) };
        tracing::info!(
            "SENDER-HOMES labels={} duplicate_copies={dups} merged_messages={merged} removed_copies={removed} kept_duplicates={kept}",
            homes.len()
        );
    }
    Ok(ok)
}

/// Exactly-one check over a set of mutually exclusive views: how many of
/// `msgs` land in zero views and how many in more than one.
pub fn exclusivity(em_hits: &[usize]) -> (usize, usize) {
    let none = em_hits.iter().filter(|h| **h == 0).count();
    let many = em_hits.iter().filter(|h| **h > 1).count();
    (none, many)
}

/// READ-ONLY plan of the whole redesign: logs `PREVIEW ...` lines with the
/// per-folder counts the apply pass will produce, and changes nothing.
pub fn preview(client: &Client, rules: &Rules, mailboxes: &[Mailbox]) -> Result<()> {
    let st = &rules.sender_tags;
    let Some(inbox) = crate::mailboxes::find_inbox_id(mailboxes).map(str::to_string) else {
        tracing::warn!("PREVIEW: no inbox mailbox");
        return Ok(());
    };
    let ids = client.email_query_in(&[inbox], None)?;
    let content: Vec<&View> = rules
        .filters
        .views
        .iter()
        .filter(|v| v.axis.as_deref() == Some("content"))
        .collect();
    let mut props_owned: Vec<String> = props_for(rules);
    props_owned.extend(headers_referenced(content.iter().map(|v| &v.predicate)));
    props_owned.extend(headers_referenced(rules.routing.iter().map(|r| &r.predicate)));
    props_owned.sort();
    props_owned.dedup();
    let props: Vec<&str> = props_owned.iter().map(String::as_str).collect();

    let now = crate::now_epoch();
    let mut content_counts: BTreeMap<String, usize> = BTreeMap::new();
    let mut content_hits: Vec<usize> = Vec::new();
    let mut group_counts: BTreeMap<String, usize> = BTreeMap::new();
    let mut tag_counts: BTreeMap<(String, String), usize> = BTreeMap::new();
    let mut proj_counts: BTreeMap<String, usize> = BTreeMap::new();
    let groups = all_groups(st);
    // (claim, label) per message; the tag counts follow the label's home (#2214).
    let mut claimed: Vec<(Claim, String)> = Vec::new();
    for batch in ids.chunks(100) {
        for em in client.email_get(batch, &props)? {
            let mut hits = 0usize;
            for v in &content {
                if email_matches(&em, &v.predicate, now) {
                    *content_counts.entry(v.folder.clone()).or_default() += 1;
                    hits += 1;
                }
            }
            content_hits.push(hits);
            if let Some(c) = claim_of(&em, st, &rules.filters.views, now) {
                claimed.push((c, sender_label(&address_of(&em), st)));
            }
            if let Some(r) = rules.routing.iter().find(|r| email_matches(&em, &r.predicate, now)) {
                *proj_counts.entry(r.folder.clone()).or_default() += 1;
            }
        }
    }
    let homes = home_groups(claimed.iter().map(|(c, l)| (l.as_str(), *c)));
    for (_, label) in &claimed {
        let g = groups[homes[label]].name.clone();
        *group_counts.entry(g.clone()).or_default() += 1;
        *tag_counts.entry((g, label.clone())).or_default() += 1;
    }
    let (none, many) = exclusivity(&content_hits);
    tracing::info!("PREVIEW scanned={} content_in_no_view={none} content_in_many_views={many}", ids.len());
    for (name, n) in &content_counts {
        tracing::info!("PREVIEW content folder={name:?} count={n}");
    }
    for (name, n) in &group_counts {
        let tags = tag_counts.keys().filter(|(g, _)| g == name).count();
        tracing::info!("PREVIEW sender-group folder={name:?} count={n} tags={tags}");
    }
    for ((g, label), n) in &tag_counts {
        if *n >= 20 {
            tracing::info!("PREVIEW sender-tag group={g:?} tag={label:?} count={n}");
        }
    }
    for (name, n) in &proj_counts {
        tracing::info!("PREVIEW routed folder={name:?} count={n}");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn st() -> SenderTags {
        serde_json::from_value(json!({
            "section": "a___ SENDER",
            "groups": [
                { "code": "aa", "name": "aa Travel", "domains": ["ryanair.com", "skyscanner.net"] },
                { "code": "ab", "name": "ab Dev", "domains": ["github.com"] },
            ],
            "fallback": { "code": "zz", "name": "zz Others" },
            "personal_domains": ["gmail.com"],
            "multi_part_suffixes": ["co.uk"],
            "label_overrides": { "skyscanner.net": "Skyscanner" },
        }))
        .unwrap()
    }

    fn email(from: &str, boxes: &[&str]) -> Email {
        serde_json::from_value(json!({
            "id": "e1",
            "from": [{ "email": from }],
            "mailboxIds": boxes.iter().map(|b| (b.to_string(), json!(true))).collect::<Map<String, Value>>(),
        }))
        .unwrap()
    }

    #[test]
    fn label_is_the_registrable_domain_or_the_override() {
        let s = st();
        assert_eq!(sender_label("deals@e.ryanair.com", &s), "ryanair.com");
        assert_eq!(sender_label("x@mail.skyscanner.net", &s), "Skyscanner");
        assert_eq!(sender_label("x@news.shop.co.uk", &s), "shop.co.uk");
        assert_eq!(sender_label("Friend@Gmail.com", &s), "friend@gmail.com");
        assert_eq!(sender_label("", &s), "unknown sender");
    }

    #[test]
    fn senders_are_grouped_by_the_declared_mapping() {
        let s = st();
        assert_eq!(group_of(&email("a@mail.ryanair.com", &[]), &s, &[], 0.0), Some(0));
        assert_eq!(group_of(&email("a@skyscanner.net", &[]), &s, &[], 0.0), Some(0));
        assert_eq!(group_of(&email("a@github.com", &[]), &s, &[], 0.0), Some(1));
    }

    #[test]
    fn an_unknown_sender_falls_back_to_the_fallback_group() {
        let s = st();
        let idx = group_of(&email("a@never-seen.example", &[]), &s, &[], 0.0).unwrap();
        assert_eq!(all_groups(&s)[idx].name, "zz Others");
        let mut none = st();
        none.fallback = None;
        assert_eq!(group_of(&email("a@never-seen.example", &[]), &none, &[], 0.0), None);
    }

    #[test]
    fn a_group_can_borrow_the_predicate_of_a_declared_view() {
        let mut s = st();
        s.groups[0].domains.clear();
        s.groups[0].from_views = vec!["Fh Travel".into()];
        let views: Vec<View> = serde_json::from_value(json!([
            { "folder": "Fh Travel", "predicate": { "type": "from_domain", "values": ["booking.com"] } }
        ]))
        .unwrap();
        assert_eq!(group_of(&email("a@booking.com", &[]), &s, &views, 0.0), Some(0));
        assert_eq!(group_of(&email("a@other.com", &[]), &s, &views, 0.0), Some(2));
    }

    #[test]
    fn a_new_sender_is_tagged_and_an_existing_tag_is_left_alone() {
        let p = sender_patch("tagA", &[]).unwrap();
        assert!(p.contains_key("mailboxIds/tagA"));
        assert_eq!(p.len(), 1);
        assert!(sender_patch("tagA", &["tagA".to_string()]).is_none());
    }

    #[test]
    fn regrouping_moves_the_tag_and_never_touches_inbox() {
        let p = sender_patch("tagB", &["tagA".to_string()]).unwrap();
        assert_eq!(p.get("mailboxIds/tagB"), Some(&json!(true)));
        assert_eq!(p.get("mailboxIds/tagA"), Some(&Value::Null));
        assert!(!p.keys().any(|k| k.contains("inbox")));
    }

    #[test]
    fn exclusivity_counts_orphans_and_double_filed() {
        assert_eq!(exclusivity(&[1, 1, 1]), (0, 0));
        assert_eq!(exclusivity(&[1, 0, 2, 1]), (1, 1));
    }

    #[test]
    fn tag_index_finds_only_children_of_a_group() {
        let mbs: Vec<Mailbox> = serde_json::from_value(json!([
            { "id": "g1", "name": "aa Travel" },
            { "id": "t1", "name": "ryanair.com", "parentId": "g1" },
            { "id": "x1", "name": "elsewhere", "parentId": "other" },
        ]))
        .unwrap();
        let (ids, by_key) = tag_index(&mbs, &["g1".to_string()]);
        assert!(ids.contains("t1") && !ids.contains("x1"));
        assert_eq!(by_key.get(&("g1".to_string(), "ryanair.com".to_string())).map(String::as_str), Some("t1"));
    }

    /// #2214 1C4 Own Domains: a group claims through its own resolved predicate.
    #[test]
    fn a_group_can_claim_through_its_own_predicate() {
        let s: SenderTags = serde_json::from_value(json!({
            "section": "10___ SENDER",
            "groups": [
                { "code": "1C1", "name": "1C1 Dev", "domains": ["github.com"] },
                { "code": "1C4", "name": "1C4 Own", "predicate": { "any_of": [
                    { "type": "from_domain", "values": ["example.org"] },
                    { "type": "from_domain_suffix", "values": [".example.org"] } ] } }
            ],
            "fallback": { "code": "1Z9", "name": "1Z9 Unknown" }
        }))
        .unwrap();
        assert_eq!(group_of(&email("ci@mail.example.org", &[]), &s, &[], 0.0), Some(1));
        assert_eq!(group_of(&email("x@example.org", &[]), &s, &[], 0.0), Some(1));
        assert_eq!(group_of(&email("noreply@github.com", &[]), &s, &[], 0.0), Some(0));
        assert_eq!(group_of(&email("a@else.net", &[]), &s, &[], 0.0), Some(2));
    }

    /// #2214 the live me@ shape: categories 1A1 1B2 1B4 1C1 1C4 and the fallback 1Z9.
    fn live_st() -> SenderTags {
        serde_json::from_value(json!({
            "section": "10___ SENDER",
            "groups": [
                { "code": "1A1", "name": "1A1 Finance", "domains": ["wise.com"] },
                { "code": "1B2", "name": "1B2 Travel", "domains": ["booking.com"] },
                { "code": "1B4", "name": "1B4 Media", "predicate": { "type": "from_domain", "values": ["news.booking.com"] } },
                { "code": "1C1", "name": "1C1 Dev", "predicate": { "type": "from_domain", "values": ["notify.cloudflare.com"] } },
                { "code": "1C4", "name": "1C4 Own", "domains": ["diegonmarcos.com"] }
            ],
            "fallback": { "code": "1Z9", "name": "1Z9 Unknown" },
            "keyword_prefix": "$c3s_"
        }))
        .unwrap()
    }

    fn email_kw(from: &str, kws: &[&str]) -> Email {
        serde_json::from_value(json!({
            "id": "e1",
            "from": [{ "email": from }],
            "keywords": kws.iter().map(|k| (k.to_string(), json!(true))).collect::<Map<String, Value>>(),
        }))
        .unwrap()
    }

    /// The precedence invariant: one home per label, and it is the best claim (rank, then group order)
    /// any of the label's messages makes.
    fn homes_follow_precedence(claims: &[(&str, Claim)], homes: &HashMap<String, usize>) -> Result<(), String> {
        let labels: HashSet<&str> = claims.iter().map(|(l, _)| *l).collect();
        if homes.len() != labels.len() {
            return Err(format!("{} homes for {} labels", homes.len(), labels.len()));
        }
        for l in labels {
            let best = claims.iter().filter(|(x, _)| *x == l).map(|(_, c)| *c).min().unwrap();
            if homes.get(l) != Some(&best.1) {
                return Err(format!("{l}: home {:?}, best claim {best:?}", homes.get(l)));
            }
        }
        Ok(())
    }

    /// cloudflare.com today: 24 mails nothing claims (fallback 1Z9), 2 claimed by 1C1's predicate.
    fn cloudflare_claims() -> Vec<(&'static str, Claim)> {
        let s = live_st();
        let mut out = Vec::new();
        for _ in 0..24 {
            out.push(("cloudflare.com", claim_of(&email("billing@cloudflare.com", &[]), &s, &[], 0.0).unwrap()));
        }
        for _ in 0..2 {
            out.push(("cloudflare.com", claim_of(&email("a@notify.cloudflare.com", &[]), &s, &[], 0.0).unwrap()));
        }
        out
    }

    #[test]
    fn a_claim_carries_the_rank_group_of_applies() {
        let s = live_st();
        assert_eq!(claim_of(&email("a@wise.com", &[]), &s, &[], 0.0), Some((RANK_RULE, 0)));
        assert_eq!(claim_of(&email("a@never-seen.example", &[]), &s, &[], 0.0), Some((RANK_FALLBACK, 5)));
        assert_eq!(claim_of(&email_kw("a@never-seen.example", &["$c3s_1c1", "$c3s_m"]), &s, &[], 0.0), Some((RANK_MANUAL, 3)));
        assert_eq!(claim_of(&email_kw("a@never-seen.example", &["$c3s_1c1", "$c3s_t2"]), &s, &[], 0.0), Some((RANK_TIER2, 3)));
        assert_eq!(claim_of(&email_kw("a@never-seen.example", &["$c3s_1c1"]), &s, &[], 0.0), Some((RANK_TIER1, 3)));
        // a tier 1 keyword never beats a tier 0 rule; a manual one does
        assert_eq!(claim_of(&email_kw("a@wise.com", &["$c3s_1c1"]), &s, &[], 0.0), Some((RANK_RULE, 0)));
        assert_eq!(claim_of(&email_kw("a@wise.com", &["$c3s_1c1", "$c3s_m"]), &s, &[], 0.0), Some((RANK_MANUAL, 3)));
        for e in [email("a@wise.com", &[]), email_kw("a@x.example", &["$c3s_1b2", "$c3s_t2"])] {
            assert_eq!(group_of(&e, &s, &[], 0.0), claim_of(&e, &s, &[], 0.0).map(|c| c.1));
        }
    }

    #[test]
    fn one_home_per_sender_by_the_precedence_of_group_of() {
        let claims = cloudflare_claims();
        let homes = home_groups(claims.iter().copied());
        assert_eq!(homes.get("cloudflare.com"), Some(&3), "1C1 claims it, 24 unclaimed mails never outvote a claim");
        assert!(homes_follow_precedence(&claims, &homes).is_ok());
        // two rule claims: the first declared group wins (Booking.com: 1B2 before 1B4)
        let b = vec![("booking.com", (RANK_RULE, 2)), ("booking.com", (RANK_RULE, 1))];
        assert_eq!(home_groups(b.iter().copied()).get("booking.com"), Some(&1));
        // a manual refile beats every rule
        let m = vec![("wise.com", (RANK_RULE, 0)), ("wise.com", (RANK_MANUAL, 5))];
        assert_eq!(home_groups(m.iter().copied()).get("wise.com"), Some(&5));
    }

    /// Mutant: a majority vote (the most mails wins) puts cloudflare.com under 1Z9; the invariant catches it.
    #[test]
    fn a_majority_vote_home_is_caught() {
        let claims = cloudflare_claims();
        let mut votes: HashMap<usize, usize> = HashMap::new();
        for (_, c) in &claims {
            *votes.entry(c.1).or_default() += 1;
        }
        let majority = *votes.iter().max_by_key(|(_, n)| **n).unwrap().0;
        let mutant: HashMap<String, usize> = [("cloudflare.com".to_string(), majority)].into();
        assert_eq!(majority, 5);
        assert!(homes_follow_precedence(&claims, &mutant).unwrap_err().contains("cloudflare.com"));
    }

    /// Mutant: the pre-fix behaviour, a copy per category a domain's mail fell into, is caught.
    #[test]
    fn the_old_copy_per_category_is_caught() {
        let claims = cloudflare_claims();
        let per_category: HashSet<(String, usize)> = claims.iter().map(|(l, c)| (l.to_string(), c.1)).collect();
        assert_eq!(per_category.len(), 2, "the old pass made two cloudflare.com copies");
        let mutant: HashMap<String, usize> = per_category.iter().map(|(l, g)| (format!("{l}#{g}"), *g)).collect();
        assert!(homes_follow_precedence(&claims, &mutant).is_err());
    }

    /// #2214 tier 1 rollback: the intel service removes the $c3s_<code> keyword (and its $c3s_t1 provenance) it wrote, and
    /// nothing else. The next full rescan re-files the sender by its remaining claims: a sender only tier 1 claimed goes back
    /// to the fallback (the home copy is created when missing, each message's membership moves, Inbox is never named, the
    /// stale tier 1 copy is merged away); a sender a tier 0 rule claims never moved in the first place.
    #[test]
    fn a_rolled_back_tier1_claim_re_homes_the_sender_at_the_next_full_rescan() {
        let s = live_st();
        let label = "never-seen.example";
        let applied = email_kw("a@never-seen.example", &["$c3s_1c1", "$c3s_t1"]);
        let rolled_back = email_kw("a@never-seen.example", &[]);
        assert_eq!(claim_of(&applied, &s, &[], 0.0), Some((RANK_TIER1, 3)));
        assert_eq!(claim_of(&rolled_back, &s, &[], 0.0), Some((RANK_FALLBACK, 5)));
        let home_applied = home_groups([(label, claim_of(&applied, &s, &[], 0.0).unwrap())]);
        let home_after = home_groups([(label, claim_of(&rolled_back, &s, &[], 0.0).unwrap())]);
        assert_eq!(home_applied[label], 3, "tier 1 filed it under 1C1");
        assert_eq!(home_after[label], 5, "after the rollback its home is the fallback 1Z9");
        // only the tier 1 copy exists: the full rescan still targets the home (the loop creates the 1Z9 copy) ...
        let only_1c1: BTreeMap<usize, String> = [(3, "t-1c1".to_string())].into();
        assert_eq!(pass_group(5, true, &only_1c1), 5);
        assert_eq!(pass_group(5, false, &only_1c1), 3, "an incremental pass waits for the full rescan");
        // ... and moves the message's one sender membership from the 1C1 copy to it, never naming Inbox
        let patch = sender_patch("t-1z9", &["t-1c1".to_string()]).expect("a move");
        let keys: Vec<&str> = patch.keys().map(String::as_str).collect();
        assert_eq!(keys.len(), 2, "{keys:?}");
        assert!(keys.iter().all(|k| k.contains("t-1z9") || k.contains("t-1c1")), "{keys:?}");
        assert!(keys.iter().all(|k| !k.to_ascii_lowercase().contains("inbox")), "{keys:?}");
        // the next full rescan merges the stale 1C1 copy into the home copy and leaves the home alone
        let gids = gids();
        let by_key: HashMap<(String, String), String> = [
            (("g1c1".to_string(), label.to_string()), "t-1c1".to_string()),
            (("g1z9".to_string(), label.to_string()), "t-1z9".to_string()),
        ]
        .into();
        let plan = plan_tag_copies(&home_after, &gids, &by_key);
        assert_eq!(plan["t-1c1"], TagCopy::Merge("t-1z9".to_string()));
        assert_eq!(plan["t-1z9"], TagCopy::Home);
        // a sender a tier 0 rule claims (github.com under 1C1 live; wise.com under 1A1 here) keeps its home either way
        let rule_applied = email_kw("a@wise.com", &["$c3s_1c1", "$c3s_t1"]);
        let rule_after = email_kw("a@wise.com", &[]);
        assert_eq!(claim_of(&rule_applied, &s, &[], 0.0), claim_of(&rule_after, &s, &[], 0.0));
    }

    #[test]
    fn an_incremental_pass_never_creates_a_second_copy() {
        let none = BTreeMap::new();
        let in_fallback: BTreeMap<usize, String> = [(5, "t-1z9".to_string())].into();
        let both: BTreeMap<usize, String> = [(3, "t-1c1".to_string()), (5, "t-1z9".to_string())].into();
        // a brand-new sender gets its home
        assert_eq!(pass_group(3, false, &none), 3);
        // an incremental pass reuses the copy it has; the full rescan moves it
        assert_eq!(pass_group(3, false, &in_fallback), 5);
        assert_eq!(pass_group(3, true, &in_fallback), 3);
        // with the home copy present, the home is used
        assert_eq!(pass_group(3, false, &both), 3);
        assert_eq!(pass_group(1, false, &both), 3, "else the first declared group holding a copy");
    }

    fn gids() -> Vec<String> {
        ["g1a1", "g1b2", "g1b4", "g1c1", "g1c4", "g1z9"].iter().map(|s| s.to_string()).collect()
    }

    /// The live duplicates: cloudflare.com holds mail in BOTH copies, diegonmarcos.com an empty 1Z9 copy,
    /// archived.example has copies but no Inbox mail (no home), lost.example's home copy is missing.
    fn live_copies() -> (HashMap<(String, String), String>, HashMap<String, u64>) {
        let rows = [
            ("g1z9", "cloudflare.com", "cf-1z9", 24u64),
            ("g1c1", "cloudflare.com", "cf-1c1", 2),
            ("g1c4", "diegonmarcos.com", "dm-1c4", 662),
            ("g1z9", "diegonmarcos.com", "dm-1z9", 0),
            ("g1b4", "archived.example", "ar-1b4", 3),
            ("g1z9", "archived.example", "ar-1z9", 1),
            ("g1z9", "lost.example", "lo-1z9", 4),
        ];
        let by_key = rows.iter().map(|(g, l, id, _)| ((g.to_string(), l.to_string()), id.to_string())).collect();
        let total = rows.iter().map(|(_, _, id, n)| (id.to_string(), *n)).collect();
        (by_key, total)
    }

    fn live_homes() -> HashMap<String, usize> {
        [("cloudflare.com", 3), ("diegonmarcos.com", 4), ("lost.example", 0)].iter().map(|(l, g)| (l.to_string(), *g)).collect()
    }

    /// The never-destroy invariant: a copy holding mail is Home, merged into a copy of the SAME label in the
    /// label's home group, or kept; nothing is ever merged elsewhere.
    fn tag_mail_keeps_its_sender(
        by_key: &HashMap<(String, String), String>,
        total: &HashMap<String, u64>,
        homes: &HashMap<String, usize>,
        plan: &BTreeMap<String, TagCopy>,
    ) -> Result<(), String> {
        let label_of: HashMap<&str, (&str, &str)> = by_key.iter().map(|((g, l), id)| (id.as_str(), (g.as_str(), l.as_str()))).collect();
        for (id, (_, label)) in &label_of {
            let fate = plan.get(*id).ok_or_else(|| format!("{id} has no fate"))?;
            match fate {
                TagCopy::Home | TagCopy::Keep => {}
                TagCopy::Merge(to) => {
                    let Some((tg, tl)) = label_of.get(to.as_str()) else { return Err(format!("{id} -> {to}: not a tag copy")) };
                    let home_gid = homes.get(*label).map(|h| gids()[*h].clone());
                    if tl != label || home_gid.as_deref() != Some(*tg) || to.as_str() == *id {
                        return Err(format!("{id} ({label}, {} mails) -> {to}", total[*id]));
                    }
                }
            }
        }
        Ok(())
    }

    #[test]
    fn a_duplicate_holding_mail_merges_into_its_home_copy() {
        let (by_key, total) = live_copies();
        let homes = live_homes();
        let plan = plan_tag_copies(&homes, &gids(), &by_key);
        assert_eq!(plan.get("cf-1z9"), Some(&TagCopy::Merge("cf-1c1".into())), "{plan:?}");
        assert_eq!(plan.get("cf-1c1"), Some(&TagCopy::Home));
        assert_eq!(plan.get("dm-1z9"), Some(&TagCopy::Merge("dm-1c4".into())));
        assert_eq!(plan.get("dm-1c4"), Some(&TagCopy::Home));
        assert_eq!(plan.get("ar-1b4"), Some(&TagCopy::Keep), "no Inbox mail decided a home: untouched");
        assert_eq!(plan.get("ar-1z9"), Some(&TagCopy::Keep));
        assert_eq!(plan.get("lo-1z9"), Some(&TagCopy::Keep), "no home copy to merge into: never emptied");
        assert!(tag_mail_keeps_its_sender(&by_key, &total, &homes, &plan).is_ok());
    }

    /// Mutants: merging a duplicate into Inbox, or into a copy of another sender, is caught.
    #[test]
    fn a_merge_into_inbox_or_another_sender_is_caught() {
        let (by_key, total) = live_copies();
        let homes = live_homes();
        let mut to_inbox = plan_tag_copies(&homes, &gids(), &by_key);
        to_inbox.insert("cf-1z9".into(), TagCopy::Merge("inbox".into()));
        assert!(tag_mail_keeps_its_sender(&by_key, &total, &homes, &to_inbox).unwrap_err().contains("cf-1z9"));
        let mut cross = plan_tag_copies(&homes, &gids(), &by_key);
        cross.insert("cf-1z9".into(), TagCopy::Merge("dm-1c4".into()));
        assert!(tag_mail_keeps_its_sender(&by_key, &total, &homes, &cross).is_err());
        let mut away = plan_tag_copies(&homes, &gids(), &by_key);
        away.insert("cf-1c1".into(), TagCopy::Merge("cf-1z9".into()));
        assert!(tag_mail_keeps_its_sender(&by_key, &total, &homes, &away).is_err(), "the home copy never drains into a stray");
    }

    #[test]
    fn only_an_emptied_stale_duplicate_is_destroyed() {
        let merge = TagCopy::Merge("cf-1c1".into());
        assert!(destroy_allowed(&merge, true, 0));
        assert!(!destroy_allowed(&merge, true, 1), "mail left: never destroyed");
        assert!(!destroy_allowed(&merge, false, 0), "a merge that stopped early: never destroyed");
        assert!(!destroy_allowed(&TagCopy::Home, true, 0));
        assert!(!destroy_allowed(&TagCopy::Keep, true, 0));
        // Mutant: "destroy every planned copy" would destroy a copy still holding mail.
        let mutant = |_: &TagCopy, _: bool, _: usize| true;
        assert_ne!(mutant(&merge, true, 24), destroy_allowed(&merge, true, 24));
    }
}
