// Tester: ticket #2423 — the agent-tree checkout of the assets repo has no b-Media.
//
// cloudy_db_assets-cdn tracks b-Media (kept: the public URL alias) beside b_Media with identical blobs. The agent
// tree must not materialise b-Media: build.json declares sparse_exclude, bootstrap_repos applies it, to a new
// clone and to the full checkout that already exists. Runs start.sh's own bootstrap_repos against scratch mirrors
// with the DECLARED entry. Mutant: the same entry without sparse_exclude leaves b-Media present and goes red.
//
// Usage: node test-git-tree-sparse.mjs   (cwd = <repo>/user-ai_cloudy-ai-claude-api/src/code)
import { readFileSync, mkdtempSync, existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";

let pass = 0, fail = 0;
const check = (name, cond, detail = "") => {
  if (cond) { pass++; console.log(`PASS ${name}`); }
  else { fail++; console.error(`FAIL ${name}${detail ? ` — ${detail}` : ""}`); }
};

const build = JSON.parse(readFileSync("../../build.json", "utf8"));
const fn = readFileSync("start.sh", "utf8").match(/^bootstrap_repos\(\) \{[\s\S]*?^\}$/m)?.[0];
const entry = build.runtime.repos.find((r) => r.repo === "cloudy_db_assets-cdn");
check("D1 the assets repo declares sparse_exclude b-Media", !!entry?.sparse_exclude?.includes("b-Media"), JSON.stringify(entry));
check("D2 b_Media is never excluded", !entry?.sparse_exclude?.includes("b_Media"));

const dir = entry.dir || entry.repo;
const FILES = ["b-Media/a/photo.jpg", "b_Media/a/photo.jpg", "index.json"];

// returns the state of the tree after one or more boots. existing=true: a full checkout is already there.
function boot(decl, existing) {
  const home = mkdtempSync(join(tmpdir(), "sparse2423-"));
  const sh = `set -e; export HOME="${home}"; mkdir -p "$HOME/mirror" "$HOME/git"; cd "$HOME";
    git init -q --bare -b main mirror/${decl.repo}.git; git clone -q mirror/${decl.repo}.git seed 2>/dev/null; cd seed;
    for f in ${FILES.join(" ")}; do mkdir -p "$(dirname "$f")"; echo x > "$f"; done;
    git add -A; git -c user.email=a@b -c user.name=n commit -q -m seed; git push -q origin HEAD:refs/heads/main; cd "$HOME";
    ${existing ? `git clone -q "file://$HOME/mirror/${decl.repo}.git" git/${dir}; test -e git/${dir}/b-Media/a/photo.jpg;` : ""}
    ${fn}
    bootstrap_repos; bootstrap_repos`;
  const r = spawnSync("bash", ["-c", sh], { encoding: "utf8",
    env: { ...process.env, HOME: home, GIT_ALLOW_PROTOCOL: "file", AGENT_GIT_FETCH_BASE: "file://" + home + "/mirror",
      BRIDGE_BOOTSTRAP_REPOS: JSON.stringify([decl]) } });
  const co = join(home, "git", dir);
  const git = (...a) => spawnSync("git", ["-C", co, ...a], { encoding: "utf8" }).stdout.trim();
  const state = { status: r.status, stderr: (r.stderr || "").slice(-500),
    bDash: existsSync(join(co, "b-Media")),
    kept: existsSync(join(co, "b_Media/a/photo.jpg")) && existsSync(join(co, "index.json")),
    dirty: git("status", "--porcelain"),
    tracked: git("ls-files", "b-Media") };
  rmSync(home, { recursive: true, force: true });
  return state;
}
const green = (s) => s.status === 0 && !s.bDash && s.kept;

for (const existing of [false, true]) {
  const tag = existing ? "existing full checkout" : "new clone";
  const s = boot(entry, existing);
  check(`S ${tag}: no b-Media in the agent tree, everything else present`, green(s), JSON.stringify(s));
  check(`S ${tag}: the tree stays clean and b-Media stays tracked`, s.dirty === "" && s.tracked === "b-Media/a/photo.jpg", JSON.stringify(s));
  const { sparse_exclude, ...mutant } = entry;
  const m = boot(mutant, existing);
  check(`M ${tag}: mutant without sparse_exclude has b-Media present and goes red`, m.status === 0 && m.bDash && !green(m), JSON.stringify(m));
}

console.log(`\n${pass} PASS, ${fail} FAIL`);
if (fail > 0) { console.error("NOT GREEN"); process.exit(1); }
console.log("ALL GREEN");
