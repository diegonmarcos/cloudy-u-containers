//! #2214 M2: ML decisions as JMAP keywords, and the precedence that turns them
//! into mailbox membership.
//!
//! The Mail Intelligence service never files mail (`Email/set mailboxIds`).
//! It writes KEYWORDS, and this sorter stays the one writer of membership:
//!
//! * a decision is `$c3<axis>_<code>`: `$c3s_1a1` (sender), `$c3p_2b1` (proj),
//!   `$c3a_3a1` (action), `$c3c_3b2` (CRM), `$c3r_3c1` (priority); at most one
//!   per axis letter;
//! * its provenance is ONE axis-scoped keyword beside it: `$c3<axis>_m`
//!   (a human refile), `$c3<axis>_t2` (tier 2) or `$c3<axis>_t1` (tier 1; also
//!   the reading when no provenance is present). Axis-scoped, not a message-wide
//!   `$c3manual`, because a manual refile of the action must not freeze the
//!   sender axis of the same mail.
//!
//! Precedence, per declared view axis (and per sender family, per routing set):
//! **manual, then the tier 0 rule, then tier 2, then tier 1**, then the axis
//! fallback. Removing every `$c3*` keyword returns exactly the tier 0 result:
//! that is the rollback, and `keywords_removed_is_the_tier_0_result` pins it.

use crate::filters::email_matches;
use crate::jmap::Email;
use crate::rules::View;

/// Who decided an axis value.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Tier {
    Manual,
    Tier2,
    Tier1,
}

/// JMAP keywords are case-insensitive (RFC 8621 4.1.1); servers store them
/// lowercase, but compare without assuming it.
pub fn has_keyword(em: &Email, keyword: &str) -> bool {
    if em.keywords.get(keyword).copied().unwrap_or(false) {
        return true;
    }
    em.keywords.iter().any(|(k, on)| *on && k.eq_ignore_ascii_case(keyword))
}

/// `$c3a_3a1` -> `a`. None for a keyword outside the `$c3<axis>_<code>` scheme.
pub fn axis_letter(keyword: &str) -> Option<&str> {
    let rest = keyword.get(..3).filter(|p| p.eq_ignore_ascii_case("$c3")).map(|_| &keyword[3..])?;
    let (axis, code) = rest.split_once('_')?;
    if axis.is_empty() || code.is_empty() {
        return None;
    }
    Some(axis)
}

/// The tier that set `keyword` on `em`, or None when the keyword is absent.
pub fn tier_of(em: &Email, keyword: &str) -> Option<Tier> {
    if !has_keyword(em, keyword) {
        return None;
    }
    let Some(axis) = axis_letter(keyword) else { return Some(Tier::Tier1) };
    if has_keyword(em, &format!("$c3{axis}_m")) {
        Some(Tier::Manual)
    } else if has_keyword(em, &format!("$c3{axis}_t2")) {
        Some(Tier::Tier2)
    } else {
        Some(Tier::Tier1)
    }
}

/// Index of the first candidate (in declaration order) whose keyword was set at
/// exactly `tier`. Declaration order breaks a tie, so a mail carrying two
/// decisions of one tier on one axis still files once.
pub fn first_at<'a, I>(em: &Email, candidates: I, tier: Tier) -> Option<usize>
where
    I: IntoIterator<Item = (usize, Option<&'a str>)>,
{
    candidates
        .into_iter()
        .find(|(_, kw)| kw.is_some_and(|k| tier_of(em, k) == Some(tier)))
        .map(|(i, _)| i)
}

/// Membership of every view for one mail, keyword precedence applied.
///
/// A view axis is a KEYWORD axis when one of its views declares `keyword`.
/// Views of other axes keep plain predicate semantics, so a rule set without
/// keywords (today's live one) evaluates exactly as before. `unless` (folded
/// from `unless_views` by the generator) is applied last, to every view, so an
/// ML decision can never put a mail in a folder its axis excludes.
pub fn view_wants(em: &Email, views: &[&View], now: f64) -> Vec<bool> {
    let mut out = vec![false; views.len()];
    let mut keyword_axes: Vec<&str> = views
        .iter()
        .filter(|v| v.keyword.is_some())
        .filter_map(|v| v.axis.as_deref())
        .collect();
    keyword_axes.sort_unstable();
    keyword_axes.dedup();
    for (i, v) in views.iter().enumerate() {
        let on_keyword_axis = v.axis.as_deref().is_some_and(|a| keyword_axes.contains(&a));
        if !on_keyword_axis {
            out[i] = email_matches(em, &v.predicate, now);
        }
    }
    for axis in keyword_axes {
        let idx: Vec<usize> = (0..views.len()).filter(|&i| views[i].axis.as_deref() == Some(axis)).collect();
        for (i, member) in resolve_axis(em, views, &idx, now) {
            out[i] = member;
        }
    }
    for (i, v) in views.iter().enumerate() {
        if out[i] {
            if let Some(u) = &v.unless {
                if email_matches(em, u, now) {
                    out[i] = false;
                }
            }
        }
    }
    out
}

/// One keyword axis: `(view index, member)` for each of `idx`.
fn resolve_axis(em: &Email, views: &[&View], idx: &[usize], now: f64) -> Vec<(usize, bool)> {
    let rule: Vec<bool> = idx
        .iter()
        .map(|&i| !views[i].fallback && email_matches(em, &views[i].predicate, now))
        .collect();
    let decided = rule.iter().any(|b| *b);
    let cands = || idx.iter().enumerate().map(|(j, &i)| (j, views[i].keyword.as_deref()));
    let mut member = vec![false; idx.len()];
    let mut chosen_by_keyword = false;
    if let Some(j) = first_at(em, cands(), Tier::Manual) {
        member[j] = true;
        chosen_by_keyword = true;
    } else if decided {
        member.clone_from(&rule);
    } else if let Some(j) = first_at(em, cands(), Tier::Tier2).or_else(|| first_at(em, cands(), Tier::Tier1)) {
        member[j] = true;
        chosen_by_keyword = true;
    }
    let non_fallback_member = idx.iter().zip(&member).any(|(&i, m)| *m && !views[i].fallback);
    if !chosen_by_keyword && !non_fallback_member {
        for (j, &i) in idx.iter().enumerate() {
            if views[i].fallback {
                member[j] = email_matches(em, &views[i].predicate, now);
            }
        }
    }
    idx.iter().copied().zip(member).collect()
}

/// #2214 routing (the PROJ folders): `rule` is what the tier 0 rules picked,
/// `keyword` the highest-tier keyword folder (manual first). Manual always
/// wins; a tier 1 / tier 2 folder wins only where no rule decided, or where it
/// REFINES the rule's folder (a descendant of it: 2A1 Me -> 2A1A1a Assets), so
/// tier 0 picks the branch and ML picks within it.
pub fn routing_choice<'a>(
    rule: Option<&'a str>,
    keyword: Option<(&'a str, Tier)>,
    is_descendant: impl Fn(&str, &str) -> bool,
) -> Option<&'a str> {
    match (rule, keyword) {
        (_, Some((k, Tier::Manual))) => Some(k),
        (Some(r), Some((k, _))) if is_descendant(k, r) => Some(k),
        (Some(r), _) => Some(r),
        (None, Some((k, _))) => Some(k),
        (None, None) => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn email(keywords: &[&str], subject: &str) -> Email {
        let kw: serde_json::Map<String, serde_json::Value> =
            keywords.iter().map(|k| (k.to_string(), json!(true))).collect();
        serde_json::from_value(json!({ "id": "e", "keywords": kw, "header:Subject:asText": subject })).unwrap()
    }

    /// A content-like chain: Q (subject has "?"), A (subject has "alert"),
    /// O the fallback (neither).
    fn chain() -> Vec<View> {
        serde_json::from_value(json!([
            { "folder": "A", "axis": "content", "keyword": "$c3p_a",
              "predicate": { "type": "header_contains", "header": "Subject", "values": ["alert"] } },
            { "folder": "Q", "axis": "content", "keyword": "$c3a_q",
              "predicate": { "all_of": [
                  { "not": { "type": "header_contains", "header": "Subject", "values": ["alert"] } },
                  { "type": "header_contains", "header": "Subject", "values": ["?"] } ] } },
            { "folder": "O", "axis": "content", "keyword": "$c3p_o", "fallback": true,
              "predicate": { "not": { "type": "header_contains", "header": "Subject", "values": ["alert", "?"] } } },
            { "folder": "4A1", "axis": "size", "predicate": { "type": "size_max", "bytes": 10 } }
        ]))
        .unwrap()
    }

    fn members(views: &[View], em: &Email) -> Vec<&'static str> {
        let refs: Vec<&View> = views.iter().collect();
        let names = ["A", "Q", "O", "4A1"];
        view_wants(em, &refs, 0.0)
            .into_iter()
            .enumerate()
            .filter(|(_, b)| *b)
            .map(|(i, _)| names[i])
            .collect()
    }

    #[test]
    fn has_keyword_is_case_insensitive_and_needs_true() {
        let em: Email = serde_json::from_value(json!({"id": "e", "keywords": {"$C3P_2B1": true, "$c3x_1": false}})).unwrap();
        assert!(has_keyword(&em, "$c3p_2b1"));
        assert!(!has_keyword(&em, "$c3x_1"));
        assert_eq!(axis_letter("$c3s_1a1"), Some("s"));
        assert_eq!(axis_letter("$seen"), None);
        assert_eq!(axis_letter("$c3_x"), None);
    }

    #[test]
    fn provenance_is_axis_scoped() {
        let em = email(&["$c3a_q", "$c3a_m", "$c3s_1a1", "$c3s_t2"], "");
        assert_eq!(tier_of(&em, "$c3a_q"), Some(Tier::Manual));
        assert_eq!(tier_of(&em, "$c3s_1a1"), Some(Tier::Tier2));
        assert_eq!(tier_of(&email(&["$c3r_3c1"], ""), "$c3r_3c1"), Some(Tier::Tier1));
        assert_eq!(tier_of(&em, "$c3p_a"), None);
    }

    /// The precedence table: manual > tier 0 rule > tier 2 > tier 1 > fallback.
    #[test]
    fn precedence_table() {
        let v = chain();
        // tier 0 alone
        assert_eq!(members(&v, &email(&[], "an alert")), ["A", "4A1"]);
        assert_eq!(members(&v, &email(&[], "hello")), ["O", "4A1"]);
        // tier 1 / tier 2 only where no rule decided (the fallback case)
        assert_eq!(members(&v, &email(&["$c3a_q"], "hello")), ["Q", "4A1"]);
        assert_eq!(members(&v, &email(&["$c3a_q", "$c3a_t2"], "hello")), ["Q", "4A1"]);
        assert_eq!(members(&v, &email(&["$c3a_q"], "an alert")), ["A", "4A1"], "a rule beats tier 1");
        assert_eq!(members(&v, &email(&["$c3a_q", "$c3a_t2"], "an alert")), ["A", "4A1"], "a rule beats tier 2");
        // tier 2 beats tier 1 on one chain (two axis letters, two decisions)
        assert_eq!(members(&v, &email(&["$c3p_a", "$c3a_q", "$c3a_t2"], "hello")), ["Q", "4A1"]);
        // manual beats everything, including a rule and a tier 2 decision
        assert_eq!(members(&v, &email(&["$c3a_q", "$c3a_m"], "an alert")), ["Q", "4A1"]);
        assert_eq!(members(&v, &email(&["$c3p_o", "$c3p_m", "$c3a_q", "$c3a_t2"], "what?")), ["O", "4A1"]);
        // exactly one content member whatever the keywords say
        for kws in [vec![], vec!["$c3a_q"], vec!["$c3p_a", "$c3a_q"], vec!["$c3p_o", "$c3p_m"], vec!["$c3a_q", "$c3a_m", "$c3p_a", "$c3p_m"]] {
            for subj in ["an alert", "what?", "hello"] {
                let got = members(&v, &email(&kws, subj));
                let content = got.iter().filter(|n| **n != "4A1").count();
                assert_eq!(content, 1, "keywords {kws:?} subject {subj:?} gave {got:?}");
            }
        }
    }

    #[test]
    fn keywords_removed_is_the_tier_0_result() {
        let v = chain();
        let plain: Vec<View> = serde_json::from_value(json!([
            { "folder": "A", "axis": "content", "predicate": { "type": "header_contains", "header": "Subject", "values": ["alert"] } },
            { "folder": "Q", "axis": "content", "predicate": { "all_of": [
                  { "not": { "type": "header_contains", "header": "Subject", "values": ["alert"] } },
                  { "type": "header_contains", "header": "Subject", "values": ["?"] } ] } },
            { "folder": "O", "axis": "content", "predicate": { "not": { "type": "header_contains", "header": "Subject", "values": ["alert", "?"] } } },
            { "folder": "4A1", "axis": "size", "predicate": { "type": "size_max", "bytes": 10 } }
        ]))
        .unwrap();
        for subj in ["an alert", "what?", "hello", "alert?"] {
            assert_eq!(members(&v, &email(&[], subj)), members(&plain, &email(&[], subj)), "subject {subj:?}");
        }
    }

    #[test]
    fn unless_gates_ml_decisions_too() {
        let v: Vec<View> = serde_json::from_value(json!([
            { "folder": "3C1", "axis": "priority", "keyword": "$c3r_3c1",
              "predicate": { "type": "header_contains", "header": "Subject", "values": ["urgent"] },
              "unless": { "type": "header_contains", "header": "Subject", "values": ["spam"] } },
            { "folder": "3C3", "axis": "priority", "keyword": "$c3r_3c3", "fallback": true,
              "predicate": { "not": { "type": "header_contains", "header": "Subject", "values": ["urgent"] } },
              "unless": { "type": "header_contains", "header": "Subject", "values": ["spam"] } }
        ]))
        .unwrap();
        let refs: Vec<&View> = v.iter().collect();
        assert_eq!(view_wants(&email(&["$c3r_3c1"], "spam offer"), &refs, 0.0), [false, false]);
        assert_eq!(view_wants(&email(&["$c3r_3c1"], "hello"), &refs, 0.0), [true, false]);
        assert_eq!(view_wants(&email(&[], "hello"), &refs, 0.0), [false, true]);
    }

    #[test]
    fn routing_choice_lets_ml_refine_but_not_override_a_rule() {
        let under = |k: &str, r: &str| k.starts_with(r);
        assert_eq!(routing_choice(Some("2A1"), None, under), Some("2A1"));
        assert_eq!(routing_choice(Some("2A1"), Some(("2A2", Tier::Tier1)), under), Some("2A1"));
        assert_eq!(routing_choice(Some("2A1"), Some(("2A2", Tier::Tier2)), under), Some("2A1"));
        assert_eq!(routing_choice(Some("2A1"), Some(("2A1A1a", Tier::Tier1)), under), Some("2A1A1a"));
        assert_eq!(routing_choice(Some("2A1"), Some(("2A2", Tier::Manual)), under), Some("2A2"));
        assert_eq!(routing_choice(None, Some(("2A2", Tier::Tier1)), under), Some("2A2"));
        assert_eq!(routing_choice(None, None, under), None);
    }
}
