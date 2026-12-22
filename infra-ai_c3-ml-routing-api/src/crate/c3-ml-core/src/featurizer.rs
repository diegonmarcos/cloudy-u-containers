//! The one featurizer (#2217 plan 5.4), shared by training and inference so the two can never disagree.
//!
//! Specification (a second implementation must be bit-identical; `route-cases.json` and the tests below pin it):
//! 1. Every value is NFKC-normalised, then lowercased (Unicode lowercase). Arrays are joined with one space;
//!    numbers and booleans use their JSON text; null and objects are skipped.
//! 2. A field whose name ends in `domain` emits CHARACTER 3, 4 and 5-grams of the whole value (a value shorter than
//!    3 characters emits itself once). Every other field emits WORD 1 and 2-grams, words being the maximal runs of
//!    alphanumeric characters (char::is_alphanumeric), a bigram being the two words joined by one space.
//! 3. Each gram becomes the feature string `<field>:<gram>`, hashed with MurmurHash3 x86_32, seed 0, over its UTF-8
//!    bytes; the bucket is the hash modulo 2^16.
//! 4. Bucket counts are log-scaled (ln(1 + count)) and the vector is L2-normalised. Output: (bucket, value) pairs
//!    sorted by bucket, value as f32.

use crate::murmur::murmur3_x86_32;
use serde_json::Value;
use std::collections::BTreeMap;
use unicode_normalization::UnicodeNormalization;

pub const BUCKET_BITS: u32 = 16;
pub const BUCKETS: usize = 1 << BUCKET_BITS;
pub const FEATURIZER_ID: &str = "c3-featurizer/v1";

pub type Sparse = Vec<(u32, f32)>;

pub fn normalize(s: &str) -> String {
    s.nfkc().collect::<String>().to_lowercase()
}

fn value_text(v: &Value) -> Option<String> {
    match v {
        Value::String(s) => Some(s.clone()),
        Value::Number(n) => Some(n.to_string()),
        Value::Bool(b) => Some(b.to_string()),
        Value::Array(a) => {
            let parts: Vec<String> = a.iter().filter_map(value_text).collect();
            if parts.is_empty() { None } else { Some(parts.join(" ")) }
        }
        _ => None,
    }
}

pub fn words(s: &str) -> Vec<&str> {
    s.split(|c: char| !c.is_alphanumeric()).filter(|w| !w.is_empty()).collect()
}

/// The feature strings of one field, in emission order (exposed for the parity tests).
pub fn field_grams(field: &str, raw: &str) -> Vec<String> {
    let text = normalize(raw);
    let mut out = Vec::new();
    if field.ends_with("domain") {
        let chars: Vec<char> = text.chars().collect();
        if chars.is_empty() {
            return out;
        }
        if chars.len() < 3 {
            out.push(format!("{field}:{text}"));
            return out;
        }
        for n in 3..=5 {
            if chars.len() < n {
                break;
            }
            for i in 0..=chars.len() - n {
                let g: String = chars[i..i + n].iter().collect();
                out.push(format!("{field}:{g}"));
            }
        }
    } else {
        let ws = words(&text);
        for w in &ws {
            out.push(format!("{field}:{w}"));
        }
        for pair in ws.windows(2) {
            out.push(format!("{field}:{} {}", pair[0], pair[1]));
        }
    }
    out
}

pub fn bucket_of(feature: &str) -> u32 {
    murmur3_x86_32(feature.as_bytes(), 0) & ((BUCKETS as u32) - 1)
}

pub fn featurize(fields: &serde_json::Map<String, Value>) -> Sparse {
    let mut counts: BTreeMap<u32, u32> = BTreeMap::new();
    let mut names: Vec<&String> = fields.keys().collect();
    names.sort();
    for name in names {
        if let Some(text) = value_text(&fields[name]) {
            for g in field_grams(name, &text) {
                *counts.entry(bucket_of(&g)).or_insert(0) += 1;
            }
        }
    }
    let mut vals: Vec<(u32, f64)> = counts.into_iter().map(|(b, c)| (b, (1.0 + c as f64).ln())).collect();
    let norm = vals.iter().map(|(_, v)| v * v).sum::<f64>().sqrt();
    if norm > 0.0 {
        for (_, v) in vals.iter_mut() {
            *v /= norm;
        }
    }
    vals.into_iter().map(|(b, v)| (b, v as f32)).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn nfkc_then_lowercase() {
        // Fullwidth letters fold to ASCII under NFKC; the ligature "ﬁ" expands; then lowercase.
        assert_eq!(normalize("ＨＥＬＬＯ ﬁle Ä"), "hello file ä");
    }

    #[test]
    fn word_grams() {
        assert_eq!(
            field_grams("subject", "Your Invoice, #42!"),
            vec!["subject:your", "subject:invoice", "subject:42", "subject:your invoice", "subject:invoice 42"]
        );
    }

    #[test]
    fn domain_char_grams() {
        assert_eq!(
            field_grams("from_domain", "ab.cd"),
            vec![
                "from_domain:ab.", "from_domain:b.c", "from_domain:.cd",
                "from_domain:ab.c", "from_domain:b.cd", "from_domain:ab.cd"
            ]
        );
        assert_eq!(field_grams("from_domain", "x"), vec!["from_domain:x"]);
        assert!(field_grams("from_domain", "").is_empty());
    }

    // Fixed hashes: these pin the bucket function for every second implementation.
    #[test]
    fn fixed_buckets() {
        assert_eq!(bucket_of("subject:invoice"), murmur3_x86_32(b"subject:invoice", 0) & 0xffff);
        assert_eq!(murmur3_x86_32(b"subject:invoice", 0), FIXED_SUBJECT_INVOICE);
        assert_eq!(bucket_of("from_domain:pay"), FIXED_FROM_DOMAIN_PAY_BUCKET);
    }
    const FIXED_SUBJECT_INVOICE: u32 = 0xe892_d7e7; // independent Python MurmurHash3 x86_32
    const FIXED_FROM_DOMAIN_PAY_BUCKET: u32 = 0x8024;

    #[test]
    fn vector_is_log_scaled_and_unit_length() {
        let f = json!({"subject": "pay pay", "flags": ["urgent", "Urgent"]});
        let v = featurize(f.as_object().unwrap());
        let n: f64 = v.iter().map(|(_, x)| (*x as f64) * (*x as f64)).sum();
        assert!((n - 1.0).abs() < 1e-6, "norm {n}");
        // "subject:pay" twice, "subject:pay pay" once, "flags:urgent" twice, "flags:urgent urgent" once.
        let a = (3f64).ln();
        let b = (2f64).ln();
        let norm = (2.0 * a * a + 2.0 * b * b).sqrt();
        let pay = v.iter().find(|(k, _)| *k == bucket_of("subject:pay")).unwrap().1 as f64;
        assert!((pay - a / norm).abs() < 1e-6);
        let mut sorted = v.clone();
        sorted.sort_by_key(|(k, _)| *k);
        assert_eq!(sorted, v, "pairs sorted by bucket");
    }

    #[test]
    fn empty_and_non_text_fields() {
        let f = json!({"a": null, "b": {"x": 1}, "c": ""});
        assert!(featurize(f.as_object().unwrap()).is_empty());
        let f = json!({"n": 12, "t": true});
        assert_eq!(featurize(f.as_object().unwrap()).len(), 2);
    }
}
