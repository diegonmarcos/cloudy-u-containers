//! #2217 G4 risk 11 microbenchmark: HF tokenizers 0.22.2's own Unigram against the gateway's compact Unigram
//! (src/unigram.rs), on the host measurement's fixed batch (oci-apps m.py: 32 "query: measurement sentence number N
//! about invoices and travel plans" texts, and the 1-input case), plus the fixed multilingual parity sample
//! (tests/data/e5-tokenizer-parity-sample.jsonl, longer words and scripts without spaces).
//!
//! Timing only, never a gate: it is #[ignore]d in the workspace tests and run by the tokenizer-bench job of
//! .github/workflows/c3-ml-routing-tests.yml (workflow_dispatch, and every change to src/unigram.rs) with
//! `cargo test --release --test bench -- --ignored --nocapture`. It prints one markdown table: per case the p50 and
//! p95 of HF and of the compact model, and the compact/HF ratio. Each text is tokenized the way E5::embed does it (its
//! own encode_batch of one text, special tokens added), A and B alternate on every repetition so drift hits both,
//! and the ids are checked equal first so the two sides always time the same work. The end-to-end rows run the real
//! e5-small session (build.json memory options, intra_threads 2): HF ids through run_ids against E5::embed (the
//! compact tokenizer inside), so the share of the tokenizer in the host's 32-input p50 is visible.
//!
//! bench_session_cell (risk 11 heap hypothesis): ONE session per process, the cell named by C3ML_BENCH_CELL
//! ("arena=on|off,trim=on|off"): ONNX Runtime's CPU arena on or off x malloc_trim after the load (MemoryOptions
//! trim_on_unload, which also trims after the startup self-check and after every load) on or off; memory pattern
//! and prepacking off as build.json declares, intra_threads 2. The job runs every cell in its own process pinned to
//! 2 CPUs (the host's cpus 2.0 limit), twice, and prints one row per run: VmRSS after the load and after the runs,
//! and the p50/p95 of E5::embed on the host batch (1 input x 60, 32 inputs x 20).

use c3_ml_core::registry::Registry;
use c3_ml_routing_api::models::{MemoryOptions, Models};
use c3_ml_routing_api::unigram;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Instant;

/// The real model, fetched by the gateway's pull (pinned URL and sha256 of data/models.json), the same cache as tests/g4.rs.
async fn real_models_dir() -> PathBuf {
    let dir = std::env::var("C3ML_TEST_MODELS")
        .map(PathBuf::from)
        .unwrap_or_else(|_| std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../target/c3ml-test-models"));
    std::fs::create_dir_all(&dir).unwrap();
    let m = Models::new(dir.clone(), 0, 900, 2, 512);
    let e = Registry::declared().by_id("e5-small").unwrap().clone();
    if !m.installed(&e) {
        m.pull(&e).await.expect("the pinned e5-small files download and verify");
    }
    dir
}

/// oci-apps /tmp/agent-2217-g/m.py's batch, text for text.
fn host_batch(n: usize) -> Vec<String> {
    (0..n).map(|i| format!("query: measurement sentence number {i} about invoices and travel plans")).collect()
}

fn sample() -> Vec<String> {
    let s = std::fs::read_to_string(std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/data/e5-tokenizer-parity-sample.jsonl")).unwrap();
    s.lines().map(|l| serde_json::from_str::<String>(l).unwrap()).collect()
}

fn pct(xs: &mut [f64], p: f64) -> f64 {
    xs.sort_by(|a, b| a.partial_cmp(b).unwrap());
    let k = (xs.len() - 1) as f64 * p;
    let (i, j) = (k.floor() as usize, (k.floor() as usize + 1).min(xs.len() - 1));
    xs[i] + (xs[j] - xs[i]) * (k - i as f64)
}

/// [reps] alternating timings of a and b (after [warm] untimed rounds of each), in microseconds.
fn ab(warm: usize, reps: usize, mut a: impl FnMut(), mut b: impl FnMut()) -> (Vec<f64>, Vec<f64>) {
    for _ in 0..warm {
        a();
        b();
    }
    let (mut ta, mut tb) = (Vec::with_capacity(reps), Vec::with_capacity(reps));
    let time = |f: &mut dyn FnMut(), into: &mut Vec<f64>| {
        let t = Instant::now();
        f();
        into.push(t.elapsed().as_secs_f64() * 1e6);
    };
    for r in 0..reps {
        if r % 2 == 0 {
            time(&mut a, &mut ta);
            time(&mut b, &mut tb);
        } else {
            time(&mut b, &mut tb);
            time(&mut a, &mut ta);
        }
    }
    (ta, tb)
}

struct Row {
    case: String,
    unit: &'static str,
    hf: (f64, f64),
    ours: (f64, f64),
}

fn row(case: &str, unit: &'static str, scale: f64, (mut a, mut b): (Vec<f64>, Vec<f64>)) -> Row {
    Row {
        case: case.to_string(),
        unit,
        hf: (pct(&mut a, 0.5) / scale, pct(&mut a, 0.95) / scale),
        ours: (pct(&mut b, 0.5) / scale, pct(&mut b, 0.95) / scale),
    }
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "timing only: the tokenizer-bench CI job runs it with --release --ignored"]
async fn bench_hf_and_compact_unigram_on_the_host_batch() {
    let dir = real_models_dir().await;
    let tj = dir.join("e5-small/tokenizer.json");
    let hf = tokenizers::Tokenizer::from_file(&tj).unwrap();
    let ours = unigram::load_tokenizer(&tj).unwrap();
    let cases = [("1 input (host)", host_batch(1), 3000), ("32 inputs (host)", host_batch(32), 400), ("122-text multilingual sample", sample(), 100)];

    // Same work on both sides: the ids are identical (the parity gates of tests/g4.rs prove it in general).
    for (_, texts, _) in &cases {
        for t in texts {
            assert_eq!(hf.encode(t.as_str(), true).unwrap().get_ids(), ours.encode(t.as_str(), true).unwrap().get_ids(), "{t:?}");
        }
    }

    let mut rows = Vec::new();
    for (name, texts, reps) in &cases {
        let t = ab(
            reps / 10,
            *reps,
            || {
                for t in texts {
                    std::hint::black_box(hf.encode_batch(vec![t.clone()], true).unwrap());
                }
            },
            || {
                for t in texts {
                    std::hint::black_box(ours.encode_batch(vec![t.clone()], true).unwrap());
                }
            },
        );
        rows.push(row(&format!("tokenize, {name}"), "us", 1.0, t));
    }

    // End to end on the real session: HF ids through run_ids against E5::embed (compact tokenizer inside).
    let e = Registry::declared().by_id("e5-small").unwrap().clone();
    let m = Arc::new(Models::new(dir.clone(), 0, 0, 2, 512).with_memory(MemoryOptions::default()));
    let e5 = m.e5(&e).unwrap();
    for (name, texts, reps) in [("1 input (host)", host_batch(1), 60), ("32 inputs (host)", host_batch(32), 20)] {
        let t = ab(
            3,
            reps,
            || {
                for t in &texts {
                    let ids = hf.encode(t.as_str(), true).unwrap().get_ids().to_vec();
                    std::hint::black_box(e5.run_ids(&[ids]).unwrap());
                }
            },
            || {
                std::hint::black_box(e5.embed(&texts).unwrap());
            },
        );
        rows.push(row(&format!("embed end to end, {name}"), "ms", 1000.0, t));
    }

    println!("\n### #2217 risk 11 tokenizer bench (release, {} cpus)\n", std::thread::available_parallelism().map(|n| n.get()).unwrap_or(0));
    println!("compact model heap: {} bytes\n", ours.get_model().heap_bytes());
    println!("| case | unit | HF p50 | HF p95 | compact p50 | compact p95 | compact/HF p50 |");
    println!("|---|---|---:|---:|---:|---:|---:|");
    for r in &rows {
        println!(
            "| {} | {} | {:.1} | {:.1} | {:.1} | {:.1} | {:.3} |",
            r.case,
            r.unit,
            r.hf.0,
            r.hf.1,
            r.ours.0,
            r.ours.1,
            r.ours.0 / r.hf.0
        );
    }
    println!();
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "timing only: the tokenizer-bench CI job runs one cell per process with --release --ignored"]
async fn bench_session_cell() {
    let cell = std::env::var("C3ML_BENCH_CELL").expect("C3ML_BENCH_CELL=arena=on|off,trim=on|off");
    let on = |k: &str| match cell.split(',').find_map(|kv| kv.strip_prefix(&format!("{k}="))) {
        Some("on") => true,
        Some("off") => false,
        other => panic!("C3ML_BENCH_CELL {cell:?}: {k} is {other:?}"),
    };
    let mem = MemoryOptions { cpu_arena: on("arena"), memory_pattern: false, trim_on_unload: on("trim"), prepacking: false };
    let dir = real_models_dir().await;
    let e = Registry::declared().by_id("e5-small").unwrap().clone();
    let m = Arc::new(Models::new(dir, 0, 0, 2, 512).with_memory(mem));
    let mib = |kb: Option<u64>| kb.map(|k| k as f64 / 1024.0).unwrap_or(f64::NAN);
    let rss_start = mib(c3_ml_routing_api::models::rss_kb());
    // As the gateway starts: the tokenizer self-check (and its trim), then the first load (and its trim).
    assert_eq!(m.check_tokenizer(&e).map(|r| r.is_ok()), Some(true));
    let e5 = m.e5(&e).unwrap();
    let rss_load = mib(c3_ml_routing_api::models::rss_kb());
    let mut times = Vec::new();
    for (texts, warm, reps) in [(host_batch(1), 5, 60), (host_batch(32), 3, 20)] {
        for _ in 0..warm {
            std::hint::black_box(e5.embed(&texts).unwrap());
        }
        let mut xs: Vec<f64> = (0..reps)
            .map(|_| {
                let t = Instant::now();
                std::hint::black_box(e5.embed(&texts).unwrap());
                t.elapsed().as_secs_f64() * 1000.0
            })
            .collect();
        times.push((pct(&mut xs, 0.5), pct(&mut xs, 0.95)));
    }
    let rss_after = mib(c3_ml_routing_api::models::rss_kb());
    println!(
        "| {cell} | {rss_start:.1} | {rss_load:.1} | {rss_after:.1} | {:.1} | {:.1} | {:.1} | {:.1} |",
        times[0].0, times[0].1, times[1].0, times[1].1
    );
}
