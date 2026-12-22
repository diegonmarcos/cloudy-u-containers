//! tabular/linear-classify: train on the frozen fixture, reproduce, serialise, export for the device.
mod common;
use c3_ml_core::classifier::{train, DeviceModel, Model, TrainOptions, TrainRow};
use serde_json::Value;

fn fixture() -> (String, Vec<String>, Vec<TrainRow>) {
    let v: Value = serde_json::from_str(include_str!("../../data/train-fixture.json")).unwrap();
    let labels: Vec<String> = serde_json::from_value(v["labels"].clone()).unwrap();
    let rows: Vec<TrainRow> = serde_json::from_value(v["rows"].clone()).unwrap();
    (v["name"].as_str().unwrap().to_string(), labels, rows)
}

const MAX: usize = 16 * 1024 * 1024;

#[test]
fn same_rows_and_options_reproduce_metrics_and_bytes() {
    let (name, labels, rows) = fixture();
    let o = TrainOptions::default();
    let a = train(&name, 1, &labels, &rows, &o, 1_700_000_000, MAX).unwrap();
    let b = train(&name, 1, &labels, &rows, &o, 1_700_000_000, MAX).unwrap();
    assert_eq!(a.header.metrics, b.header.metrics);
    assert_eq!(a.to_bytes(), b.to_bytes(), "bit-identical artifact");
    let m = &a.header.metrics;
    assert_eq!(m.evaluated_on, "holdout");
    assert_eq!(m.n_train + m.n_holdout, 600);
    assert_eq!(m.n_holdout, PINNED_HOLDOUT);
    assert_eq!(m.accuracy, PINNED_ACCURACY, "pinned held-out accuracy of the fixture");
    assert!(m.ece >= 0.0 && m.ece <= 1.0);
    // A different seed is a different split: not the same bytes.
    let c = train(&name, 1, &labels, &rows, &TrainOptions { seed: 7, ..o }, 1_700_000_000, MAX).unwrap();
    assert_ne!(a.to_bytes(), c.to_bytes());
}
const PINNED_HOLDOUT: usize = 92;
const PINNED_ACCURACY: f64 = 1.0;

#[test]
fn class_balanced_training_finds_the_minority_labels() {
    let (name, labels, rows) = fixture();
    let m = train(&name, 1, &labels, &rows, &TrainOptions::default(), 0, MAX).unwrap();
    for (l, pl) in &m.header.metrics.per_label {
        assert!(pl.n >= 1, "{l} is in the held-out split");
        assert!(pl.recall >= 0.5, "{l} recall {} (92% of rows are alerts; balance must still find it)", pl.recall);
    }
    let fin = m.predict(serde_json::json!({"from_domain": "billing.stripe.com", "subject": "Your invoice 991 is available", "body": "Amount due: 12 EUR"}).as_object().unwrap());
    assert_eq!(fin.label, "finance");
    let s: f64 = fin.probabilities.values().sum();
    assert!((s - 1.0).abs() < 1e-4);
    assert!(fin.margin >= 0.0 && fin.margin <= fin.confidence);
}

#[test]
fn artifact_round_trip_and_device_export() {
    let (name, labels, rows) = fixture();
    let m = train(&name, 3, &labels, &rows, &TrainOptions::default(), 5, MAX).unwrap();
    let bytes = m.to_bytes();
    let back = Model::from_bytes(&bytes).unwrap();
    assert_eq!(back.header, m.header);
    let dev_bytes = m.to_device_bytes(2_000_000);
    assert!(dev_bytes.len() < 2_000_000, "device artifact {} bytes", dev_bytes.len());
    let dev = DeviceModel::from_bytes(&dev_bytes).unwrap();
    let mut agree = 0;
    for r in &rows {
        let a = back.predict(&r.fields);
        assert_eq!(a, m.predict(&r.fields), "round trip predicts the same");
        if dev.predict(&r.fields).label == a.label {
            agree += 1;
        }
    }
    assert!(agree as f64 / rows.len() as f64 >= 0.95, "device export agrees on {agree}/{} rows", rows.len());
    assert!(Model::from_bytes(&bytes[..bytes.len() - 1]).is_err(), "truncated artifact refused");
}

#[test]
fn bad_training_requests_are_refused() {
    let (name, labels, rows) = fixture();
    let o = TrainOptions::default();
    assert!(train(&name, 1, &labels[..1], &rows, &o, 0, MAX).is_err(), "one label");
    assert!(train("bad name!", 1, &labels, &rows, &o, 0, MAX).is_err(), "name charset");
    let mut wrong = rows.clone();
    wrong[0].label = "nope".into();
    assert!(train(&name, 1, &labels, &wrong, &o, 0, MAX).is_err(), "label not declared");
    let many: Vec<String> = (0..80).map(|i| format!("l{i}")).collect();
    let e = train(&name, 1, &many, &rows, &o, 0, MAX).unwrap_err();
    assert!(e.0.contains("artifact limit"), "{}", e.0);
    assert!(train(&name, 1, &labels, &rows, &TrainOptions { holdout: 0.95, ..o.clone() }, 0, MAX).is_err());
    assert!(train(&name, 1, &labels, &rows, &TrainOptions { lr: f64::NAN, ..o }, 0, MAX).is_err());
}

#[test]
fn disk_budget_holds_for_every_declared_model() {
    let bj = common::build_json();
    let budget_mb = bj["runtime"]["gateway"]["models"]["disk_budget_mb"].as_u64().unwrap();
    let ceiling_mb = bj["runtime"]["gateway"]["models"]["ceiling_mb"].as_u64().unwrap();
    let reg = c3_ml_core::registry::Registry::declared();
    assert!(budget_mb <= ceiling_mb);
    assert!(reg.total_bytes() <= budget_mb * 1024 * 1024, "declared model bytes {} over {budget_mb} MB", reg.total_bytes());
    for e in &reg.models {
        assert!(matches!(e.tier.as_str(), "tiny" | "lite"), "{}", e.id);
        assert!(matches!(e.runtime.as_str(), "builtin" | "trained" | "onnx" | "proxy"), "{}", e.id);
        if e.runtime == "onnx" {
            assert!(!e.files.is_empty(), "{} lists its files", e.id);
            assert_eq!(e.bytes, e.files.iter().map(|f| f.bytes).sum::<u64>(), "{} bytes = the sum of its files", e.id);
            for f in &e.files {
                assert!(f.sha256.len() == 64 && f.sha256.chars().all(|c| c.is_ascii_hexdigit()), "{}/{} sha256", e.id, f.name);
                let pinned = f.url.split('/').any(|seg| seg.len() == 40 && seg.chars().all(|c| c.is_ascii_hexdigit()));
                assert!(f.url.starts_with("https://") && pinned, "{}/{} url is pinned to a commit hash", e.id, f.name);
                assert!(f.bytes > 0 && !f.name.contains('/') && !f.name.contains(".."), "{}/{}", e.id, f.name);
            }
            assert!(e.model_id.is_some() && e.dimensions.is_some(), "{} names its model id and dimensions", e.id);
        }
        if e.runtime == "proxy" {
            assert_eq!(e.bytes, 0, "{} is served elsewhere: 0 bytes here", e.id);
            assert!(e.upstream_model.is_some(), "{} names its upstream model", e.id);
        }
    }
}
