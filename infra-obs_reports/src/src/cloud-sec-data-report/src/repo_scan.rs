//! Repo secret-scan phase. Scans tracked files + (optional) git history across
//! a declared set of repos for leaked credentials, key files, and plaintext
//! `.secrets.yaml` that should have been sops-encrypted.
//!
//! Data-driven — all patterns + repo list + skip rules live in
//! `cloud-data-repo-scan.json`. Runs on the checkouts its config names (the Dagu
//! scan mounts them at /repos) with `git`, so it costs no VM probe.
//! `~/git/cloud-vault/` is NEVER scanned (intentional key store).

use anyhow::{Context, Result};
use reports_common::context::find_cloud_data_file;
use reports_common::types::{Check, Severity};
use regex::RegexSet;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::path::PathBuf;
use std::process::Stdio;
use std::time::{Duration, Instant};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;
use tokio::time::timeout;

/// Hard deadline for listing a checkout: a hung git process must not block the whole sec-data report.
/// The content scans have their own declared budgets (`tree_secs_budget`, `history_secs_budget`); a budget
/// that runs out is a finding (the repository was not fully scanned), never a silent skip.
const GIT_LS_FILES_TIMEOUT: Duration = Duration::from_secs(10);

/// Rules that judge a file by its name: the only ones an allow entry may name without fingerprints.
const PATH_RULE_ENCRYPTED: &str = "plaintext_secrets_yaml";

/// #2244 The check a scan raises when not one declared repository is on this host: it scanned nothing.
pub const NONE_PRESENT: &str = "repo-scan: no declared repo present";

/// #2244 True when the scan covered no repository; the caller fails the run.
pub fn resolved_nothing(checks: &[Check]) -> bool {
    checks.iter().any(|c| c.name == NONE_PRESENT)
}

/// The matched line without what matched: a report must not carry the secret it found.
fn redact(line: &str, patterns: &[(String, Severity, regex::Regex)], cells: &[String]) -> String {
    let mut out = line.to_string();
    for cell in cells {
        out = out.replace(cell.as_str(), "[redacted]");
    }
    for (_, _, re) in patterns {
        out = re.replace_all(&out, "[redacted]").into_owned();
    }
    out.chars().take(80).collect()
}

/// A git command that could not run or failed: the repository was not scanned, which is a finding.
fn git_failed(what: &str) -> (String, Severity, String) {
    ("repo-scan.git-failed".into(), Severity::Critical, format!("{what}: this repository was not fully scanned"))
}

#[derive(Debug, Deserialize, Clone)]
pub struct RepoScanConfig {
    #[serde(default)]
    pub enabled: bool,
    pub repos: Vec<RepoSpec>,
    #[serde(default = "default_history_commits")]
    pub history_max_commits: u32,
    #[serde(default = "default_history_budget")]
    pub history_secs_budget: u64,
    #[serde(default = "default_tree_budget")]
    pub tree_secs_budget: u64,
    #[serde(default)]
    pub allow: Vec<AllowEntry>,
    #[serde(default)]
    pub skip_paths_re: Vec<String>,
    #[serde(default)]
    pub expected_encrypted_files_re: Vec<String>,
    #[serde(default)]
    pub filename_allowlist_re: Vec<String>,
    #[serde(default)]
    pub filename_patterns: Vec<Pattern>,
    #[serde(default)]
    pub content_patterns: Vec<Pattern>,
    #[serde(default)]
    pub table_patterns: Vec<TablePattern>,
    #[serde(default)]
    pub ignore_line_markers: Vec<String>,
    #[serde(default)]
    pub activation_script_patterns_re: Vec<String>,
}

fn default_history_commits() -> u32 { 5000 }
fn default_history_budget() -> u64 { 900 }
fn default_tree_budget() -> u64 { 600 }

/// #2360 A triaged false positive. It suppresses exactly: these rules, in these files of this repository,
/// and for a content rule only the matched strings whose fingerprint is listed. Any other match on the
/// same line or in the same file still alerts.
#[derive(Debug, Deserialize, Clone)]
pub struct AllowEntry {
    pub reason: String,
    pub repo: String,
    pub paths: Vec<String>,
    pub rules: Vec<String>,
    /// First 16 hex digits of sha256(matched string). Empty only for file-name rules.
    #[serde(default)]
    pub fingerprints: Vec<String>,
    /// #2382 The value is gone from the tree: the entry silences git history only, so putting it back alerts.
    #[serde(default)]
    pub history_only: bool,
}

/// The fingerprint an allow entry lists for one matched string.
pub fn fingerprint(matched: &str) -> String {
    hex::encode(&Sha256::digest(matched.as_bytes())[..8])
}

/// The allow entries of one repository.
struct Allowed<'a>(Vec<&'a AllowEntry>);

impl<'a> Allowed<'a> {
    fn of(cfg: &'a RepoScanConfig, repo: &str, tree: bool) -> Self {
        Allowed(cfg.allow.iter().filter(|a| a.repo == repo && !(tree && a.history_only)).collect())
    }
    fn entries<'b>(&'b self, path: &'b str, rule: &'b str) -> impl Iterator<Item = &'b &'a AllowEntry> {
        self.0.iter().filter(move |a| a.rules.iter().any(|r| r == rule) && a.paths.iter().any(|p| p == path))
    }
    fn file(&self, path: &str, rule: &str) -> bool {
        self.entries(path, rule).next().is_some()
    }
    fn matched(&self, path: &str, rule: &str, matched: &str) -> bool {
        let fp = fingerprint(matched);
        self.entries(path, rule).any(|a| a.fingerprints.contains(&fp))
    }
}

/// An entry that could silence more than what was triaged is a configuration error.
fn check_allow(cfg: &RepoScanConfig) -> Result<(), String> {
    for (i, a) in cfg.allow.iter().enumerate() {
        if a.reason.trim().is_empty() || a.paths.is_empty() || a.rules.is_empty() {
            return Err(format!("allow[{i}]: reason, paths and rules are required"));
        }
        let by_name = a.rules.iter().all(|r| r == PATH_RULE_ENCRYPTED || cfg.filename_patterns.iter().any(|p| &p.id == r));
        if a.fingerprints.is_empty() && !by_name {
            return Err(format!("allow[{i}]: a content rule needs fingerprints"));
        }
    }
    Ok(())
}

/// Rules whose match is a header or a prefix, not the secret itself: an allow entry cannot vouch for what
/// follows it, so it never applies where key or hash material does.
const KEY_HEADER_RULES: [&str; 4] = ["pem_private_key", "ssh_private_block", "pgp_private_key", "putty_private_key"];
const HASH_PREFIX_RULES: [&str; 3] = ["argon2_hash", "bcrypt_hash", "pbkdf2_hash"];

/// A run of 40 characters of base64 (or bcrypt's alphabet): the body of a key or of a hash.
fn has_material(text: &str) -> bool {
    let mut run = 0;
    text.bytes().any(|b| {
        run = if b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/' | b'.') { run + 1 } else { 0 };
        run >= 40
    })
}

/// True when what follows a matched marker could be the secret it announces.
fn marker_has_secret(rule: &str, line: &str, end: usize, next: Option<&str>) -> bool {
    let header = KEY_HEADER_RULES.contains(&rule);
    if !header && !HASH_PREFIX_RULES.contains(&rule) {
        return false;
    }
    if has_material(&line[end..]) {
        return true;
    }
    header && next.map(str::trim).is_some_and(|n| {
        n.is_empty() || ["Proc-Type:", "Version:", "Comment:", "Encryption:"].iter().any(|h| n.starts_with(h)) || has_material(n)
    })
}

/// The compiled content rules. Each is run on its own: a regex skips a line that lacks its literal at
/// memchr speed, which one combined set of all of them cannot do (about five times slower on real diffs).
struct Content {
    rules: Vec<(String, Severity, regex::Regex)>,
    tables: Vec<TableRule>,
}

impl Content {
    fn compile(patterns: &[Pattern]) -> Result<Self, String> {
        let rules = patterns.iter()
            .map(|p| regex::Regex::new(&p.regex).map(|r| (p.id.clone(), sev(&p.severity), r)).map_err(|e| format!("{}: {e}", p.id)))
            .collect::<Result<Vec<_>, _>>()?;
        Ok(Content { rules, tables: Vec::new() })
    }

    fn with_tables(mut self, patterns: &[TablePattern]) -> Result<Self, String> {
        for p in patterns {
            let compile = |r: &str| regex::Regex::new(r).map_err(|e| format!("{}: {e}", p.id));
            self.tables.push(TableRule {
                id: p.id.clone(),
                severity: sev(&p.severity),
                header: compile(&p.header)?,
                value: compile(&p.regex)?,
                exclude: p.exclude.as_deref().map(compile).transpose()?,
            });
        }
        Ok(self)
    }

    /// #2382 The table rules on one line: a cell under a matching column header, or the cell right after a
    /// matching label. Returns the rules tripped and every candidate cell, which no preview may carry.
    /// `columns` carries the header of the table being read; a line that is no table row ends it.
    fn table_hits<'a>(
        &'a self,
        columns: &mut Vec<(usize, usize)>,
        path: &str,
        line: &str,
        next: Option<&str>,
        allowed: &Allowed,
    ) -> (Vec<(&'a str, &'a Severity)>, Vec<String>) {
        let (mut hits, mut secrets) = (Vec::new(), Vec::new());
        let Some(cells) = table_cells(line) else {
            columns.clear();
            return (hits, secrets);
        };
        if next.and_then(table_cells).is_some_and(|n| is_separator(&n)) {
            columns.clear();
            for (r, rule) in self.tables.iter().enumerate() {
                columns.extend(cells.iter().enumerate().filter(|(_, c)| rule.header.is_match(c)).map(|(i, _)| (i, r)));
            }
            return (hits, secrets);
        }
        if is_separator(&cells) {
            return (hits, secrets);
        }
        for (r, rule) in self.tables.iter().enumerate() {
            let under = columns.iter().filter(|(_, of)| *of == r).map(|(i, _)| *i);
            let labelled = cells.iter().enumerate().filter(|(_, c)| rule.header.is_match(c)).map(|(i, _)| i + 1);
            let mut tripped = false;
            for value in under.chain(labelled).filter_map(|i| cells.get(i)) {
                if value.is_empty() || rule.header.is_match(value) {
                    continue;
                }
                secrets.push(value.to_string());
                tripped |= rule.value.is_match(value)
                    && !rule.exclude.as_ref().is_some_and(|x| x.is_match(value))
                    && !allowed.matched(path, &rule.id, value);
            }
            if tripped {
                hits.push((rule.id.as_str(), &rule.severity));
            }
        }
        (hits, secrets)
    }

    /// The rules this line trips after the allow entries: any one match that is not allowed reports it.
    /// `next` is the line after it, where the file or diff has one.
    fn hits(&self, path: &str, line: &str, next: Option<&str>, allowed: &Allowed) -> Vec<(&str, &Severity)> {
        self.rules.iter()
            .filter_map(|(id, severity, re)| {
                re.find_iter(line)
                    .any(|m| !allowed.matched(path, id, m.as_str()) || marker_has_secret(id, line, m.end(), next))
                    .then_some((id.as_str(), severity))
            })
            .collect()
    }
}

struct TableRule {
    id: String,
    severity: Severity,
    header: regex::Regex,
    value: regex::Regex,
    exclude: Option<regex::Regex>,
}

/// #2382 A rule over markdown table cells: `header` names the column or label, `regex` is what a value must
/// look like, `exclude` the placeholders that are no value.
#[derive(Debug, Deserialize, Clone)]
pub struct TablePattern {
    pub id: String,
    pub severity: String,
    pub header: String,
    pub regex: String,
    #[serde(default)]
    pub exclude: Option<String>,
}

/// The cells of a `| a | b |` row without their markdown emphasis.
fn table_cells(line: &str) -> Option<Vec<&str>> {
    let row = line.trim().strip_prefix('|')?;
    let row = row.strip_suffix('|').unwrap_or(row);
    Some(row.split('|').map(|c| {
        let c = c.trim().trim_matches('`');
        c.strip_prefix("**").and_then(|c| c.strip_suffix("**")).unwrap_or(c).trim_matches('`')
    }).collect())
}

fn is_separator(cells: &[&str]) -> bool {
    cells.iter().any(|c| c.contains('-')) && cells.iter().all(|c| c.chars().all(|ch| matches!(ch, '-' | ':' | ' ')))
}

#[derive(Debug, Deserialize, Clone)]
pub struct RepoSpec {
    pub path: String,
    pub visibility: String, // "public" | "private"
    #[serde(default = "yes")] pub scan_tree: bool,
    #[serde(default = "yes")] pub scan_history: bool,
}
fn yes() -> bool { true }

#[derive(Debug, Deserialize, Clone)]
pub struct Pattern {
    pub id: String,
    pub severity: String, // "critical" | "warning"
    pub regex: String,
}

pub fn load_config() -> Result<RepoScanConfig> {
    // Migrated to build-reports.json:.repo_scan; legacy fallback retained.
    if let Some(section) = reports_common::context::load_build_reports_section("repo_scan") {
        return serde_json::from_value(section)
            .context("parsing build-reports.json:.repo_scan");
    }
    let path = find_cloud_data_file("cloud-data-repo-scan.json")
        .context("neither build-reports.json:.repo_scan nor cloud-data-repo-scan.json found")?;
    let bytes = std::fs::read(&path)
        .with_context(|| format!("reading {}", path.display()))?;
    let cfg: RepoScanConfig = serde_json::from_slice(&bytes)
        .with_context(|| format!("parsing {}", path.display()))?;
    eprintln!(
        "[repo-scan] config loaded ({} repos, {} content patterns, {} filename patterns, enabled={})",
        cfg.repos.len(), cfg.content_patterns.len(), cfg.filename_patterns.len(), cfg.enabled,
    );
    Ok(cfg)
}

fn expand(p: &str) -> PathBuf {
    PathBuf::from(shellexpand::tilde(p).to_string())
}

fn sev(s: &str) -> Severity {
    match s.to_ascii_lowercase().as_str() {
        "critical" => Severity::Critical,
        "warning" => Severity::Warning,
        _ => Severity::Info,
    }
}

/// Public visibility → escalate warnings to critical (leaks on public github).
fn escalate(visibility: &str, declared: Severity) -> Severity {
    if visibility == "public" && matches!(declared, Severity::Warning) {
        Severity::Critical
    } else {
        declared
    }
}

pub async fn run(cfg: &RepoScanConfig) -> Vec<Check> {
    let t0 = Instant::now();
    let mut checks = Vec::new();

    if !cfg.enabled {
        checks.push(Check {
            name: "repo-scan".into(),
            passed: true,
            details: "Disabled via cloud-data-repo-scan.json".into(),
            duration_ms: 0,
            error: None,
            severity: Severity::Info,
        });
        return checks;
    }

    // Compile pattern sets once.
    let skip_re = match RegexSet::new(&cfg.skip_paths_re) {
        Ok(r) => r,
        Err(e) => {
            checks.push(fail("repo-scan: skip_paths compile", e.to_string()));
            return checks;
        }
    };
    let expected_enc_re = match RegexSet::new(&cfg.expected_encrypted_files_re) {
        Ok(r) => r,
        Err(e) => { checks.push(fail("repo-scan: expected_encrypted compile", e.to_string())); return checks; }
    };
    let allowlist_re = match RegexSet::new(&cfg.filename_allowlist_re) {
        Ok(r) => r,
        Err(e) => { checks.push(fail("repo-scan: filename_allowlist compile", e.to_string())); return checks; }
    };
    let activation_script_re = match RegexSet::new(&cfg.activation_script_patterns_re) {
        Ok(r) => r,
        Err(e) => { checks.push(fail("repo-scan: activation_script_patterns compile", e.to_string())); return checks; }
    };

    let filename_set = match RegexSet::new(cfg.filename_patterns.iter().map(|p| &p.regex)) {
        Ok(r) => r,
        Err(e) => { checks.push(fail("repo-scan: filename_patterns compile", e.to_string())); return checks; }
    };
    if cfg.content_patterns.is_empty() {
        checks.push(fail("repo-scan", "no content_patterns configured".into()));
        return checks;
    }
    let content = match Content::compile(&cfg.content_patterns).and_then(|c| c.with_tables(&cfg.table_patterns)) {
        Ok(c) => c,
        Err(e) => { checks.push(fail("repo-scan: content_patterns compile", e)); return checks; }
    };
    if let Err(e) = check_allow(cfg) {
        checks.push(fail("repo-scan: allow list", e));
        return checks;
    }

    let mut total_findings = 0u32;
    let mut present = 0u32;

    for repo in &cfg.repos {
        let path = expand(&repo.path);
        if !path.join(".git").exists() {
            checks.push(Check {
                name: format!("repo-scan:{}", repo.path),
                passed: false,
                details: "declared repo not present on this host — not scanned".into(),
                duration_ms: 0,
                error: Some("declared repo not present".into()),
                severity: Severity::Warning,
            });
            continue;
        }
        present += 1;

        let t = Instant::now();
        let name = shortname(&repo.path);
        let allowed = Allowed::of(cfg, &name, false);

        // ── Tree scan: every blob of HEAD ────────────────────────
        if repo.scan_tree {
            let tree_findings = scan_tree(
                &path,
                &content,
                &Allowed::of(cfg, &name, true),
                &skip_re,
                &allowlist_re,
                &filename_set,
                &cfg.filename_patterns,
                &expected_enc_re,
                &cfg.ignore_line_markers,
                &activation_script_re,
                Duration::from_secs(cfg.tree_secs_budget),
            ).await;
            total_findings += tree_findings.len() as u32;
            for (name, severity, details) in tree_findings {
                checks.push(Check {
                    name: format!("repo-scan:{}:{}", shortname(&repo.path), name),
                    passed: false,
                    details,
                    duration_ms: 0,
                    error: Some("secret leak candidate".into()),
                    severity: escalate(&repo.visibility, severity),
                });
            }
        }

        // ── History scan: git log --all -G<regex> ─────────────────
        // Expensive; uses a time budget.
        if repo.scan_history {
            let hist = scan_history(
                &path,
                &content,
                &allowed,
                cfg.history_max_commits,
                Duration::from_secs(cfg.history_secs_budget),
                &skip_re,
                &allowlist_re,
                &cfg.ignore_line_markers,
                &activation_script_re,
            ).await;
            total_findings += hist.len() as u32;
            for (name, severity, details) in hist {
                checks.push(Check {
                    name: format!("repo-scan:{}:hist:{}", shortname(&repo.path), name),
                    passed: false,
                    details,
                    duration_ms: 0,
                    error: Some("secret appears in git history".into()),
                    severity: escalate(&repo.visibility, severity),
                });
            }
        }

        let ms = t.elapsed().as_millis() as u64;
        checks.push(Check {
            name: format!("repo-scan:{}", shortname(&repo.path)),
            passed: true,
            details: format!(
                "{} scanned in {:.1}s (visibility={})",
                repo.path, ms as f64 / 1000.0, repo.visibility
            ),
            duration_ms: ms,
            error: None,
            severity: Severity::Info,
        });
    }

    if present == 0 {
        checks.push(fail(NONE_PRESENT, format!("none of the {} declared repos exists: nothing was scanned", cfg.repos.len())));
    }

    checks.push(Check {
        name: "repo-scan: total".into(),
        passed: total_findings == 0,
        details: format!(
            "{} findings across {} repos in {:.1}s",
            total_findings, cfg.repos.len(), t0.elapsed().as_secs_f64()
        ),
        duration_ms: t0.elapsed().as_millis() as u64,
        error: if total_findings == 0 { None } else { Some(format!("{} secret candidates", total_findings)) },
        severity: if total_findings == 0 { Severity::Info } else { Severity::Warning },
    });

    checks
}

fn fail(name: &str, err: String) -> Check {
    Check {
        name: name.into(),
        passed: false,
        details: err.clone(),
        duration_ms: 0,
        error: Some(err),
        severity: Severity::Warning,
    }
}

fn shortname(p: &str) -> String {
    p.rsplit('/').next().unwrap_or(p).to_string()
}

async fn scan_tree(
    repo: &std::path::Path,
    content: &Content,
    allowed: &Allowed<'_>,
    skip_re: &RegexSet,
    allowlist_re: &RegexSet,
    filename_set: &RegexSet,
    filename_patterns: &[Pattern],
    expected_enc_re: &RegexSet,
    ignore_markers: &[String],
    activation_script_re: &RegexSet,
    budget: Duration,
) -> Vec<(String, Severity, String)> {
    let mut findings = Vec::new();

    // List all tracked files once. Deadline-bound; a hung git process must
    // not block the whole sec-data report.
    let ls_fut = Command::new("git")
        .arg("-C").arg(repo)
        .args(["ls-files", "-z"])
        .stdout(Stdio::piped())
        .output();
    let out = match timeout(GIT_LS_FILES_TIMEOUT, ls_fut).await {
        Ok(Ok(o)) if o.status.success() => o.stdout,
        Ok(Ok(_)) | Ok(Err(_)) => {
            findings.push(git_failed("git ls-files"));
            return findings;
        }
        Err(_) => {
            findings.push((
                "repo-scan.timeout".into(),
                Severity::Warning,
                format!("git ls-files exceeded {}s deadline", GIT_LS_FILES_TIMEOUT.as_secs()),
            ));
            return findings;
        }
    };
    let mut files: Vec<String> = out.split(|&b| b == 0)
        .filter(|s| !s.is_empty())
        .filter_map(|s| std::str::from_utf8(s).ok().map(|x| x.to_string()))
        .collect();

    // Also grab untracked + ignored worktree files whose name contains "secrets"
    // (catches *.secrets.yaml.new, secrets.yaml.bak, etc. that aren't in index).
    let ls_untracked_fut = Command::new("git").arg("-C").arg(repo)
        .args(["ls-files", "-o", "-z"])
        .stdout(Stdio::piped()).output();
    if let Ok(Ok(o)) = timeout(GIT_LS_FILES_TIMEOUT, ls_untracked_fut).await {
        for s in o.stdout.split(|&b| b == 0) {
            if s.is_empty() { continue; }
            if let Ok(p) = std::str::from_utf8(s) {
                if p.to_ascii_lowercase().contains("secrets") {
                    files.push(p.to_string());
                }
            }
        }
    }

    // 1. Filename patterns.
    for f in &files {
        if skip_re.is_match(f) { continue; }
        if allowlist_re.is_match(f) { continue; }
        let matches = filename_set.matches(f);
        for idx in matches.iter() {
            let p = &filename_patterns[idx];
            if allowed.file(f, &p.id) { continue; }
            findings.push((
                p.id.clone(),
                sev(&p.severity),
                format!("{}  (filename matches {})", f, p.regex),
            ));
        }
    }

    // 2. Expected-encrypted verification.
    for f in &files {
        if !expected_enc_re.is_match(f) { continue; }
        if skip_re.is_match(f) { continue; }
        if allowlist_re.is_match(f) { continue; }
        if allowed.file(f, PATH_RULE_ENCRYPTED) { continue; }
        let full = repo.join(f);
        let head = match std::fs::read(&full) {
            Ok(v) => v,
            Err(_) => continue,
        };
        let head_str = String::from_utf8_lossy(&head[..head.len().min(2048)]);
        // sops-encrypted YAML starts with a `sops:` top-level key OR contains "sops_version"
        let is_sops = head_str.contains("sops:") || head_str.contains("sops_version")
            || head_str.contains("ENC[AES256_GCM");
        if !is_sops {
            findings.push((
                "plaintext_secrets_yaml".into(),
                Severity::Critical,
                format!("{}  (matches *.secrets.yaml but NOT sops-encrypted)", f),
            ));
        }
    }

    // 3. Content scan of HEAD, blob by blob. #2360: `git grep` over every rule at once ran past its
    // deadline on a large checkout, and that repository's content was then not searched at all.
    let done = timeout(budget, scan_blobs(repo, content, allowed, skip_re, allowlist_re, ignore_markers, activation_script_re, &mut findings)).await;
    match done {
        Ok(Ok(())) => {}
        Ok(Err(what)) => findings.push(git_failed(&what)),
        Err(_) => findings.push(git_failed(&format!("tree scan exceeded its {}s budget", budget.as_secs()))),
    }

    findings
}

async fn scan_blobs(
    repo: &std::path::Path,
    content: &Content,
    allowed: &Allowed<'_>,
    skip_re: &RegexSet,
    allowlist_re: &RegexSet,
    ignore_markers: &[String],
    activation_script_re: &RegexSet,
    findings: &mut Vec<(String, Severity, String)>,
) -> Result<(), String> {
    let tree = Command::new("git").arg("-C").arg(repo)
        .args(["ls-tree", "-r", "-z", "HEAD"])
        .kill_on_drop(true)
        .output().await
        .map_err(|_| "git ls-tree".to_string())?;
    if !tree.status.success() {
        return Err("git ls-tree".into());
    }
    // "<mode> <type> <oid>\t<path>"; submodules are commits, not blobs.
    let blobs: Vec<(String, String)> = tree.stdout.split(|&b| b == 0)
        .filter_map(|e| {
            let (meta, path) = std::str::from_utf8(e).ok()?.split_once('\t')?;
            let mut meta = meta.split(' ');
            let (_, kind, oid) = (meta.next()?, meta.next()?, meta.next()?);
            (kind == "blob" && !skip_re.is_match(path) && !allowlist_re.is_match(path))
                .then(|| (oid.to_string(), path.to_string()))
        })
        .collect();

    let mut child = Command::new("git").arg("-C").arg(repo)
        .args(["cat-file", "--batch"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .map_err(|_| "git cat-file".to_string())?;
    let (mut stdin, stdout) = match (child.stdin.take(), child.stdout.take()) {
        (Some(i), Some(o)) => (i, o),
        _ => return Err("git cat-file".into()),
    };
    let request: String = blobs.iter().map(|(oid, _)| format!("{oid}\n")).collect();
    let writer = tokio::spawn(async move { stdin.write_all(request.as_bytes()).await });

    let mut reader = BufReader::new(stdout);
    for (_, path) in &blobs {
        let mut header = String::new();
        reader.read_line(&mut header).await.map_err(|_| "git cat-file".to_string())?;
        // "<oid> blob <size>"; a missing object answers "<oid> missing".
        let size: usize = header.split_whitespace().nth(2)
            .and_then(|n| n.parse().ok())
            .ok_or_else(|| format!("git cat-file could not read {path}"))?;
        let mut data = vec![0; size + 1];
        reader.read_exact(&mut data).await.map_err(|_| "git cat-file".to_string())?;
        data.pop();
        // Binary files are not text to search (git grep -I rule: a NUL in the first 8000 bytes).
        if data.iter().take(8000).any(|&b| b == 0) { continue; }
        let is_activation = activation_script_re.is_match(path);
        let text = String::from_utf8_lossy(&data);
        let mut columns = Vec::new();
        let mut lines = text.split('\n').enumerate().peekable();
        while let Some((n, line)) = lines.next() {
            let next = lines.peek().map(|(_, l)| *l);
            // Skip lines that are already-encrypted sops blobs.
            if ignore_markers.iter().any(|m| line.contains(m.as_str())) { continue; }
            let (cell_hits, cells) = content.table_hits(&mut columns, path, line, next, allowed);
            for (id, severity) in content.hits(path, line, next, allowed).into_iter().chain(cell_hits) {
                // Is this an activation script? → auto-elevate any leak to Critical.
                let (out_id, out_sev) = if is_activation {
                    (format!("activation_script:{id}"), Severity::Critical)
                } else {
                    (id.to_string(), severity.clone())
                };
                let preview = redact(line, &content.rules, &cells);
                findings.push((out_id.clone(), out_sev, format!("{}:{}  [{}]  {}", path, n + 1, out_id, preview)));
            }
        }
        tokio::task::yield_now().await;
    }
    let _ = writer.await;
    Ok(())
}

async fn scan_history(
    repo: &std::path::Path,
    content: &Content,
    allowed: &Allowed<'_>,
    max_commits: u32,
    budget: Duration,
    skip_re: &RegexSet,
    allowlist_re: &RegexSet,
    ignore_markers: &[String],
    activation_script_re: &RegexSet,
) -> Vec<(String, Severity, String)> {
    let mut findings = Vec::new();
    let deadline = Instant::now() + budget;

    // Stream full history as a patch, pipe through regex match.
    // `git log --all --full-history --max-count=<N> -p --unified=0`
    let mut cmd = Command::new("git");
    cmd.arg("-C").arg(repo)
        .args([
            "log",
            "--all",
            "--full-history",
            "-p",
            "--unified=0",
            // #2382 what only a merge resolution introduced: the combined diff of each merge commit.
            "--cc",
            &format!("--max-count={}", max_commits),
            "--no-color",
        ])
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(_) => {
            findings.push(git_failed("git log"));
            return findings;
        }
    };
    let stdout = match child.stdout.take() {
        Some(s) => s,
        None => {
            findings.push(git_failed("git log"));
            return findings;
        }
    };

    // Bytes, decoded lossily: #2360, a text reader stopped at the first line that was not UTF-8 and the
    // rest of the history was never searched.
    let mut reader = BufReader::new(stdout);
    let mut raw = Vec::new();
    let mut commits = 0u32;
    let mut cut_short = false;
    let mut current_commit = String::new();
    let mut current_path = String::new();
    let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
    // The added line waiting for the one after it: (commit, path, content).
    let mut held: Option<(String, String, String)> = None;
    // Prefix columns of the hunk being read (one per parent), 0 outside a hunk.
    let mut parents = 0;
    let mut columns = Vec::new();

    loop {
        raw.clear();
        let read = match reader.read_until(b'\n', &mut raw).await {
            Ok(n) => n,
            Err(_) => {
                findings.push(git_failed("reading git log"));
                cut_short = true;
                0
            }
        };
        if read > 0 && Instant::now() > deadline {
            findings.push((
                "history_budget_exceeded".into(),
                Severity::Critical,
                format!("history scan stopped at budget {}s: this repository was not fully scanned", budget.as_secs()),
            ));
            cut_short = true;
            break;
        }
        let line = String::from_utf8_lossy(&raw);
        let line = line.trim_end_matches(['\n', '\r']);
        if line.starts_with("diff ") || line.starts_with("commit ") {
            parents = 0;
        } else if line.starts_with("@@") {
            parents = line.bytes().take_while(|&b| b == b'@').count() - 1;
        }
        // Added against every parent; a line one parent already had is scanned in that parent's commit.
        let added = (parents > 0 && line.len() >= parents && line.as_bytes()[..parents].iter().all(|&b| b == b'+'))
            .then(|| &line[parents..]);

        if let Some((commit, path, text)) = held.take() {
            let is_activation = activation_script_re.is_match(&path);
            let short = &commit[..commit.len().min(8)];
            let (cell_hits, cells) = content.table_hits(&mut columns, &path, &text, added, allowed);
            for (id, severity) in content.hits(&path, &text, added, allowed).into_iter().chain(cell_hits) {
                let (out_id, out_sev) = if is_activation {
                    (format!("activation_script:{id}"), Severity::Critical)
                } else {
                    (id.to_string(), severity.clone())
                };
                if seen.insert(format!("{out_id}:{path}:{short}")) {
                    let preview = redact(&text, &content.rules, &cells);
                    findings.push((out_id.clone(), out_sev, format!("commit {short}  {path}  [{out_id}]  {preview}")));
                }
            }
        }
        if read == 0 {
            break;
        }
        if added.is_none() {
            columns.clear();
        }

        if let Some(rest) = line.strip_prefix("commit ") {
            current_commit = rest.split_whitespace().next().unwrap_or("").to_string();
            commits += 1;
            continue;
        }
        if let Some(rest) = line.strip_prefix("+++ b/").filter(|_| parents == 0) {
            current_path = rest.to_string();
            continue;
        }
        let Some(text) = added else { continue };
        // Respect skip + allowlist rules on current diff's file path.
        if !current_path.is_empty()
            && (skip_re.is_match(&current_path) || allowlist_re.is_match(&current_path))
        {
            continue;
        }
        // Skip already-encrypted sops blobs.
        if ignore_markers.iter().any(|m| text.contains(m.as_str())) { continue; }
        held = Some((current_commit.clone(), current_path.clone(), text.to_string()));
    }

    if !cut_short {
        if !matches!(child.wait().await, Ok(s) if s.success()) {
            findings.push(git_failed("git log"));
        }
        if commits >= max_commits {
            findings.push((
                "history_truncated".into(),
                Severity::Critical,
                format!("history reached history_max_commits={max_commits}: older commits were not scanned"),
            ));
        }
    }

    findings
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Fire Rule #4: pin the deadline constants so a future refactor can't
    /// silently remove them and re-introduce the indefinite-hang class of
    /// bug that blocked the sec-data pipeline at "[repo-scan] config
    /// loaded" for 10+ minutes before this fix.
    #[test]
    fn repo_scan_git_calls_have_bounded_deadlines() {
        assert!(GIT_LS_FILES_TIMEOUT.as_secs() >= 1);
        assert!(GIT_LS_FILES_TIMEOUT.as_secs() <= 30);
        assert!(default_tree_budget() >= 1 && default_tree_budget() <= 900);
        assert!(default_history_budget() >= 1 && default_history_budget() <= 1800);
    }

    fn config(path: &str) -> RepoScanConfig {
        serde_json::from_value(serde_json::json!({
            "enabled": true,
            "repos": [{"path": path, "visibility": "public"}],
            "content_patterns": [{"id": "pw", "severity": "warning", "regex": "(?i)password\\s*=\\s*[a-z0-9]{8,}"}]
        }))
        .unwrap()
    }

    #[tokio::test]
    async fn a_list_that_resolves_to_nothing_fails() {
        let checks = run(&config("/nonexistent/repo-2244")).await;
        assert!(resolved_nothing(&checks));
        assert!(checks.iter().all(|c| c.name == "repo-scan: total" || !c.passed));
    }

    #[tokio::test]
    async fn a_planted_secret_is_found_in_tree_and_history_without_being_printed() {
        let dir = tempfile::tempdir().unwrap();
        let git = |args: &[&str]| {
            let ok = std::process::Command::new("git").arg("-C").arg(dir.path()).args(args).status().unwrap().success();
            assert!(ok, "git {args:?}");
        };
        git(&["init", "-q"]);
        std::fs::write(dir.path().join("settings.ini"), "PassWord = planted0value\n").unwrap();
        git(&["add", "settings.ini"]);
        git(&["-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-qm", "plant"]);
        let checks = run(&config(dir.path().to_str().unwrap())).await;
        assert!(!resolved_nothing(&checks));
        let found: Vec<&Check> = checks.iter().filter(|c| !c.passed && c.name.ends_with(":pw")).collect();
        assert!(found.iter().any(|c| c.name.contains(":hist:")), "history finding");
        assert!(found.iter().any(|c| !c.name.contains(":hist:")), "tree finding");
        assert!(found.iter().all(|c| c.details.contains("[redacted]") && !c.details.contains("planted0value")));
        assert!(!checks.iter().any(|c| c.name.contains("git-failed")));
    }

    /// #2370: archived folders are public content. A planted fake credential under z_archive/ is found.
    #[tokio::test]
    async fn a_planted_secret_in_z_archive_is_found() {
        let dir = repo_with(&[]);
        std::fs::create_dir_all(dir.path().join("z_archive/notes")).unwrap();
        std::fs::write(dir.path().join("z_archive/notes/old.ini"), "PassWord = planted0value\n").unwrap();
        for args in [vec!["add", "z_archive/notes/old.ini"], vec!["commit", "-qm", "plant"]] {
            let ok = std::process::Command::new("git").arg("-C").arg(dir.path())
                .args(["-c", "user.email=t@example.com", "-c", "user.name=t"]).args(&args).status().unwrap().success();
            assert!(ok, "git {args:?}");
        }
        let checks = run(&config(dir.path().to_str().unwrap())).await;
        let pw = found(&checks, ":pw");
        assert!(pw.iter().any(|c| c.name.contains(":hist:")), "history finding");
        assert!(pw.iter().any(|c| !c.name.contains(":hist:")), "tree finding");
    }

    fn repo_with(files: &[(&str, &[u8])]) -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        let git = |args: &[&str]| {
            let ok = std::process::Command::new("git").arg("-C").arg(dir.path())
                .args(["-c", "user.email=t@example.com", "-c", "user.name=t"]).args(args).status().unwrap().success();
            assert!(ok, "git {args:?}");
        };
        git(&["init", "-q"]);
        for (name, body) in files {
            std::fs::write(dir.path().join(name), body).unwrap();
            git(&["add", name]);
            git(&["commit", "-qm", name]);
        }
        dir
    }

    fn found<'a>(checks: &'a [Check], suffix: &str) -> Vec<&'a Check> {
        checks.iter().filter(|c| !c.passed && c.name.ends_with(suffix)).collect()
    }

    /// #2360 mutants: an allow entry silences the triaged string only. A real-looking token in the same
    /// file, on the same line, in another file or in another repository still alerts.
    #[tokio::test]
    async fn an_allow_entry_silences_only_what_it_lists() {
        let fixture = format!("ghp_{}", "a".repeat(36));
        let planted = format!("ghp_{}", "Zq7".repeat(12));
        let run_with = |body: String, path: &'static str, repo: Option<&'static str>| {
            let fp = fingerprint(&fixture);
            async move {
                let dir = repo_with(&[(path, body.as_bytes())]);
                let mut cfg = config(dir.path().to_str().unwrap());
                cfg.content_patterns = vec![Pattern { id: "gh".into(), severity: "critical".into(), regex: "ghp_[A-Za-z0-9]{36}".into() }];
                cfg.allow = vec![AllowEntry {
                    reason: "test fixture".into(),
                    repo: repo.map(String::from).unwrap_or_else(|| shortname(dir.path().to_str().unwrap())),
                    paths: vec!["t.sh".into()],
                    rules: vec!["gh".into()],
                    fingerprints: vec![fp],
                    history_only: false,
                }];
                run(&cfg).await
            }
        };
        assert!(found(&run_with(format!("t={fixture}\n"), "t.sh", None).await, ":gh").is_empty(), "the listed string is silenced");
        for (label, body, path, repo) in [
            ("another token in the file", format!("t={fixture}\nu={planted}\n"), "t.sh", None),
            ("another token on the line", format!("t={fixture} u={planted}\n"), "t.sh", None),
            ("the listed string elsewhere", format!("t={fixture}\n"), "other.sh", None),
            ("the entry of another repository", format!("t={fixture}\n"), "t.sh", Some("elsewhere")),
        ] {
            let checks = run_with(body, path, repo).await;
            assert!(found(&checks, ":gh").len() >= 2, "{label}: tree and history must both report");
        }
    }

    /// #2360 mutant: an allowed key header (a fixture, a documented literal) must not silence a real key.
    #[tokio::test]
    async fn an_allowed_key_header_does_not_silence_a_key() {
        let header = ["-----BEGIN ", "PRIVATE KEY-----"].concat();
        let body = "Zm9vYmFy".repeat(8);
        for (label, text, reported) in [
            ("header alone", format!("x=\"{header}\"\ny=1\n"), false),
            ("body on the next line", format!("{header}\n{body}\n"), true),
            ("body on the same line", format!("k=\"{header}\\n{body}\"\n"), true),
            ("armour headers first", format!("{header}\nProc-Type: 4,ENCRYPTED\n"), true),
        ] {
            let dir = repo_with(&[("k.pem.txt", text.as_bytes())]);
            let mut cfg = config(dir.path().to_str().unwrap());
            cfg.content_patterns = vec![Pattern { id: "pem_private_key".into(), severity: "critical".into(), regex: header.clone() }];
            cfg.allow = vec![AllowEntry {
                reason: "fixture".into(),
                repo: shortname(dir.path().to_str().unwrap()),
                paths: vec!["k.pem.txt".into()],
                rules: vec!["pem_private_key".into()],
                fingerprints: vec![fingerprint(&header)],
                history_only: false,
            }];
            let checks = run(&cfg).await;
            assert_eq!(found(&checks, ":pem_private_key").len(), if reported { 2 } else { 0 }, "{label}");
        }
    }

    #[tokio::test]
    async fn a_content_allow_entry_without_fingerprints_is_refused() {
        let dir = repo_with(&[("a", b"x\n")]);
        let mut cfg = config(dir.path().to_str().unwrap());
        cfg.allow = vec![AllowEntry { reason: "r".into(), repo: "x".into(), paths: vec!["a".into()], rules: vec!["pw".into()], fingerprints: vec![], history_only: false }];
        assert!(run(&cfg).await.iter().any(|c| c.name == "repo-scan: allow list" && !c.passed));
    }

    /// #2360 a line that is not UTF-8 must not end the history walk or hide the tree content after it.
    #[tokio::test]
    async fn bytes_that_are_not_utf8_do_not_stop_the_scan() {
        // Committed second, so `git log` (newest first) reads the bad line before the secret's commit.
        let dir = repo_with(&[("secret.ini", concat!("pass", "word = planted0value\n").as_bytes()), ("latin1.txt", b"caf\xe9 ol\xe9\n")]);
        let checks = run(&config(dir.path().to_str().unwrap())).await;
        assert!(found(&checks, ":pw").iter().any(|c| c.name.contains(":hist:")), "history finding past the bad line");
        assert!(found(&checks, ":pw").iter().any(|c| !c.name.contains(":hist:")), "tree finding");
    }

    /// A budget that runs out, or a commit cap that is reached, is reported: never a silent partial scan.
    #[tokio::test]
    async fn a_partial_scan_is_a_finding() {
        let dir = repo_with(&[("a", b"x\n"), ("b", b"y\n")]);
        let mut cfg = config(dir.path().to_str().unwrap());
        cfg.tree_secs_budget = 0;
        cfg.history_max_commits = 1;
        let checks = run(&cfg).await;
        assert!(!found(&checks, ":repo-scan.git-failed").is_empty(), "tree budget");
        assert!(!found(&checks, ":history_truncated").is_empty(), "commit cap");
        cfg.history_secs_budget = 0;
        assert!(!found(&run(&cfg).await, ":history_budget_exceeded").is_empty(), "history budget");
    }

    fn table_config(path: &str) -> RepoScanConfig {
        let mut cfg = config(path);
        cfg.table_patterns = vec![TablePattern {
            id: "table_password".into(),
            severity: "critical".into(),
            header: r"(?i)^([a-z]+ )?password$".into(),
            regex: r"^[^\s$<{]{6,}$".into(),
            exclude: Some("(?i)^(none|changeit)$".into()),
        }];
        cfg
    }

    /// #2382: a password in a table cell is found in tree and history, under a column header or after a label,
    /// and never printed. Placeholders, other columns and header-only tables are not findings.
    #[tokio::test]
    async fn a_password_in_a_table_cell_is_found_and_not_printed() {
        for (label, text, reported) in [
            ("password column", "| User | Password |\n|---|:--:|\n| admin | `planted0value` |\n", true),
            ("label and value", "intro\n| **Admin Password** | planted0value |\n", true),
            ("placeholder", "| User | Password |\n|---|---|\n| admin | ${PLANTED_VALUE} |\n", false),
            ("excluded word", "| Password | changeit |\n", false),
            ("other column", "| User | Password |\n|---|---|\n| planted0value | none |\n", false),
            ("header row is no label", "| Password | Description |\n|---|---|\n", false),
            ("table ended", "| Password |\n|---|\n\ntext\n| planted0value |\n", false),
        ] {
            let dir = repo_with(&[("notes.md", text.as_bytes())]);
            let checks = run(&table_config(dir.path().to_str().unwrap())).await;
            let hits = found(&checks, ":table_password");
            assert_eq!(hits.len(), if reported { 2 } else { 0 }, "{label}");
            assert!(hits.iter().all(|c| !c.details.contains("planted0value")), "{label}: printed");
        }
    }

    /// #2382 mutant boundary: an allow entry silences the listed cell only.
    #[tokio::test]
    async fn an_allowed_cell_does_not_silence_another() {
        let text = "| Password |\n|---|\n| listed0value |\n| planted0value |\n";
        let dir = repo_with(&[("notes.md", text.as_bytes())]);
        let mut cfg = table_config(dir.path().to_str().unwrap());
        cfg.allow = vec![AllowEntry {
            reason: "fixture".into(),
            repo: shortname(dir.path().to_str().unwrap()),
            paths: vec!["notes.md".into()],
            rules: vec!["table_password".into()],
            fingerprints: vec![fingerprint("listed0value")],
            history_only: false,
        }];
        let checks = run(&cfg).await;
        let tree: Vec<_> = found(&checks, ":table_password").into_iter().filter(|c| !c.name.contains(":hist:")).collect();
        assert_eq!(tree.len(), 1);
        assert!(tree[0].details.starts_with("notes.md:4 "), "{}", tree[0].details);
    }

    /// #2382: content that exists only in a merge resolution, gone again from the tree, is found in history.
    #[tokio::test]
    async fn a_secret_introduced_by_a_merge_resolution_is_found() {
        let dir = repo_with(&[("a.ini", b"x = base\n")]);
        let git = |args: &[&str]| {
            std::process::Command::new("git").arg("-C").arg(dir.path())
                .args(["-c", "user.email=t@example.com", "-c", "user.name=t"]).args(args).output().unwrap().status.success()
        };
        let write = |body: &str| std::fs::write(dir.path().join("a.ini"), body).unwrap();
        assert!(git(&["checkout", "-qb", "side"]));
        write("x = side\n");
        assert!(git(&["commit", "-qam", "side"]));
        assert!(git(&["checkout", "-q", "-"]));
        write("x = main\n");
        assert!(git(&["commit", "-qam", "main"]));
        assert!(!git(&["merge", "-q", "side"]), "the merge must conflict");
        write(concat!("pass", "word = planted0value\n"));
        assert!(git(&["commit", "-qam", "resolve"]));
        write("x = clean\n");
        assert!(git(&["commit", "-qam", "clean"]));
        let checks = run(&config(dir.path().to_str().unwrap())).await;
        // the resolution is the only commit that added it
        let pw = found(&checks, ":pw");
        assert_eq!(pw.len(), 1, "{:?}", pw.iter().map(|c| &c.name).collect::<Vec<_>>());
        assert!(pw[0].name.contains(":hist:"));
    }

    /// #2382 mutant boundary: a history-only entry accepts the past value, not the same value put back.
    #[tokio::test]
    async fn a_history_only_entry_does_not_silence_the_tree() {
        let dir = repo_with(&[("a.ini", concat!("pass", "word = planted0value\n").as_bytes())]);
        let mut cfg = config(dir.path().to_str().unwrap());
        cfg.allow = vec![AllowEntry {
            reason: "accepted".into(),
            repo: shortname(dir.path().to_str().unwrap()),
            paths: vec!["a.ini".into()],
            rules: vec!["pw".into()],
            fingerprints: vec![fingerprint(concat!("pass", "word = planted0value"))],
            history_only: true,
        }];
        let checks = run(&cfg).await;
        let pw = found(&checks, ":pw");
        assert_eq!(pw.len(), 1);
        assert!(!pw[0].name.contains(":hist:"));
    }
}
