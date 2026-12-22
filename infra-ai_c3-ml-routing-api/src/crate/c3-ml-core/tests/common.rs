#![allow(dead_code)]
use c3_ml_core::guard::Guard;
use c3_ml_core::metagate::Thresholds;
use c3_ml_core::pii::{Redactor, SecretRules};
use c3_ml_core::route::Experts;
use serde_json::Value;
use std::sync::Arc;

pub fn repo_root() -> std::path::PathBuf {
    std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../..").canonicalize().unwrap()
}

pub fn jev_rules() -> SecretRules {
    let v: Value = serde_json::from_str(&std::fs::read_to_string(repo_root().join("_shared/jev-gate/jev-gate.json")).unwrap()).unwrap();
    serde_json::from_value(v["redact"].clone()).unwrap()
}

pub fn build_json() -> Value {
    serde_json::from_str(&std::fs::read_to_string(repo_root().join("infra-ai_c3-ml-routing-api/build.json")).unwrap()).unwrap()
}

pub fn experts() -> Experts {
    let meta: Thresholds = serde_json::from_value(build_json()["runtime"]["gateway"]["meta_gate"].clone()).unwrap();
    Experts { redactor: Arc::new(Redactor::new(&jev_rules()).unwrap()), guard: Arc::new(Guard::from_declaration().unwrap()), meta }
}

/// Dotted path lookup: object keys, numeric array indexes.
pub fn at<'a>(v: &'a Value, path: &str) -> Option<&'a Value> {
    let mut cur = v;
    for part in path.split('.') {
        cur = match cur {
            Value::Object(m) => m.get(part)?,
            Value::Array(a) => a.get(part.parse::<usize>().ok()?)?,
            _ => return None,
        };
    }
    Some(cur)
}

pub fn same(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Number(x), Value::Number(y)) => (x.as_f64().unwrap() - y.as_f64().unwrap()).abs() < 1e-9,
        _ => a == b,
    }
}
