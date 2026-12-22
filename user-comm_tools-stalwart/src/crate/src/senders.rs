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

/// Index into [`all_groups`] of the group `em`'s sender belongs to. The first
/// group that claims it wins; a sender nothing claims gets the fallback (the
/// last entry), or `None` if no fallback is declared.
pub fn group_of(em: &Email, st: &SenderTags, views: &[View], now: f64) -> Option<usize> {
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
        return Some(i);
    }
    if let Some(i) = rule_group_of(em, st, views, now) {
        return Some(i);
    }
    if let Some(i) = by_keyword(crate::keywords::Tier::Tier2).or_else(|| by_keyword(crate::keywords::Tier::Tier1)) {
        return Some(i);
    }
    st.fallback.as_ref().map(|_| st.groups.len())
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
    // (email id, group index, label, sender tags it has now)
    let mut plan: Vec<(String, usize, String, Vec<String>)> = Vec::new();
    for batch in ids.chunks(100) {
        for em in client.email_get(batch, &props)? {
            let Some(gi) = group_of(&em, st, &rules.filters.views, now) else { continue };
            let label = sender_label(&address_of(&em), st);
            let have: Vec<String> = em.mailbox_ids.keys().filter(|k| tag_ids.contains(*k)).cloned().collect();
            plan.push((em.id, gi, label, have));
        }
    }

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
    if updates.is_empty() {
        return Ok(0);
    }
    let n = updates.len();
    let (ok, bad) = client.email_set_chunked(updates)?;
    if bad > 0 {
        tracing::warn!("sender tags: {bad} of {n} updates rejected");
    }
    tracing::info!("sender tags: tagged {ok} message(s) ({} scanned, full={full})", ids.len());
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
            if let Some(gi) = group_of(&em, st, &rules.filters.views, now) {
                let g = groups[gi].name.clone();
                *group_counts.entry(g.clone()).or_default() += 1;
                *tag_counts.entry((g, sender_label(&address_of(&em), st))).or_default() += 1;
            }
            if let Some(r) = rules.routing.iter().find(|r| email_matches(&em, &r.predicate, now)) {
                *proj_counts.entry(r.folder.clone()).or_default() += 1;
            }
        }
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
}
