//! #2214 M4b the keyword record of an ML or human decision, planned as a JMAP `Email/set` keyword
//! patch. The scheme is the jmap-sorter's (`user-comm_tools-stalwart/src/crate/src/keywords.rs`):
//!
//! * a decision is `$c3<axis>_<code>` (`$c3s_1a1`), at most ONE per axis letter;
//! * its provenance is ONE axis-scoped keyword beside it: `$c3<axis>_m` (a human refile),
//!   `$c3<axis>_t2` (tier 2) or `$c3<axis>_t1` (tier 1; also the sorter's reading when none is set).
//!
//! The sorter's precedence is manual, then the tier 0 rule, then tier 2, then tier 1. This module
//! keeps the record consistent with it: tier 1 never touches an axis a human or tier 2 decided, a
//! value is replaced (never added beside another) in the same patch, and planning the decision a
//! mail already carries is a no-op (idempotent: the sorter's own Email/changes echo of a write
//! re-queues the mail, and the second pass writes nothing).
//!
//! A patch only ever names `keywords/$c3...` paths: no mailbox membership, no other keyword.

use serde_json::{Map, Value};
use std::collections::BTreeMap;

/// Provenance suffixes, which are never decision codes.
pub const PROVENANCE: &[&str] = &["m", "t1", "t2"];

/// The sender axis letter (10 SENDER, `$c3s_`).
pub const SENDER_AXIS: &str = "s";

/// Who set an axis.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Tier {
    Manual,
    Tier2,
    Tier1,
}

impl Tier {
    pub fn suffix(self) -> &'static str {
        match self {
            Tier::Manual => "m",
            Tier::Tier2 => "t2",
            Tier::Tier1 => "t1",
        }
    }
}

/// `$c3s_1a1` -> (`s`, `1a1`). None outside the scheme (or for a provenance keyword).
pub fn parse(keyword: &str) -> Option<(String, String)> {
    let k = keyword.to_ascii_lowercase();
    let rest = k.strip_prefix("$c3")?;
    let (axis, code) = rest.split_once('_')?;
    if axis.is_empty() || code.is_empty() || !axis.chars().all(|c| c.is_ascii_lowercase()) {
        return None;
    }
    if PROVENANCE.contains(&code) {
        return None;
    }
    Some((axis.to_string(), code.to_string()))
}

/// The provenance keyword of `axis` for `tier`.
pub fn provenance(axis: &str, tier: Tier) -> String {
    format!("$c3{axis}_{}", tier.suffix())
}

/// What one axis of a mail carries now (keywords compared case-insensitively, RFC 8621 4.1.1).
#[derive(Debug, Clone, Default, PartialEq)]
pub struct AxisState {
    /// decision keywords of the axis, lowercase, sorted
    pub values: Vec<String>,
    pub manual: bool,
    pub tier2: bool,
    pub tier1: bool,
}

pub fn axis_state(keywords: &Map<String, Value>, axis: &str) -> AxisState {
    let mut st = AxisState::default();
    for (k, on) in keywords {
        if !on.as_bool().unwrap_or(false) {
            continue;
        }
        let lk = k.to_ascii_lowercase();
        if lk == provenance(axis, Tier::Manual) {
            st.manual = true;
        } else if lk == provenance(axis, Tier::Tier2) {
            st.tier2 = true;
        } else if lk == provenance(axis, Tier::Tier1) {
            st.tier1 = true;
        } else if parse(&lk).is_some_and(|(a, _)| a == axis) {
            st.values.push(lk);
        }
    }
    st.values.sort();
    st.values.dedup();
    st
}

/// The keywords of an `Email/get` row (absent = none).
pub fn keywords_of(email: &Value) -> Map<String, Value> {
    email.get("keywords").and_then(Value::as_object).cloned().unwrap_or_default()
}

/// The outcome of planning one decision.
#[derive(Debug, Clone, PartialEq)]
pub enum Plan {
    /// the `Email/set` update patch for this mail
    Write(Map<String, Value>),
    /// nothing to write, and why
    Skip(&'static str),
}

fn path(k: &str) -> String {
    format!("keywords/{k}")
}

/// Plan `keyword` on its axis at `tier`. Returns Skip("not_a_decision_keyword") for a keyword
/// outside the scheme. Tier 1 never overwrites a manual or a tier 2 axis; tier 2 never overwrites
/// a manual one; a manual refile replaces whatever the axis carried, provenance included.
pub fn plan(keywords: &Map<String, Value>, keyword: &str, tier: Tier) -> Plan {
    let Some((axis, _)) = parse(keyword) else { return Plan::Skip("not_a_decision_keyword") };
    let kw = keyword.to_ascii_lowercase();
    let st = axis_state(keywords, &axis);
    match tier {
        Tier::Tier1 if st.manual => return Plan::Skip("manual"),
        Tier::Tier1 if st.tier2 => return Plan::Skip("tier2"),
        Tier::Tier2 if st.manual => return Plan::Skip("manual"),
        _ => {}
    }
    let own = provenance(&axis, tier);
    // keywords are case-insensitive: a value present in another case is the same keyword, and is
    // neither removed nor written twice
    let others_prov: Vec<String> = [Tier::Manual, Tier::Tier2, Tier::Tier1]
        .into_iter()
        .filter(|t| *t != tier)
        .map(|t| provenance(&axis, t))
        .collect();
    let has_own = match tier {
        Tier::Manual => st.manual,
        Tier::Tier2 => st.tier2,
        Tier::Tier1 => st.tier1,
    };
    let stray_prov = keywords
        .iter()
        .any(|(k, on)| on.as_bool().unwrap_or(false) && others_prov.contains(&k.to_ascii_lowercase()));
    if st.values == [kw.clone()] && has_own && !stray_prov {
        return Plan::Skip("already");
    }
    let mut patch = Map::new();
    // every other value of the axis goes in the same patch (one value per axis), whatever its case
    for (k, on) in keywords {
        if !on.as_bool().unwrap_or(false) {
            continue;
        }
        let lk = k.to_ascii_lowercase();
        let other_value = parse(&lk).is_some_and(|(a, _)| a == axis) && lk != kw;
        if other_value || others_prov.contains(&lk) {
            patch.insert(path(k), Value::Null);
        }
    }
    patch.insert(path(&kw), Value::Bool(true));
    patch.insert(path(&own), Value::Bool(true));
    Plan::Write(patch)
}

/// Undo a tier 1 decision: drop `keyword` and the tier 1 provenance of its axis, unless a human or
/// tier 2 owns the axis now (then the mail is theirs and is left alone).
pub fn plan_rollback(keywords: &Map<String, Value>, keyword: &str) -> Plan {
    let Some((axis, _)) = parse(keyword) else { return Plan::Skip("not_a_decision_keyword") };
    let st = axis_state(keywords, &axis);
    if st.manual {
        return Plan::Skip("manual");
    }
    if st.tier2 {
        return Plan::Skip("tier2");
    }
    let kw = keyword.to_ascii_lowercase();
    let t1 = provenance(&axis, Tier::Tier1);
    let mut patch = Map::new();
    for (k, on) in keywords {
        if !on.as_bool().unwrap_or(false) {
            continue;
        }
        let lk = k.to_ascii_lowercase();
        if lk == kw || lk == t1 {
            patch.insert(path(k), Value::Null);
        }
    }
    if patch.is_empty() {
        Plan::Skip("absent")
    } else {
        Plan::Write(patch)
    }
}

/// Is `patch` a keyword-only patch of the `$c3` scheme (true to set, null to remove)? The JMAP
/// client refuses anything else before a request is made.
pub fn is_c3_keyword_patch(patch: &Map<String, Value>) -> bool {
    !patch.is_empty()
        && patch.iter().all(|(k, v)| {
            let ok_path = k
                .strip_prefix("keywords/")
                .is_some_and(|kw| kw.get(..3).is_some_and(|p| p.eq_ignore_ascii_case("$c3")) && !kw.contains('/') && !kw.contains('~'));
            ok_path && (v.is_null() || v == &Value::Bool(true))
        })
}

/// The decision keywords the taxonomy declares (`folders[].keyword`), lowercase -> folder code.
pub fn declared(taxonomy: &Value) -> BTreeMap<String, String> {
    taxonomy
        .get("folders")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(|f| {
                    let kw = f.get("keyword")?.as_str()?.to_ascii_lowercase();
                    parse(&kw)?;
                    Some((kw, f.get("code")?.as_str()?.to_string()))
                })
                .collect()
        })
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn kws(list: &[&str]) -> Map<String, Value> {
        list.iter().map(|k| (k.to_string(), json!(true))).collect()
    }

    fn apply(mut k: Map<String, Value>, p: &Plan) -> Map<String, Value> {
        if let Plan::Write(patch) = p {
            for (path, v) in patch {
                let kw = path.strip_prefix("keywords/").unwrap();
                if v.is_null() {
                    k.remove(kw);
                } else {
                    k.insert(kw.to_string(), v.clone());
                }
            }
        }
        k
    }

    #[test]
    fn parse_keeps_to_the_scheme() {
        assert_eq!(parse("$c3s_1a1"), Some(("s".into(), "1a1".into())));
        assert_eq!(parse("$C3S_1A1"), Some(("s".into(), "1a1".into())));
        assert_eq!(parse("$c3s_m"), None, "provenance is not a decision");
        assert_eq!(parse("$c3s_t1"), None);
        assert_eq!(parse("$seen"), None);
        assert_eq!(parse("$c3_1a1"), None);
    }

    #[test]
    fn tier1_writes_the_value_and_its_provenance_and_is_idempotent() {
        let p = plan(&kws(&["$seen"]), "$c3s_1a1", Tier::Tier1);
        let Plan::Write(ref patch) = p else { panic!("{p:?}") };
        assert_eq!(patch.len(), 2);
        assert_eq!(patch["keywords/$c3s_1a1"], json!(true));
        assert_eq!(patch["keywords/$c3s_t1"], json!(true));
        let after = apply(kws(&["$seen"]), &p);
        assert_eq!(plan(&after, "$c3s_1a1", Tier::Tier1), Plan::Skip("already"), "a second pass writes nothing");
        assert!(after.contains_key("$seen"), "other keywords are never touched");
    }

    #[test]
    fn one_value_per_axis_replaced_in_the_same_patch() {
        let k = kws(&["$c3s_1c1", "$c3s_t1", "$c3p_2b1", "$c3p_t1"]);
        let p = plan(&k, "$c3s_1a1", Tier::Tier1);
        let after = apply(k, &p);
        assert_eq!(axis_state(&after, "s").values, vec!["$c3s_1a1"]);
        assert!(after.contains_key("$c3p_2b1") && after.contains_key("$c3p_t1"), "another axis is untouched");
        // Mutant: adding the new value without removing the old leaves two values on the axis.
        let mut added = kws(&["$c3s_1c1", "$c3s_t1"]);
        added.insert("$c3s_1a1".into(), json!(true));
        assert_eq!(axis_state(&added, "s").values.len(), 2, "the mutant breaks the one-value rule; plan does not");
    }

    #[test]
    fn a_manual_or_tier2_axis_is_never_overwritten_by_tier1() {
        for k in [kws(&["$c3s_1c1", "$c3s_m"]), kws(&["$c3s_1c1", "$c3s_t2"]), kws(&["$C3S_M"])] {
            let p = plan(&k, "$c3s_1a1", Tier::Tier1);
            assert!(matches!(p, Plan::Skip("manual") | Plan::Skip("tier2")), "{p:?}");
        }
        // the manual mark of ANOTHER axis does not freeze the sender axis
        assert!(matches!(plan(&kws(&["$c3a_3a1", "$c3a_m"]), "$c3s_1a1", Tier::Tier1), Plan::Write(_)));
        assert_eq!(plan(&kws(&["$c3s_1c1", "$c3s_m"]), "$c3s_1a1", Tier::Tier2), Plan::Skip("manual"));
    }

    #[test]
    fn a_manual_refile_replaces_value_and_provenance() {
        let k = kws(&["$c3s_1c1", "$c3s_t1"]);
        let after = apply(k.clone(), &plan(&k, "$c3s_1a1", Tier::Manual));
        let st = axis_state(&after, "s");
        assert_eq!(st.values, vec!["$c3s_1a1"]);
        assert!(st.manual && !st.tier1 && !st.tier2, "one provenance per axis");
        assert_eq!(plan(&after, "$c3s_1a1", Tier::Manual), Plan::Skip("already"));
        // a human may change their own mind
        let again = apply(after.clone(), &plan(&after, "$c3s_1b2", Tier::Manual));
        assert_eq!(axis_state(&again, "s").values, vec!["$c3s_1b2"]);
    }

    #[test]
    fn rollback_removes_only_a_tier1_decision() {
        let k = kws(&["$seen", "$c3s_1a1", "$c3s_t1"]);
        let after = apply(k.clone(), &plan_rollback(&k, "$c3s_1a1"));
        assert_eq!(after, kws(&["$seen"]), "keywords removed: the mail is back to tier 0 alone");
        assert_eq!(plan_rollback(&kws(&["$c3s_1a1", "$c3s_m"]), "$c3s_1a1"), Plan::Skip("manual"));
        assert_eq!(plan_rollback(&kws(&["$c3s_1a1", "$c3s_t2"]), "$c3s_1a1"), Plan::Skip("tier2"));
        assert_eq!(plan_rollback(&kws(&["$seen"]), "$c3s_1a1"), Plan::Skip("absent"));
    }

    #[test]
    fn only_c3_keyword_paths_pass_the_patch_guard() {
        let ok: Map<String, Value> = [("keywords/$c3s_1a1".to_string(), json!(true)), ("keywords/$c3s_1c1".to_string(), Value::Null)].into_iter().collect();
        assert!(is_c3_keyword_patch(&ok));
        for bad in [
            json!({ "mailboxIds/abc": true }),
            json!({ "keywords/$seen": true }),
            json!({ "keywords/$c3s_1a1": false }),
            json!({ "keywords": { "$c3s_1a1": true } }),
            json!({ "keywords/$c3s_1a1/x": true }),
            json!({}),
        ] {
            assert!(!is_c3_keyword_patch(bad.as_object().unwrap()), "{bad}");
        }
    }

    #[test]
    fn declared_keywords_come_from_the_taxonomy() {
        let t = json!({ "folders": [
            { "code": "1A1", "keyword": "$c3s_1a1", "kind": "sender-group" },
            { "code": "10", "keyword": null, "kind": "root" },
            { "code": "3A1", "keyword": "$c3a_3a1", "kind": "view" } ] });
        let d = declared(&t);
        assert_eq!(d.len(), 2);
        assert_eq!(d["$c3s_1a1"], "1A1");
    }
}
