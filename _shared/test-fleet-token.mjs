// Tester: #2170 / #359 — the agent token cut-over is a secret change only.
//
// 1. GH_FLEET_TOKEN is read first by every holder, GH_TOKEN only while it is absent:
//    the engine's git credential helper, the start.sh of cloudy-ai-claude-api and cloudy-ai-agents-api (gh reads
//    GH_TOKEN by name), and hermes-agent's bootstrap-git-credentials.sh. Each is RUN, with the real source text
//    extracted from the file, never compared by regex alone.
// 2. The vault repo is not on the agent token: not in runtime.repos, and the distribution workflow refuses a
//    token that can reach it.
// 3. The distribution workflow (.github/workflows/fleet-token-distribute.yml, stage 1): its gate step and its
//    encrypt-and-dispatch step are RUN against stub curl / age / gh. Stage 2 (the sops edit of the vault files) lives in
//    cloudy-t-infra fleet-token-apply and is tested there (test_fleet_token_apply.sh).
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

// ── 1d. hermes: the terminal env scrub knows GH_TOKEN by name only; the config seals GH_FLEET_TOKEN too ──
{
  const cfg = rd("user-ai_hermes-agent/src/configs/config.yaml");
  const blk = /^credential_seal:\n((?:  .*\n)+)/m.exec(cfg)?.[1] ?? "";
  const m = /^  (\w+): "\$\{(\w+)\}"$/m.exec(blk);
  const fleet = /fleetVar\s*=\s*"(\w+)"/.exec(rd("_shared/agent-credential.nix"))?.[1];
  check("S1 hermes config.yaml declares a credential_seal block", !!m, blk);
  check("S2 it references the fine-grained token name from agent-credential.nix", !!m && m[2] === fleet && fleet === "GH_FLEET_TOKEN");
  check("S3 the field name is one local_env_policy.py reads as a credential (ends _key/_token/_secret/_password)", !!m && /(?:^|_)(?:key|token|secret|password)$/i.test(m[1]));
  check("S4 the block sits at top level, outside mcp_servers (the scrub skips that block)", !!blk && cfg.indexOf("credential_seal:") < cfg.indexOf("\nmcp_servers:"));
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

// 3b. encrypt + dispatch + wait
put("age", `#!/usr/bin/env bash
printf '%s\n' "$*" >> "$STUB_AGE_LOG"
[ "$1" = "-r" ] || exit 2
cat > /dev/null; printf 'age-encryption.org/v1 -> X25519 recipient=%s\nSTUBCIPHER' "$2"
`);
put("gh", `#!/usr/bin/env bash
printf '%s\n' "$*" >> "$STUB_GH_LOG"
printf 'GH_TOKEN=%s\n' "\${GH_TOKEN:-}" >> "$STUB_GH_ENV"
case "$*" in
  *"/dispatches"*) [ -n "\${STUB_DISPATCH_FAIL:-}" ] && exit 1; exit 0;;
  *"/runs?event=workflow_dispatch"*) [ -n "\${STUB_NO_RUN:-}" ] && exit 0; echo 777;;
  *"/actions/runs/777"*) echo "completed \${STUB_CONCLUSION:-success}";;
esac
`);
put("sudo", "#!/bin/sh\nexit 0\n"); put("sleep", "#!/bin/sh\nexit 0\n");
const disp = stepBody("Encrypt to the fleet recipient");
check("H0 the dispatch step body was found", disp.includes("fleet-token-apply.yml/dispatches"), `${disp.length} chars`);
let dn = 0;
const runDisp = (env = {}) => {
  const d = join(T, `disp-${++dn}`); mkdirSync(d);
  const f = (n) => join(d, n); for (const n of ["age.log", "gh.log", "gh.env"]) writeFileSync(f(n), "");
  const r = sh(disp, { PATH: `${stub}:${process.env.PATH}`, GH_FLEET_TOKEN: FLEET, DISPATCH_TOKEN: "dispatch-tok-2170", DRY_RUN: "false",
    AGE_RECIPIENT: wfEnv.AGE_RECIPIENT, APPLY_REPO: wfEnv.APPLY_REPO, STUB_AGE_LOG: f("age.log"), STUB_GH_LOG: f("gh.log"), STUB_GH_ENV: f("gh.env"), ...env });
  return { rc: r.status, out: visible(r), gh: readFileSync(f("gh.log"), "utf8"), age: readFileSync(f("age.log"), "utf8"), ghenv: readFileSync(f("gh.env"), "utf8") };
};
const d0 = runDisp();
check("H1 dispatch: success -> exit 0, one dispatch of fleet-token-apply.yml on main", d0.rc === 0 && (d0.gh.match(/fleet-token-apply\.yml\/dispatches/g) || []).length === 1 && /ref=main/.test(d0.gh), d0.out.slice(-300));
check("H2 dispatch: the fleet age recipient encrypts, the input is the ciphertext, never the token",
  d0.age.includes(`-r ${wfEnv.AGE_RECIPIENT}`) && /inputs\[cipher\]=\S+/.test(d0.gh) && !d0.gh.includes(FLEET) && !d0.age.includes(FLEET) && !d0.out.includes(FLEET));
check("H3 dispatch: it uses the dispatch token, not the fleet token, as gh credential", d0.ghenv.includes("GH_TOKEN=dispatch-tok-2170") && !d0.ghenv.includes(FLEET));
check("H4 dispatch: dry_run is passed through", /inputs\[dry_run\]=false/.test(d0.gh) && /inputs\[dry_run\]=true/.test(runDisp({ DRY_RUN: "true" }).gh));
check("H5 dispatch: a failed apply run fails this run, and says the keys are unchanged", (() => { const r = runDisp({ STUB_CONCLUSION: "failure" }); return r.rc !== 0 && /did not succeed/.test(r.out); })());
check("H6 dispatch: an apply run that never shows up fails this run", runDisp({ STUB_NO_RUN: "1" }).rc !== 0);
check("H7 the dispatch step masks the token first", disp.includes('echo "::add-mask::$GH_FLEET_TOKEN"'));
check("H8 this workflow holds no vault or sops key (stage 2 does)", !/SOPS_AGE_KEY|VAULT_WRITE_DEPLOY_KEY|VAULT_DEPLOY_KEY/.test(wf.replace(/^#.*$/gm, "")));
check("H9 gate runs before the dispatch (step order)", wf.indexOf("Gate the token") > 0 && wf.indexOf("Gate the token") < wf.indexOf("Encrypt to the fleet recipient"));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
