//! #2217 slice G4: model files and the in-process embedder.
//!
//! Files of an onnx model (data/models.json, each pinned to a commit and a sha256) live in /models/<id>/<name>. They are
//! fetched on first use (in the background: the call answers expert_not_installed until they are there) or by the admin
//! pull: written to <name>.part, sha256-verified, then renamed; a mismatch deletes the file and reports. A pull is
//! refused when the volume's filesystem has less than models.min_free_gb free. Nothing is deleted automatically; RAM is
//! released by dropping the session after models.idle_unload_s without a call.

use crate::errors::ApiError;
use c3_ml_core::registry::{Expert, ModelFile};
use futures_util::StreamExt;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// Why a model did not load. SelfCheck: its tokenizer disagreed with the canary baked at build time (fail closed).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LoadError {
    SelfCheck(String),
    Other(String),
}

/// The e5 tokenizer of [dir], served only when it reproduces every canary (crate::unigram::self_check).
pub fn checked_tokenizer(dir: &Path) -> Result<crate::unigram::E5Tokenizer, LoadError> {
    let t = crate::unigram::load_tokenizer(&dir.join("tokenizer.json")).map_err(LoadError::Other)?;
    crate::unigram::self_check(&t).map_err(LoadError::SelfCheck)?;
    Ok(t)
}

/// One ONNX Runtime environment for the process, built on first use.
fn ort_env() -> Result<ort::environment::Environment, String> {
    static ENV: std::sync::OnceLock<ort::environment::Environment> = std::sync::OnceLock::new();
    if let Some(e) = ENV.get() {
        return Ok(e.clone());
    }
    let e = ort::init().with_name("c3-ml-routing-api").build().map_err(|e| format!("ort init: {e}"))?;
    Ok(ENV.get_or_init(|| e).clone())
}

pub struct E5 {
    session: Mutex<ort::session::Session>,
    tokenizer: crate::unigram::E5Tokenizer,
    input_names: Vec<String>,
    pub dimensions: usize,
    max_tokens: usize,
}

impl E5 {
    /// #2217 G4 memory: [mem] turns ONNX Runtime's CPU arena and its memory-pattern planner on or off (both off by
    /// default in build.json: the arena keeps every peak buffer for the life of the session, and one text per run
    /// gives the planner nothing to reuse).
    ///
    /// #2217 G4 risk 11: the tokenizer is HF's pipeline around the compact Unigram (crate::unigram), checked against
    /// the canary baked at build time BEFORE the ONNX session is built: a mismatch is LoadError::SelfCheck and the
    /// session is never served.
    pub fn load(dir: &Path, threads: usize, max_tokens: usize, dimensions: usize, mem: MemoryOptions) -> Result<E5, LoadError> {
        let tokenizer = checked_tokenizer(dir)?;
        let env = ort_env().map_err(LoadError::Other)?;
        let session = ort::session::Session::builder(&env)
            .map_err(|e| LoadError::Other(format!("ort builder: {e}")))?
            .with_optimization_level(ort::session::builder::GraphOptimizationLevel::Level3)
            .map_err(|e| LoadError::Other(format!("ort opt: {e}")))?
            .with_intra_threads(threads.max(1))
            .map_err(|e| LoadError::Other(format!("ort threads: {e}")))?
            .with_execution_providers([ort::ep::CPU::default().with_arena_allocator(mem.cpu_arena).build()])
            .map_err(|e| LoadError::Other(format!("ort cpu arena: {e}")))?
            .with_memory_pattern(mem.memory_pattern)
            .map_err(|e| LoadError::Other(format!("ort memory pattern: {e}")))?
            .with_prepacking(mem.prepacking)
            .map_err(|e| LoadError::Other(format!("ort prepacking: {e}")))?
            .commit_from_file(dir.join("model.onnx"))
            .map_err(|e| format!("ort load: {e}"))
            .map_err(LoadError::Other)?;
        let input_names = session.inputs().iter().map(|o| o.name().to_string()).collect();
        Ok(E5 { session: Mutex::new(session), tokenizer, input_names, dimensions, max_tokens })
    }

    /// Mean pooling over the attention mask, then L2 normalisation (the e5 recipe). Inputs are used as given: e5
    /// expects "query: " or "passage: " prefixes, which the caller chooses.
    ///
    /// Each text is its own inference: the INT8 model quantises activations dynamically over the whole batch, so a
    /// batched vector moves with its companions (cosine 0.998 measured). One text per run keeps a text's vector the
    /// same whether it was indexed in a backfill or asked alone.
    pub fn embed(&self, texts: &[String]) -> Result<(Vec<Vec<f32>>, usize), String> {
        let mut out = Vec::with_capacity(texts.len());
        let mut tokens = 0;
        for t in texts {
            let (mut v, n) = self.embed_batch(std::slice::from_ref(t))?;
            tokens += n;
            out.push(v.remove(0));
        }
        Ok((out, tokens))
    }

    fn embed_batch(&self, texts: &[String]) -> Result<(Vec<Vec<f32>>, usize), String> {
        let enc = self.tokenizer.encode_batch(texts.to_vec(), true).map_err(|e| format!("tokenize: {e}"))?;
        let all: Vec<Vec<u32>> = enc.iter().map(|e| e.get_ids().to_vec()).collect();
        self.run_ids(&all)
    }

    /// The token ids the embedder feeds the model for [text] (special tokens added, before the max_tokens cut).
    pub fn token_ids(&self, text: &str) -> Result<Vec<u32>, String> {
        Ok(self.tokenizer.encode(text, true).map_err(|e| format!("tokenize: {e}"))?.get_ids().to_vec())
    }

    /// Vectors for already tokenized inputs (each cut to max_tokens). #2217 G4 risk 11: the parity test feeds HF's
    /// own ids here to prove the vectors are exactly those of the HF tokenizer.
    #[doc(hidden)]
    pub fn run_ids(&self, enc: &[Vec<u32>]) -> Result<(Vec<Vec<f32>>, usize), String> {
        let b = enc.len();
        let seq = enc.iter().map(|e| e.len().min(self.max_tokens)).max().unwrap_or(1).max(1);
        let mut ids = vec![0i64; b * seq];
        let mut mask = vec![0i64; b * seq];
        let mut tokens = 0usize;
        for (i, e) in enc.iter().enumerate() {
            let n = e.len().min(self.max_tokens);
            tokens += n;
            for j in 0..n {
                ids[i * seq + j] = e[j] as i64;
                mask[i * seq + j] = 1;
            }
        }
        let mk = |v: Vec<i64>| ort::value::Tensor::from_array(([b, seq], v)).map_err(|e| format!("tensor: {e}"));
        let mut inputs: Vec<(std::borrow::Cow<str>, ort::session::SessionInputValue)> = Vec::new();
        for n in &self.input_names {
            let v = match n.as_str() {
                "input_ids" => mk(ids.clone())?,
                "attention_mask" => mk(mask.clone())?,
                "token_type_ids" => mk(vec![0i64; b * seq])?,
                other => return Err(format!("unexpected model input {other}")),
            };
            inputs.push((std::borrow::Cow::Owned(n.clone()), v.into()));
        }
        let mut session = self.session.lock().map_err(|_| "session lock".to_string())?;
        let out = session.run(inputs).map_err(|e| format!("ort run: {e}"))?;
        let (shape, data) = out["last_hidden_state"].try_extract_tensor::<f32>().map_err(|e| format!("output: {e}"))?;
        let dims: Vec<i64> = shape.iter().copied().collect();
        if dims.len() != 3 || dims[0] as usize != b || dims[1] as usize != seq {
            return Err(format!("unexpected output shape {dims:?}"));
        }
        let h = dims[2] as usize;
        let mut vecs = Vec::with_capacity(b);
        for i in 0..b {
            let mut acc = vec![0f32; h];
            let mut n = 0f32;
            for j in 0..seq {
                if mask[i * seq + j] == 1 {
                    n += 1.0;
                    let row = &data[(i * seq + j) * h..(i * seq + j + 1) * h];
                    for k in 0..h {
                        acc[k] += row[k];
                    }
                }
            }
            let n = n.max(1.0);
            for v in acc.iter_mut() {
                *v /= n;
            }
            let norm = acc.iter().map(|v| v * v).sum::<f32>().sqrt().max(1e-12);
            for v in acc.iter_mut() {
                *v /= norm;
            }
            vecs.push(acc);
        }
        Ok((vecs, tokens))
    }
}

/// Latency samples per batch-size bucket, for GET /v1/admin/metrics (p50 / p95 measured on the host).
#[derive(Default)]
pub struct Latencies {
    samples: HashMap<String, Vec<u64>>,
}
impl Latencies {
    pub fn add(&mut self, bucket: &str, ms: u64) {
        let v = self.samples.entry(bucket.to_string()).or_default();
        v.push(ms);
        if v.len() > 500 {
            v.remove(0);
        }
    }
    pub fn report(&self) -> Value {
        let mut out = serde_json::Map::new();
        for (k, v) in &self.samples {
            let mut s = v.clone();
            s.sort_unstable();
            let p = |q: f64| s[((s.len() as f64 - 1.0) * q).round() as usize];
            out.insert(k.clone(), json!({ "n": s.len(), "p50_ms": p(0.5), "p95_ms": p(0.95), "max_ms": s[s.len() - 1] }));
        }
        Value::Object(out)
    }
}

/// #2217 G4 memory options of a loaded model (build.json runtime.gateway.models).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MemoryOptions {
    /// ONNX Runtime's CPU arena allocator.
    pub cpu_arena: bool,
    /// ONNX Runtime's memory-pattern planner.
    pub memory_pattern: bool,
    /// Hand freed heap pages back to the kernel (glibc malloc_trim) after an idle unload, and after a load (#2217 G4
    /// risk 11: the tokenizer.json parse and the ONNX load leave freed buffers).
    pub trim_on_unload: bool,
    /// #2217 G4 risk 11: ONNX Runtime's weight prepacking (session.disable_prepacking when false). Prepacking keeps a second,
    /// reordered copy of every MatMul weight for the session's life; off, the weights are used as loaded.
    pub prepacking: bool,
}

impl Default for MemoryOptions {
    fn default() -> Self {
        MemoryOptions { cpu_arena: false, memory_pattern: false, trim_on_unload: true, prepacking: false }
    }
}

/// Return the heap's free pages to the kernel (glibc only; a no-op elsewhere). True when memory was released.
pub fn trim_heap() -> bool {
    #[cfg(all(target_os = "linux", target_env = "gnu"))]
    {
        unsafe { libc::malloc_trim(0) == 1 }
    }
    #[cfg(not(all(target_os = "linux", target_env = "gnu")))]
    {
        false
    }
}

pub struct Models {
    pub root: PathBuf,
    pub min_free_gb: u64,
    pub idle_unload: Duration,
    pub threads: usize,
    pub max_tokens: usize,
    pub memory: MemoryOptions,
    loaded: Mutex<HashMap<String, (Arc<E5>, Instant)>>,
    pulling: Mutex<HashSet<String>>,
    /// #2217 G4 risk 11: the last tokenizer self-check per model id (Ok = canaries reproduced, Err = refused).
    self_checks: Mutex<HashMap<String, Result<usize, String>>>,
    pub latencies: Mutex<Latencies>,
    http: reqwest::Client,
}

pub fn free_bytes(p: &Path) -> Option<u64> {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;
    let c = CString::new(p.as_os_str().as_bytes()).ok()?;
    let mut s: libc::statvfs = unsafe { std::mem::zeroed() };
    let r = unsafe { libc::statvfs(c.as_ptr(), &mut s) };
    if r != 0 {
        return None;
    }
    Some(s.f_bavail as u64 * s.f_frsize as u64)
}

impl Models {
    pub fn new(root: PathBuf, min_free_gb: u64, idle_unload_s: u64, threads: usize, max_tokens: usize) -> Models {
        let _ = std::fs::create_dir_all(&root);
        Models {
            root,
            min_free_gb,
            idle_unload: Duration::from_secs(idle_unload_s),
            threads,
            max_tokens,
            memory: MemoryOptions::default(),
            loaded: Mutex::new(HashMap::new()),
            pulling: Mutex::new(HashSet::new()),
            self_checks: Mutex::new(HashMap::new()),
            latencies: Mutex::new(Latencies::default()),
            http: reqwest::Client::builder().connect_timeout(Duration::from_secs(20)).build().expect("http client"),
        }
    }

    fn dir(&self, e: &Expert) -> PathBuf {
        self.root.join(&e.id)
    }

    /// Every file present with its declared size (the sha256 was checked when it was written).
    pub fn installed(&self, e: &Expert) -> bool {
        !e.files.is_empty()
            && e.files.iter().all(|f| std::fs::metadata(self.dir(e).join(&f.name)).map(|m| m.len() == f.bytes).unwrap_or(false))
    }

    pub fn is_loaded(&self, id: &str) -> bool {
        self.loaded.lock().unwrap().contains_key(id)
    }

    pub fn is_pulling(&self, id: &str) -> bool {
        self.pulling.lock().unwrap().contains(id)
    }

    pub fn bytes_on_disk(&self, e: &Expert) -> u64 {
        e.files.iter().filter_map(|f| std::fs::metadata(self.dir(e).join(&f.name)).ok()).map(|m| m.len()).sum()
    }

    async fn fetch(&self, e: &Expert, f: &ModelFile) -> Result<(), ApiError> {
        let dir = self.dir(e);
        std::fs::create_dir_all(&dir).map_err(|x| ApiError::Internal(format!("model dir: {}", x.kind())))?;
        // A unique part name: two pulls (another process, a test) never write the same partial file.
        let part = dir.join(format!("{}.{}.part", f.name, crate::util::request_id()));
        let resp = self.http.get(&f.url).send().await.map_err(|x| ApiError::UpstreamError { status: 0, message: crate::upstream::transport(&x) })?;
        if !resp.status().is_success() {
            return Err(ApiError::UpstreamError { status: resp.status().as_u16(), message: format!("model file {}", f.name) });
        }
        let mut out = std::fs::File::create(&part).map_err(|x| ApiError::Internal(format!("model write: {}", x.kind())))?;
        let mut h = Sha256::new();
        let mut n: u64 = 0;
        let mut body = resp.bytes_stream();
        while let Some(chunk) = body.next().await {
            let chunk = chunk.map_err(|x| {
                let _ = std::fs::remove_file(&part);
                ApiError::UpstreamError { status: 0, message: crate::upstream::transport(&x) }
            })?;
            n += chunk.len() as u64;
            if n > f.bytes {
                let _ = std::fs::remove_file(&part);
                return Err(ApiError::Conflict(format!("{} is larger than its declared {} bytes", f.name, f.bytes)));
            }
            h.update(&chunk);
            out.write_all(&chunk).map_err(|x| ApiError::Internal(format!("model write: {}", x.kind())))?;
        }
        drop(out);
        let got: String = h.finalize().iter().map(|b| format!("{b:02x}")).collect();
        if got != f.sha256 || n != f.bytes {
            let _ = std::fs::remove_file(&part);
            return Err(ApiError::Conflict(format!("{} sha256 or size mismatch: refused and deleted", f.name)));
        }
        std::fs::rename(&part, dir.join(&f.name)).map_err(|x| {
            let _ = std::fs::remove_file(&part);
            ApiError::Internal(format!("model rename: {}", x.kind()))
        })
    }

    /// Install every missing file of [e]. Free space is checked first; one pull per model at a time.
    pub async fn pull(&self, e: &Expert) -> Result<Value, ApiError> {
        if e.runtime != "onnx" || e.files.is_empty() {
            return Err(ApiError::BadRequest(format!("{} has no model file to install (runtime {})", e.id, e.runtime)));
        }
        let free = free_bytes(&self.root).unwrap_or(0);
        let need = self.min_free_gb * 1024 * 1024 * 1024;
        let missing: u64 = e.files.iter().filter(|f| std::fs::metadata(self.dir(e).join(&f.name)).map(|m| m.len() != f.bytes).unwrap_or(true)).map(|f| f.bytes).sum();
        if free < need + missing {
            return Err(ApiError::Conflict(format!(
                "refused: the models volume has {} MB free; a pull needs {} GB free plus the {} MB of files",
                free / 1_048_576, self.min_free_gb, missing / 1_048_576
            )));
        }
        if !self.pulling.lock().unwrap().insert(e.id.clone()) {
            return Err(ApiError::Conflict(format!("{} is already being installed", e.id)));
        }
        let res: Result<(), ApiError> = async {
            for f in &e.files {
                let p = self.dir(e).join(&f.name);
                if std::fs::metadata(&p).map(|m| m.len() == f.bytes).unwrap_or(false) {
                    continue;
                }
                self.fetch(e, f).await?;
            }
            Ok(())
        }
        .await;
        self.pulling.lock().unwrap().remove(&e.id);
        res?;
        self.self_checks.lock().unwrap().remove(&e.id);
        Ok(json!({ "id": e.id, "installed": true, "bytes_on_disk": self.bytes_on_disk(e) }))
    }

    pub fn remove(&self, e: &Expert) -> Result<Value, ApiError> {
        self.loaded.lock().unwrap().remove(&e.id);
        self.self_checks.lock().unwrap().remove(&e.id);
        let dir = self.dir(e);
        let existed = dir.exists();
        if existed {
            std::fs::remove_dir_all(&dir).map_err(|x| ApiError::Internal(format!("model remove: {}", x.kind())))?;
        }
        Ok(json!({ "id": e.id, "removed": existed }))
    }

    /// The loaded embedder, loading it on first use (blocking: call from spawn_blocking).
    pub fn e5(&self, e: &Expert) -> Result<Arc<E5>, ApiError> {
        if let Some((m, at)) = self.loaded.lock().unwrap().get_mut(&e.id) {
            *at = Instant::now();
            return Ok(m.clone());
        }
        if !self.installed(e) {
            return Err(ApiError::ExpertNotInstalled(e.id.clone()));
        }
        // Fail closed and stay closed: a failed self-check (at startup or on a load) refuses until the files are
        // pulled or removed again, or the process restarts with another binary.
        if let Some(Err(why)) = self.self_check(&e.id) {
            return Err(ApiError::TokenizerSelfCheck(why));
        }
        let m = match E5::load(&self.dir(e), self.threads, self.max_tokens, e.dimensions.unwrap_or(384), self.memory) {
            Ok(m) => Arc::new(m),
            Err(LoadError::SelfCheck(why)) => {
                self.self_checks.lock().unwrap().insert(e.id.clone(), Err(why.clone()));
                return Err(ApiError::TokenizerSelfCheck(why));
            }
            Err(LoadError::Other(why)) => return Err(ApiError::Internal(why)),
        };
        self.self_checks.lock().unwrap().insert(e.id.clone(), Ok(crate::unigram::canary().cases.len()));
        // The tokenizer.json parse and the ONNX load leave freed buffers behind; hand them back like an unload does.
        if self.memory.trim_on_unload {
            trim_heap();
        }
        self.loaded.lock().unwrap().insert(e.id.clone(), (m.clone(), Instant::now()));
        Ok(m)
    }

    /// #2217 G4 risk 11 startup self-check: load only the tokenizer of an installed onnx model and run the canaries
    /// (no ONNX session, so no model RAM is held). Recorded for the status; a failure makes every later load refuse.
    pub fn check_tokenizer(&self, e: &Expert) -> Option<Result<usize, String>> {
        if e.runtime != "onnx" || !self.installed(e) || !e.files.iter().any(|f| f.name == "tokenizer.json") {
            return None;
        }
        let r = match checked_tokenizer(&self.dir(e)) {
            Ok(_) => Ok(crate::unigram::canary().cases.len()),
            Err(LoadError::SelfCheck(why)) | Err(LoadError::Other(why)) => Err(why),
        };
        self.self_checks.lock().unwrap().insert(e.id.clone(), r.clone());
        if self.memory.trim_on_unload {
            trim_heap();
        }
        Some(r)
    }

    /// The last tokenizer self-check of [id]: None before any, Ok(canaries) or Err(why).
    pub fn self_check(&self, id: &str) -> Option<Result<usize, String>> {
        self.self_checks.lock().unwrap().get(id).cloned()
    }

    /// The same models with [mem] for every session loaded from now on.
    pub fn with_memory(mut self, mem: MemoryOptions) -> Models {
        self.memory = mem;
        self
    }

    /// Drop sessions idle longer than idle_unload (RAM back; files stay). Returns the ids unloaded.
    ///
    /// #2217 G4 dropping a session frees its buffers to the allocator, not to the kernel: measured on oci-apps the
    /// process stayed at 349 MiB after the unload (13 MiB before the first load). With trim_on_unload the freed pages
    /// are handed back (malloc_trim) once the dropped sessions are gone.
    pub fn unload_idle(&self) -> Vec<String> {
        let dropped: Vec<(String, Arc<E5>)> = {
            let mut l = self.loaded.lock().unwrap();
            let idle: Vec<String> = l.iter().filter(|(_, (_, at))| at.elapsed() >= self.idle_unload).map(|(k, _)| k.clone()).collect();
            idle.into_iter().filter_map(|k| l.remove(&k).map(|(m, _)| (k, m))).collect()
        };
        let ids: Vec<String> = dropped.iter().map(|(k, _)| k.clone()).collect();
        drop(dropped);
        if !ids.is_empty() && self.memory.trim_on_unload {
            trim_heap();
        }
        ids
    }

    /// Path of a declared file of an installed device model (Cloud SI's runtime install).
    pub fn file_path(&self, e: &Expert, name: &str) -> Option<PathBuf> {
        let f = e.files.iter().find(|f| f.name == name)?;
        let p = self.dir(e).join(&f.name);
        std::fs::metadata(&p).ok().filter(|m| m.len() == f.bytes).map(|_| p)
    }
}

/// VmRSS of this process in kB (Linux), for the measured figures G4 records.
pub fn rss_kb() -> Option<u64> {
    let s = std::fs::read_to_string("/proc/self/status").ok()?;
    s.lines().find(|l| l.starts_with("VmRSS:"))?.split_whitespace().nth(1)?.parse().ok()
}
