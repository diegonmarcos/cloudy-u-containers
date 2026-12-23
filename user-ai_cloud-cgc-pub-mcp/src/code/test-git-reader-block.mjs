// #2239 D2-alt (Fable Dedupe cond 5 (ii)): the readers of the octocode_repos partial clones never
// open a git transport, so a dropped history blob fails the read instead of being fetched lazily.
//   A. compose.nix (EVALUATED): both MCPs and the index/reindex jobs carry exactly
//      build.json runtime.octocode.git_reader_env, merged last.
//   B. the reader code: the only transport verb is reindex.sh's `git pull`, gated by OCTOCODE_PULL,
//      which every job declares "0". A new fetch/clone/pull/ls-remote/submodule/lfs call turns this red.
//   C. real git: a blob:none clone with a file:// promisor. With the block a missing blob is refused
//      with no upload-pack (GIT_TRACE=1) and stays missing, even under a repo-level
//      protocol.file.allow=always; without it (control) the same read fetches the blob.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const SVC = join(HERE, "../..");
const BJ = JSON.parse(readFileSync(join(SVC, "build.json"), "utf8"));
const OCT = BJ.runtime.octocode;
let failed = 0;
const check = (n, c, d = "") => c ? console.log(`PASS  ${n}`) : (failed++, console.log(`FAIL  ${n}${d ? "  — " + d : ""}`));

const WANT = { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "protocol.allow", GIT_CONFIG_VALUE_0: "never", GIT_ALLOW_PROTOCOL: "none" };
check("A0 build.json declares git_reader_env exactly (protocol.allow=never in the command scope + GIT_ALLOW_PROTOCOL=none)",
  JSON.stringify(OCT.git_reader_env) === JSON.stringify(WANT), JSON.stringify(OCT.git_reader_env));

// ── A. compose.nix, evaluated ───────────────────────────────────────────────
let nixOk = true;
try { execFileSync("nix-instantiate", ["--version"], { stdio: "pipe" }); } catch { nixOk = false; }
check("A1 nix-instantiate is available (this tester EVALUATES compose.nix)", nixOk);
if (nixOk) {
  const expr = `let b = builtins.fromJSON (builtins.readFile ./build.json);
    c = { services = { "cloud-cgc-pub-mcp" = { ip = "10.0.0.6"; }; ntfy = { ip = "10.0.0.6"; ports = { app = 8090; }; }; }; };
    in (import ./src/compose.nix { buildJson = b; container = c; }).services`;
  const svcs = JSON.parse(execFileSync("nix-instantiate", ["--eval", "--strict", "--json", "--expr", expr],
    { cwd: SVC, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }));
  const pub = BJ.containers.app.container_name, pvt = BJ.containers.pvt.container_name;
  const readers = [pub, pvt, `${pub}-index`, `${pub}-reindex`];
  for (const r of readers) {
    const env = svcs[r]?.environment ?? {};
    check(`A2 ${r} carries the transport block`, Object.entries(WANT).every(([k, v]) => env[k] === v),
      JSON.stringify(Object.fromEntries(Object.keys(WANT).map((k) => [k, env[k]]))));
    check(`A3 ${r} sets no GIT_CONFIG_KEY_1.. (the count stays 1) and no lazy-fetch opt-in`,
      !Object.keys(env).some((k) => /^GIT_CONFIG_(KEY|VALUE)_[1-9]/.test(k)) && env.GIT_NO_LAZY_FETCH !== "0");
  }
  for (const r of [`${pub}-index`, `${pub}-reindex`])
    check(`A4 ${r} declares OCTOCODE_PULL=0 (reindex.sh's pull path stays off)`, svcs[r]?.environment?.OCTOCODE_PULL === "0");
  // Every service mounting the repos volume is a reader and must carry the block.
  const mountsRepos = (s) => (s.volumes ?? []).some((v) => typeof v === "string" ? v.split(":")[0] === OCT.repos_volume : v.source === OCT.repos_volume);
  const unblocked = Object.entries(svcs).filter(([, s]) => mountsRepos(s) && s.environment?.GIT_ALLOW_PROTOCOL !== "none").map(([n]) => n);
  check("A5 no service mounting octocode_repos lacks the block", unblocked.length === 0, unblocked.join(","));
}

// ── B. the reader code opens no transport ──────────────────────────────────
const VERB = /\bgit\b[^\n]{0,60}?\b(fetch|clone|pull|ls-remote|submodule\s+update|lfs|remote\s+update)\b|["'](fetch|clone|pull|ls-remote|lfs)["']\s*[,\]]|isomorphic-git|nodegit|simple-git|libgit2|pygit2|dulwich/;
const hits = [];
const walk = (d) => {
  for (const e of readdirSync(d, { withFileTypes: true })) {
    if (["node_modules", ".git", "dist"].includes(e.name)) continue;
    const p = join(d, e.name);
    if (e.isDirectory()) { walk(p); continue; }
    if (!/\.(sh|ts|mjs|js|py)$/.test(e.name) || /^test-/.test(e.name) || statSync(p).size > 2e6) continue;
    readFileSync(p, "utf8").split("\n").forEach((l, i) => {
      if (/^\s*(#|\/\/|\*)/.test(l)) return;
      if (VERB.test(l)) hits.push(`${p.slice(HERE.length + 1)}:${i + 1}`);
    });
  }
};
walk(HERE);
const reindex = readFileSync(join(HERE, "reindex.sh"), "utf8").split("\n");
const pullAt = reindex.findIndex((l) => /git -C "\$d" pull --ff-only/.test(l));
check("B1 the only transport call in the reader code is reindex.sh's gated pull",
  hits.length === 1 && hits[0] === `reindex.sh:${pullAt + 1}`, hits.join(", "));
const gateAt = reindex.findIndex((l) => /^\s*if \[ "\$PULL" = "1" \]/.test(l));
check("B2 ... gated by PULL, which defaults to 0", gateAt > 0 && gateAt < pullAt && pullAt - gateAt <= 3 && reindex.some((l) => /^PULL="\$\{OCTOCODE_PULL:-0\}"/.test(l)));
check("B3 ... with the Fable note at the pull (incompatible with the block, ops_git-sync's job, needs Fable/owner)",
  reindex.slice(gateAt, pullAt).some((l) => /#2239: OCTOCODE_PULL=1 is incompatible with the partial-clone transport block; updating clones is ops_git-sync's job only\. Enabling it needs Fable\/owner\./.test(l)));
// The real gated block of reindex.sh, run as written (from its `if` to its closing `fi`).
const endAt = reindex.findIndex((l, i) => i > pullAt && /^  fi$/.test(l));
const PULL_BLOCK = reindex.slice(gateAt, endAt + 1).join("\n");

// ── C. real git: the block refuses the lazy fetch ──────────────────────────
const base = mkdtempSync(join(tmpdir(), "git-reader-block-"));
const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")));
const ENV0 = { ...cleanEnv, HOME: base, GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" };
const g = (args, env = {}, cwd = base) => spawnSync("git", args, { cwd, env: { ...ENV0, ...env }, encoding: "utf8" });
const must = (args, cwd = base) => { const r = g(args, {}, cwd); if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`); return r.stdout.trim(); };
const ID = ["-c", "user.email=a@b", "-c", "user.name=n", "-c", "init.defaultBranch=main"];
must([...ID, "init", "-q", "src"]);
const src = join(base, "src");
must([...ID, "-C", src, "config", "uploadpack.allowFilter", "true"]);
must([...ID, "-C", src, "config", "uploadpack.allowAnySHA1InWant", "true"]);
spawnSync("sh", ["-c", "echo old > f && git add f && git -c user.email=a@b -c user.name=n commit -qm 1 && echo new > f && git -c user.email=a@b -c user.name=n commit -qam 2"], { cwd: src, env: ENV0 });
const oldBlob = must(["-C", src, "rev-parse", "HEAD~1:f"]);
const fresh = (name) => {
  const d = join(base, name);
  must(["-c", "protocol.file.allow=always", "clone", "-q", "--filter=blob:none", `file://${src}`, d]);
  const miss = g(["-C", d, "rev-list", "--objects", "--all", "--missing=print"], { GIT_NO_LAZY_FETCH: "1", ...WANT });
  return { d, missing: miss.stdout.split("\n").some((l) => l === `?${oldBlob}`) };
};
const read = (d, env) => g(["-C", d, "cat-file", "-p", oldBlob], { GIT_TRACE: "1", ...env });
const stillMissing = (d) => g(["-C", d, "rev-list", "--objects", "--all", "--missing=print"], WANT).stdout.split("\n").includes(`?${oldBlob}`);

const a = fresh("blocked");
check("C0 fixture: the history blob is missing from the blob:none clone", a.missing);
const ra = read(a.d, WANT);
check("C1 with the block, reading a missing blob fails", ra.status !== 0, ra.stdout);
check("C2 ... GIT_TRACE shows no upload-pack / fetch-pack spawned", !/upload-pack|fetch-pack/.test(ra.stderr), ra.stderr.slice(-400));
check("C3 ... and the blob is still missing afterwards", stillMissing(a.d));

const b = fresh("override");
must(["-C", b.d, "config", "protocol.file.allow", "always"]);
const rb = read(b.d, WANT);
check("C4 a repo-level protocol.file.allow=always does NOT loosen the block (GIT_ALLOW_PROTOCOL=none)",
  rb.status !== 0 && !/upload-pack|fetch-pack/.test(rb.stderr) && stillMissing(b.d), rb.stderr.slice(-400));

const c = fresh("onlycount");
must(["-C", c.d, "config", "protocol.file.allow", "always"]);
const { GIT_ALLOW_PROTOCOL: _drop, ...countOnly } = WANT;
const rc = read(c.d, countOnly);
check("C5 why both: protocol.allow=never alone IS overridden by the repo config (blob fetched)", rc.status === 0 && rc.stdout.trim() === "old", rc.stderr.slice(-300));

const d = fresh("control");
const rd = read(d.d, {});
check("C6 control: without the block the same read lazily fetches the blob (the fixture is not vacuous)",
  rd.status === 0 && rd.stdout.trim() === "old" && /upload-pack|fetch-pack|remote/.test(rd.stderr), rd.stderr.slice(-300));

// C7-C9 Fable cond (a): OCTOCODE_PULL=1 under the block is refused with no connection and the job FAILS LOUDLY.
{
  const e = fresh("pulljob");
  spawnSync("sh", ["-c", "echo newer > f && git -c user.email=a@b -c user.name=n commit -qam 3"], { cwd: src, env: ENV0 });
  const head0 = must(["-C", e.d, "rev-parse", "HEAD"]);
  const job = (pull, env) => spawnSync("sh", ["-c", `set -eu\n${PULL_BLOCK}\necho INDEXING`], { cwd: base, encoding: "utf8",
    env: { ...ENV0, ...env, GIT_TRACE: "1", PULL: pull, d: e.d, repo: "fixture" } });
  const on = job("1", WANT);
  check("C7 OCTOCODE_PULL=1 under the block: the job exits non-zero before indexing, with a FATAL line",
    on.status === 3 && !/INDEXING/.test(on.stdout) && /\[reindex\] FATAL: pull fixture refused/.test(on.stderr), `${on.status} ${on.stderr.slice(-300)}`);
  check("C8 ... GIT_TRACE shows no upload-pack / fetch-pack, and the clone did not move", !/upload-pack|fetch-pack/.test(on.stderr) && must(["-C", e.d, "rev-parse", "HEAD"]) === head0, on.stderr.slice(-300));
  const off = job("0", WANT);
  check("C9 OCTOCODE_PULL=0 (declared): the block is a no-op and indexing proceeds", off.status === 0 && /INDEXING/.test(off.stdout), off.stderr.slice(-200));
  const ctl = job("1", {});
  check("C10 control: OCTOCODE_PULL=1 without the block really pulls (the C7 failure is the block's doing)",
    ctl.status === 0 && /INDEXING/.test(ctl.stdout) && must(["-C", e.d, "rev-parse", "HEAD"]) !== head0, ctl.stderr.slice(-300));
}

console.log(`\n${failed ? "FAILED" : "OK"}: ${failed} failed`);
process.exit(failed ? 1 : 0);
