//! `tabular/meta-gate` (#2217 plan 5.1): should a local answer be escalated to the external model?
//! Release 1: declared thresholds (build.json runtime.gateway.meta_gate). A 5-feature logistic over the same
//! features (confidence, margin, pii_count, text_len, lang_reliable) replaces them once outcomes exist.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct Thresholds {
    pub min_confidence: f64,
    pub min_margin: f64,
    pub max_pii_for_escalation: usize,
    #[serde(default)]
    pub require_reliable_language: bool,
}

#[derive(Debug, Clone, Deserialize, Default)]
pub struct Features {
    pub confidence: f64,
    #[serde(default)]
    pub margin: Option<f64>,
    #[serde(default)]
    pub pii_count: usize,
    #[serde(default)]
    pub text_len: usize,
    #[serde(default)]
    pub lang_reliable: Option<bool>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Decision {
    pub escalate: bool,
    pub reasons: Vec<String>,
    pub mode: String,
}

pub fn decide(t: &Thresholds, f: &Features) -> Decision {
    let mut reasons = Vec::new();
    if f.confidence < t.min_confidence {
        reasons.push(format!("confidence {:.3} under {:.3}", f.confidence, t.min_confidence));
    }
    if let Some(m) = f.margin {
        if m < t.min_margin {
            reasons.push(format!("margin {:.3} under {:.3}", m, t.min_margin));
        }
    }
    if t.require_reliable_language && f.lang_reliable == Some(false) {
        reasons.push("language detection not reliable".into());
    }
    let mut escalate = !reasons.is_empty();
    if escalate && f.pii_count > t.max_pii_for_escalation {
        // Too much personal data to send out even redacted: keep the local answer and say why.
        reasons.push(format!("pii_count {} over {}: kept local", f.pii_count, t.max_pii_for_escalation));
        escalate = false;
    }
    Decision { escalate, reasons, mode: "thresholds".into() }
}
