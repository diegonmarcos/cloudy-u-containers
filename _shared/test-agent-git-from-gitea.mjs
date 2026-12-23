// Tester: #2134 — the oci-apps agents' shared git tree is filled from the owner's Gitea
// (pull-mirrors over the mesh), never from github.com.
//
// THE DEFECT THIS PINS. The tree (docker volume cloud-git-tree, formerly cloud-git-gh) was meant to
// be cloned and fetched from Gitea. Three commits moved it to GitHub: 28ae1c832 (2026-09-06, the
// claude-api bootstrap set origin to GitHub because Gitea mirrors are pull-only), fdda57b02
// (2026-09-15, "git-gh": "origin is still GitHub, that is the gh in the name") and 0672504d5
// (2026-10-01, repointed origin to github.com again on a rename). The pull-only argument is about
// PUSH. _shared/engine.nix now splits the two: fetch/clone/submodule URLs naming the owner's GitHub
// account are rewritten to Gitea (insteadOf), a push to the Gitea base is rewritten upstream
// (pushInsteadOf), and each credential helper is scoped to its host.
//
// WHAT FAILS. Any declaration or script of an oci-apps agent container (claude, hermes, goose,
// am-api, disk-janitor, the dispatch scripts, the agents' own CLAUDE.md/notes) that CLONES, FETCHES,
// PULLS, adds or repoints a remote at github.com/diegonmarcos (or git@github.com:diegonmarcos), or
// runs `gh repo clone`. Lines that DECLARE the rewrite (insteadOf / pushInsteadOf) and comments are
// the only places the owner's GitHub URL may appear.
//
// MUTATION-CHECKED. The same scanner is run over mutated copies of the real files (a github clone
// injected into each kind of file, the insteadOf declaration removed, the Gitea base removed from the
// bootstrap) and every mutant must be caught; a guard that cannot fail proves nothing.
//
// Usage: node _shared/test-agent-git-from-gitea.mjs   (cwd anywhere)
import { readFileSync, readdirSync, statSync, existsSync } from "node:fs";
import { join, dirname, relative } from "node:path";
import { fileURLToPath } from "node:url";

const SHARED = dirname(fileURLToPath(import.meta.url));
const ROOT = join(SHARED, "..");
let pass = 0, fail = 0;
const check = (name, ok, detail = "") => {
  if (ok) { pass++; console.log(`PASS ${name}`); } else { fail++; console.log(`FAIL ${name}${detail ? " — " + detail : ""}`); }
};

// The oci-apps agent containers and everything that fills or documents their tree.
const SCAN = [
  "_dispatch",
  "_shared/engine.nix",
  "_shared/agent-credential.nix",
  "_shared/agent-memory.nix",
  "user-ai_cloudy-ai-claude-api/build.json",
  "user-ai_cloudy-ai-claude-api/src/compose.nix",
  "user-ai_cloudy-ai-claude-api/src/code/start.sh",
  "user-ai_cloudy-ai-claude-api/src/code/Dockerfile",
  "user-ai_cloudy-ai-claude-api/src/code/claude-config",
  "user-ai_cloudy-ai-claude-api/dist/code",
  "user-ai_cloudy-ai-agents-api/build.json",
  "user-ai_cloudy-ai-agents-api/src/compose.nix",
  "user-ai_cloudy-ai-agents-api/src/code/start.sh",
  "user-ai_cloudy-ai-agents-api/src/code/bots",
  "user-ai_cloudy-ai-agents-api/src/code/principles",
  "user-ai_hermes-agent/build.json",
  "user-ai_hermes-agent/AGENT-NOTES.md",
  "user-ai_hermes-agent/src",
  "infra-ai_am-api/build.json",
  "infra-ai_am-api/src",
  "infra-ops_disk-janitor/build.json",
  "infra-ops_disk-janitor/src",
];
const SKIP_DIR = new Set(["node_modules", ".git", "vendor", "flake.lock"]);
const TEXT = /\.(sh|mjs|js|ts|nix|json|md|yml|yaml|py|toml|tpl)$|(^|\/)(Dockerfile|CLAUDE\.md)$/;

function walk(p, out = []) {
  if (!existsSync(p)) return out;
  const st = statSync(p);
  if (st.isFile()) { if (TEXT.test(p) || /(^|\/)Dockerfile$/.test(p)) out.push(p); return out; }
  for (const e of readdirSync(p)) { if (!SKIP_DIR.has(e)) walk(join(p, e), out); }
  return out;
}

// A line that clones/fetches/pulls/adds-a-remote from the owner's GitHub.
const OWNER_URL = /(https?:\/\/(?:[^@\s/"']+@)?github\.com\/diegonmarcos\/|git@github\.com:diegonmarcos\/)/;
const FETCH_VERB = /(\bgit\b[^\n]*\b(clone|fetch|pull|submodule|ls-remote)\b|\bgit\b[^\n]*\bremote\b[^\n]*\b(add|set-url)\b|\bgh\s+repo\s+clone\b)/;
export function offenders(text) {
  const bad = [];
  text.split("\n").forEach((line, i) => {
    const t = line.trim();
    if (/^(#|\/\/|\*|<!--)/.test(t)) return;                    // comments may tell the history
    if (/insteadOf/i.test(line)) return;                        // the declared rewrite itself
    if (/\bgh\s+repo\s+clone\b/.test(line)) { bad.push([i + 1, t]); return; }
    if (OWNER_URL.test(line) && FETCH_VERB.test(line)) {
      if (/--push\b|\bpushurl\b/.test(line)) return;            // an explicit push-only URL is allowed
      bad.push([i + 1, t]);
    }
  });
  return bad;
}

const files = SCAN.flatMap((p) => walk(join(ROOT, p)));
check("F0 the scan covers the dispatch, engine and every oci-apps agent container", files.length > 20, `${files.length} files`);
for (const need of ["_dispatch/prep.sh", "_shared/engine.nix", "user-ai_cloudy-ai-claude-api/src/code/start.sh"]) {
  check(`F:${need} is scanned`, files.some((f) => f.endsWith(need)));
}
const hits = [];
for (const f of files) for (const [ln, t] of offenders(readFileSync(f, "utf8"))) hits.push(`${relative(ROOT, f)}:${ln}: ${t.slice(0, 140)}`);
check("G1 no declaration or script of an oci-apps agent clones/fetches from github.com", hits.length === 0, "\n  " + hits.join("\n  "));

// ── The declaration itself ──────────────────────────────────────────────────────────────────
const engine = readFileSync(join(SHARED, "engine.nix"), "utf8");
const start = readFileSync(join(ROOT, "user-ai_cloudy-ai-claude-api/src/code/start.sh"), "utf8");
const prep = readFileSync(join(ROOT, "_dispatch/prep.sh"), "utf8");
const bj = JSON.parse(readFileSync(join(ROOT, "user-ai_cloudy-ai-claude-api/build.json"), "utf8"));
const giteaBuild = JSON.parse(readFileSync(join(ROOT, "infra-dat_gitea/build.json"), "utf8"));

const rule = (s) => /url\.\$\{gitTreeFetchBase\}\.insteadOf"; v = "https:\/\/github\.com\/diegonmarcos\/"/.test(s)
  && /url\.\$\{gitTreeFetchBase\}\.insteadOf"; v = "git@github\.com:diegonmarcos\/"/.test(s)
  && /url\.\$\{gitTreePushBase\}\.pushInsteadOf"; v = gitTreeFetchBase/.test(s);
check("D1 engine.nix routes the owner's GitHub fetch URLs (https and ssh submodule form) to Gitea and pushes back upstream", rule(engine));
check("D1b a remote typed with the GitHub URL (https or ssh) still pushes to GitHub, never to the pull-only mirror",
  /pushInsteadOf"; v = "https:\/\/github\.com\/diegonmarcos\/"/.test(engine) && /pushInsteadOf"; v = "git@github\.com:diegonmarcos\/"/.test(engine));
check("D2 the Gitea fetch base is the mesh address of gitea (10.0.0.6:3002), declared once",
  /gitTreeFetchBase = "http:\/\/10\.0\.0\.6:3002\/diego\/";/.test(engine) && (engine.match(/gitTreeFetchBase = /g) || []).length === 1);
check("D3 the base is published to every git-tree container as AGENT_GIT_FETCH_BASE (agents, maintenance writer)",
  (engine.match(/AGENT_GIT_FETCH_BASE = gitTreeFetchBase/g) || []).length === 2);
check("D4 the GitHub push credential is scoped to github.com, the Gitea one to the mesh host, never global",
  /credential\.https:\/\/github\.com\.helper/.test(engine) && /credential\.http:\/\/10\.0\.0\.6:3002\.helper/.test(engine)
  && !/k = "credential\.helper"/.test(engine));
check("D5 bootstrap clones from ${base} (AGENT_GIT_FETCH_BASE) and never falls back to GitHub",
  /git clone \$\{extra\} "\$\{base\}\/\$\{repo\}\.git"/.test(start) && /NOT falling back to GitHub/.test(start));
check("D6 dispatch prep declares its push remote on the Gitea base and aborts without it",
  /BASE=\$\{AGENT_GIT_FETCH_BASE:-\}/.test(prep) && /URL=\$\{BASE%\/\}\/\$REPO\.git/.test(prep));
check("D7 no token in any URL: no user:token@ and no x-access-token@ form in the scanned files",
  files.every((f) => !/https?:\/\/[^\s/"']+:[^\s/"'@]+@(github\.com|10\.0\.0\.6)/.test(readFileSync(f, "utf8").replace(/\$\{?[A-Z_]+\}?/g, "VAR")) || /bootstrap-git-credentials\.sh$/.test(f)));

// every declared repo must be a Gitea mirror: the mirror policy may not exclude it
const excluded = new Set(giteaBuild.gitea?.mirror_policy?.exclude || []);
const declared = (bj.runtime?.repos || []).map((r) => r.repo);
check("D8 every runtime.repos entry is mirrored in Gitea (none is in mirror_policy.exclude)",
  declared.length >= 10 && declared.every((r) => !excluded.has(r)), JSON.stringify(declared.filter((r) => excluded.has(r))));
check("D9 the vault is not in the auto-cloned list (key audit #2122; Gitea excludes it by policy)",
  !declared.some((r) => /vault/.test(r)));
check("D10 the volume is no longer named for GitHub: engine gitTreeName has no 'gh'",
  /gitTreeName\s*=\s*"cloud-git-tree"/.test(engine));

// ── Mutants: the scanner and the declaration checks must be able to fail ───────────────────────
const mutants = [
  ["M1 a github clone injected into start.sh", () => offenders(start + '\ngit clone "https://github.com/diegonmarcos/${repo}.git" "${dir}"\n').length > 0],
  ["M2 a github remote repoint injected into start.sh", () => offenders('git -C "${dir}" remote set-url origin "https://github.com/diegonmarcos/${repo}.git"\n').length > 0],
  ["M3 a github fetch injected into prep.sh", () => offenders(prep + "\ngit -C \"$SRC\" fetch https://github.com/diegonmarcos/$REPO.git main\n").length > 0],
  ["M4 gh repo clone in an agent's instructions", () => offenders("Run `gh repo clone diegonmarcos/foo` first").length > 0],
  ["M5 a token-in-URL github clone", () => offenders("git clone https://x-access-token:$TOKEN@github.com/diegonmarcos/foo.git").length > 0],
  ["M6 an ssh-form submodule fetch", () => offenders("git submodule add git@github.com:diegonmarcos/foo.git").length > 0],
  ["M7 the insteadOf rule deleted from engine.nix", () => !rule(engine.replace(/\{ k = "url\.\$\{gitTreeFetchBase\}\.insteadOf"; v = "https:\/\/github\.com\/diegonmarcos\/"; \}/, ""))],
  ["M8 the pushInsteadOf rule deleted from engine.nix", () => !rule(engine.replace(/\{ k = "url\.\$\{gitTreePushBase\}\.pushInsteadOf"; v = gitTreeFetchBase; \}/, ""))],
  ["M8b the identity push rule deleted from engine.nix", () => !/pushInsteadOf"; v = "https:\/\/github\.com\/diegonmarcos\/"/.test(engine.replace(/\{ k = "url\.\$\{gitTreePushBase\}\.pushInsteadOf"; v = "https:\/\/github\.com\/diegonmarcos\/"; \}/, ""))],
  ["M9 the bootstrap clone pointed at github", () => offenders(start.replace('"${base}/${repo}.git" "${dir}"', '"https://github.com/diegonmarcos/${repo}.git" "${dir}"')).length > 0],
  ["M10 the vault added back to the list", () => declared.concat("cloud-me-pvt-vault").some((r) => /vault/.test(r))],
  ["M11 the declaration comment lines are NOT flagged (no false positive on history)", () => offenders("# 28ae1c832 cloned from https://github.com/diegonmarcos/x via git clone").length === 0],
  ["M12 the declared rewrite line itself is NOT flagged", () => offenders('git config url."http://g/".insteadOf "https://github.com/diegonmarcos/" # git clone').length === 0],
];
for (const [name, caught] of mutants) check(name + " is caught", caught());

console.log(`\n${pass} PASS, ${fail} FAIL`);
// The Gitea host's helper list is reset before the scoped helper: any helper from a config file would otherwise
// answer first with the wrong credential.
{
  const engine = readFileSync(join(SHARED, "engine.nix"), "utf8");
  const keys = [...engine.matchAll(/\{ k = "credential\.http:\/\/10\.0\.0\.6:3002\.helper"; v = ([^;]+); \}/g)].map((m) => m[1]);
  check("H1 the Gitea helper list is reset, then the scoped helper", JSON.stringify(keys) === JSON.stringify(['""', "giteaCredentialHelper"]), keys.join(","));
}

console.log(fail ? "NOT GREEN" : "ALL GREEN");
process.exit(fail ? 1 : 0);
