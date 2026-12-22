//! data/route-cases.json, the golden file shared with Cloud SI (A3): every case must hold.
mod common;
use c3_ml_core::route::{RouteError, ROUTE_CASES_JSON};
use serde_json::Value;

fn err_type(e: &RouteError) -> &'static str {
    match e {
        RouteError::BadRequest(_) => "bad_request",
        RouteError::NotInstalled(_) => "expert_not_installed",
        RouteError::UnknownTask(_) => "unknown_task",
        RouteError::BlockedPii(_) => "blocked_pii",
    }
}

#[test]
fn every_route_case_holds() {
    let ex = common::experts();
    let cases: Value = serde_json::from_str(ROUTE_CASES_JSON).unwrap();
    let cases = cases["cases"].as_array().unwrap();
    assert!(cases.len() >= 40, "the golden file keeps its cases ({} now)", cases.len());
    let mut failures = Vec::new();
    for c in cases {
        let id = c["id"].as_str().unwrap();
        let got = ex.run(c["task"].as_str().unwrap(), &c["payload"], &|_, _| None);
        match (got, c.get("expect_error")) {
            (Err(e), Some(want)) => {
                if err_type(&e) != want.as_str().unwrap() {
                    failures.push(format!("{id}: error {} want {want}", err_type(&e)));
                }
            }
            (Err(e), None) => failures.push(format!("{id}: unexpected error {e:?}")),
            (Ok((v, _)), Some(want)) => failures.push(format!("{id}: wanted error {want}, got {v}")),
            (Ok((v, _)), None) => {
                for (path, want) in c["expect"].as_object().unwrap() {
                    match common::at(&v, path) {
                        Some(g) if common::same(g, want) => {}
                        g => failures.push(format!("{id}: {path} = {g:?}, want {want}")),
                    }
                }
                for k in c.get("expect_absent").and_then(|a| a.as_array()).into_iter().flatten() {
                    if v.get(k.as_str().unwrap()).is_some() {
                        failures.push(format!("{id}: {k} must be absent"));
                    }
                }
            }
        }
    }
    assert!(failures.is_empty(), "route-cases failures:\n{}", failures.join("\n"));
}

#[test]
fn every_declared_tiny_expert_has_cases() {
    let reg = c3_ml_core::registry::Registry::declared();
    let cases: Value = serde_json::from_str(ROUTE_CASES_JSON).unwrap();
    for e in reg.models.iter().filter(|e| e.tier == "tiny") {
        let n = cases["cases"].as_array().unwrap().iter().filter(|c| c["task"] == e.task.as_str()).count();
        assert!(n >= 1, "{} has no golden case", e.task);
    }
}
