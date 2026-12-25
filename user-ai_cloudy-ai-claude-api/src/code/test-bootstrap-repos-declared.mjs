// Tester: ticket #557 — what lands in the shared agent tree must be DECLARED.
//
// The bootstrap used to be a hardcoded shell loop naming four repos:
//   for repo in cloud-infra cloud-u-containers cloud-u-android cloud-u-linux
// while the live tree held seven. Three (cloud-data, cloud-me-pvt-my-ai,
// cloud-vault) had been cloned by hand and would have vanished on the next
// volume recreate, and the whole `front` family was missing entirely — so every
// agent asked to touch a front project was working blind, which is the failure
// shape where a missing tree produces confident answers about a DIFFERENT repo
// rather than an honest "not here".
//
// A second list is the defect, not the four names. These assertions hold the
// ONE declaration (build.json runtime.repos) as the only source, and fail if a
// literal repo loop comes back into the shell.
//
// Usage: node test-bootstrap-repos-declared.mjs   (cwd = <repo>/user-ai_cloudy-ai-claude-api/src/code)
import { readFileSync, mkdtempSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";

let pass = 0;
let fail = 0;
const check = (name, cond, detail = "") => {
  if (cond) { pass++; console.log(`PASS ${name}`); }
  else { fail++; console.error(`FAIL ${name}${detail ? ` — ${detail}` : ""}`); }
};

const here = process.cwd();                                  // .../src/code
const build = JSON.parse(readFileSync(join(here, "../../build.json"), "utf8"));
const compose = readFileSync(join(here, "../compose.nix"), "utf8");
// M1 (#2442) re-runs this file with a github.com clone planted in start.sh: G4 must turn the run red.
const MUTANT = process.env.BOOTSTRAP_TEST_MUTANT === "1";
const start = readFileSync(join(here, "start.sh"), "utf8")
  + (MUTANT ? "\ngit clone https://github.com/diegonmarcos/x.git\n" : "");

const repos = build?.runtime?.repos;

// ── D: the declaration ───────────────────────────────────────────────────────
check("D1 build.json declares runtime.repos as a non-empty array",
  Array.isArray(repos) && repos.length > 0, JSON.stringify(repos));
check("D2 every entry names a repo",
  repos.every((r) => typeof r.repo === "string" && r.repo.length > 0),
  JSON.stringify(repos));

const names = new Set(repos.map((r) => r.repo));
// #2239 step (a): an upstream rename kept in place is declared repo=<current>, dir=<old>,
// renamed_from=[<old>]. A pinned old name is satisfied ONLY by that exact shape (dir AND
// renamed_from both name it), never by a dir alone.
const byName = (n) => repos.find((r) => r.repo === n)
  || repos.find((r) => r.dir === n && (r.renamed_from || []).includes(n));
const declared = (n) => !!byName(n);
const dirs = repos.map((r) => r.dir || r.repo);
check("D3 no duplicate checkout directories", new Set(dirs).size === dirs.length,
  JSON.stringify(dirs));

// ── F: the front family, which is the whole point of the ticket ──────────────
// Sourced from front/repos.json, the front registry index — these are its five
// members plus the index itself (GitHub repo `front`, formerly `ffront`). Pinned by name so a reshuffle cannot silently
// drop one and leave agents blind to that project again.
const FRONT = [
  "front",
  "diegonmarcos.github.io",
  "front-assets-cdn",
  "front-data",
  "front-galaxy-gaia",
  "front-unity",
];
for (const f of FRONT) {
  check(`F:${f} is declared`, declared(f), `runtime.repos has no "${f}"`);
}

// front members are checked out as front-<thing>; the site repo is the one whose
// GitHub name does not follow that, so it carries an explicit dir.
const site = repos.find((r) => r.repo === "diegonmarcos.github.io");
check("F7 diegonmarcos.github.io checks out as front-diegonmarcos (front/repos.json)",
  site?.dir === "front-diegonmarcos", JSON.stringify(site));

// ── R: #731 upstream rename ffront -> front ─────────────────────────────────
// The index repo was renamed on GitHub. The live tree holds ~/git/ffront, so the
// declaration must say so, or bootstrap clones a SECOND copy as ~/git/front and
// the stale ffront checkout lingers beside it.
const front = repos.find((r) => r.repo === "front");
check("R1 front declares renamed_from [\"ffront\"]",
  Array.isArray(front?.renamed_from) && front.renamed_from.includes("ffront"), JSON.stringify(front));
check("R2 the old name is no longer declared as its own repo", !names.has("ffront"));

// R3 behaviour, not text: run start.sh's own bootstrap_repos against a scratch
// HOME holding an old-name checkout, and require it to be MOVED and repointed.
{
  const fn = start.match(/^bootstrap_repos\(\) \{[\s\S]*?^\}$/m)?.[0];
  check("R3a start.sh defines bootstrap_repos", !!fn);
  const home = mkdtempSync(join(tmpdir(), "boot731-"));
  const sh = `set -e; mkdir -p "$HOME/git/ffront"; cd "$HOME/git/ffront"; git init -q .;
    git remote add origin https://github.com/diegonmarcos/ffront.git;
    git remote add gitea http://10.0.0.6:3002/diego/ffront.git; cd /;
    ${fn}
    bootstrap_repos; git -C "$HOME/git/front" remote get-url origin; git -C "$HOME/git/front" remote | tr '\\n' ' '`;
  const r = spawnSync("bash", ["-c", sh], { encoding: "utf8",
    // GIT_ALLOW_PROTOCOL=file: a fallback clone from GitHub must not be able to fake a pass.
    env: { ...process.env, HOME: home, GIT_ALLOW_PROTOCOL: "file", AGENT_GIT_FETCH_BASE: "file:///nonexistent/gitea", BRIDGE_BOOTSTRAP_REPOS: JSON.stringify([{ repo: "front", renamed_from: ["ffront"] }]) } });
  const out = (r.stdout || "").trim().split("\n");
  check("R3b the old-name checkout is moved to the declared dir",
    r.status === 0 && existsSync(join(home, "git/front/.git")) && !existsSync(join(home, "git/ffront")),
    `status=${r.status} stderr=${(r.stderr || "").slice(-400)}`);
  check("R3c origin is repointed at the new name, on GITEA (#2134)", out.includes("file:///nonexistent/gitea/front.git"), JSON.stringify(out));
  check("R3d the redundant push-disabled gitea remote is dropped and nothing points at github.com", !(out[1] || "").includes("gitea") && !out.join(" ").includes("github.com"), JSON.stringify(out));
}

// ── C: the pre-#557 repos are still declared ─────────────────────────────────
// Including the three that were only ever cloned by hand. Dropping one here
// would delete it from the tree on the next volume recreate, silently.
for (const r of ["cloud-infra", "cloud-u-containers", "cloud-u-android", "cloud-u-linux",
                 "cloud-me-pvt-data", "cloud-me-pvt-my-ai"]) {
  // #2172: a repo renamed on GitHub is declared under its new name (renamed_from keeps the old one): accept both.
  const alias = r === "cloud-me-pvt-data" ? "cloud-me_data" : r;
  check(`C:${r} is declared`, declared(r) || names.has(alias), `runtime.repos has no "${r}" (nor "${alias}")`);
}
// #2134: the vault is NOT bootstrapped into the shared tree. The key audit (#2122) recommended
// that the claude-api container stop cloning the plaintext-heavy vault, and the Gitea mirror
// policy excludes it on purpose (infra-dat_gitea mirror_policy.exclude), so there is no Gitea
// source to clone from and GitHub is never a fallback.
check("C-vault the vault is not in runtime.repos (no Gitea mirror exists, key audit #2122)",
  !repos.some((r) => /vault/.test(r.repo) || /vault/.test(r.dir || "")), JSON.stringify(repos.filter((r) => /vault/.test(r.repo))));
check("C8 cloud-infra clones with submodules (a_solutions is empty without it)",
  byName("cloud-infra")?.submodules === true);

// ── W: the wiring, so the declaration is not decorative ──────────────────────
check("W1 compose.nix emits the declaration as BRIDGE_BOOTSTRAP_REPOS",
  /BRIDGE_BOOTSTRAP_REPOS\s*=\s*builtins\.toJSON rt\.repos/.test(compose),
  "compose.nix does not pass runtime.repos through");
check("W2 compose.nix takes no `or` fallback (absence must fail eval, not mean nothing)",
  !/BRIDGE_BOOTSTRAP_REPOS[^;]*\bor\b/.test(compose),
  "a fallback would be a second declaration of what to clone");
check("W3 start.sh reads BRIDGE_BOOTSTRAP_REPOS",
  /BRIDGE_BOOTSTRAP_REPOS/.test(start), "start.sh ignores the declaration");

// The regression guard: no literal repo list may return to the shell.
const literalLoop = /for\s+repo\s+in\s+[a-z][\w.-]*\s+[a-z][\w.-]*/.test(start);
check("W4 start.sh has NO hardcoded repo loop", !literalLoop,
  "a literal `for repo in <names>` is back in start.sh — that is the second declaration #557 removed");

// An unreadable or empty declaration must be LOUD, not a silent empty ~/git.
check("W5 an empty/unreadable declaration is reported as an ERROR",
  /NO repos bootstrapped/.test(start),
  "start.sh can end up with zero repos without saying so");

// ── N: #2239 no declared clone points at a retired or superseded name ───────
// Step (a) of the dedupe: the agent clones' origin moves to the CURRENT GitHub name before
// D1 retires the old-name Gitea mirrors. An in-place rename keeps its dir, so the old name
// must appear only as dir/renamed_from, never as the repo the origin is built from.
const RENAMED = { "cloud-infra": "cloudy-t-infra", "cloud-u-containers": "cloudy-u-containers",
  "cloud-u-android": "cloudy-u-android", "cloud-u-linux": "cloudy-u-linux",
  "front-assets-cdn": "cloudy_db_assets-cdn", "front-data": "z-archived_front-data" };
for (const [old, cur] of Object.entries(RENAMED)) {
  const e = byName(old);
  check(`N1:${old} is declared as ${cur}, kept in dir ${old}`,
    e?.repo === cur && (e?.dir || e?.repo) === old && (e?.renamed_from || []).includes(old), JSON.stringify(e));
}
{
  let retired = {};
  try {
    retired = JSON.parse(readFileSync(join(here, "../../../infra-dat_gitea/build.json"), "utf8"))
      ?.gitea?.mirror_policy?.retire_duplicates || {};
  } catch { retired = null; }
  check("N2a the gitea retire_duplicates declaration is readable", retired !== null);
  const hit = repos.filter((r) => retired && Object.prototype.hasOwnProperty.call(retired, r.repo.toLowerCase()));
  check("N2 no runtime.repos entry clones or fetches a name retired by gitea mirror_policy.retire_duplicates",
    hit.length === 0, JSON.stringify(hit));
}
// R4 behaviour: an in-place rename (dir == renamed_from) is NOT moved, NOT re-cloned, and its
// origin is repointed to the current-name mirror. A marker file proves the checkout is the same one.
{
  const fn = start.match(/^bootstrap_repos\(\) \{[\s\S]*?^\}$/m)?.[0];
  const home = mkdtempSync(join(tmpdir(), "boot2239-"));
  const sh = `set -e; mkdir -p "$HOME/mirror" "$HOME/git"; git init -q --bare "$HOME/mirror/cloudy-x.git";
    cd "$HOME/git"; git init -q cloud-x; git -C cloud-x remote add origin https://github.com/diegonmarcos/cloud-x.git;
    echo keep > cloud-x/UNPUSHED-WORK; ino=$(stat -c %i cloud-x); cd /;
    ${fn}
    bootstrap_repos; echo "$ino"; stat -c %i "$HOME/git/cloud-x"; git -C "$HOME/git/cloud-x" remote get-url origin; cat "$HOME/git/cloud-x/UNPUSHED-WORK"; ls "$HOME/git" | tr '\\n' ' '`;
  const r = spawnSync("bash", ["-c", sh], { encoding: "utf8",
    env: { ...process.env, HOME: home, GIT_ALLOW_PROTOCOL: "file", AGENT_GIT_FETCH_BASE: "file://" + home + "/mirror",
      BRIDGE_BOOTSTRAP_REPOS: JSON.stringify([{ repo: "cloudy-x", dir: "cloud-x", renamed_from: ["cloud-x"] }]) } });
  const o = (r.stdout || "").trim().split("\n");
  check("R4a an in-place rename keeps the SAME checkout (same inode, local work intact, no second clone)",
    r.status === 0 && o[0] && o[0] === o[1] && o[3] === "keep" && !/cloudy-x /.test(o[4] || ""), `status=${r.status} ${JSON.stringify(o)} ${(r.stderr || "").slice(-300)}`);
  check("R4b ...and its origin is repointed to the CURRENT-name Gitea mirror",
    (o[2] || "") === "file://" + home + "/mirror/cloudy-x.git", JSON.stringify(o));
  check("R4c ...without the 'both exist' warning firing on itself",
    !/both cloud-x and cloud-x exist/.test(r.stderr || ""), (r.stderr || "").slice(-300));
}

// ── G: #2134 clone/fetch comes from Gitea, behaviourally ─────────────────────
{
  const fn = start.match(/^bootstrap_repos\(\) \{[\s\S]*?^\}$/m)?.[0];
  const home = mkdtempSync(join(tmpdir(), "boot2134-"));
  const sh = `set -e; export HOME="${home}"; mkdir -p "$HOME/mirror"; cd "$HOME";
    git init -q --bare -b main mirror/demo.git; git clone -q mirror/demo.git seed 2>/dev/null; cd seed;
    git -c user.email=a@b -c user.name=n commit -q --allow-empty -m seed; git push -q origin HEAD:refs/heads/main; cd "$HOME";
    mkdir -p git/old; git -C "$HOME/git/old" init -q; git -C "$HOME/git/old" remote add origin https://github.com/diegonmarcos/old.git; git -C "$HOME/git/old" remote add gitea http://10.0.0.6:3002/diego/old.git;
    git init -q --bare mirror/old.git;
    ${fn}
    bootstrap_repos; git -C "$HOME/git/demo" remote get-url origin; git -C "$HOME/git/old" remote get-url origin; git -C "$HOME/git/old" remote | tr '\\n' ' '`;
  const r = spawnSync("bash", ["-c", sh], { encoding: "utf8",
    env: { ...process.env, HOME: home, GIT_ALLOW_PROTOCOL: "file", AGENT_GIT_FETCH_BASE: "file://" + home + "/mirror",
      BRIDGE_BOOTSTRAP_REPOS: JSON.stringify([{ repo: "demo" }, { repo: "old" }]) } });
  const o = (r.stdout || "").trim().split("\n");
  check("G1 a fresh repo is cloned from the Gitea base and origin is that URL",
    r.status === 0 && existsSync(join(home, "git/demo/.git")) && (o[0] || "") === "file://" + home + "/mirror/demo.git", `status=${r.status} ${JSON.stringify(o)} ${(r.stderr||"").slice(-300)}`);
  check("G2 an old GitHub-origin checkout is migrated to the Gitea URL and loses the redundant gitea remote",
    (o[1] || "") === "file://" + home + "/mirror/old.git" && !(o[2] || "").includes("gitea"), JSON.stringify(o));
  const bad = spawnSync("bash", ["-c", `${fn}\ncd "${home}"; rm -rf git/nomirror; bootstrap_repos`], { encoding: "utf8",
    env: { ...process.env, HOME: home, GIT_ALLOW_PROTOCOL: "file", AGENT_GIT_FETCH_BASE: "file://" + home + "/mirror",
      BRIDGE_BOOTSTRAP_REPOS: JSON.stringify([{ repo: "nomirror" }]) } });
  check("G3 a repo with no Gitea mirror FAILS loudly and is NOT fetched from GitHub",
    !existsSync(join(home, "git/nomirror")) && /NOT falling back to GitHub/.test(bad.stderr || ""), (bad.stderr || "").slice(-300));
  check("G4 start.sh clones nothing from github.com", !/git clone[^\n]*github\.com/.test(start) && !/set-url[^\n]*github\.com/.test(start));
  check("G5 the dispatch shims and the orchestrator cwd are declared by the bootstrap (a volume purge cannot lose them)",
    existsSync(join(home, "git/_dispatch/prep.sh")) && existsSync(join(home, "git/_dispatch/run.sh")) && existsSync(join(home, "git/_work/orchestrator")),
    JSON.stringify(r.stderr).slice(-200));
}

if (!MUTANT) {
  const m = spawnSync(process.execPath, [process.argv[1]], { encoding: "utf8", env: { ...process.env, BOOTSTRAP_TEST_MUTANT: "1" } });
  check("M1 a failing G check turns the run red", m.status === 1 && /^FAIL G4 /m.test(m.stderr || ""),
    `status=${m.status} ${(m.stderr || "").slice(-300)}`);
}

console.log(`\n${pass} PASS, ${fail} FAIL`);
if (fail > 0) { console.error("NOT GREEN"); process.exit(1); }
console.log("ALL GREEN");
