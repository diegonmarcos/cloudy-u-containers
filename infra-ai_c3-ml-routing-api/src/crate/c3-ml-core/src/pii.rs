//! `nlp/pii-redact` (#2217 plan 6.2): pattern plus validator redaction, applied before EVERY external call.
//!
//! Detected, in priority order (a span taken by an earlier detector is never re-matched):
//!   1. URLs whose query carries a token, key, secret, signature, password or code (whole URL)
//!   2. the fleet secret patterns of `_shared/jev-gate/jev-gate.json::redact` (read at render, passed as
//!      C3ML_REDACT_JSON; always one-way, replaced by the declared substitution)
//!   3. `known_entities` the caller passes (for mail: the names in From/To/Cc), exact strings
//!   4. e-mail addresses
//!   5. IBAN (ISO 13616 mod 97), 6. payment cards (Luhn, 13 to 19 digits)
//!   7. Spanish DNI / NIE (check letter), 8. German tax id (ISO 7064 MOD 11,10 check digit)
//!   9. IPv4 / IPv6 (parsed by std::net), 10. phone numbers (E.164, national ES / PT / DE / BR forms)
//! Stated limit: a person's name in free text is NOT found by patterns (`nlp/ner` closes that, plan 5.2).
//!
//! Policies: `reversible` (placeholders such as [EMAIL_1], restored in the answer; the map lives only in the
//! request), `mask` (one-way), `block` (refuse when anything is found). The streaming `Rehydrator` restores
//! placeholders that an SSE stream splits across chunks.

use regex::Regex;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::net::{Ipv4Addr, Ipv6Addr};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Policy {
    Reversible,
    Mask,
    Block,
}

impl Policy {
    pub fn parse(s: &str) -> Option<Policy> {
        match s {
            "reversible" => Some(Policy::Reversible),
            "mask" => Some(Policy::Mask),
            "block" => Some(Policy::Block),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
pub struct SecretRule {
    pub re: String,
    pub sub: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct SecretRules {
    #[serde(default)]
    pub patterns: Vec<SecretRule>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Found {
    pub kind: String,
    pub start: usize,
    pub end: usize,
    pub placeholder: String,
}

struct Compiled {
    re: Regex,
    sub: String,
}

pub struct Redactor {
    secrets: Vec<Compiled>,
    url: Regex,
    url_secret_key: Regex,
    email: Regex,
    iban: Regex,
    card: Regex,
    dni: Regex,
    nie: Regex,
    de_tax: Regex,
    ipv4: Regex,
    ipv6: Regex,
    phone_e164: Regex,
    phone_national: Regex,
    phone_br: Regex,
    placeholder: Regex,
}

/// Python-style `\1` back references in the jev-gate substitutions become Rust `${1}`.
fn convert_sub(s: &str) -> String {
    let mut out = String::new();
    let mut it = s.chars().peekable();
    while let Some(c) = it.next() {
        if c == '\\' {
            if let Some(d) = it.peek().copied() {
                if d.is_ascii_digit() {
                    it.next();
                    out.push_str(&format!("${{{d}}}"));
                    continue;
                }
            }
        }
        if c == '$' {
            out.push_str("$$");
            continue;
        }
        out.push(c);
    }
    out
}

impl Redactor {
    /// `rules`: the jev-gate redact block. A pattern Rust's regex cannot compile is an error (fail closed at start).
    pub fn new(rules: &SecretRules) -> Result<Redactor, String> {
        let mut secrets = Vec::new();
        for r in &rules.patterns {
            let re = Regex::new(&r.re).map_err(|e| format!("redact pattern {:?}: {e}", r.re))?;
            secrets.push(Compiled { re, sub: convert_sub(&r.sub) });
        }
        let r = |s: &str| Regex::new(s).expect("built-in pattern compiles");
        Ok(Redactor {
            secrets,
            url: r(r#"https?://[^\s<>"'\)\]]+"#),
            url_secret_key: r(r"(?i)[?&#;](access_token|token|key|api_key|apikey|secret|sig|signature|password|passwd|pwd|auth|code|session|sid|jwt)="),
            email: r(r"[A-Za-z0-9._%+\-]+@[A-Za-z0-9\-]+(?:\.[A-Za-z0-9\-]+)*\.[A-Za-z]{2,}"),
            iban: r(r"\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){2,7}(?: ?[A-Z0-9]{1,4})?\b"),
            card: r(r"\b\d(?:[ \-]?\d){12,18}\b"),
            dni: r(r"\b\d{8}[ \-]?[A-Za-z]\b"),
            nie: r(r"\b[XYZxyz][ \-]?\d{7}[ \-]?[A-Za-z]\b"),
            de_tax: r(r"\b[1-9](?: ?\d){10}\b"),
            ipv4: r(r"\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b"),
            ipv6: r(r"(?i)(?:[0-9a-f]{0,4}:){2,7}[0-9a-f]{0,4}(?:%[0-9a-z]+)?"),
            phone_e164: r(r"\+\d{1,3}(?:[ .\-]?\(?\d{1,4}\)?){2,6}"),
            phone_national: r(r"\b(?:0\d{2,4}[ /\-]?\d{3,8}(?:[ \-]?\d{2,4})?|[6789]\d{2}(?:[ .\-]?\d{2,3}){3}|[6789]\d{8}|2\d{8})\b"),
            phone_br: r(r"\(\d{2}\) ?9?\d{4}\-?\d{4}"),
            placeholder: r(r"\[[A-Z]+(?:_[A-Z]+)*_\d+\]"),
        })
    }

    /// Every detection in `text`, non-overlapping, sorted by start. `known` are exact strings to mask as NAME.
    pub fn detect(&self, text: &str, known: &[String]) -> Vec<(usize, usize, String, Option<String>)> {
        // (start, end, kind, fixed replacement for secrets)
        let mut taken: Vec<(usize, usize)> = Vec::new();
        let mut out: Vec<(usize, usize, String, Option<String>)> = Vec::new();
        let free = |taken: &Vec<(usize, usize)>, s: usize, e: usize| taken.iter().all(|(a, b)| e <= *a || s >= *b);
        let push = |taken: &mut Vec<(usize, usize)>, out: &mut Vec<_>, s: usize, e: usize, k: &str, rep: Option<String>| {
            if s < e && free(taken, s, e) {
                taken.push((s, e));
                out.push((s, e, k.to_string(), rep));
            }
        };
        // A URL carrying a token goes whole (its path can carry ids too); the token never leaves either way.
        for m in self.url.find_iter(text) {
            if self.url_secret_key.is_match(m.as_str()) {
                push(&mut taken, &mut out, m.start(), m.end(), "URL", None);
            }
        }
        for c in &self.secrets {
            for caps in c.re.captures_iter(text) {
                let m = caps.get(0).unwrap();
                let mut rep = String::new();
                caps.expand(&c.sub, &mut rep);
                push(&mut taken, &mut out, m.start(), m.end(), "SECRET", Some(rep));
            }
        }
        let mut known_sorted: Vec<&String> = known.iter().filter(|k| k.chars().count() >= 2).collect();
        known_sorted.sort_by_key(|k| std::cmp::Reverse(k.len()));
        for k in known_sorted {
            let mut from = 0;
            while let Some(i) = text[from..].find(k.as_str()) {
                let s = from + i;
                push(&mut taken, &mut out, s, s + k.len(), "NAME", None);
                from = s + k.len();
            }
        }
        for m in self.email.find_iter(text) {
            push(&mut taken, &mut out, m.start(), m.end(), "EMAIL", None);
        }
        for m in self.iban.find_iter(text) {
            if iban_ok(m.as_str()) {
                push(&mut taken, &mut out, m.start(), m.end(), "IBAN", None);
            }
        }
        for m in self.card.find_iter(text) {
            let d: Vec<u32> = m.as_str().chars().filter_map(|c| c.to_digit(10)).collect();
            if (13..=19).contains(&d.len()) && luhn_ok(&d) {
                push(&mut taken, &mut out, m.start(), m.end(), "CARD", None);
            }
        }
        for m in self.dni.find_iter(text) {
            if dni_ok(m.as_str()) {
                push(&mut taken, &mut out, m.start(), m.end(), "NATIONAL_ID", None);
            }
        }
        for m in self.nie.find_iter(text) {
            if nie_ok(m.as_str()) {
                push(&mut taken, &mut out, m.start(), m.end(), "NATIONAL_ID", None);
            }
        }
        for m in self.de_tax.find_iter(text) {
            let d: Vec<u32> = m.as_str().chars().filter_map(|c| c.to_digit(10)).collect();
            if d.len() == 11 && de_tax_ok(&d) {
                push(&mut taken, &mut out, m.start(), m.end(), "TAX_ID", None);
            }
        }
        for m in self.ipv4.find_iter(text) {
            if m.as_str().parse::<Ipv4Addr>().is_ok() {
                push(&mut taken, &mut out, m.start(), m.end(), "IP", None);
            }
        }
        for m in self.ipv6.find_iter(text) {
            let s = m.as_str();
            let core = s.split('%').next().unwrap_or(s);
            if core.matches(':').count() >= 2 && core.chars().any(|c| c.is_ascii_hexdigit()) && core.parse::<Ipv6Addr>().is_ok() {
                push(&mut taken, &mut out, m.start(), m.end(), "IP", None);
            }
        }
        for (re, national) in [(&self.phone_br, false), (&self.phone_e164, false), (&self.phone_national, true)] {
            for m in re.find_iter(text) {
                let digits = m.as_str().chars().filter(|c| c.is_ascii_digit()).count();
                // A national form inside a longer run of digit groups (an account or reference number) is not a phone.
                if national && inside_digit_run(text, m.start(), m.end()) {
                    continue;
                }
                if (9..=15).contains(&digits) {
                    push(&mut taken, &mut out, m.start(), m.end(), "PHONE", None);
                }
            }
        }
        out.sort_by_key(|x| x.0);
        out
    }

    pub fn is_placeholder(&self, s: &str) -> bool {
        self.placeholder.is_match(s)
    }
    pub fn placeholder_re(&self) -> &Regex {
        &self.placeholder
    }
}

/// True when a digit sits right before `s` or right after `e`, across at most one separator character.
fn inside_digit_run(text: &str, s: usize, e: usize) -> bool {
    let before: Vec<char> = text[..s].chars().rev().take(2).collect();
    let after: Vec<char> = text[e..].chars().take(2).collect();
    let near = |v: &Vec<char>| match v.as_slice() {
        [a, ..] if a.is_ascii_digit() => true,
        [a, b, ..] if matches!(a, ' ' | '-' | '.' | '/') && b.is_ascii_digit() => true,
        _ => false,
    };
    near(&before) || near(&after)
}

/// One request's redaction state: the same original always maps to the same placeholder.
#[derive(Default, Debug, Clone)]
pub struct Session {
    forward: HashMap<String, String>,
    reverse: HashMap<String, String>,
    counters: HashMap<String, usize>,
    pub count: usize,
    pub found: Vec<Found>,
}

impl Session {
    pub fn new() -> Session {
        Session::default()
    }

    /// Redact `text`. Secrets get their declared one-way substitution; everything else a placeholder.
    pub fn redact(&mut self, r: &Redactor, text: &str, known: &[String]) -> String {
        let spans = r.detect(text, known);
        if spans.is_empty() {
            return text.to_string();
        }
        let mut out = String::with_capacity(text.len());
        let mut at = 0;
        for (s, e, kind, rep) in spans {
            out.push_str(&text[at..s]);
            let original = &text[s..e];
            let ph = match rep {
                Some(fixed) => fixed,
                None => {
                    if let Some(p) = self.forward.get(original) {
                        p.clone()
                    } else {
                        let n = self.counters.entry(kind.clone()).or_insert(0);
                        *n += 1;
                        let p = format!("[{kind}_{n}]");
                        self.forward.insert(original.to_string(), p.clone());
                        self.reverse.insert(p.clone(), original.to_string());
                        p
                    }
                }
            };
            self.found.push(Found { kind, start: s, end: e, placeholder: ph.clone() });
            self.count += 1;
            out.push_str(&ph);
            at = e;
        }
        out.push_str(&text[at..]);
        out
    }

    /// Put the originals back (reversible policy only; secrets were never stored, so they never come back).
    pub fn restore(&self, r: &Redactor, text: &str) -> String {
        if self.reverse.is_empty() {
            return text.to_string();
        }
        r.placeholder_re()
            .replace_all(text, |c: &regex::Captures| {
                let p = c.get(0).unwrap().as_str();
                self.reverse.get(p).cloned().unwrap_or_else(|| p.to_string())
            })
            .into_owned()
    }

    pub fn map(&self) -> &HashMap<String, String> {
        &self.reverse
    }
}

/// Restores placeholders in a stream whose chunks may split one (`[EMA` + `IL_1]`).
#[derive(Default, Debug)]
pub struct Rehydrator {
    pending: String,
}

pub const MAX_PLACEHOLDER: usize = 32;

fn could_be_placeholder_prefix(s: &str) -> bool {
    // s starts with '[' and has no ']'.
    let body = &s[1..];
    if body.len() + 1 > MAX_PLACEHOLDER {
        return false;
    }
    body.chars().all(|c| c.is_ascii_uppercase() || c == '_' || c.is_ascii_digit())
}

impl Rehydrator {
    pub fn push(&mut self, r: &Redactor, session: &Session, chunk: &str) -> String {
        let mut s = std::mem::take(&mut self.pending);
        s.push_str(chunk);
        if let Some(i) = s.rfind('[') {
            let tail = &s[i..];
            if !tail.contains(']') && could_be_placeholder_prefix(tail) {
                self.pending = tail.to_string();
                s.truncate(i);
            }
        }
        session.restore(r, &s)
    }
    pub fn flush(&mut self, r: &Redactor, session: &Session) -> String {
        let s = std::mem::take(&mut self.pending);
        session.restore(r, &s)
    }
    pub fn has_pending(&self) -> bool {
        !self.pending.is_empty()
    }
}

pub fn luhn_ok(d: &[u32]) -> bool {
    let mut sum = 0;
    for (i, x) in d.iter().rev().enumerate() {
        let mut v = *x;
        if i % 2 == 1 {
            v *= 2;
            if v > 9 {
                v -= 9;
            }
        }
        sum += v;
    }
    sum % 10 == 0
}

pub fn iban_ok(s: &str) -> bool {
    let c: String = s.chars().filter(|c| !c.is_whitespace()).collect();
    if c.len() < 15 || c.len() > 34 {
        return false;
    }
    let rearranged = format!("{}{}", &c[4..], &c[..4]);
    let mut rem: u64 = 0;
    for ch in rearranged.chars() {
        let v = if ch.is_ascii_digit() {
            ch as u64 - '0' as u64
        } else if ch.is_ascii_uppercase() {
            ch as u64 - 'A' as u64 + 10
        } else {
            return false;
        };
        rem = if v >= 10 { (rem * 100 + v) % 97 } else { (rem * 10 + v) % 97 };
    }
    rem == 1
}

const DNI_LETTERS: &[u8] = b"TRWAGMYFPDXBNJZSQVHLCKE";

pub fn dni_ok(s: &str) -> bool {
    let digits: String = s.chars().filter(|c| c.is_ascii_digit()).collect();
    let letter = s.chars().rev().find(|c| c.is_ascii_alphabetic()).map(|c| c.to_ascii_uppercase());
    match (digits.parse::<u64>(), letter) {
        (Ok(n), Some(l)) if digits.len() == 8 => DNI_LETTERS[(n % 23) as usize] as char == l,
        _ => false,
    }
}

pub fn nie_ok(s: &str) -> bool {
    let up: String = s.chars().filter(|c| c.is_ascii_alphanumeric()).collect::<String>().to_ascii_uppercase();
    if up.len() != 9 {
        return false;
    }
    let lead = match &up[..1] {
        "X" => '0',
        "Y" => '1',
        "Z" => '2',
        _ => return false,
    };
    dni_ok(&format!("{lead}{}", &up[1..]))
}

/// German Steuerliche Identifikationsnummer: ISO 7064 MOD 11,10 over the first ten digits.
pub fn de_tax_ok(d: &[u32]) -> bool {
    if d.len() != 11 || d[0] == 0 {
        return false;
    }
    let mut product = 10;
    for x in &d[..10] {
        let mut sum = (x + product) % 10;
        if sum == 0 {
            sum = 10;
        }
        product = (sum * 2) % 11;
    }
    let mut check = 11 - product;
    if check == 10 {
        check = 0;
    }
    // The digit-frequency rule of the first ten digits: exactly one digit repeated (twice or three times).
    let mut freq = [0u32; 10];
    for x in &d[..10] {
        freq[*x as usize] += 1;
    }
    let repeated = freq.iter().filter(|f| **f >= 2).count();
    let max = *freq.iter().max().unwrap();
    check == d[10] && repeated == 1 && max <= 3
}

#[cfg(test)]
mod tests {
    use super::*;

    fn jev_rules() -> SecretRules {
        // The real fleet list, read from the repository (CI runs this with the full checkout).
        let p = concat!(env!("CARGO_MANIFEST_DIR"), "/../../../../_shared/jev-gate/jev-gate.json");
        let v: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(p).expect("jev-gate.json readable")).unwrap();
        serde_json::from_value(v["redact"].clone()).unwrap()
    }

    #[test]
    fn every_fleet_secret_pattern_compiles_in_rust() {
        let rules = jev_rules();
        assert!(rules.patterns.len() >= 10, "the fleet list has its patterns");
        Redactor::new(&rules).expect("all compile");
    }

    #[test]
    fn validators() {
        assert!(iban_ok("ES91 2100 0418 4502 0005 1332"));
        assert!(iban_ok("DE89370400440532013000"));
        assert!(!iban_ok("DE89370400440532013001"));
        assert!(luhn_ok(&"4111111111111111".chars().map(|c| c.to_digit(10).unwrap()).collect::<Vec<_>>()));
        assert!(!luhn_ok(&"4111111111111112".chars().map(|c| c.to_digit(10).unwrap()).collect::<Vec<_>>()));
        assert!(dni_ok("12345678Z"));
        assert!(!dni_ok("12345678A"));
        assert!(nie_ok("X1234567L"));
        assert!(!nie_ok("X1234567A"));
        let d = |s: &str| s.chars().map(|c| c.to_digit(10).unwrap()).collect::<Vec<_>>();
        assert!(de_tax_ok(&d("86095742719")));
        assert!(!de_tax_ok(&d("86095742718")));
    }

    #[test]
    fn convert_backrefs() {
        assert_eq!(convert_sub("\\1[REDACTED]"), "${1}[REDACTED]");
        assert_eq!(convert_sub("\\1[REDACTED]@"), "${1}[REDACTED]@");
        assert_eq!(convert_sub("[REDACTED]"), "[REDACTED]");
    }
}
