// Tester: #2170 / #359 — the agent token cut-over is a secret change only.
//
// 1. GH_FLEET_TOKEN is read first by every holder, GH_TOKEN only while it is absent:
//    the engine's git credential helper, the start.sh of cloudy-ai-claude-api and cloudy-ai-agents-api (gh reads
//    GH_TOKEN by name), and hermes-agent's bootstrap-git-credentials.sh. Each is RUN, with the real source text
//    extracted from the file, never compared by regex alone.
// 2. The vault repo is not on the agent token: not in runtime.repos, and the distribution workflow refuses a
//    token that can reach it.
// 3. The distribution workflow (.github/workflows/fleet-token-distribute.yml): its gate step and its sops edit
//    step are RUN against stub curl / sops / git. The stub sops "encrypts" (base64) so a plaintext leak shows.
//
// Run: node _shared/test-fleet-token.mjs   (needs bash, jq, node). Prints PASS/FAIL, never a token.
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, existsSync, readdirSync, chmodSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const rd = (p) => readFileSync(join(ROOT, p), "utf8");
let pass = 0, fail = 0;
const check = (n, c, d = "") => c ? (pass++, console.log(`PASS ${n}`)) : (fail++, console.error(`FAIL ${n}${d ? ` — ${d}` : ""}`));

const T = mkdtempSync(join(tmpdir(), "fleet-token-"));
process.on("exit", () => { try { rmSync(T, { recursive: true, force: true }); } catch {} });
const CLASSIC = "classic-tok-2170-AAAA", FLEET = "fleet-tok-2170-BBBB";
const sh = (script, env = {}, opts = {}) => spawnSync("bash", ["-c", script], {
  env: { PATH: process.env.PATH, HOME: T, ...env }, encoding: "utf8", ...opts });
// `::add-mask::<v>` is the runner's own masking command (consumed by the runner, never shown); everything else must be clean.
const visible = (r) => (r.stdout + r.stderr).split("\n").filter((l) => !l.startsWith("::add-mask::")).join("\n");
const leaks = (r) => visible(r).includes(CLASSIC) || visible(r).includes(FLEET);

// ── 1a. the engine's git credential helper ──────────────────────────────────
const engine = rd("_shared/engine.nix");
const hm = /gitCredentialHelper\s*=\s*\n?\s*"((?:[^"\\]|\\.)*)"\s*;/.exec(engine);
check("A0 engine.nix binds gitCredentialHelper once", !!hm);
// nix: \" -> ", \$ -> $ ; compose: $$ -> $  (what the container sees)
const helper = (hm?.[1] ?? "").replace(/\\"/g, '"').replace(/\\\$/g, "$").replace(/\$\$/g, "$").replace(/^!/, "");
const helperOut = (env) => sh(`${helper}`, env).stdout.replace(/\n/g, "|");
check("A1 helper: both set -> the fleet token", helperOut({ GH_FLEET_TOKEN: FLEET, GH_TOKEN: CLASSIC }) === `username=x-access-token|password=${FLEET}|`);
check("A2 helper: only GH_TOKEN -> falls back to it", helperOut({ GH_TOKEN: CLASSIC }) === `username=x-access-token|password=${CLASSIC}|`);
check("A3 helper: empty GH_FLEET_TOKEN counts as absent", helperOut({ GH_FLEET_TOKEN: "", GH_TOKEN: CLASSIC }) === `username=x-access-token|password=${CLASSIC}|`);

// ── 1b. start.sh of the two claude/goose holders (gh reads GH_TOKEN by name) ─
for (const svc of ["user-ai_cloudy-ai-claude-api", "user-ai_cloudy-ai-agents-api"]) {
  const s = rd(`${svc}/src/code/start.sh`);
  const m = /^if \[ -n "\$\{GH_FLEET_TOKEN:-\}" \]; then export GH_TOKEN="\$\{GH_FLEET_TOKEN\}"; fi$/m.exec(s);
  check(`B0 ${svc}/start.sh exports GH_TOKEN from GH_FLEET_TOKEN`, !!m);
  const idxSet = s.indexOf("set -euo pipefail"), idx = m ? s.indexOf(m[0]) : -1;
  check(`B0b ${svc}: the line runs right after set -euo pipefail, before any service starts`, idx > idxSet && idx - idxSet < 700 && !/\n\s*(respawn|node|exec)\s/.test(s.slice(idxSet, idx)));
  const run = (env) => sh(`set -euo pipefail\n${m?.[0] ?? "false"}\nprintf '%s' "\${GH_TOKEN-UNSET}"`, env).stdout;
  check(`B1 ${svc}: both set -> gh sees the fleet token`, run({ GH_FLEET_TOKEN: FLEET, GH_TOKEN: CLASSIC }) === FLEET);
  check(`B2 ${svc}: only GH_TOKEN -> unchanged fallback`, run({ GH_TOKEN: CLASSIC }) === CLASSIC);
  check(`B3 ${svc}: only the fleet token (GH_TOKEN deleted) -> GH_TOKEN is set from it`, run({ GH_FLEET_TOKEN: FLEET }) === FLEET);
  check(`B4 ${svc}: neither -> still unset, start.sh does not die under set -u`, run({}) === "UNSET");
}

// ── 1c. hermes: bootstrap-git-credentials.sh ───────────────────────────────
{
  const bin = join(T, "bin"); mkdirSync(bin, { recursive: true });
  for (const n of ["gh", "git"]) { writeFileSync(join(bin, n), "#!/bin/sh\nexit 0\n"); chmodSync(join(bin, n), 0o755); }
  const script = join(ROOT, "user-ai_hermes-agent/src/bootstrap-git-credentials.sh");
  const run = (env) => {
    const home = mkdtempSync(join(T, "h-"));
    const r2 = spawnSync("sh", [script], { env: { PATH: `${bin}:${process.env.PATH}`, HOME: home, ...env }, encoding: "utf8" });
    const f = (p) => existsSync(join(home, p)) ? readFileSync(join(home, p), "utf8") : "";
    return { rc: r2.status, hosts: f(".config/gh/hosts.yml"), cred: f(".git-credentials"), out: r2.stdout + r2.stderr };
  };
  const a = run({ GH_FLEET_TOKEN: FLEET, GH_TOKEN: CLASSIC });
  check("C1 hermes: both set -> hosts.yml and .git-credentials carry the fleet token only",
    a.rc === 0 && a.hosts.includes(FLEET) && a.cred.includes(FLEET) && !a.hosts.includes(CLASSIC) && !a.cred.includes(CLASSIC));
  const b = run({ GH_TOKEN: CLASSIC });
  check("C2 hermes: only GH_TOKEN -> falls back to it", b.rc === 0 && b.hosts.includes(CLASSIC) && b.cred.includes(CLASSIC));
  const c = run({ GH_FLEET_TOKEN: FLEET });
  check("C3 hermes: only the fleet token -> works (GH_TOKEN deleted)", c.rc === 0 && c.hosts.includes(FLEET) && c.cred.includes(FLEET));
  const d = run({});
  check("C4 hermes: neither -> refuses with a message naming both variables", d.rc !== 0 && /GH_FLEET_TOKEN\/GH_TOKEN/.test(d.out));
  check("C5 hermes: no token in output", ![a, b, c, d].some((x) => x.out.includes(FLEET) || x.out.includes(CLASSIC)));
}

// ── 2. the vault is not on the agent token ──────────────────────────────────
const bj = JSON.parse(rd("user-ai_cloudy-ai-claude-api/build.json"));
const repos = bj.runtime.repos;
check("D1 runtime.repos is not empty (the check is not vacuous)", repos.length >= 5);
check("D2 runtime.repos has no vault repo or vault checkout dir",
  !repos.some((r) => /vault/.test(r.repo) || /vault/.test(r.dir || "")), JSON.stringify(repos.filter((r) => /vault/.test(r.repo + (r.dir || "")))));

// ── 3. the distribution workflow ────────────────────────────────────────────
const WF = ".github/workflows/fleet-token-distribute.yml";
const wf = rd(WF);
const stepBody = (name) => {
  const lines = wf.split("\n"); const i = lines.findIndex((l) => l.includes(`- name: ${name}`));
  if (i < 0) return "";
  const r = lines.findIndex((l, k) => k > i && /^\s+run: \|\s*$/.test(l));
  const out = [];
  for (let k = r + 1; k < lines.length && (lines[k].startsWith("          ") || lines[k].trim() === ""); k++) out.push(lines[k].slice(10));
  return out.join("\n");
};
const envOf = () => {
  const m = /\n    env:\n((?:      .*\n)+)/.exec(wf)?.[1] ?? "";
  return Object.fromEntries(m.split("\n").filter(Boolean).map((l) => /^\s+(\w+): (.*)$/.exec(l)).filter(Boolean)
    .map(([, k, v]) => [k, v.replace(/^"(.*)"$/, "$1")]));
};
const wfEnv = envOf();
check("E0 workflow env declares HOLDERS, EXCLUDED_REPOS, EXTRA_REPOS, WARN_DAYS", ["HOLDERS", "EXCLUDED_REPOS", "EXTRA_REPOS", "WARN_DAYS"].every((k) => wfEnv[k]));
check("E1 the secret read is GH_FLEET_TOKEN (the policy's fine_grained_env_var and agent-credential.nix fleetVar)",
  /GH_FLEET_TOKEN: \$\{\{ secrets\.GH_FLEET_TOKEN \}\}/.test(wf) && /fleetVar\s*=\s*"GH_FLEET_TOKEN"/.test(rd("_shared/agent-credential.nix")));
const holders = (wfEnv.HOLDERS ?? "").split(/\s+/).filter(Boolean);
check("E2 the three holders, each a real service dir with a build.json", holders.length === 3 && holders.every((h) => existsSync(join(ROOT, h, "build.json"))), holders.join(","));
check("E3 the vault is the excluded repo", (wfEnv.EXCLUDED_REPOS ?? "").split(/\s+/).includes("cloud-me-pvt-vault"));
check("E4 diegonmarcos/cloud (the cloud-infra submodule) is in the extra repos", (wfEnv.EXTRA_REPOS ?? "") === "diegonmarcos/cloud");
check("E5 token reaches no argv: header file, env and pipes only",
  !/curl[^\n]*\$GH_FLEET_TOKEN/.test(wf) && !/\bsops\b[^\n|]*\$GH_FLEET_TOKEN/.test(wf.replace(/\[ "\$\(sops[^\n]*\n/g, "")));

const stub = join(T, "stub"); mkdirSync(stub, { recursive: true });
const put = (n, body) => { writeFileSync(join(stub, n), body); chmodSync(join(stub, n), 0o755); };
put("curl", `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$STUB_CURL_LOG"
D=""; O=""; URL=""
while [ $# -gt 0 ]; do case "$1" in -D) D="$2"; shift;; -o) O="$2"; shift;; https://*) URL="$1";; esac; shift; done
path="\${URL#https://api.github.com/}"
code=200; body='{}'
case "$path" in
  user) code="\${STUB_USER_CODE:-200}" ;;
  repos/diegonmarcos/cloud-me-pvt-vault) code="\${STUB_VAULT_CODE:-404}"; body='{"permissions":{"push":true}}' ;;
  repos/diegonmarcos/*) r="\${path#repos/diegonmarcos/}"
     if echo " \${STUB_MISSING:-} " | grep -q " $r "; then code=404; elif echo " \${STUB_NOPUSH:-} " | grep -q " $r "; then body='{"permissions":{"push":false}}'; else body='{"permissions":{"push":true}}'; fi ;;
esac
{ printf 'HTTP/2 %s\\r\\n' "$code"
  [ "$path" = user ] && [ -n "\${STUB_SCOPES+x}" ] && printf 'x-oauth-scopes: %s\\r\\n' "$STUB_SCOPES"
  [ "$path" = user ] && [ -n "\${STUB_EXP:-}" ] && printf 'github-authentication-token-expiration: %s\\r\\n' "$STUB_EXP"
  printf 'content-type: application/json\\r\\n\\r\\n'; } > "$D"
printf '%s' "$body" > "$O"
`);
// stub sops: file = "sops: stub" line + a JSON object whose string leaves are "enc:<base64>"
put("sops", `#!/usr/bin/env bash
case "$1" in --version|--help) exit 0;; unset) [ "$2" = "--help" ] && exit 0;; esac
rd() { tail -n +2 "$1"; }
wr() { { echo "sops: stub"; cat; } > "$1.new" && mv "$1.new" "$1"; }
case "$1" in
  filestatus) echo '{"encrypted":true}';;
  set) [ "$2" = "--value-stdin" ] || exit 2; f="$3"; idx="$4"
       v="$(cat | jq -r .)"; e="enc:$(printf '%s' "$v" | base64 -w0)"
       rd "$f" | jq --arg e "$e" ".$idx = \\$e" | wr "$f";;
  unset) f="$2"; idx="$3"; rd "$f" | jq "del(.$idx)" | wr "$f";;
  -d) [ "$2" = "--extract" ] || exit 2; idx="$3"; f="$4"
      v="$(rd "$f" | jq -er ".$idx")" || exit 1; printf '%s' "\${v#enc:}" | base64 -d;;
  *) exit 2;;
esac
`);
put("git", `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$STUB_GIT_LOG"
case "$1" in
  clone) cp -r "$STUB_VAULT_FIXTURE" "\${@: -1}";;
  diff) exit "\${STUB_GIT_DIFF_RC:-1}";;
  *) exit 0;;
esac
`);
put("ssh-keyscan", "#!/bin/sh\nexit 0\n");

// 3a. the gate
const gate = stepBody("Gate the token");
check("F0 the gate step body was found", gate.includes("x-oauth-scopes"), `${gate.length} chars`);
const dmy = (days, extraSec = 0) => new Date(Date.now() + days * 86400000 + extraSec * 1000).toISOString().replace("T", " ").replace(/\.\d+Z$/, " UTC");
const gcwd = join(T, "gate-cwd"); mkdirSync(join(gcwd, "user-ai_cloudy-ai-claude-api"), { recursive: true });
writeFileSync(join(gcwd, "user-ai_cloudy-ai-claude-api/build.json"), rd("user-ai_cloudy-ai-claude-api/build.json"));
let gn = 0;
const runGate = (env = {}) => {
  const log = join(T, `curl-${++gn}.log`); writeFileSync(log, "");
  const r = sh(gate, { PATH: `${stub}:${process.env.PATH}`, GH_FLEET_TOKEN: FLEET, WARN_DAYS: wfEnv.WARN_DAYS, EXTRA_REPOS: wfEnv.EXTRA_REPOS,
    EXCLUDED_REPOS: wfEnv.EXCLUDED_REPOS, STUB_CURL_LOG: log, STUB_EXP: dmy(300), ...env }, { cwd: gcwd });
  return { rc: r.status, out: r.stdout + r.stderr, argv: readFileSync(log, "utf8"), leak: leaks(r) };
};
const g0 = runGate();
check("F1 gate: fine-grained, 300 days, every repo pushable, vault unreachable -> passes", g0.rc === 0, g0.out.slice(-300));
check("F1b gate: the vault line says not reachable and every runtime repo was probed",
  /repo cloud-me-pvt-vault: not reachable/.test(g0.out) && repos.every((r) => g0.out.includes(`repo ${r.repo}: push ok`)) && g0.out.includes("repo cloud: push ok"));
check("F2 gate: the token never reaches curl argv or any output", !g0.argv.includes(FLEET) && !g0.leak);
const g1 = runGate({ STUB_SCOPES: "repo, workflow" });
check("F3 gate: a classic token (x-oauth-scopes header) is refused", g1.rc !== 0 && /classic token/.test(g1.out));
const g2 = runGate({ STUB_EXP: dmy(5) });
check("F4 gate: a token expiring within 14 days is refused", g2.rc !== 0 && /expires within 14 days/.test(g2.out));
const g2b = runGate({ STUB_EXP: "" });
check("F4b gate: a token with no expiry header is refused", g2b.rc !== 0 && /no github-authentication-token-expiration/.test(g2b.out));
const g3 = runGate({ STUB_VAULT_CODE: "200" });
check("F5 gate: a token that CAN reach the vault repo is refused", g3.rc !== 0 && /cloud-me-pvt-vault IS reachable/.test(g3.out));
const g4 = runGate({ STUB_NOPUSH: repos[1].repo });
check("F6 gate: a runtime repo without push is refused, and named", g4.rc !== 0 && g4.out.includes(`diegonmarcos/${repos[1].repo}`));
const g5 = runGate({ STUB_MISSING: "cloud" });
check("F7 gate: the missing diegonmarcos/cloud submodule repo is refused", g5.rc !== 0 && g5.out.includes("diegonmarcos/cloud"));
const g6 = runGate({ STUB_USER_CODE: "401" });
check("F8 gate: a rejected token is refused", g6.rc !== 0 && /rejected the token/.test(g6.out));

// 3b. the sops edit step
const edit = stepBody("Edit the three holders' vault secrets");
check("G0 the edit step body was found", edit.includes("sops unset"), `${edit.length} chars`);
const b64 = (s) => "enc:" + Buffer.from(s).toString("base64");
const mkFixture = (dir, { withCred = true } = {}) => {
  for (const h of holders) {
    const d = join(dir, "pvt", "Linux-Containers", h, "src"); mkdirSync(d, { recursive: true });
    const o = { OPENAI_API_KEY: b64("other-secret-" + h), GH_TOKEN: b64(CLASSIC) };
    if (withCred) o._credentials = { github: { type: b64("token"), token: b64(CLASSIC), note: b64("classic") } };
    writeFileSync(join(d, "secrets.yaml"), "sops: stub\n" + JSON.stringify(o));
  }
};
let en = 0;
const runEdit = (env = {}, fx = {}) => {
  const dir = join(T, `edit-${++en}`); mkdirSync(dir, { recursive: true });
  mkFixture(dir, fx);
  const git = join(dir, "git.log"), ws = join(dir, "ws"); mkdirSync(ws); writeFileSync(git, "");
  const r = sh(edit, { PATH: `${stub}:${process.env.PATH}`, GH_FLEET_TOKEN: FLEET, SOPS_AGE_KEY: "age-secret-stub", VAULT_WRITE_DEPLOY_KEY: "wk", VAULT_DEPLOY_KEY: "rk",
    DRY_RUN: "false", HOLDERS: wfEnv.HOLDERS, GITHUB_WORKSPACE: ws, STUB_GIT_LOG: git, STUB_VAULT_FIXTURE: join(dir, "pvt"), ...env });
  // Where did the vault clone go? The stub copied the fixture to $W/pvt, a tmpfs dir the script shreds on exit,
  // so read the result from the artifact dir (read-key path) or the git log (push path) instead.
  return { rc: r.status, out: r.stdout + r.stderr, git: readFileSync(git, "utf8"), ws, leak: leaks(r) || r.stdout.includes("age-secret-stub") };
};
const dec = (file, key) => { const o = JSON.parse(readFileSync(file, "utf8").split("\n").slice(1).join("\n")); return o; };
const unb = (v) => Buffer.from(String(v).replace(/^enc:/, ""), "base64").toString();

const e1 = runEdit({ VAULT_WRITE_DEPLOY_KEY: "wk" });
check("G1 write key: exits 0, one push to main, one commit", e1.rc === 0 && /push -q origin HEAD:main/.test(e1.git) && /^commit /m.test(e1.git), e1.out.slice(-300));
check("G2 write key: no token, no age key, in any output", !e1.leak);
check("G3 write key: all three holders verified", holders.every((h) => e1.out.includes(`${h}: GH_FLEET_TOKEN set, GH_TOKEN deleted, verified`)));
check("G4 write key: only the three holder files are staged", (() => { const l = e1.git.split("\n").find((x) => x.startsWith("add ")) ?? "";
  return holders.every((h) => l.includes(`Linux-Containers/${h}/src/secrets.yaml`)) && (l.match(/secrets\.yaml/g) || []).length === 3; })());

const e2 = runEdit({ VAULT_WRITE_DEPLOY_KEY: "" });
const art = (h) => join(e2.ws, "vault-out/Linux-Containers", h, "src/secrets.yaml");
check("G5 read key only: no push, three encrypted files handed back", e2.rc === 0 && !/push/.test(e2.git) && holders.every((h) => existsSync(art(h))), e2.out.slice(-300));
if (holders.every((h) => existsSync(art(h)))) {
  const docs = holders.map((h) => dec(art(h)));
  check("G6 result: GH_FLEET_TOKEN decodes to the token in every file", docs.every((o) => unb(o.GH_FLEET_TOKEN) === FLEET));
  check("G7 result: the classic GH_TOKEN key is deleted from every file", docs.every((o) => !("GH_TOKEN" in o)));
  check("G8 result: other secrets are untouched", holders.every((h, i) => unb(docs[i].OPENAI_API_KEY) === "other-secret-" + h));
  check("G9 result: the old classic token survives nowhere, not even in _credentials.github.token",
    holders.every((h) => !readFileSync(art(h), "utf8").includes(Buffer.from(CLASSIC).toString("base64"))) && docs.every((o) => unb(o._credentials.github.token) === FLEET));
  check("G10 result: no plaintext token in any handed-back file", holders.every((h) => !readFileSync(art(h), "utf8").includes(FLEET)));
}
const e3 = runEdit({ DRY_RUN: "true" });
check("G11 dry run: verified, but no commit, no push, no artifact", e3.rc === 0 && !/^commit |push/m.test(e3.git) && !existsSync(join(e3.ws, "vault-out")) && /dry run/.test(e3.out));
const e4 = runEdit({}, { withCred: false });
check("G12 a holder without a _credentials.github record still works", e4.rc === 0 && !e4.leak, e4.out.slice(-300));
const e5 = runEdit({ HOLDERS: wfEnv.HOLDERS + " user-ai_not-a-holder" });
check("G13 a holder file missing in the vault stops the run red before any commit", e5.rc !== 0 && !/^commit /m.test(e5.git) && /not found in the vault/.test(e5.out));
check("G14 the workflow gates before it edits (step order)", wf.indexOf("Gate the token") > 0 && wf.indexOf("Gate the token") < wf.indexOf("Edit the three holders"));

check("G15 every step that holds the token masks it first", [gate, edit].every((b) => b.includes('echo "::add-mask::$GH_FLEET_TOKEN"')));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
