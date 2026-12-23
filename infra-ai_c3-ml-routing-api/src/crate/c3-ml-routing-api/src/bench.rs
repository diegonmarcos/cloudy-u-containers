//! #2217 G4 risk 11 host A/B: `c3-ml-routing-api --bench-ab [models_dir] [rounds]`, a CLI mode of the shipped binary,
//! NEVER reachable over HTTP (no route calls it; tests/g4.rs bench_ab_is_not_an_http_route).
//!
//! One process, one e5-small session loaded the way the gateway loads it (tokenizer self-check, then the session, with
//! build.json's memory options and intra_threads 2): HF tokenizers 0.22.2's own Unigram (`Tokenizer::from_file`, the
//! pre-risk-11 path: its ids through E5::run_ids) and the compact Unigram (E5::embed, today's path) ALTERNATE on every
//! repetition of the host measurement's batch (oci-apps m.py: 32 "query: measurement sentence number N about invoices
//! and travel plans" texts, and the 1-input case), so load and contention hit both alike. The ids are checked equal
//! first. Prints one markdown row per case and path: p50 / p95 ms and VmRSS. Run on the host inside the live image:
//! `docker run --rm --cpus 2 -v c3-ml-models:/models:ro --entrypoint /usr/local/bin/c3-ml-routing-api <image> --bench-ab`.

use crate::models::{rss_kb, MemoryOptions, Models};
use c3_ml_core::registry::Registry;
use std::path::Path;
use std::time::Instant;

/// oci-apps /tmp/agent-2217-g/m.py's batch, text for text.
pub fn host_batch(n: usize) -> Vec<String> {
    (0..n).map(|i| format!("query: measurement sentence number {i} about invoices and travel plans")).collect()
}

fn pct(xs: &mut [f64], p: f64) -> f64 {
    xs.sort_by(|a, b| a.partial_cmp(b).unwrap());
    let k = (xs.len() - 1) as f64 * p;
    let i = k.floor() as usize;
    let j = (i + 1).min(xs.len() - 1);
    xs[i] + (xs[j] - xs[i]) * (k - i as f64)
}

fn mib() -> f64 {
    rss_kb().map(|k| k as f64 / 1024.0).unwrap_or(f64::NAN)
}

/// The A/B report (markdown), or why it could not run.
pub fn ab(models_dir: &Path, rounds: usize) -> Result<String, String> {
    let e = Registry::declared().by_id("e5-small").ok_or("e5-small is not declared")?.clone();
    let m = Models::new(models_dir.to_path_buf(), 0, 0, 2, 512).with_memory(MemoryOptions::default());
    if !m.installed(&e) {
        return Err(format!("e5-small is not installed under {}", models_dir.display()));
    }
    let rss_start = mib();
    match m.check_tokenizer(&e) {
        Some(Ok(_)) => {}
        other => return Err(format!("tokenizer self-check: {other:?}")),
    }
    let e5 = m.e5(&e).map_err(|err| format!("e5-small load: {err:?}"))?;
    let rss_compact = mib();
    let hf = tokenizers::Tokenizer::from_file(models_dir.join("e5-small/tokenizer.json")).map_err(|err| format!("HF tokenizer: {err}"))?;
    let rss_both = mib();
    let hf_ids = |t: &str| hf.encode(t, true).map(|x| x.get_ids().to_vec()).map_err(|err| format!("HF encode: {err}"));
    for t in host_batch(32) {
        if hf_ids(&t)? != e5.token_ids(&t)? {
            return Err(format!("the two tokenizers disagree on {t:?}"));
        }
    }
    let mut out = format!(
        "### #2217 risk 11 host A/B (one process, one session, {} cpus seen, {rounds} round(s))\n\nVmRSS MiB: start {rss_start:.1}, compact session loaded {rss_compact:.1}, plus the HF tokenizer {rss_both:.1}\n\n| round | case | path | p50 ms | p95 ms |\n|---|---|---|---:|---:|\n",
        std::thread::available_parallelism().map(|n| n.get()).unwrap_or(0)
    );
    for round in 1..=rounds.max(1) {
        for (n, warm, reps) in [(1usize, 5usize, 60usize), (32, 3, 20)] {
            let texts = host_batch(n);
            let run_hf = || -> Result<(), String> {
                for t in &texts {
                    std::hint::black_box(e5.run_ids(&[hf_ids(t)?])?);
                }
                Ok(())
            };
            let run_compact = || -> Result<(), String> {
                std::hint::black_box(e5.embed(&texts)?);
                Ok(())
            };
            for _ in 0..warm {
                run_hf()?;
                run_compact()?;
            }
            let (mut a, mut b) = (Vec::with_capacity(reps), Vec::with_capacity(reps));
            for r in 0..reps {
                let timed = |hf_first: bool, a: &mut Vec<f64>, b: &mut Vec<f64>| -> Result<(), String> {
                    for which in if hf_first { [true, false] } else { [false, true] } {
                        let t0 = Instant::now();
                        if which { run_hf()? } else { run_compact()? }
                        let ms = t0.elapsed().as_secs_f64() * 1000.0;
                        if which { a.push(ms) } else { b.push(ms) }
                    }
                    Ok(())
                };
                timed(r % 2 == 0, &mut a, &mut b)?;
            }
            out += &format!("| {round} | {n} input(s) x {reps} | HF Unigram (pre-risk-11) | {:.1} | {:.1} |\n", pct(&mut a, 0.5), pct(&mut a, 0.95));
            out += &format!("| {round} | {n} input(s) x {reps} | compact Unigram (today) | {:.1} | {:.1} |\n", pct(&mut b, 0.5), pct(&mut b, 0.95));
        }
    }
    out += &format!("\nVmRSS MiB after the runs: {:.1}\n", mib());
    Ok(out)
}
