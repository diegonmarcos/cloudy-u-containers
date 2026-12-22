//! `tabular/linear-classify` (#2217 plan 5.4): a hashed multinomial logistic regression TRAINED INSIDE the gateway.
//!
//! Training: one weight row per label over the 2^16 featurizer buckets plus a bias, plain SGD with L2 on the touched
//! weights, CLASS-BALANCED sampling (a class is drawn uniformly, then a row of it in proportion to its weight; the mail
//! corpus is 92% alerts), a stratified held-out split (15% by default), temperature scaling fitted on the held-out
//! split so the reported confidence is calibrated. Everything is driven by one seeded SplitMix64, so the same rows and
//! options give the same artifact bytes and the same metrics (the reproduction test pins this).
//!
//! Artifacts: `C3LC` (full, f32) for the gateway; `C3LD` (device export: top weights per label, INT8 with a per-label
//! scale) under 2 MB for Cloud SI's Specialists Tiny.

use crate::featurizer::{featurize, Sparse, BUCKETS, FEATURIZER_ID};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::BTreeMap;

pub const MAX_LABELS_HARD: usize = 256;

#[derive(Debug, Clone, Deserialize)]
pub struct TrainRow {
    pub fields: Map<String, Value>,
    pub label: String,
    #[serde(default = "one")]
    pub weight: f64,
}
fn one() -> f64 {
    1.0
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
#[serde(default)]
pub struct TrainOptions {
    pub epochs: usize,
    pub lr: f64,
    pub l2: f64,
    pub seed: u64,
    pub holdout: f64,
    pub promote: bool,
}
impl Default for TrainOptions {
    fn default() -> Self {
        TrainOptions { epochs: 10, lr: 0.5, l2: 1e-6, seed: 42, holdout: 0.15, promote: true }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct LabelMetrics {
    pub precision: f64,
    pub recall: f64,
    pub n: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Metrics {
    pub accuracy: f64,
    pub per_label: BTreeMap<String, LabelMetrics>,
    pub ece: f64,
    pub evaluated_on: String,
    pub n_train: usize,
    pub n_holdout: usize,
    pub temperature: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Header {
    pub format: String,
    pub featurizer: String,
    pub name: String,
    pub version: u64,
    pub labels: Vec<String>,
    pub buckets: usize,
    pub temperature: f64,
    pub created_unix: u64,
    pub metrics: Metrics,
    pub threshold_for_precision: BTreeMap<String, Option<f64>>,
    pub options: TrainOptions,
}

#[derive(Debug, Clone)]
pub struct Model {
    pub header: Header,
    /// labels x BUCKETS, row-major by label.
    pub weights: Vec<f32>,
    pub bias: Vec<f32>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Prediction {
    pub label: String,
    pub confidence: f64,
    pub margin: f64,
    pub probabilities: BTreeMap<String, f64>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct TrainError(pub String);

struct SplitMix64(u64);
impl SplitMix64 {
    fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }
    /// Uniform in [0, 1).
    fn unit(&mut self) -> f64 {
        (self.next() >> 11) as f64 / (1u64 << 53) as f64
    }
    fn below(&mut self, n: usize) -> usize {
        (self.next() % n as u64) as usize
    }
    fn shuffle<T>(&mut self, v: &mut [T]) {
        for i in (1..v.len()).rev() {
            let j = self.below(i + 1);
            v.swap(i, j);
        }
    }
}

fn softmax(logits: &[f64], t: f64) -> Vec<f64> {
    let m = logits.iter().cloned().fold(f64::NEG_INFINITY, f64::max);
    let e: Vec<f64> = logits.iter().map(|z| ((z - m) / t).exp()).collect();
    let s: f64 = e.iter().sum();
    e.into_iter().map(|x| x / s).collect()
}

fn logits(weights: &[f32], bias: &[f32], nl: usize, x: &Sparse) -> Vec<f64> {
    (0..nl)
        .map(|k| {
            let row = &weights[k * BUCKETS..(k + 1) * BUCKETS];
            bias[k] as f64 + x.iter().map(|(j, v)| row[*j as usize] as f64 * *v as f64).sum::<f64>()
        })
        .collect()
}

pub fn artifact_bytes_for(labels: usize) -> usize {
    labels * BUCKETS * 4 + labels * 4
}

/// Train. `max_bytes` bounds the full artifact (build.json classifiers.max_artifact_mb).
pub fn train(
    name: &str,
    version: u64,
    labels: &[String],
    rows: &[TrainRow],
    opts: &TrainOptions,
    created_unix: u64,
    max_bytes: usize,
) -> Result<Model, TrainError> {
    if name.is_empty() || name.len() > 64 || !name.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
        return Err(TrainError("name must be 1 to 64 characters of a-z, A-Z, 0-9, '-' or '_'".into()));
    }
    if labels.len() < 2 {
        return Err(TrainError("at least two labels are needed".into()));
    }
    if labels.len() > MAX_LABELS_HARD || artifact_bytes_for(labels.len()) > max_bytes {
        return Err(TrainError(format!(
            "{} labels need {} bytes, over the artifact limit of {} bytes",
            labels.len(),
            artifact_bytes_for(labels.len()),
            max_bytes
        )));
    }
    let mut seen = std::collections::HashSet::new();
    for l in labels {
        if l.is_empty() || !seen.insert(l.as_str()) {
            return Err(TrainError(format!("label '{l}' is empty or repeated")));
        }
    }
    if !(0.0..0.9).contains(&opts.holdout) || opts.epochs == 0 || opts.epochs > 200 || !(opts.lr > 0.0) || opts.l2 < 0.0 {
        return Err(TrainError("options out of range: holdout in [0, 0.9), epochs 1 to 200, lr > 0, l2 >= 0".into()));
    }
    let index: BTreeMap<&str, usize> = labels.iter().enumerate().map(|(i, l)| (l.as_str(), i)).collect();
    let mut data: Vec<(Sparse, usize, f64)> = Vec::with_capacity(rows.len());
    for (i, r) in rows.iter().enumerate() {
        let Some(&k) = index.get(r.label.as_str()) else {
            return Err(TrainError(format!("row {i}: label '{}' is not in labels", r.label)));
        };
        if !(r.weight > 0.0) || !r.weight.is_finite() {
            return Err(TrainError(format!("row {i}: weight must be a positive number")));
        }
        data.push((featurize(&r.fields), k, r.weight));
    }
    let nl = labels.len();
    let mut rng = SplitMix64(opts.seed);

    // Stratified split.
    let mut by_label: Vec<Vec<usize>> = vec![Vec::new(); nl];
    for (i, (_, k, _)) in data.iter().enumerate() {
        by_label[*k].push(i);
    }
    let mut train_idx: Vec<Vec<usize>> = vec![Vec::new(); nl];
    let mut hold_idx: Vec<usize> = Vec::new();
    for k in 0..nl {
        let mut v = by_label[k].clone();
        rng.shuffle(&mut v);
        let n_hold = if v.len() >= 2 { ((v.len() as f64) * opts.holdout).ceil() as usize } else { 0 };
        let n_hold = n_hold.min(v.len().saturating_sub(1));
        hold_idx.extend_from_slice(&v[..n_hold]);
        train_idx[k] = v[n_hold..].to_vec();
    }
    let classes: Vec<usize> = (0..nl).filter(|k| !train_idx[*k].is_empty()).collect();
    if classes.len() < 2 {
        return Err(TrainError("training rows must cover at least two labels".into()));
    }
    let n_train: usize = train_idx.iter().map(|v| v.len()).sum();
    // Cumulative weights per class for in-class sampling.
    let cum: Vec<Vec<f64>> = train_idx
        .iter()
        .map(|v| {
            let mut acc = 0.0;
            v.iter().map(|i| {
                acc += data[*i].2;
                acc
            }).collect()
        })
        .collect();

    let mut w = vec![0f32; nl * BUCKETS];
    let mut b = vec![0f32; nl];
    for epoch in 0..opts.epochs {
        let lr = opts.lr / (1.0 + epoch as f64);
        for _ in 0..n_train {
            let k = classes[rng.below(classes.len())];
            let c = &cum[k];
            let target = rng.unit() * c[c.len() - 1];
            let pos = c.partition_point(|x| *x <= target).min(c.len() - 1);
            let (x, y, _) = &data[train_idx[k][pos]];
            let p = softmax(&logits(&w, &b, nl, x), 1.0);
            for kk in 0..nl {
                let g = p[kk] - if kk == *y { 1.0 } else { 0.0 };
                let row = &mut w[kk * BUCKETS..(kk + 1) * BUCKETS];
                for (j, v) in x {
                    let wj = row[*j as usize] as f64;
                    row[*j as usize] = (wj - lr * (g * *v as f64 + opts.l2 * wj)) as f32;
                }
                b[kk] = (b[kk] as f64 - lr * g) as f32;
            }
        }
    }

    let (eval_idx, evaluated_on): (Vec<usize>, &str) = if hold_idx.is_empty() {
        (train_idx.iter().flatten().cloned().collect(), "train")
    } else {
        (hold_idx.clone(), "holdout")
    };
    let eval_logits: Vec<(Vec<f64>, usize)> =
        eval_idx.iter().map(|i| (logits(&w, &b, nl, &data[*i].0), data[*i].1)).collect();

    // Temperature: grid search of the held-out negative log likelihood.
    let mut best_t = 1.0;
    if evaluated_on == "holdout" {
        let mut best_nll = f64::INFINITY;
        let mut t = 0.25;
        while t <= 5.0 + 1e-9 {
            let nll: f64 = eval_logits.iter().map(|(z, y)| -(softmax(z, t)[*y].max(1e-12)).ln()).sum();
            if nll < best_nll - 1e-12 {
                best_nll = nll;
                best_t = (t * 100.0f64).round() / 100.0;
            }
            t += 0.05;
        }
    }

    let preds: Vec<(usize, f64, usize)> = eval_logits
        .iter()
        .map(|(z, y)| {
            let p = softmax(z, best_t);
            let (arg, conf) = p.iter().enumerate().fold((0, -1.0), |a, (i, v)| if *v > a.1 { (i, *v) } else { a });
            (arg, conf, *y)
        })
        .collect();
    let correct = preds.iter().filter(|(a, _, y)| a == y).count();
    let accuracy = if preds.is_empty() { 0.0 } else { correct as f64 / preds.len() as f64 };
    let mut per_label = BTreeMap::new();
    for (k, l) in labels.iter().enumerate() {
        let tp = preds.iter().filter(|(a, _, y)| *a == k && *y == k).count() as f64;
        let pp = preds.iter().filter(|(a, _, _)| *a == k).count() as f64;
        let n = preds.iter().filter(|(_, _, y)| *y == k).count();
        per_label.insert(
            l.clone(),
            LabelMetrics {
                precision: if pp > 0.0 { round6(tp / pp) } else { 0.0 },
                recall: if n > 0 { round6(tp / n as f64) } else { 0.0 },
                n,
            },
        );
    }
    // ECE over 10 equal-width confidence bins.
    let mut ece = 0.0;
    for bin in 0..10 {
        let lo = bin as f64 / 10.0;
        let hi = lo + 0.1;
        let inb: Vec<&(usize, f64, usize)> =
            preds.iter().filter(|(_, c, _)| *c > lo && (*c <= hi || (bin == 9 && *c <= 1.0))).collect();
        if inb.is_empty() {
            continue;
        }
        let acc = inb.iter().filter(|(a, _, y)| a == y).count() as f64 / inb.len() as f64;
        let conf = inb.iter().map(|(_, c, _)| *c).sum::<f64>() / inb.len() as f64;
        ece += (inb.len() as f64 / preds.len() as f64) * (acc - conf).abs();
    }
    let mut thresholds = BTreeMap::new();
    for target in ["0.9", "0.95"] {
        let tp: f64 = target.parse().unwrap();
        thresholds.insert(target.to_string(), threshold_for_precision(&preds, tp));
    }
    let header = Header {
        format: "C3LC/1".into(),
        featurizer: FEATURIZER_ID.into(),
        name: name.into(),
        version,
        labels: labels.to_vec(),
        buckets: BUCKETS,
        temperature: best_t,
        created_unix,
        metrics: Metrics {
            accuracy: round6(accuracy),
            per_label,
            ece: round6(ece),
            evaluated_on: evaluated_on.into(),
            n_train,
            n_holdout: hold_idx.len(),
            temperature: best_t,
        },
        threshold_for_precision: thresholds,
        options: opts.clone(),
    };
    Ok(Model { header, weights: w, bias: b })
}

fn round6(x: f64) -> f64 {
    (x * 1e6).round() / 1e6
}

/// The lowest confidence threshold whose predictions at or above it reach the target precision (most coverage).
fn threshold_for_precision(preds: &[(usize, f64, usize)], target: f64) -> Option<f64> {
    let mut sorted: Vec<&(usize, f64, usize)> = preds.iter().collect();
    sorted.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal));
    let mut ok = 0usize;
    let mut best = None;
    for (i, p) in sorted.iter().enumerate() {
        if p.0 == p.2 {
            ok += 1;
        }
        let next_conf = sorted.get(i + 1).map(|q| q.1);
        if next_conf == Some(p.1) {
            continue; // a threshold cannot split equal confidences
        }
        if ok as f64 / (i + 1) as f64 >= target {
            best = Some(round6(p.1));
        }
    }
    best
}

impl Model {
    pub fn predict_sparse(&self, x: &Sparse) -> Prediction {
        let nl = self.header.labels.len();
        let p = softmax(&logits(&self.weights, &self.bias, nl, x), self.header.temperature);
        prediction(&self.header.labels, &p)
    }
    pub fn predict(&self, fields: &Map<String, Value>) -> Prediction {
        self.predict_sparse(&featurize(fields))
    }

    pub fn to_bytes(&self) -> Vec<u8> {
        let h = serde_json::to_vec(&self.header).expect("header serialises");
        let mut out = Vec::with_capacity(12 + h.len() + self.weights.len() * 4 + self.bias.len() * 4);
        out.extend_from_slice(b"C3LC");
        out.extend_from_slice(&1u32.to_le_bytes());
        out.extend_from_slice(&(h.len() as u32).to_le_bytes());
        out.extend_from_slice(&h);
        for v in &self.weights {
            out.extend_from_slice(&v.to_le_bytes());
        }
        for v in &self.bias {
            out.extend_from_slice(&v.to_le_bytes());
        }
        out
    }

    pub fn from_bytes(b: &[u8]) -> Result<Model, TrainError> {
        if b.len() < 12 || &b[..4] != b"C3LC" {
            return Err(TrainError("not a C3LC artifact".into()));
        }
        let hl = u32::from_le_bytes([b[8], b[9], b[10], b[11]]) as usize;
        if b.len() < 12 + hl {
            return Err(TrainError("truncated header".into()));
        }
        let header: Header = serde_json::from_slice(&b[12..12 + hl]).map_err(|e| TrainError(format!("header: {e}")))?;
        let nl = header.labels.len();
        if header.buckets != BUCKETS || header.featurizer != FEATURIZER_ID {
            return Err(TrainError("artifact was made by another featurizer".into()));
        }
        let need = 12 + hl + (nl * BUCKETS + nl) * 4;
        if b.len() != need {
            return Err(TrainError(format!("artifact is {} bytes, expected {need}", b.len())));
        }
        let f = |o: usize| f32::from_le_bytes([b[o], b[o + 1], b[o + 2], b[o + 3]]);
        let base = 12 + hl;
        let weights = (0..nl * BUCKETS).map(|i| f(base + i * 4)).collect();
        let bbase = base + nl * BUCKETS * 4;
        let bias = (0..nl).map(|i| f(bbase + i * 4)).collect();
        Ok(Model { header, weights, bias })
    }

    /// Device export (`?format=device`): per label the largest weights by magnitude, INT8 with a per-label scale,
    /// pruned until the whole file fits `max_bytes` (Specialists Tiny, under 2 MB).
    pub fn to_device_bytes(&self, max_bytes: usize) -> Vec<u8> {
        let nl = self.header.labels.len();
        let mut scales = Vec::with_capacity(nl);
        let mut kept: Vec<Vec<(u16, i8)>> = Vec::with_capacity(nl);
        let header_probe = self.device_header(&vec![0.0; nl]);
        let fixed = 12 + header_probe.len() + 64 + nl * 4;
        let per_label = max_bytes.saturating_sub(fixed) / (3 * nl.max(1));
        for k in 0..nl {
            let row = &self.weights[k * BUCKETS..(k + 1) * BUCKETS];
            let mut idx: Vec<usize> = (0..BUCKETS).filter(|j| row[*j] != 0.0).collect();
            idx.sort_by(|a, b| row[*b].abs().partial_cmp(&row[*a].abs()).unwrap_or(std::cmp::Ordering::Equal).then(a.cmp(b)));
            idx.truncate(per_label);
            let maxabs = idx.first().map(|j| row[*j].abs()).unwrap_or(0.0);
            let scale = if maxabs > 0.0 { maxabs / 127.0 } else { 1.0 };
            let mut q: Vec<(u16, i8)> = idx
                .iter()
                .map(|j| (*j as u16, (row[*j] / scale).round().clamp(-127.0, 127.0) as i8))
                .filter(|(_, v)| *v != 0)
                .collect();
            q.sort_by_key(|(j, _)| *j);
            scales.push(scale);
            kept.push(q);
        }
        let h = self.device_header(&scales);
        let mut out = Vec::new();
        out.extend_from_slice(b"C3LD");
        out.extend_from_slice(&1u32.to_le_bytes());
        out.extend_from_slice(&(h.len() as u32).to_le_bytes());
        out.extend_from_slice(&h);
        for q in &kept {
            out.extend_from_slice(&(q.len() as u32).to_le_bytes());
            for (j, v) in q {
                out.extend_from_slice(&j.to_le_bytes());
                out.push(*v as u8);
            }
        }
        out
    }

    fn device_header(&self, scales: &[f32]) -> Vec<u8> {
        serde_json::to_vec(&serde_json::json!({
            "format": "C3LD/1",
            "featurizer": FEATURIZER_ID,
            "name": self.header.name,
            "version": self.header.version,
            "labels": self.header.labels,
            "buckets": BUCKETS,
            "temperature": self.header.temperature,
            "bias": self.bias,
            "scales": scales,
        }))
        .expect("device header serialises")
    }
}

fn prediction(labels: &[String], p: &[f64]) -> Prediction {
    let mut order: Vec<usize> = (0..p.len()).collect();
    order.sort_by(|a, b| p[*b].partial_cmp(&p[*a]).unwrap_or(std::cmp::Ordering::Equal).then(a.cmp(b)));
    let top = order[0];
    let second = order.get(1).map(|i| p[*i]).unwrap_or(0.0);
    Prediction {
        label: labels[top].clone(),
        confidence: round6(p[top]),
        margin: round6(p[top] - second),
        probabilities: labels.iter().cloned().zip(p.iter().map(|v| round6(*v))).collect(),
    }
}

/// A device artifact loaded back (Cloud SI parity and the export test).
pub struct DeviceModel {
    pub labels: Vec<String>,
    pub temperature: f64,
    pub bias: Vec<f32>,
    pub rows: Vec<BTreeMap<u16, f32>>,
}

impl DeviceModel {
    pub fn from_bytes(b: &[u8]) -> Result<DeviceModel, TrainError> {
        if b.len() < 12 || &b[..4] != b"C3LD" {
            return Err(TrainError("not a C3LD artifact".into()));
        }
        let hl = u32::from_le_bytes([b[8], b[9], b[10], b[11]]) as usize;
        let h: Value = serde_json::from_slice(&b[12..12 + hl]).map_err(|e| TrainError(format!("header: {e}")))?;
        let labels: Vec<String> = serde_json::from_value(h["labels"].clone()).map_err(|e| TrainError(e.to_string()))?;
        let bias: Vec<f32> = serde_json::from_value(h["bias"].clone()).map_err(|e| TrainError(e.to_string()))?;
        let scales: Vec<f32> = serde_json::from_value(h["scales"].clone()).map_err(|e| TrainError(e.to_string()))?;
        let temperature = h["temperature"].as_f64().unwrap_or(1.0);
        let mut o = 12 + hl;
        let mut rows = Vec::new();
        for k in 0..labels.len() {
            let n = u32::from_le_bytes([b[o], b[o + 1], b[o + 2], b[o + 3]]) as usize;
            o += 4;
            let mut m = BTreeMap::new();
            for _ in 0..n {
                let j = u16::from_le_bytes([b[o], b[o + 1]]);
                let v = b[o + 2] as i8;
                m.insert(j, v as f32 * scales[k]);
                o += 3;
            }
            rows.push(m);
        }
        Ok(DeviceModel { labels, temperature, bias, rows })
    }
    pub fn predict(&self, fields: &Map<String, Value>) -> Prediction {
        let x = featurize(fields);
        let z: Vec<f64> = self
            .rows
            .iter()
            .enumerate()
            .map(|(k, r)| self.bias[k] as f64 + x.iter().map(|(j, v)| *r.get(&(*j as u16)).unwrap_or(&0.0) as f64 * *v as f64).sum::<f64>())
            .collect();
        prediction(&self.labels, &softmax(&z, self.temperature))
    }
}
