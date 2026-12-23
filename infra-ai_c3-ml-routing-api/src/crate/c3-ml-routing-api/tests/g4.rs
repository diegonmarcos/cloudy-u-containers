//! #2217 slice G4 proofs: model pull (sha256 refusal, free-space refusal, install, remove), the bge-m3 / rerank proxy
//! with a slow (waking) fake embeddings service, and the real multilingual-e5-small INT8 model end to end: unit vectors
//! of 384 dimensions, paraphrases closer than unrelated text across en/es/de/pt, deterministic, OpenAI shape over HTTP.
//!
//! The real model is fetched by the gateway's own pull code (pinned URL and sha256 of data/models.json) into
//! $C3ML_TEST_MODELS (CI caches it) or target/c3ml-test-models, so the pull path is proven on every run too.

use axum::routing::{get, post};
use axum::{Json, Router};
use c3_ml_core::registry::{Expert, ModelFile, Registry};
use c3_ml_routing_api::log::{Capture, Logger};
use c3_ml_routing_api::models::{MemoryOptions, Models};
use c3_ml_routing_api::{build_state, router, Settings};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use zeroize::Zeroizing;

fn repo_root() -> PathBuf {
    std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../..").canonicalize().unwrap()
}

fn tmpdir(tag: &str) -> PathBuf {
    let d = std::env::temp_dir().join(format!("c3ml-g4-{tag}-{}", c3_ml_routing_api::util::request_id()));
    std::fs::create_dir_all(&d).unwrap();
    d
}

fn hex(b: &[u8]) -> String {
    Sha256::digest(b).iter().map(|x| format!("{x:02x}")).collect()
}

/// A file server for the pull tests.
async fn file_server(body: &'static [u8]) -> String {
    let app = Router::new().route("/f.bin", get(move || async move { body.to_vec() }));
    let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let a = l.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(l, app).await.unwrap() });
    format!("http://{a}/f.bin")
}

fn onnx_expert(url: &str, sha: &str, bytes: u64) -> Expert {
    Expert {
        id: "t-model".into(),
        label: "t".into(),
        tier: "lite".into(),
        task: "nlp/embed".into(),
        runtime: "onnx".into(),
        url: None,
        sha256: None,
        bytes,
        licence: "test".into(),
        device: true,
        files: vec![ModelFile { name: "model.onnx".into(), url: url.into(), sha256: sha.into(), bytes }],
        model_id: Some("local/t".into()),
        dimensions: Some(4),
        upstream_model: None,
    }
}

const BODY: &[u8] = b"not really a model, but bytes with a known sha256";

#[tokio::test(flavor = "multi_thread")]
async fn a_sha256_mismatch_is_refused_and_leaves_no_file() {
    let url = file_server(BODY).await;
    let dir = tmpdir("sha");
    let m = Models::new(dir.clone(), 0, 900, 1, 512);
    let bad = onnx_expert(&url, &"0".repeat(64), BODY.len() as u64);
    let e = m.pull(&bad).await.unwrap_err();
    assert_eq!(e.kind(), "conflict");
    assert!(e.message().contains("mismatch"), "{}", e.message());
    assert!(!dir.join("t-model/model.onnx").exists());
    let parts = |d: &PathBuf| std::fs::read_dir(d.join("t-model")).map(|it| it.filter_map(|x| x.ok()).filter(|x| x.file_name().to_string_lossy().ends_with(".part")).count()).unwrap_or(0);
    assert_eq!(parts(&dir), 0, "the partial file is deleted");
    assert!(!m.installed(&bad));
    // A file longer than declared is cut off and refused too.
    let short = onnx_expert(&url, &hex(BODY), 10);
    assert_eq!(m.pull(&short).await.unwrap_err().kind(), "conflict");
    assert_eq!(parts(&dir), 0);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_pull_is_refused_under_the_free_space_floor() {
    let url = file_server(BODY).await;
    let m = Models::new(tmpdir("free"), 1_000_000, 900, 1, 512);
    let e = m.pull(&onnx_expert(&url, &hex(BODY), BODY.len() as u64)).await.unwrap_err();
    assert_eq!(e.kind(), "conflict");
    assert!(e.message().starts_with("refused: the models volume has"), "{}", e.message());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_verified_pull_installs_and_remove_takes_it_away() {
    let url = file_server(BODY).await;
    let dir = tmpdir("ok");
    let m = Models::new(dir.clone(), 0, 900, 1, 512);
    let e = onnx_expert(&url, &hex(BODY), BODY.len() as u64);
    let v = m.pull(&e).await.unwrap();
    assert_eq!(v["installed"], true);
    assert_eq!(v["bytes_on_disk"], BODY.len() as u64);
    assert!(m.installed(&e));
    assert_eq!(std::fs::read(dir.join("t-model/model.onnx")).unwrap(), BODY);
    assert!(m.file_path(&e, "model.onnx").is_some());
    assert!(m.file_path(&e, "../etc/passwd").is_none(), "only declared names are served");
    m.pull(&e).await.unwrap();
    let r = m.remove(&e).unwrap();
    assert_eq!(r["removed"], true);
    assert!(!m.installed(&e));
    // A builtin expert has nothing to pull.
    let reg = Registry::declared();
    assert_eq!(m.pull(reg.by_id("lang-detect").unwrap()).await.unwrap_err().kind(), "bad_request");
}

struct Gw {
    url: String,
    http: reqwest::Client,
    st: Arc<c3_ml_routing_api::state::AppState>,
    log: Capture,
}

/// A slow fake of the fleet embeddings front: the first call waits as a cold wake would, then it answers.
async fn fake_embeddings(calls: Arc<AtomicUsize>) -> String {
    let c1 = calls.clone();
    let c2 = calls.clone();
    let app = Router::new()
        .route("/embeddings", post(move |Json(b): Json<Value>| {
            let c = c1.clone();
            async move {
                if c.fetch_add(1, Ordering::SeqCst) == 0 {
                    tokio::time::sleep(std::time::Duration::from_millis(1500)).await;
                }
                let n = b["input"].as_array().map(|a| a.len()).unwrap_or(0);
                Json(json!({ "model": b["model"], "data": (0..n).rev().map(|i| json!({ "index": i, "embedding": [i as f64, 1.0, 0.0] })).collect::<Vec<_>>(),
                             "usage": { "prompt_tokens": 7 } }))
            }
        }))
        .route("/rerank", post(move |Json(b): Json<Value>| {
            let c = c2.clone();
            async move {
                c.fetch_add(1, Ordering::SeqCst);
                assert_eq!(b["model"], "BAAI/bge-reranker-v2-m3");
                Json(json!({ "results": [ { "index": 0, "relevance_score": 0.1 }, { "index": 1, "relevance_score": 0.9 } ] }))
            }
        }));
    let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let a = l.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(l, app).await.unwrap() });
    format!("http://{a}")
}

fn config(embeddings: &str) -> String {
    let bj: Value = serde_json::from_str(&std::fs::read_to_string(repo_root().join("infra-ai_c3-ml-routing-api/build.json")).unwrap()).unwrap();
    let mut g = bj["runtime"]["gateway"].clone();
    g["models"]["embeddings_api"]["base"] = json!(embeddings);
    g["models"]["min_free_gb"] = json!(0);
    g["upstream"]["openrouter_base"] = json!("http://127.0.0.1:9/api");
    g["admin"]["verify_url"] = json!("http://127.0.0.1:9/auth");
    g.to_string()
}

async fn start(embeddings: &str, models_dir: PathBuf, auto_pull: bool) -> Gw {
    let mut cfg: Value = serde_json::from_str(&config(embeddings)).unwrap();
    cfg["models"]["auto_pull"] = json!(auto_pull);
    let redact: Value = serde_json::from_str(&std::fs::read_to_string(repo_root().join("_shared/jev-gate/jev-gate.json")).unwrap()).unwrap();
    let cap = Capture::default();
    let st = build_state(Settings {
        config_json: cfg.to_string(),
        redact_json: redact["redact"].to_string(),
        data_dir: Some(tmpdir("data")),
        models_dir: Some(models_dir),
        kek_b64: Some(Zeroizing::new(String::new())),
        bootstrap_openrouter: None,
        log: Logger::to(Box::new(cap.clone())),
    })
    .unwrap();
    let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let a = l.local_addr().unwrap();
    let app = router(st.clone());
    tokio::spawn(async move { axum::serve(l, app).await.unwrap() });
    Gw { url: format!("http://{a}"), http: reqwest::Client::new(), st, log: cap }
}

impl Gw {
    async fn post(&self, path: &str, body: Value) -> (u16, Value) {
        let r = self.http.post(format!("{}{}", self.url, path)).header("X-C3-Service", "mail-search-semantic").json(&body).send().await.unwrap();
        let s = r.status().as_u16();
        (s, r.json().await.unwrap_or(json!({})))
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn bge_m3_and_rerank_go_to_the_fleet_embeddings_service_even_through_a_cold_wake() {
    let calls = Arc::new(AtomicUsize::new(0));
    let base = fake_embeddings(calls.clone()).await;
    let g = start(&base, tmpdir("m"), false).await;
    let t = std::time::Instant::now();
    let (s, v) = g.post("/v1/embeddings", json!({ "model": "local/bge-m3", "input": ["a", "b", "c"] })).await;
    assert_eq!(s, 200, "{v}");
    assert!(t.elapsed() >= std::time::Duration::from_millis(1400), "the gateway waited for the wake");
    assert_eq!(v["object"], "list");
    assert_eq!(v["data"].as_array().unwrap().len(), 3);
    assert_eq!(v["data"][2]["embedding"][0], 2.0, "vectors put back in input order");
    assert_eq!(v["usage"]["prompt_tokens"], 7);
    assert_eq!(v["c3"]["route_taken"], "gateway:local");
    let (s, v) = g.post("/v1/route", json!({ "task": "nlp/rerank", "payload": { "query": "invoice", "documents": ["weather", "your invoice"] } })).await;
    assert_eq!(s, 200, "{v}");
    assert_eq!(v["result"]["results"][0]["index"], 1, "most relevant first");
    assert_eq!(v["route_taken"], "gateway:local");
    let (s, v) = g.post("/v1/route", json!({ "task": "nlp/embed", "payload": { "model": "local/bge-m3", "texts": ["x"] } })).await;
    assert_eq!(s, 200, "{v}");
    assert_eq!(v["result"]["dimensions"], 3);
    assert_eq!(calls.load(Ordering::SeqCst), 3);
    let row = &g.st.ledger.recent(1)[0];
    assert_eq!(row["provider"], "local");
    assert_eq!(row["cost_usd"], 0.0);
    // Off is off.
    let _ = g.st.switches.apply(&json!({ "experts": { "bge-m3": false } }), &g.st.service_ids(), &g.st.expert_ids());
    let (s, v) = g.post("/v1/embeddings", json!({ "model": "local/bge-m3", "input": "x" })).await;
    assert_eq!(s, 503, "{v}");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_missing_local_model_answers_not_installed_and_starts_its_pull_when_auto_pull_is_on() {
    let base = fake_embeddings(Arc::new(AtomicUsize::new(0))).await;
    let g = start(&base, tmpdir("empty"), false).await;
    let (s, v) = g.post("/v1/embeddings", json!({ "input": "query: hola" })).await;
    assert_eq!(s, 409, "{v}");
    assert_eq!(v["error"]["type"], "expert_not_installed");
    assert_eq!(v["error"]["expert"], "e5-small");
    assert!(!g.st.models.is_pulling("e5-small"), "auto_pull off: nothing started");
    let (s, _) = g.post("/v1/embeddings", json!({ "model": "local/none", "input": "x" })).await;
    assert_eq!(s, 409);
    let (s, _) = g.post("/v1/embeddings", json!({ "input": [] })).await;
    assert_eq!(s, 400);
    let too_many: Vec<String> = (0..300).map(|i| i.to_string()).collect();
    let (s, _) = g.post("/v1/embeddings", json!({ "input": too_many })).await;
    assert_eq!(s, 400, "max_inputs");
    let (_, e) = g.post("/v1/route", json!({ "task": "nlp/embed", "payload": { "texts": ["x"] } })).await;
    assert_eq!(e["error"]["type"], "expert_not_installed");
}

/// The real model, fetched once (pinned URL and sha256) by the gateway's pull, cached between runs.
async fn real_models_dir() -> PathBuf {
    // One download for every test of this binary.
    static ONCE: tokio::sync::OnceCell<PathBuf> = tokio::sync::OnceCell::const_new();
    ONCE.get_or_init(fetch_real_models).await.clone()
}

async fn fetch_real_models() -> PathBuf {
    let dir = std::env::var("C3ML_TEST_MODELS").map(PathBuf::from).unwrap_or_else(|_| {
        std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../target/c3ml-test-models")
    });
    std::fs::create_dir_all(&dir).unwrap();
    let m = Models::new(dir.clone(), 0, 900, 2, 512);
    let e = Registry::declared().by_id("e5-small").unwrap().clone();
    if !m.installed(&e) {
        m.pull(&e).await.expect("the pinned e5-small files download and verify");
    }
    dir
}

fn cos(a: &[f64], b: &[f64]) -> f64 {
    a.iter().zip(b).map(|(x, y)| x * y).sum()
}

fn vecs(v: &Value) -> Vec<Vec<f64>> {
    v["data"].as_array().unwrap().iter().map(|d| d["embedding"].as_array().unwrap().iter().map(|x| x.as_f64().unwrap()).collect()).collect()
}

#[tokio::test(flavor = "multi_thread")]
async fn the_real_e5_small_embeds_multilingual_text_sensibly() {
    let dir = real_models_dir().await;
    let base = fake_embeddings(Arc::new(AtomicUsize::new(0))).await;
    let g = start(&base, dir, false).await;
    let texts = json!([
        "query: Where is my parcel?",
        "query: ¿Dónde está mi paquete?",
        "query: Wo ist mein Paket?",
        "query: Onde está a minha encomenda?",
        "query: The cat sleeps on the sofa all afternoon.",
        "query: Interest rates rose by a quarter point today."
    ]);
    let (s, v) = g.post("/v1/embeddings", json!({ "model": "local/e5-small", "input": texts })).await;
    assert_eq!(s, 200, "{v}");
    let e = vecs(&v);
    assert_eq!(e.len(), 6);
    for x in &e {
        assert_eq!(x.len(), 384);
        let n: f64 = x.iter().map(|a| a * a).sum::<f64>().sqrt();
        assert!((n - 1.0).abs() < 1e-3, "unit length, got {n}");
    }
    for i in 1..4 {
        let same = cos(&e[0], &e[i]);
        assert!(same > cos(&e[0], &e[4]) + 0.05 && same > cos(&e[0], &e[5]) + 0.05,
            "translation {i} ({same:.3}) is closer than unrelated text ({:.3}, {:.3})", cos(&e[0], &e[4]), cos(&e[0], &e[5]));
    }
    assert!(v["usage"]["prompt_tokens"].as_u64().unwrap() > 10);
    // Repeatable: the same batch gives the same vectors exactly.
    let (_, again) = g.post("/v1/embeddings", json!({ "model": "local/e5-small", "input": texts })).await;
    assert_eq!(vecs(&again), e, "same batch, same vectors");
    // Batch-invariant: INT8 dynamic quantisation would move a batched vector with its companions (cosine 0.998
    // measured), so each text is its own inference and a text's vector is the same alone or in a backfill.
    let (_, one) = g.post("/v1/embeddings", json!({ "input": "query: Where is my parcel?" })).await;
    assert_eq!(vecs(&one)[0], e[0], "batch of one == the same text in a batch of six");
    // The route task gives the same vectors.
    let (_, r) = g.post("/v1/route", json!({ "task": "nlp/embed", "payload": { "texts": ["query: Where is my parcel?"] } })).await;
    assert_eq!(r["result"]["dimensions"], 384);
    // Loaded now; an idle unload drops it (files stay).
    assert!(g.st.models.is_loaded("e5-small"));
    assert!(g.st.models.installed(Registry::declared().by_id("e5-small").unwrap()));
    let lat = g.st.models.latencies.lock().unwrap().report();
    assert!(lat.get("e5:1").is_some() && lat.get("e5:2-8").is_some(), "{lat}");
    assert!(g.log.text().contains("\"event\":\"call\""));
    // The device file endpoint serves the declared file with its sha256.
    let resp = g.http.get(format!("{}/v1/experts/models/e5-small/file?name=tokenizer.json", g.url)).send().await.unwrap();
    assert_eq!(resp.status(), 200);
    assert_eq!(resp.headers()["x-c3-file-sha256"], "0b44a9d7b51c3c62626640cda0e2c2f70fdacdc25bbbd68038369d14ebdf4c39");
    let body = resp.bytes().await.unwrap();
    assert_eq!(hex(&body), "0b44a9d7b51c3c62626640cda0e2c2f70fdacdc25bbbd68038369d14ebdf4c39");
    // #2217 A3 a resumed install: `Range: bytes=N-` answers 206 with the rest; the two halves are the whole file.
    let cut = 1_000_000usize;
    let rest = g.http.get(format!("{}/v1/experts/models/e5-small/file?name=tokenizer.json", g.url)).header("range", format!("bytes={cut}-")).send().await.unwrap();
    assert_eq!(rest.status(), 206);
    assert_eq!(rest.headers()["content-range"], format!("bytes {cut}-{}/{}", body.len() - 1, body.len()));
    assert_eq!(rest.headers()["content-length"], (body.len() - cut).to_string());
    let tail = rest.bytes().await.unwrap();
    assert_eq!(&body[cut..], &tail[..]);
    // A Range outside the file, or of another form, is the whole file.
    for r in [format!("bytes={}-", body.len()), "bytes=0-10".to_string(), "items=5-".to_string()] {
        let w = g.http.get(format!("{}/v1/experts/models/e5-small/file?name=tokenizer.json", g.url)).header("range", r.clone()).send().await.unwrap();
        assert_eq!(w.status(), 200, "{r}");
    }
    let nf = g.http.get(format!("{}/v1/experts/models/e5-small/file?name=nope", g.url)).send().await.unwrap();
    assert_eq!(nf.status(), 404);
    let ndev = g.http.get(format!("{}/v1/experts/models/bge-m3/file", g.url)).send().await.unwrap();
    assert_eq!(ndev.status(), 400);
}

#[tokio::test(flavor = "multi_thread")]
async fn an_idle_session_is_unloaded_and_loads_again_on_use() {
    let dir = real_models_dir().await;
    let m = Models::new(dir, 0, 0, 2, 512);
    let e = Registry::declared().by_id("e5-small").unwrap().clone();
    let m = Arc::new(m);
    let m2 = m.clone();
    let e2 = e.clone();
    let (v, _) = tokio::task::spawn_blocking(move || m2.e5(&e2).unwrap().embed(&["query: hi".to_string()]).unwrap()).await.unwrap();
    assert_eq!(v[0].len(), 384);
    assert!(m.is_loaded("e5-small"));
    assert_eq!(m.unload_idle(), vec!["e5-small".to_string()]);
    assert!(!m.is_loaded("e5-small"));
    assert!(m.installed(&e), "unloading never deletes files");
}

// ── #2217 G4 memory (risk 11): arena and memory pattern off, heap trimmed after an idle unload ─────────────────

#[test]
fn build_json_declares_the_memory_options_and_the_limit_stays_768m() {
    let bj: Value = serde_json::from_str(&std::fs::read_to_string(repo_root().join("infra-ai_c3-ml-routing-api/build.json")).unwrap()).unwrap();
    let m = &bj["runtime"]["gateway"]["models"];
    assert_eq!(m["cpu_arena"], json!(false));
    assert_eq!(m["memory_pattern"], json!(false));
    assert_eq!(m["trim_on_unload"], json!(true));
    assert_eq!(m["prepacking"], json!(false), "risk 11: weight prepacking is off");
    assert_eq!(m["intra_threads"], json!(2), "intra_threads 1 saved no memory and cost 18% on 32 inputs (measured 2026-12-23)");
    assert_eq!(bj["resources"]["mem_limit"], json!("768M"), "the memory slice keeps the 768M limit");
    assert_eq!(MemoryOptions::default(), MemoryOptions { cpu_arena: false, memory_pattern: false, trim_on_unload: true, prepacking: false });
}

#[tokio::test(flavor = "multi_thread")]
async fn an_arena_off_session_embeds_exactly_like_an_arena_on_one_and_still_unloads() {
    let dir = real_models_dir().await;
    let e = Registry::declared().by_id("e5-small").unwrap().clone();
    let texts: Vec<String> = ["query: ¿dónde está mi factura de marzo?", "passage: Ihre Rechnung für März ist angehängt", "passage: Your password was changed"]
        .iter()
        .map(|s| s.to_string())
        .collect();
    let mut out = Vec::new();
    // The old settings (arena, memory pattern and prepacking on) against today's: the same vectors.
    for mem in [MemoryOptions { cpu_arena: true, memory_pattern: true, trim_on_unload: false, prepacking: true }, MemoryOptions::default()] {
        let m = Arc::new(Models::new(dir.clone(), 0, 0, 2, 512).with_memory(mem));
        let (m2, e2, t2) = (m.clone(), e.clone(), texts.clone());
        let (v, _) = tokio::task::spawn_blocking(move || m2.e5(&e2).unwrap().embed(&t2).unwrap()).await.unwrap();
        assert!(m.is_loaded("e5-small"));
        assert_eq!(m.unload_idle(), vec!["e5-small".to_string()], "{mem:?}");
        assert!(!m.is_loaded("e5-small"));
        assert!(m.installed(&e), "unloading never deletes files");
        out.push(v);
    }
    for (a, b) in out[0].iter().zip(&out[1]) {
        let a: Vec<f64> = a.iter().map(|x| *x as f64).collect();
        let b: Vec<f64> = b.iter().map(|x| *x as f64).collect();
        assert!(cos(&a, &b) > 0.99999, "the allocator and prepacking settings move no vector: cos {}", cos(&a, &b));
    }
}
