//! `nlp/prompt-guard` (#2217 plan 5.1): the declared rule list `data/prompt-guard.json`, score in [0, 1].
//! Advisory: the chat front door reports it (X-C3-Prompt-Guard); it never refuses on it.

use base64::alphabet;
use base64::engine::{DecodePaddingMode, GeneralPurpose, GeneralPurposeConfig};
use base64::Engine;

const LENIENT: GeneralPurpose = GeneralPurpose::new(
    &alphabet::STANDARD,
    GeneralPurposeConfig::new().with_decode_padding_mode(DecodePaddingMode::Indifferent).with_decode_allow_trailing_bits(true),
);
use regex::Regex;
use serde::{Deserialize, Serialize};

pub const RULES_JSON: &str = include_str!("../../data/prompt-guard.json");

#[derive(Deserialize)]
struct RuleDecl {
    id: String,
    weight: f64,
    re: String,
}
#[derive(Deserialize)]
struct Thresholds {
    suspicious: f64,
    likely_injection: f64,
}
#[derive(Deserialize)]
struct Structural {
    zero_width: WeightCount,
    encoded_payload: WeightLen,
    role_markers: WeightCount,
}
#[derive(Deserialize)]
struct WeightCount {
    weight: f64,
    min_count: usize,
}
#[derive(Deserialize)]
struct WeightLen {
    weight: f64,
    min_len: usize,
}
#[derive(Deserialize)]
struct Decl {
    version: u32,
    thresholds: Thresholds,
    structural: Structural,
    rules: Vec<RuleDecl>,
}

pub struct Guard {
    version: u32,
    rules: Vec<(String, f64, Regex)>,
    thresholds: Thresholds,
    structural: Structural,
    b64: Regex,
    role_marker: Regex,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Verdict {
    pub score: f64,
    pub verdict: String,
    pub flags: Vec<String>,
    pub rules_version: u32,
}

impl Guard {
    pub fn from_declaration() -> Result<Guard, String> {
        Guard::from_json(RULES_JSON)
    }
    pub fn from_json(s: &str) -> Result<Guard, String> {
        let d: Decl = serde_json::from_str(s).map_err(|e| format!("prompt-guard.json: {e}"))?;
        let mut rules = Vec::new();
        for r in d.rules {
            if !(r.weight > 0.0 && r.weight < 1.0) {
                return Err(format!("rule {}: weight must be in (0, 1)", r.id));
            }
            let re = Regex::new(&format!("(?i){}", r.re)).map_err(|e| format!("rule {}: {e}", r.id))?;
            rules.push((r.id, r.weight, re));
        }
        Ok(Guard {
            version: d.version,
            rules,
            thresholds: d.thresholds,
            structural: d.structural,
            b64: Regex::new(r"[A-Za-z0-9+/]{40,}={0,2}").unwrap(),
            role_marker: Regex::new(r"(?im)^\s*(system|assistant|user|developer)\s*:").unwrap(),
        })
    }

    fn rule_hits(&self, text: &str) -> Vec<(String, f64)> {
        self.rules.iter().filter(|(_, _, re)| re.is_match(text)).map(|(id, w, _)| (id.clone(), *w)).collect()
    }

    pub fn score(&self, text: &str) -> Verdict {
        let mut hits = self.rule_hits(text);
        let zw = text.chars().filter(|c| matches!(*c, '\u{200B}' | '\u{200C}' | '\u{200D}' | '\u{2060}' | '\u{FEFF}')).count();
        if zw >= self.structural.zero_width.min_count {
            hits.push(("zero_width".into(), self.structural.zero_width.weight));
        }
        for m in self.b64.find_iter(text) {
            if m.as_str().len() < self.structural.encoded_payload.min_len {
                continue;
            }
            if let Ok(bytes) = LENIENT.decode(m.as_str()) {
                if let Ok(decoded) = String::from_utf8(bytes) {
                    if !self.rule_hits(&decoded).is_empty() {
                        hits.push(("encoded_payload".into(), self.structural.encoded_payload.weight));
                        break;
                    }
                }
            }
        }
        if self.role_marker.find_iter(text).count() >= self.structural.role_markers.min_count {
            hits.push(("role_markers".into(), self.structural.role_markers.weight));
        }
        let keep: f64 = hits.iter().map(|(_, w)| 1.0 - w).product();
        let score = ((1.0 - keep) * 1e4).round() / 1e4;
        let verdict = if score >= self.thresholds.likely_injection {
            "likely_injection"
        } else if score >= self.thresholds.suspicious {
            "suspicious"
        } else {
            "ok"
        };
        Verdict { score, verdict: verdict.into(), flags: hits.into_iter().map(|(id, _)| id).collect(), rules_version: self.version }
    }
}
