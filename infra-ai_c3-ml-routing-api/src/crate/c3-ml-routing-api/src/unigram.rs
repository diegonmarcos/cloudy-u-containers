//! #2217 G4 risk 11: a compact Unigram model for e5-small's XLM-R tokenizer.
//!
//! Measured (2026-12-23, tokenizers 0.22.2, this tokenizer.json): `Tokenizer::from_file` keeps 282 MiB, 251 MiB of it
//! in the Unigram model: its `Trie<u8>` holds one AHashMap per node and this vocabulary has 782,760 byte-prefix nodes
//! (about 336 B each). ONNX Runtime's whole session is 136 MiB. tokenizers 0.23.2 and 1.0.0 (tk-encode 0.1.0) carry
//! the same trie (1.0.0 measured 358 MiB once compiled). The reference SentencePiece library cannot be linked here:
//! it bundles its own protobuf-lite in `google::protobuf`, and the statically linked ONNX Runtime defines 1,817
//! symbols of another protobuf version in the same namespace (an ODR mix no test could catch).
//!
//! So ONLY the model is replaced. Everything else stays HF's own code: `E5Tokenizer` is `tokenizers::TokenizerImpl`
//! deserialized by HF's loader from the same tokenizer.json (added tokens, the Precompiled + Replace normalizer, the
//! Metaspace pre-tokenizer, the TemplateProcessing post-processor, truncation and padding); its model is this one.
//! The algorithm is HF's `Unigram::encode_optimized` + `Model::tokenize` step for step (candidates in increasing
//! length, a node is replaced only by a strictly better path, the unknown fallback at min_score - 10 only when no
//! single-character piece starts there, unknowns fused on the way back, the string-to-id lookup last-id-wins, byte
//! fallback), over flat storage: one byte arena of every piece, their end offsets, their scores and an
//! open-addressing table of ids. About 8 MB instead of 251 MiB. The candidates of one start position share one
//! incremental FNV-1a hash (one pass over the bytes, not one re-hash per candidate length). Timed against HF's own
//! Unigram by tests/bench.rs (CI job tokenizer-bench of c3-ml-routing-tests.yml).
//!
//! Gates (tests/g4.rs (tokenizer_parity_*), every build): ids identical to HF's Unigram on the fixed multilingual sample,
//! every vocabulary piece and seeded random strings; each `Mutant` must fail them. The startup canary
//! (data/e5-tokenizer-canary.json, ids written by HF) refuses a session whose tokenizer disagrees.

use serde::{Deserialize, Deserializer};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use tokenizers::{DecoderWrapper, Model, NormalizerWrapper, PostProcessorWrapper, PreTokenizerWrapper, Token, TokenizerImpl};

/// HF's K_UNK_PENALTY (tokenizers models/unigram/model.rs).
const K_UNK_PENALTY: f64 = 10.0;

/// The e5-small tokenizer: HF's pipeline around the compact model.
pub type E5Tokenizer = TokenizerImpl<CompactUnigram, NormalizerWrapper, PreTokenizerWrapper, PostProcessorWrapper, DecoderWrapper>;

/// Load tokenizer.json with HF's own deserializer (only the model type differs from `tokenizers::Tokenizer`).
pub fn load_tokenizer(path: &Path) -> Result<E5Tokenizer, String> {
    let bytes = std::fs::read(path).map_err(|e| format!("tokenizer: {}", e.kind()))?;
    serde_json::from_slice(&bytes).map_err(|e| format!("tokenizer: {e}"))
}

/// The same tokenizer with a deliberately faulty model (parity tests only: each mutant must fail the gates).
#[doc(hidden)]
pub fn load_tokenizer_mutant(path: &Path, mutant: Mutant) -> Result<E5Tokenizer, String> {
    let mut t = load_tokenizer(path)?;
    let j: serde_json::Value = serde_json::from_slice(&std::fs::read(path).map_err(|e| format!("tokenizer: {}", e.kind()))?).map_err(|e| format!("tokenizer: {e}"))?;
    let mut m: CompactUnigram = serde_json::from_value(j["model"].clone()).map_err(|e| format!("tokenizer: {e}"))?;
    m.set_mutant(mutant);
    t.with_model(m);
    Ok(t)
}

/// Deliberate faults, used only by the parity tests to prove the gates catch them.
#[doc(hidden)]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum Mutant {
    #[default]
    None,
    /// An equal-scoring later candidate replaces the earlier one (`>=` for `>`).
    TieBreakLater,
    /// Unknown characters are not fused into one token.
    NoFuseUnk,
    /// The longest piece cannot be matched (lookup bounded one byte short).
    MaxLenShort,
}

pub struct CompactUnigram {
    /// Every piece's bytes, back to back.
    arena: Vec<u8>,
    /// ends[i]: end of piece i in arena (its start is ends[i - 1], or 0).
    ends: Vec<u32>,
    scores: Vec<f64>,
    /// Open addressing, power-of-two size: id + 1, 0 = empty. Equal pieces keep the LAST id (HF's map insert order).
    table: Vec<u32>,
    unk_id: Option<usize>,
    min_score: f64,
    max_len: usize,
    byte_fallback: bool,
    mutant: Mutant,
}

#[derive(Debug)]
pub struct UnigramError(String);
impl std::fmt::Display for UnigramError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}
impl std::error::Error for UnigramError {}

/// FNV-1a 64: deterministic, no per-process seed (the table layout never matters to the output anyway).
const FNV_OFFSET: u64 = 0xcbf2_9ce4_8422_2325;
const FNV_PRIME: u64 = 0x0000_0100_0000_01b3;

/// One FNV-1a step: hash(p + [x]) = fnv_step(hash(p), x), so `encode` extends one hash across every candidate length.
#[inline(always)]
fn fnv_step(h: u64, x: u8) -> u64 {
    (h ^ x as u64).wrapping_mul(FNV_PRIME)
}

fn hash(b: &[u8]) -> u64 {
    b.iter().fold(FNV_OFFSET, |h, &x| fnv_step(h, x))
}

impl CompactUnigram {
    /// HF `Unigram::from` (same errors, same min_score, fuse_unk on).
    pub fn from(vocab: Vec<(String, f64)>, unk_id: Option<usize>, byte_fallback: bool) -> Result<Self, UnigramError> {
        if let Some(u) = unk_id {
            if vocab.is_empty() {
                return Err(UnigramError("The vocabulary is empty but at least <unk> is needed".into()));
            }
            if u >= vocab.len() {
                return Err(UnigramError("The `unk_id` is larger than vocabulary size".into()));
            }
        }
        let n = vocab.len();
        if n >= u32::MAX as usize - 1 {
            return Err(UnigramError("vocabulary too large".into()));
        }
        let total: usize = vocab.iter().map(|(t, _)| t.len()).sum();
        if total > u32::MAX as usize {
            return Err(UnigramError("vocabulary too large".into()));
        }
        let mut arena = Vec::with_capacity(total);
        let mut ends = Vec::with_capacity(n);
        let mut scores = Vec::with_capacity(n);
        let mut min_score = f64::INFINITY;
        let mut max_len = 0;
        for (t, s) in &vocab {
            arena.extend_from_slice(t.as_bytes());
            ends.push(arena.len() as u32);
            scores.push(*s);
            if *s < min_score {
                min_score = *s;
            }
            max_len = max_len.max(t.len());
        }
        drop(vocab);
        let cap = (n.max(1) * 2).next_power_of_two();
        let mut m = CompactUnigram {
            arena,
            ends,
            scores,
            table: vec![0; cap],
            unk_id,
            min_score,
            max_len,
            byte_fallback,
            mutant: Mutant::None,
        };
        for id in 0..n {
            m.insert(id);
        }
        Ok(m)
    }

    #[doc(hidden)]
    pub fn set_mutant(&mut self, mutant: Mutant) {
        self.mutant = mutant;
    }

    fn piece(&self, id: usize) -> &[u8] {
        let start = if id == 0 { 0 } else { self.ends[id - 1] as usize };
        &self.arena[start..self.ends[id] as usize]
    }

    fn insert(&mut self, id: usize) {
        let mask = self.table.len() - 1;
        let mut i = hash(self.piece(id)) as usize & mask;
        loop {
            let slot = self.table[i];
            if slot == 0 {
                self.table[i] = id as u32 + 1;
                return;
            }
            if self.piece(slot as usize - 1) == self.piece(id) {
                self.table[i] = id as u32 + 1;
                return;
            }
            i = (i + 1) & mask;
        }
    }

    fn lookup(&self, b: &[u8]) -> Option<usize> {
        self.lookup_hashed(hash(b), b)
    }

    /// `lookup` with the FNV-1a hash of [b] already known (h == hash(b)).
    #[inline]
    fn lookup_hashed(&self, h: u64, b: &[u8]) -> Option<usize> {
        let mask = self.table.len() - 1;
        let mut i = h as usize & mask;
        loop {
            let slot = self.table[i];
            if slot == 0 {
                return None;
            }
            if self.piece(slot as usize - 1) == b {
                return Some(slot as usize - 1);
            }
            i = (i + 1) & mask;
        }
    }

    /// The memory this model holds, in bytes (for the measured figures).
    pub fn heap_bytes(&self) -> usize {
        self.arena.capacity() + self.ends.capacity() * 4 + self.scores.capacity() * 8 + self.table.capacity() * 4
    }

    /// HF `Unigram::encode_optimized`: the best segmentation of [sentence] as piece strings.
    pub fn encode(&self, sentence: &str) -> Result<Vec<String>, UnigramError> {
        if sentence.is_empty() {
            return Ok(vec![]);
        }
        #[derive(Clone)]
        struct Best {
            id: usize,
            score: f64,
            starts_at: Option<usize>,
        }
        let b = sentence.as_bytes();
        let size = b.len();
        let unk_score = self.min_score - K_UNK_PENALTY;
        let max_len = if self.mutant == Mutant::MaxLenShort { self.max_len.saturating_sub(1) } else { self.max_len };
        let better = |cand: f64, node: &Best| match self.mutant {
            Mutant::TieBreakLater => node.starts_at.is_none() || cand >= node.score,
            _ => node.starts_at.is_none() || cand > node.score,
        };
        let mut best = vec![Best { id: 0, score: 0.0, starts_at: None }; size + 1];
        let mut starts_at = 0;
        while starts_at < size {
            let here = best[starts_at].score;
            let mblen = sentence[starts_at..].chars().next().unwrap().len_utf8();
            let mut has_single_node = false;
            // #2217 risk 11: one incremental FNV-1a pass over starts_at.. (hash of the len-byte candidate = one step
            // past the hash of the len-1 one), instead of re-hashing the whole prefix for every candidate length.
            let mut h = FNV_OFFSET;
            for len in 1..=max_len.min(size - starts_at) {
                h = fnv_step(h, b[starts_at + len - 1]);
                let Some(id) = self.lookup_hashed(h, &b[starts_at..starts_at + len]) else { continue };
                let cand = self.scores[id] + here;
                let node = &mut best[starts_at + len];
                if better(cand, &*node) {
                    node.score = cand;
                    node.starts_at = Some(starts_at);
                    node.id = id;
                }
                if !has_single_node && len == mblen {
                    has_single_node = true;
                }
            }
            if !has_single_node {
                let cand = unk_score + here;
                let unk = self.unk_id.ok_or_else(|| UnigramError("Encountered an unknown token but `unk_id` is missing".into()))?;
                let node = &mut best[starts_at + mblen];
                if better(cand, &*node) {
                    node.score = cand;
                    node.starts_at = Some(starts_at);
                    node.id = unk;
                }
            }
            starts_at += mblen;
        }
        let fuse_unk = self.mutant != Mutant::NoFuseUnk;
        let mut ends_at = size;
        let mut results: Vec<String> = vec![];
        let mut token: Vec<&str> = vec![];
        while ends_at > 0 {
            let node = &best[ends_at];
            let s = node.starts_at.unwrap();
            if fuse_unk && Some(node.id) == self.unk_id {
                token.push(&sentence[s..ends_at]);
            } else {
                if !token.is_empty() {
                    token.reverse();
                    results.push(token.concat());
                    token.clear();
                }
                results.push(sentence[s..ends_at].to_string());
            }
            ends_at = s;
        }
        if !token.is_empty() {
            token.reverse();
            results.push(token.concat());
        }
        results.reverse();
        Ok(results)
    }
}

impl Model for CompactUnigram {
    type Trainer = tokenizers::models::unigram::UnigramTrainer;

    fn tokenize(&self, sentence: &str) -> tokenizers::Result<Vec<Token>> {
        let strs = self.encode(sentence)?;
        let mut offset = 0;
        let mut tokens = Vec::with_capacity(strs.len());
        for s in strs {
            let len = s.len();
            let offsets = (offset, offset + len);
            let id = match self.lookup(s.as_bytes()) {
                Some(id) => id as u32,
                None => {
                    if self.byte_fallback {
                        let bytes: Option<Vec<Token>> = s
                            .bytes()
                            .map(|byte| {
                                let bs = format!("<0x{byte:02X}>");
                                self.lookup(bs.as_bytes()).map(|id| Token::new(id as u32, bs, (offset, offset + len)))
                            })
                            .collect();
                        if let Some(bytes) = bytes {
                            tokens.extend(bytes);
                            offset += len;
                            continue;
                        }
                    }
                    self.unk_id.ok_or_else(|| UnigramError("Encountered an unknown token but `unk_id` is missing".into()))? as u32
                }
            };
            offset += len;
            tokens.push(Token::new(id, s, offsets));
        }
        Ok(tokens)
    }

    fn token_to_id(&self, token: &str) -> Option<u32> {
        self.lookup(token.as_bytes()).map(|i| i as u32)
    }

    fn id_to_token(&self, id: u32) -> Option<String> {
        let id = id as usize;
        (id < self.scores.len()).then(|| String::from_utf8_lossy(self.piece(id)).into_owned())
    }

    fn get_vocab(&self) -> HashMap<String, u32> {
        (0..self.scores.len())
            .filter_map(|i| {
                let t = String::from_utf8_lossy(self.piece(i)).into_owned();
                (self.lookup(t.as_bytes()) == Some(i)).then_some((t, i as u32))
            })
            .collect()
    }

    fn get_vocab_size(&self) -> usize {
        self.scores.len()
    }

    fn save(&self, _folder: &Path, _prefix: Option<&str>) -> tokenizers::Result<Vec<PathBuf>> {
        Err(Box::new(UnigramError("the gateway's compact Unigram is read-only (the tokenizer.json is the source)".into())))
    }

    fn get_trainer(&self) -> Self::Trainer {
        tokenizers::models::unigram::UnigramTrainer::default()
    }
}

/// The "model" object of tokenizer.json, as HF's Unigram deserializer reads it.
#[derive(Deserialize)]
struct UnigramJson {
    #[serde(rename = "type")]
    kind: String,
    unk_id: Option<usize>,
    vocab: Vec<(String, f64)>,
    #[serde(default)]
    byte_fallback: bool,
}

impl<'de> Deserialize<'de> for CompactUnigram {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        let j = UnigramJson::deserialize(d)?;
        if j.kind != "Unigram" {
            return Err(serde::de::Error::custom(format!("model type {} is not Unigram", j.kind)));
        }
        CompactUnigram::from(j.vocab, j.unk_id, j.byte_fallback).map_err(serde::de::Error::custom)
    }
}

/// #2217 G4 risk 11 startup canary: texts with the ids HF's tokenizer gave them, written at build time
/// (data/e5-tokenizer-canary.json; tests/g4.rs (tokenizer_parity_*) proves the file IS HF's output for the declared
/// tokenizer.json). A session whose tokenizer disagrees is never served.
pub const CANARY_JSON: &str = include_str!("../../data/e5-tokenizer-canary.json");

#[derive(Deserialize)]
pub struct Canary {
    pub tokenizer_sha256: String,
    pub cases: Vec<CanaryCase>,
}
#[derive(Deserialize)]
pub struct CanaryCase {
    pub text: String,
    pub ids: Vec<u32>,
}

pub fn canary() -> Canary {
    serde_json::from_str(CANARY_JSON).expect("data/e5-tokenizer-canary.json")
}

/// Encode every canary text (with special tokens, as the embedder does) and compare with the baked ids.
/// Err names the first text that differs.
pub fn self_check(t: &E5Tokenizer) -> Result<usize, String> {
    let c = canary();
    for (i, case) in c.cases.iter().enumerate() {
        let got = t.encode(case.text.as_str(), true).map_err(|e| format!("tokenizer self-check: canary {i}: {e}"))?;
        if got.get_ids() != case.ids.as_slice() {
            return Err(format!(
                "tokenizer self-check failed: canary {i} gave {} ids that differ from the {} baked at build time; e5-small is refused until this is fixed",
                got.get_ids().len(),
                case.ids.len()
            ));
        }
    }
    Ok(c.cases.len())
}
