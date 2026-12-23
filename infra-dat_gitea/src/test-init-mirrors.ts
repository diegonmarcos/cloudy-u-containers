// Tester: init-mirrors.sh converges PRIVATE mirrors to non-empty, or fails.
//
// 13 private gitea mirrors were empty for their whole life (anonymous clone of
// a private upstream, mirror_updated=0001-01-01) while every ship's post-hook
// said `mirrors_exists=34 mirrors_degraded=0` and exited 0: an existing mirror
// was never looked at again. And the vault, renamed on GitHub from cloud-vault
// to cloud-me-pvt-vault, sat in the derived mirror set because the exclusion only
// knew the old name — one token away from being copied into gitea.
//
// This renders templates/init-mirrors.sh.tpl exactly as _shared/engine.nix
// does (plain @VAR@ substitution, vars computed from build.json the way
// flake.nix computes them) and runs it against a stub gitea: a fake `curl` and
// `docker` on PATH, repo state kept as files. No nix, no network.
//
// Guards (each mutation-proven when written):
//   G1 existing private EMPTY mirror + token  -> deleted, re-migrated WITH auth_token, exit 0
//   G2 existing private EMPTY mirror, no token -> exit 1 (was: EXISTS, exit 0)
//   G3 authenticated migrate that comes back empty -> exit 1 (was: OK)
//   G4 an excluded name still in the derived set is deleted and never migrated
//   G5 a populated mirror is left alone (no DELETE, no migrate)
//   G6 secrets.yaml declares GITHUB_MIRROR_TOKEN (G2 would fail every ship otherwise)
//   G7 every name in build.json exclude gets a remove_excluded call
//   G8 live admin password != declared -> change-password as `git`, then exit 0 with live == declared
//   G9 change-password that does not take effect -> exit 1 (was: never checked)
//   G10 live == declared -> no change-password call (idempotent)
//   G11 the declared password never reaches curl argv nor the script's output
//   G17 admin create failing for any reason but "already exists" -> exit 1 (was: swallowed)
import { spawn, execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, chmodSync, existsSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const here = new URL(".", import.meta.url).pathname;
const build = JSON.parse(readFileSync(join(here, "../build.json"), "utf8"));
const tpl = readFileSync(join(here, "templates/init-mirrors.sh.tpl"), "utf8");
const exclude: string[] = build.gitea.mirror_policy.exclude ?? [];

let passed = 0, failed = 0;
const t = (name: string, ok: boolean, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : `  — ${detail}`}`);
  ok ? passed++ : failed++;
};

for (const tool of ["bash", "jq"]) {
  const r = spawnSync("sh", ["-c", `command -v ${tool}`]);
  if (r.status !== 0) { console.log(`FAIL  ${tool} is required`); process.exit(1); }
}

const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`; // lib.escapeShellArg
type Mirror = { name: string; upstream: string; private: boolean };

const overrides: Record<string, string> = build.gitea.mirror_interval_overrides ?? {};
let forced: Record<string, string> = {};
let retire: Record<string, string> = {};
let retireApply: string[] = [];
function render(mirrors: Mirror[]): string {
  const vars: Record<string, string> = {
    PORT_HTTP: String(build.ports.app),
    CONTAINER_NAME: build.containers.app.container_name,
    ORG: build.gitea.org,
    MIRROR_INTERVAL: build.gitea.mirror_interval,
    EXCLUDE_NAMES: exclude.join(" "),
    EXCLUDE_BLOCK: exclude.map((n) => `remove_excluded ${q(n)}`).join("\n"),
    INTERVAL_BLOCK: Object.entries({ ...overrides, ...forced }).filter(([n]) => n in forced || mirrors.some((m) => m.name === n)).map(([n, i]) => `converge_interval ${q(n)} ${q(i)}`).join("\n"),
    MIRROR_BLOCK: mirrors.map((m) => `converge_mirror ${q(m.name)} ${q(m.upstream)} ${m.private}`).join("\n"),
    // #2239 D1, rendered as flake.nix renders it (retireMap attrNames, retireApply joined).
    RETIRE_BLOCK: Object.keys(retire).sort().map((n) => `retire_duplicate ${q(n)} ${q(retire[n])}`).join("\n"),
    RETIRE_APPLY: retireApply.join(" "),
    CLONE_VOLUMES: (build.gitea.mirror_policy.clone_reference_volumes ?? []).join(" "),
    CLONE_IMAGE: build.gitea.mirror_policy.clone_probe_image ?? "",
  };
  let out = tpl;
  for (const [k, v] of Object.entries(vars)) out = out.split(`@${k}@`).join(v);
  return out;
}

// Stub gitea. state/<repo>.json = the repo as GET returns it. Every mutating
// call is appended to calls.log. MIGRATE_EMPTY=1 makes a migrate return empty.
// The admin password lives in state/.live-pw; GET /user answers 200 only for a
// `-K -` config carrying it. argv of every curl call goes to curl-argv.log.
const CURL = `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$STATE/../curl-argv.log"
method=GET; data=""; url=""; fmt=""; cfg=""
while [ $# -gt 0 ]; do
  case "$1" in
    -X) method="$2"; shift 2 ;;
    -d) data="$2"; shift 2 ;;
    -K) [ "$2" = - ] && cfg=$(cat); shift 2 ;;
    -w) fmt="$2"; shift 2 ;;
    -H|-u|-o) shift 2 ;;
    -*) shift ;;
    *) url="$1"; shift ;;
  esac
done
path="\${url#*/api/v1}"
# Real gate behaviour: until gitea has its socket, EVERY call is a 502. The
# socket "appears" once /api/healthz has been polled HEALTH_DOWN_N times.
n=$(cat "$STATE/.health-n" 2>/dev/null || echo 0)
down=0; [ "\${HEALTH_NEVER:-0}" = 1 ] && down=1; [ "$n" -lt "\${HEALTH_DOWN_N:-0}" ] && [ "\${HEALTH_DOWN_N:-0}" != 0 ] && down=1
case "$method $path" in
  "GET "*"/api/healthz")
    echo $((n+1)) > "$STATE/.health-n"; echo healthz >> "$STATE/../health-calls.log"
    code=200; [ "$down" = 1 ] && code=502
    [ -n "$fmt" ] && printf '%s' "$code"; [ "$code" = 200 ] && exit 0; exit 22 ;;
esac
if [ "$down" = 1 ]; then [ -n "$fmt" ] && printf '502'; exit 22; fi
case "$method $path" in
  "GET /user")
    code=401; [ "$cfg" = "user = \\"diego:$(cat "$STATE/.live-pw")\\"" ] && code=200
    [ -n "$fmt" ] && printf '%s' "$code"; [ "$code" = 200 ] || exit 22 ;;
  "POST /users/"*"/tokens") echo '{"sha1":"stub-admin-token"}' ;;
  "GET /users/"*) echo '{}' ;;
  "GET https://api.github.com/repos/"*)
    case "$cfg" in *"Bearer "*) ;; *) exit 22 ;; esac
    f="$STATE/gh/$(printf '%s' "\${url#https://api.github.com/repos/}" | tr / _).json"; [ -f "$f" ] || exit 22; cat "$f" ;;
  "GET /repos/"*/*/*)
    p2="\${path#/repos/*/}"; name="\${p2%%/*}"; kind="\${p2#*/}"; kind="\${kind%%\\?*}"
    [ -f "$STATE/$name.json" ] || exit 22
    [ -f "$STATE/$name.$kind.404.json" ] && exit 22
    f="$STATE/$name.$kind.json"; if [ -f "$f" ]; then cat "$f"; else echo '[]'; fi ;;
  "GET /repos/"*)
    f="$STATE/\${path##*/}.json"; [ -f "$f" ] || exit 22; cat "$f" ;;
  "DELETE /repos/"*)
    f="$STATE/\${path##*/}.json"; [ -f "$f" ] || exit 22
    echo "DELETE \${path##*/}" >> "$CALLS"; rm -f "$f" ;;
  "PATCH /repos/"*)
    f="$STATE/\${path##*/}.json"; [ -f "$f" ] || exit 22
    echo "PATCH \${path##*/} $(printf '%s' "$data" | jq -r .mirror_interval)" >> "$CALLS"
    if [ -n "\${PATCH_HOOK:-}" ]; then sh -c "$PATCH_HOOK"; fi ;;
  "POST /repos/migrate")
    name=$(printf '%s' "$data" | jq -r .repo_name)
    auth=$(printf '%s' "$data" | jq -r 'if .auth_token then "auth" else "anon" end')
    echo "MIGRATE $name $auth" >> "$CALLS"
    empty=true; [ "$auth" = auth ] && [ "\${MIGRATE_EMPTY:-0}" != 1 ] && empty=false
    printf '{"name":"%s","empty":%s,"private":%s,"mirror":true}' "$name" "$empty" \\
      "$(printf '%s' "$data" | jq .private)" | tee "$STATE/$name.json" ;;
  *) exit 22 ;;
esac
`;

// Stub `sqlite3` (#2239 D1 R3 pulls): refuses anything but -readonly, logs the SQL, and answers
// the PR count of the repo id named in the query from the fixture DB (lines "<id> <count>"); an
// id the DB does not list counts 0, as the real query does. SQLITE_ANSWER overrides the answer.
const SQLITE = `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$STATE/../sqlite.log"
[ "$1" = -readonly ] || { echo "stub: not read-only" >&2; exit 1; }
[ -r "$2" ] || { echo "Error: unable to open database" >&2; exit 1; }
[ -n "\${SQLITE_ANSWER:-}" ] && { printf '%s\\n' "$SQLITE_ANSWER"; exit 0; }
id=$(printf '%s' "$3" | sed -nE 's/.*[^_]repo_id=([0-9]+) AND is_pull=1.*/\\1/p')
[ -n "$id" ] || { echo "stub: no repo id" >&2; exit 1; }
c=$(awk -v i="$id" '$1 == i { print $2 }' "$2"); echo "\${c:-0}"
`;

// Stub `docker exec`: gitea's CLI refuses root, so a call without `-u git`
// fails as the real one does. `-e NAME` forwards NAME from the caller's env (as
// docker does: the value is never on docker's argv). A command is either the
// image's `gitea` binary directly or `sh -c SCRIPT argv0 args...`, run for real
// so the in-container expansion of the password is exercised. The fake `gitea`
// logs its own argv (inside-container argv, password redacted) to gitea.log;
// change-password writes state/.live-pw unless CHPW_NOOP=1; `create` reports
// the existing admin.
const DOCKER = `#!/usr/bin/env bash
echo "$*" >> "$STATE/../docker.log"
# #2239 D1 R5: \`docker volume inspect V\` answers from CLONE_ROOT/V; \`docker run ... -c SCRIPT sh OLD /r VOL...\`
# runs SCRIPT for real with /r mapped to CLONE_ROOT (the read-only mounts are asserted on the logged argv).
if [ "$1 $2" = "volume inspect" ]; then [ -n "\${CLONE_ROOT:-}" ] && [ -d "$CLONE_ROOT/$3" ]; exit $?; fi
if [ "$1" = run ]; then
  [ "\${DOCKER_RUN_FAIL:-0}" = 1 ] && { echo "Unable to find image locally" >&2; exit 125; }
  while [ $# -gt 0 ] && [ "$1" != -c ]; do shift; done
  script=$2; a0=$3; o=$4; shift 5
  exec sh -c "$script" "$a0" "$o" "$CLONE_ROOT" "$@"
fi
[ "$1 $2 $3" = "exec -u git" ] || { echo "Gitea is not supposed to be run as root" >&2; exit 1; }
shift 3
while [ "$1" = -e ]; do shift 2; done
shift   # container name
if [ "$1 $2" = "sh -c" ]; then if [ "\${DOCKER_SH_FAIL:-0}" = 1 ] && { [ "$5" = "$GITEA_REPOS_DIR" ] || [ "$5" = "$GITEA_LFS_DIR" ] || [ "$5" = "\${GITEA_DB:-}" ]; }; then echo "Error: container is not running" >&2; exit 1; fi; exec sh -c "$3" "\${@:4}"; fi
exec gitea "$@"
`;
const GITEA = `#!/usr/bin/env bash
# fake gitea binary: argv of the in-container process, password redacted
printf '%s\\n' "$*" | sed "s|$(cat "$STATE/../declared-pw")|<PW>|g" >> "$STATE/../gitea.log"
[ "$1 $2" = "admin user" ] || exit 0
case "$3" in
  create)
    [ "\${CREATE_FAIL:-0}" = 1 ] && { echo "database is locked" >&2; exit 1; }
    echo "user already exists [name: diego]" >&2; exit 1 ;;
  change-password)
    pw=""; for a in "$@"; do case "$a" in --password=*) pw="\${a#--password=}" ;; esac; done
    [ "\${CHPW_NOOP:-0}" = 1 ] || printf '%s' "$pw" > "$STATE/.live-pw" ;;
esac
`;
const DECLARED_PW = "Decl4redPw-sentinel";
type Run = { code: number; gitea: string[]; health: string[]; src: string; out: string; calls: string[]; docker: string[]; curlArgv: string[]; livePw: string; sqlite: string[] };
const REAL_FLOCK = spawnSync("sh", ["-c", "command -v flock"], { encoding: "utf8" }).stdout.trim();
function run(mirrors: Mirror[], existing: Record<string, object>, env: Record<string, string>): Run {
  const dir = mkdtempSync(join(tmpdir(), "init-mirrors-"));
  const bin = join(dir, "bin"), state = join(dir, "state"), configs = join(dir, "configs");
  for (const d of [bin, state, configs]) mkdirSync(d);
  mkdirSync(join(state, "gh"));
  writeFileSync(join(bin, "curl"), CURL); chmodSync(join(bin, "curl"), 0o755);
  writeFileSync(join(bin, "docker"), DOCKER); chmodSync(join(bin, "docker"), 0o755);
  writeFileSync(join(bin, "gitea"), GITEA); chmodSync(join(bin, "gitea"), 0o755);
  // oci-apps flock is BusyBox: any option but -s -x -u -n is a usage error there
  writeFileSync(join(bin, "flock"), `#!/bin/sh\nfor a in "$@"; do case "$a" in -s|-x|-u|-n) ;; -*) echo "flock: invalid option -- '$a'" >&2; exit 1 ;; *) break ;; esac; done\nexec ${REAL_FLOCK} "$@"\n`); chmodSync(join(bin, "flock"), 0o755);
  if (env.NO_SQLITE !== "1") { writeFileSync(join(bin, "sqlite3"), SQLITE); chmodSync(join(bin, "sqlite3"), 0o755); }
  writeFileSync(join(dir, "declared-pw"), DECLARED_PW);
  writeFileSync(join(state, ".live-pw"), env.LIVE_PW ?? DECLARED_PW);
  for (const [n, meta] of Object.entries(existing)) writeFileSync(join(state, `${n}.json`), JSON.stringify(meta));
  writeFileSync(join(dir, ".secrets"), `GITEA_ADMIN_USER=diego\nGITEA_ADMIN_PASSWORD=${DECLARED_PW}\nGITEA_ADMIN_EMAIL=x@y\n`);
  const script = join(configs, "init-mirrors.sh");
  writeFileSync(script, render(mirrors)); chmodSync(script, 0o755);
  const calls = join(dir, "calls.log"); writeFileSync(calls, "");
  const r = spawnSync("bash", [script], {
    encoding: "utf8",
    env: { PATH: `${bin}:${process.env.PATH}`, STATE: state, CALLS: calls,
           INIT_MIRRORS_READY_STEP: "0", INIT_MIRRORS_READY_TRIES: "8", ...env },
  });
  const lines = (f: string) => existsSync(f) ? readFileSync(f, "utf8").split("\n").filter(Boolean) : [];
  return { gitea: lines(join(dir, "gitea.log")), health: lines(join(dir, "health-calls.log")), src: readFileSync(script, "utf8"),
           code: r.status ?? -1, out: r.stdout + r.stderr, calls: lines(calls),
           docker: lines(join(dir, "docker.log")), curlArgv: lines(join(dir, "curl-argv.log")),
           livePw: readFileSync(join(state, ".live-pw"), "utf8"), sqlite: lines(join(dir, "sqlite.log")) };
}

const up = (n: string) => `https://github.com/diegonmarcos/${n}.git`;
const priv = (n: string): Mirror => ({ name: n, upstream: up(n), private: true });
const pub = (n: string): Mirror => ({ name: n, upstream: up(n), private: false });
const emptyPriv = { empty: true, private: true, mirror: true, size: 0 };
const TOKEN = { GITHUB_MIRROR_TOKEN: "stub-github-token" };

// G1
{
  const r = run([priv("cloud-data")], { "cloud-data": emptyPriv }, TOKEN);
  t("G1 empty private mirror + token: exit 0", r.code === 0, r.out.slice(-400));
  t("G1 ... deleted then migrated with auth_token",
    r.calls.join("|") === "DELETE cloud-data|MIGRATE cloud-data auth", r.calls.join("|"));
}
// G2
{
  // A populated sibling, so "converged nothing" cannot be what turns it red.
  const r = run([priv("cloud-data"), pub("back-api")],
    { "cloud-data": emptyPriv, "back-api": { empty: false, private: false } }, {});
  t("G2 empty private mirror, no token: exit 1", r.code === 1, `code=${r.code}`);
  t("G2 ... and it is the degraded verdict that fails it",
    /FAILED: 1 private mirror\(s\) empty for want of GITHUB_MIRROR_TOKEN/.test(r.out), r.out.slice(-300));
}
// G3
{
  const r = run([priv("cloud-notes")], {}, { ...TOKEN, MIGRATE_EMPTY: "1" });
  t("G3 authenticated migrate that stays empty: exit 1", r.code === 1, `code=${r.code}`);
}
// G4 — every excluded name, present in gitea AND still in the derived set
{
  const existing = Object.fromEntries(exclude.map((n) => [n, emptyPriv]));
  const r = run([...exclude.map(priv), pub("back-api")], existing, TOKEN);
  const migrated = r.calls.filter((c) => c.startsWith("MIGRATE ")).map((c) => c.split(" ")[1]);
  t("G4 excluded names are never migrated", exclude.every((n) => !migrated.includes(n)), r.calls.join("|"));
  t("G4 ... and are deleted", exclude.every((n) => r.calls.includes(`DELETE ${n}`)), r.calls.join("|"));
  t("G4 ... and the run still converges", r.code === 0, r.out.slice(-300));
}
// G5
{
  const r = run([priv("dev"), pub("back-api")],
    { dev: { empty: false, private: true }, "back-api": { empty: false, private: false } }, TOKEN);
  t("G5 populated mirrors untouched", r.code === 0 && r.calls.length === 0, r.calls.join("|"));
}
// G6
{
  // #1064: the sops file lives only in the private vault (overlaid at ship time); a public checkout has none, so this check passes there
  const secPath = join(here, "secrets.yaml");
  const sec = existsSync(secPath) ? readFileSync(secPath, "utf8") : null;
  t("G6 secrets.yaml declares GITHUB_MIRROR_TOKEN (sops), when the vault overlay is present",
    sec === null || /^GITHUB_MIRROR_TOKEN: ENC\[AES256_GCM,/m.test(sec));
}
// G7
{
  const s = render([]);
  t("G7 every exclude entry renders a remove_excluded call",
    exclude.length > 0 && exclude.every((n) => s.includes(`remove_excluded ${q(n)}`)));
}

// G8
{
  const r = run([pub("back-api")], { "back-api": { empty: false, private: false } }, { LIVE_PW: "leaked-old" });
  const chpw = r.docker.filter((c) => c.includes(" change-password "));
  t("G8 drifted admin password: change-password applied", chpw.length === 1, r.docker.join("|"));
  t("G8 ... as git, with must-change-password off",
    chpw.length === 1 && chpw[0].startsWith("exec -u git ")
      && r.gitea.some((g) => g.startsWith("admin user change-password ") && g.includes("--must-change-password=false")),
    chpw.join("|") + " // " + r.gitea.join("|"));
  t("G8 ... and live == declared, exit 0", r.livePw === DECLARED_PW && r.code === 0, `code=${r.code} ${r.out.slice(-300)}`);
}
// G9
{
  const r = run([pub("back-api")], { "back-api": { empty: false, private: false } }, { LIVE_PW: "leaked-old", CHPW_NOOP: "1" });
  t("G9 change-password that does not take effect: exit 1", r.code === 1, `code=${r.code}`);
  t("G9 ... with the declared-still-rejected verdict", /still rejected after change-password/.test(r.out), r.out.slice(-300));
}
// G10
{
  const r = run([pub("back-api")], { "back-api": { empty: false, private: false } }, {});
  t("G10 live == declared: no change-password call",
    r.code === 0 && !r.docker.some((c) => c.includes(" change-password ")), r.docker.join("|"));
}
// G11 — includes a run that mints the API token with the password
{
  const r = run([pub("back-api")], { "back-api": { empty: false, private: false } }, { LIVE_PW: "leaked-old" });
  t("G11 the token POST ran (covers the password-bearing path)",
    r.curlArgv.some((a) => a.includes("/tokens")), r.curlArgv.join("|"));
  t("G11 password absent from curl argv", !r.curlArgv.some((a) => a.includes(DECLARED_PW)),
    r.curlArgv.filter((a) => a.includes(DECLARED_PW)).join("|").replaceAll(DECLARED_PW, "<PW>"));
  t("G11 password absent from hook output", !r.out.includes(DECLARED_PW));
}

// G12
{
  const r = run([pub("back-api")], { "back-api": { empty: false, private: false } }, { CREATE_FAIL: "1" });
  t("G17 admin create failing for another reason: exit 1", r.code === 1 && /admin user create/.test(r.out), `code=${r.code}`);
}

// G13 — the password is never on ANY argv: not curl's, not docker's, and the
// rendered script holds no `--password <$var>` (the ship gate's argv-pass rule)
{
  const r = run([pub("back-api")], { "back-api": { empty: false, private: false } }, { LIVE_PW: "leaked-old" });
  t("G13 password absent from docker argv", !r.docker.some((c) => c.includes(DECLARED_PW)),
    r.docker.join("|").replaceAll(DECLARED_PW, "<PW>"));
  t("G13 ... docker forwards it by name (-e GITEA_ADMIN_PASSWORD)",
    r.docker.some((c) => c.includes(" -e GITEA_ADMIN_PASSWORD ")), r.docker.join("|"));
  t("G13 ... and it still reaches the in-container CLI (live == declared)", r.livePw === DECLARED_PW && r.code === 0);
  const offenders = r.src.split("\n").filter((l) => !/^\s*#/.test(l))
    .filter((l) => /(--password|--token|--secret|--api-key)\s+["']?\$/.test(l) && !l.includes("GITEA_OIDC_CLIENT_SECRET"));
  t("G13 rendered script has no argv-pass offender (ship gate rule)", offenders.length === 0, offenders.join("|"));
}
// G14 — gitea-gate answers 502 until gitea has its socket: the hook waits for it
{
  const r = run([pub("back-api")], { "back-api": { empty: false, private: false } }, { LIVE_PW: "leaked-old", HEALTH_DOWN_N: "3" });
  t("G14 gate 502 at hook start: waits on /api/healthz (not /api/v1), then converges, exit 0",
    r.code === 0 && r.health.length === 4 && r.livePw === DECLARED_PW, `code=${r.code} polls=${r.health.length} ${r.out.slice(-300)}`);
  t("G14 ... and no admin call is made before the gate is ready",
    !/still rejected|HTTP 502/.test(r.out), r.out.slice(-300));
}
// G15 — gitea never becomes ready: fail with that reason, not a bogus password verdict
{
  const r = run([pub("back-api")], { "back-api": { empty: false, private: false } }, { HEALTH_NEVER: "1" });
  t("G15 gate 502 forever: exit 1 naming readiness", r.code === 1 && /gitea not ready via the gate/.test(r.out), `code=${r.code} ${r.out.slice(-300)}`);
  t("G15 ... without trying change-password", !r.docker.some((c) => c.includes(" change-password ")), r.docker.join("|"));
}

// G17 #2134: the memory mirror's declared interval is PATCHed onto the existing mirror
{
  const n = "cloud-me-pvt-my-ai";
  const r = run([priv(n), pub("back-api")], { [n]: { empty: false, private: true }, "back-api": { empty: false, private: false } }, TOKEN);
  t("G17 build.json declares a 10m override for cloud-me-pvt-my-ai", overrides[n] === "10m", JSON.stringify(overrides));
  t("G17 ... and it is PATCHed onto the existing mirror, nothing else", r.code === 0 && r.calls.join("|") === `PATCH ${n} 10m`, r.calls.join("|") + " " + r.out.slice(-200));
}
// G16 a declared interval for a repo that has no mirror is a failed converge, not a silent skip
{
  forced = { "cloud-me-pvt-my-ai": "10m" };
  const r = run([pub("back-api")], { "back-api": { empty: false, private: false } }, TOKEN);
  forced = {};
  t("G16 override without a mirror: exit 1", r.code === 1, `code=${r.code}`);
}

// ── G18-G30 #2239 D1: retire_duplicate (old-name duplicate mirrors) ─────────
// Real bare repos stand in for /data/git/repositories/<org>; the docker stub runs the
// in-container shell for real, so the byte proof (rev-list --objects | cat-file) is exercised.
function fixture(opts: { extraInOld?: boolean } = {}) {
  const d = mkdtempSync(join(tmpdir(), "retire-"));
  const repos = join(d, "repos"), lfs = join(d, "lfs"), w = join(d, "w");
  mkdirSync(repos); mkdirSync(lfs);
  const sh = (c: string) => { const r = spawnSync("sh", ["-c", c], { encoding: "utf8" }); if (r.status !== 0) throw new Error(c + "\n" + r.stderr); };
  const G = "git -c user.email=a@b -c user.name=n -c init.defaultBranch=main";
  sh(`${G} init -q --bare ${repos}/twin-x.git && ${G} init -q ${w} && cd ${w} && echo a > a && ${G} add a && ${G} commit -qm a && echo b > b && ${G} add b && ${G} commit -qm b && ${G} push -q ${repos}/twin-x.git HEAD:refs/heads/main && ${G} tag v1 && ${G} push -q ${repos}/twin-x.git v1`);
  sh(`${G} clone -q --mirror ${repos}/twin-x.git ${repos}/old-x.git`);
  // #2239 D1 R5: the two declared clone volumes, each with one clone whose remotes name the TWIN only.
  const vols = join(d, "vols");
  for (const [v, c] of [["octocode_repos", "twin-x"], ["cloud-git-tree", "agent-dir"]]) {
    mkdirSync(join(vols, v, c, ".git"), { recursive: true });
    writeFileSync(join(vols, v, c, ".git", "config"), `[remote "origin"]\n\turl = http://10.0.0.6:3002/diego/twin-x.git\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n`);
  }
  if (opts.extraInOld) sh(`cd ${w} && echo only-old > c && ${G} add c && ${G} commit -qm only-old && ${G} push -q ${repos}/old-x.git HEAD:refs/heads/stale`);
  return { d, repos, lfs, w, sh, G, vols };
}
const OLDMETA = { empty: false, private: false, mirror: true, original_url: "https://github.com/diegonmarcos/old-x.git", mirror_interval: "1h0m0s" };
const TWINMETA = { empty: false, private: false, mirror: true, original_url: "https://github.com/diegonmarcos/Twin-X.git", mirror_interval: "1h0m0s" };
function retireRun(fx: ReturnType<typeof fixture>, o: { apply?: boolean; ghOld?: number | null; ghTwin?: number | null; extra?: Record<string, object>; env?: Record<string, string>; noToken?: boolean } = {}) {
  retire = { "old-x": "twin-x" }; retireApply = o.apply ? ["old-x"] : [];
  // GitHub stub lives under STATE/gh: written through `existing` with a path-like key.
  const existing: Record<string, object> = { "back-api": { empty: false, private: false }, "old-x": OLDMETA, "twin-x": TWINMETA, ...(o.extra ?? {}) };
  const ghOld = o.ghOld === undefined ? 4242 : o.ghOld, ghTwin = o.ghTwin === undefined ? 4242 : o.ghTwin;
  if (ghOld !== null) existing["gh/diegonmarcos_old-x"] = { id: ghOld, full_name: "diegonmarcos/Twin-X" };
  if (ghTwin !== null) existing["gh/diegonmarcos_Twin-X"] = { id: ghTwin, full_name: "diegonmarcos/Twin-X" };
  const r = run([pub("back-api")], existing, { ...(o.noToken ? {} : TOKEN), GITEA_REPOS_DIR: fx.repos, GITEA_LFS_DIR: fx.lfs, CLONE_ROOT: fx.vols, ...(o.env ?? {}) });
  retire = {}; retireApply = [];
  return r;
}
const del = (r: Run) => r.calls.filter((c) => c.startsWith("DELETE old-x"));
// G18 proven duplicate, not in retire_apply: dry run only, nothing mutated
{
  const fx = fixture(); const r = retireRun(fx);
  t("G18 proven duplicate outside retire_apply: DRY-RUN, no DELETE and no PATCH, exit 0",
    r.code === 0 && /PROVEN old-x -> twin-x/.test(r.out) && /DRY-RUN would delete old-x/.test(r.out) && r.calls.length === 0, `code=${r.code} calls=${r.calls.join("|")} ${r.out.slice(-400)}`);
}
// G19 in retire_apply: pause both, re-check, DELETE, restore the twin's interval; df before/after logged
{
  const fx = fixture(); const r = retireRun(fx, { apply: true });
  t("G19 apply: PATCH old 0, PATCH twin 0, DELETE old, twin interval restored — in that order",
    r.code === 0 && r.calls.join("|") === "PATCH old-x 0|PATCH twin-x 0|DELETE old-x|PATCH twin-x 1h0m0s", `code=${r.code} ${r.calls.join("|")} ${r.out.slice(-300)}`);
  t("G19 ... free space logged before and after the delete", /BEFORE delete: .*GiB.*GB/.test(r.out) && /AFTER delete: .*GiB.*GB/.test(r.out), r.out.slice(-300));
  t("G19 ... and the summary counts it", /RETIRE deleted=1 /.test(r.out), r.out.slice(-300));
}
// G20 a SOLE copy: the old repo holds an object the twin lacks -> kept, even in apply
{
  const fx = fixture({ extraInOld: true }); const r = retireRun(fx, { apply: true });
  t("G20 old repo with an object missing from the twin is KEPT (R4), no DELETE, no PATCH",
    r.code === 0 && del(r).length === 0 && r.calls.length === 0 && /KEEP old-x -> twin-x: R4 objects missing in twin \/ total: [1-9]/.test(r.out), `${r.calls.join("|")} ${r.out.slice(-400)}`);
}
// G21 the GitHub old name redirects somewhere else (or nowhere) -> kept
{
  const fx = fixture();
  const a = retireRun(fx, { apply: true, ghOld: 9999 });
  const b = retireRun(fx, { apply: true, ghOld: null });
  t("G21 old name resolving to a DIFFERENT GitHub repo id is KEPT (R2)", del(a).length === 0 && /R2 GitHub old name does not resolve/.test(a.out), a.out.slice(-300));
  t("G21 ... and an old name GitHub does not resolve at all is KEPT", del(b).length === 0 && /R2 /.test(b.out), b.out.slice(-300));
}
// G22 Gitea-only data blocks the delete: issues, pulls, releases, webhooks, deploy keys, wiki, LFS
{
  for (const kind of ["issues", "pulls", "releases", "hooks", "keys"]) {
    const fx = fixture(); const r = retireRun(fx, { apply: true, extra: { [`old-x.${kind}`]: [{ id: 1 }] } });
    t(`G22 ${kind} on the old repo: KEPT (R3)`, del(r).length === 0 && new RegExp(`R3 Gitea-only data: ${kind}=1`).test(r.out), r.out.slice(-300));
  }
  const fw = fixture(); fw.sh(`git init -q --bare ${fw.repos}/old-x.wiki.git`);
  const w = retireRun(fw, { apply: true });
  t("G22 a wiki repo on disk: KEPT (R3)", del(w).length === 0 && /R3 Gitea-only data: wiki/.test(w.out), w.out.slice(-300));
  const fl = fixture(); fl.sh(`mkdir -p ${fl.lfs}/ab/cd && echo x > ${fl.lfs}/ab/cd/abcdef`);
  const l = retireRun(fl, { apply: true });
  t("G22 any LFS object in the store: KEPT (R3, no LFS oid compare yet)", del(l).length === 0 && /R3 the LFS store/.test(l.out), l.out.slice(-300));
}
// G23 no GitHub token: the redirect cannot be proven -> kept
{
  const fx = fixture(); const r = retireRun(fx, { apply: true, noToken: true });
  t("G23 no GITHUB_MIRROR_TOKEN: KEPT (R2 unprovable)", del(r).length === 0 && /R2 /.test(r.out), r.out.slice(-300));
}
// G24 a mirror sync lands between the first proof and the delete -> the re-check after pause keeps it
{
  const fx = fixture();
  const hook = `[ -e ${fx.d}/hooked ] || { touch ${fx.d}/hooked; cd ${fx.w} && echo late > late && ${fx.G} add late && ${fx.G} commit -qm late && ${fx.G} push -q ${fx.repos}/old-x.git HEAD:refs/heads/late; }`;
  const r = retireRun(fx, { apply: true, env: { PATCH_HOOK: hook } });
  t("G24 objects arriving during the pause: re-check KEEPS it, no DELETE", del(r).length === 0 && /R4 re-check after pause failed/.test(r.out), `${r.calls.join("|")} ${r.out.slice(-300)}`);
  t("G24 ... and the twin's interval is restored", r.calls[r.calls.length - 1] === "PATCH twin-x 1h0m0s", r.calls.join("|"));
}
// G25 gitea container not running: every in-container probe fails closed
{
  const fx = fixture(); const r = retireRun(fx, { apply: true, env: { DOCKER_SH_FAIL: "1" } });
  t("G25 gitea stopped: KEPT, no DELETE", del(r).length === 0 && /KEEP old-x/.test(r.out), r.out.slice(-300));
}
// G26 the GitHub token never reaches curl's argv
{
  const fx = fixture(); const r = retireRun(fx);
  t("G26 GITHUB_MIRROR_TOKEN is not on any curl argv", !r.curlArgv.some((a) => a.includes(TOKEN.GITHUB_MIRROR_TOKEN)) && r.curlArgv.some((a) => a.includes("api.github.com")), r.curlArgv.filter((a) => a.includes("github")).join("|"));
}
// G31 a pull mirror has the pull-request unit OFF and Gitea answers /pulls with 404 (live
// 2026-12-23: all eight candidates kept as pulls=ERR). With the unit off, the PR count comes from
// Gitea's database, read-only, for the old repo's id; every failure of that probe keeps the repo.
{
  const OFFMETA = { ...OLDMETA, id: 77, has_pull_requests: false };
  const pulls404 = { "old-x": OFFMETA, "old-x.pulls.404": {} };
  const dbRun = (db: string | null, o: { env?: Record<string, string>; meta?: object; apply?: boolean } = {}) => {
    const fx = fixture(); const dbf = join(fx.d, "gitea.db"); if (db !== null) writeFileSync(dbf, db);
    return retireRun(fx, { apply: o.apply, extra: o.meta ? { "old-x": o.meta } : pulls404, env: { GITEA_DB: dbf, ...(o.env ?? {}) } });
  };
  const a = dbRun("78 5\n");
  t("G31 unit off, no PR row for the old repo's id: PROVEN (dry run), no DELETE", /PROVEN old-x -> twin-x/.test(a.out) && /DRY-RUN would delete old-x/.test(a.out) && del(a).length === 0, a.out.slice(-300));
  t("G31 ... the count is read with sqlite3 -readonly, for repo id 77, PR issues plus pull_request head/base",
    a.sqlite.length === 1 && a.sqlite[0].startsWith("-readonly ") && /repo_id=77 AND is_pull=1/.test(a.sqlite[0]) && /head_repo_id=77 OR base_repo_id=77/.test(a.sqlite[0]), a.sqlite.join("|"));
  const ap = dbRun("78 5\n", { apply: true });
  t("G31 ... and in retire_apply the proven repo is deleted", del(ap).length === 1, ap.calls.join("|"));
  const b = dbRun("77 2\n", { apply: true });
  t("G31 unit off, the DB holds PRs of the old repo: KEPT (R3 pulls=2)", del(b).length === 0 && /R3 Gitea-only data: pulls=2/.test(b.out), b.out.slice(-300));
  const c = dbRun(null, { apply: true });
  t("G31 unit off, the DB is missing or unreadable: KEPT (pulls=ERR)", del(c).length === 0 && /R3 Gitea-only data: pulls=ERR/.test(c.out), c.out.slice(-300));
  const d = dbRun("", { apply: true, env: { SQLITE_ANSWER: "Error: database is locked" } });
  t("G31 unit off, a non-integer answer: KEPT (pulls=ERR)", del(d).length === 0 && /R3 Gitea-only data: pulls=ERR/.test(d.out), d.out.slice(-300));
  const e = dbRun("", { apply: true, env: { NO_SQLITE: "1" } });
  t("G31 unit off, no sqlite3 in the image: KEPT (pulls=ERR)", del(e).length === 0 && /R3 Gitea-only data: pulls=ERR/.test(e.out), e.out.slice(-300));
  const f = dbRun("", { apply: true, env: { DOCKER_SH_FAIL: "1" } });
  t("G31 unit off, gitea stopped: KEPT, no DELETE", del(f).length === 0 && /KEEP old-x/.test(f.out), f.out.slice(-300));
  const g = dbRun("", { apply: true, meta: { ...OLDMETA, has_pull_requests: false } });
  t("G31 unit off but no repo id in the metadata: KEPT (pulls=ERR), the DB is not asked", del(g).length === 0 && /pulls=ERR/.test(g.out) && g.sqlite.length === 0, g.out.slice(-300));
  const fx = fixture(); const h = retireRun(fx, { apply: true, extra: { "old-x": { ...OLDMETA, id: 77, has_pull_requests: true }, "old-x.pulls.404": {} } });
  t("G31 unit ON and /pulls answers 404: KEPT (pulls=ERR), the DB is never a substitute", del(h).length === 0 && /R3 Gitea-only data: pulls=ERR/.test(h.out) && h.sqlite.length === 0, h.out.slice(-300));
}
// G32 R5: a clone on the host whose remote names the old repo (origin, the D2-alt `gitea` promisor,
// a submodule, GitHub as well since the agents rewrite GitHub to Gitea) keeps it; an unreadable probe keeps it.
{
  const cfg = (fx: ReturnType<typeof fixture>, rel: string, body: string) => {
    mkdirSync(join(fx.vols, rel, ".."), { recursive: true }); writeFileSync(join(fx.vols, rel), body);
  };
  const ok = (() => { const fx = fixture(); return retireRun(fx); })();
  t("G32 no clone names the old repo: PROVEN, and the 2 configs read are reported", /PROVEN old-x -> twin-x: .*0 of 2 clone configs reference it/.test(ok.out), ok.out.slice(-300));
  const runs = ok.docker.filter((l) => l.startsWith("run "));
  t("G32 ... the probe is a read-only, network-less, never-pulling container over both declared volumes",
    runs.length === 1 && / --pull never /.test(runs[0]) && / --network none /.test(runs[0]) && / --rm /.test(runs[0])
    && /-v octocode_repos:\/r\/octocode_repos:ro/.test(runs[0]) && /-v cloud-git-tree:\/r\/cloud-git-tree:ro/.test(runs[0])
    && !/-v [^ ]*:[^ ]*(?<!:ro)( |$)/.test(runs[0].replace(/-v \S+:ro/g, "")), runs.join("|"));
  const cases: [string, string, string][] = [
    ["agent origin on the old Gitea mirror", "cloud-git-tree/agent-dir/.git/config", `[remote "origin"]\n\turl = http://10.0.0.6:3002/diego/old-x.git\n`],
    ["octocode `gitea` promisor, upper case, no .git", "octocode_repos/twin-x/.git/config", `[remote "origin"]\n\turl = git@github.com:diegonmarcos/Twin-X.git\n[remote "gitea"]\n\turl = http://10.0.0.6:3002/diego/OLD-X\n\tpromisor = true\n\tpartialclonefilter = blob:none\n`],
    ["a GitHub ssh URL with the old name", "octocode_repos/other/.git/config", `[remote "origin"]\n\turl = git@github.com:diegonmarcos/old-x.git\n`],
    ["a pushurl only", "octocode_repos/other/.git/config", `[remote "up"]\n\tpushurl = https://github.com/diegonmarcos/old-x.git/\n`],
    ["a submodule", "cloud-git-tree/agent-dir/.git/modules/sub/config", `[remote "origin"]\n\turl = https://github.com/diegonmarcos/old-x\n`],
    ["a nested submodule", "cloud-git-tree/agent-dir/.git/modules/sub/modules/deep/config", `[remote "origin"]\n\turl = http://10.0.0.6:3002/diego/old-x.git\n`],
  ];
  for (const [what, rel, body] of cases) {
    const fx = fixture(); cfg(fx, rel, body); const r = retireRun(fx, { apply: true });
    t(`G32 ${what}: KEPT (R5), no DELETE, no PATCH`, del(r).length === 0 && !r.calls.some((c) => c.startsWith("PATCH")) && /R5 clone remotes on this host naming old-x \/ configs read: [1-9]/.test(r.out), r.out.slice(-300));
  }
  { const fx = fixture(); cfg(fx, "octocode_repos/other/.git/config", `[remote "origin"]\n\turl = http://10.0.0.6:3002/diego/old-x-extra.git\n\turl = http://10.0.0.6:3002/diego/x-old-x.git\n`);
    const r = retireRun(fx, { apply: true });
    t("G32 a different repo whose name merely contains the old name is not a reference: deleted", del(r).length === 1, r.out.slice(-300)); }
  { const fx = fixture(); fx.sh(`rm -rf ${fx.vols}/cloud-git-tree`); const r = retireRun(fx, { apply: true });
    t("G32 a declared clone volume missing on the host: KEPT (R5 ERR), and no container is run to create it", del(r).length === 0 && /R5 .*: ERR/.test(r.out) && !r.docker.some((l) => l.startsWith("run ")), r.out.slice(-300)); }
  { const fx = fixture(); fx.sh(`rm -rf ${fx.vols}/octocode_repos/twin-x/.git`); const r = retireRun(fx, { apply: true });
    t("G32 a declared volume with no clone config: KEPT (R5 ERR)", del(r).length === 0 && /R5 .*: ERR/.test(r.out), r.out.slice(-300)); }
  { const fx = fixture(); const r = retireRun(fx, { apply: true, env: { DOCKER_RUN_FAIL: "1" } });
    t("G32 the probe container cannot run (image absent, --pull never): KEPT (R5 ERR)", del(r).length === 0 && /R5 .*: ERR/.test(r.out), r.out.slice(-300)); }
  { const fx = fixture();
    const r = retireRun(fx, { apply: true, env: { PATCH_HOOK: `mkdir -p ${fx.vols}/cloud-git-tree/new/.git && printf '[remote "gitea"]\\n\\turl = http://10.0.0.6:3002/diego/old-x.git\\n' > ${fx.vols}/cloud-git-tree/new/.git/config` } });
    t("G32 a clone pointing at the old repo appears during the pause: re-check KEEPS it, no DELETE", del(r).length === 0 && /R5 re-check after pause failed: [1-9]/.test(r.out), `${r.calls.join("|")} ${r.out.slice(-300)}`);
    t("G32 ... and the twin's interval is restored", r.calls[r.calls.length - 1] === "PATCH twin-x 1h0m0s", r.calls.join("|")); }
  const mp = build.gitea.mirror_policy;
  t("G32 the declaration lists both D2-alt clone volumes and a probe image",
    ["octocode_repos", "cloud-git-tree"].every((v) => (mp.clone_reference_volumes ?? []).includes(v)) && typeof mp.clone_probe_image === "string" && mp.clone_probe_image.length > 0, JSON.stringify(mp.clone_reference_volumes));
  const flake = readFileSync(join(here, "flake.nix"), "utf8");
  t("G32 flake.nix renders CLONE_VOLUMES and CLONE_IMAGE from mirror_policy", /CLONE_VOLUMES\s*=\s*lib\.concatStringsSep " " cloneVolumes/.test(flake) && /clone_reference_volumes or \[\]/.test(flake) && /CLONE_IMAGE\s*=\s*cloneImage/.test(flake) && /clone_probe_image or ""/.test(flake));
}
// G33 live 2026-12-23: two init runs overlapped on the canary delete; the second read the twin's interval
// while the first had it paused and "restored" 0s, leaving the twin's mirror sync off.
{
  const declared = build.gitea.mirror_interval;
  const paused = { ...TWINMETA, mirror_interval: "0s" };
  const fx = fixture(); const r = retireRun(fx, { apply: true, extra: { "twin-x": paused } });
  t("G33 a twin found paused is restored to the declared interval after the delete, never to 0s",
    r.calls[r.calls.length - 1] === `PATCH twin-x ${declared}` && del(r).length === 1, r.calls.join("|"));
  const gone = (twin: object) => {
    const f = fixture(); retire = { "old-x": "twin-x" };
    const o = run([pub("back-api")], { "back-api": { empty: false, private: false }, "twin-x": twin }, { ...TOKEN, GITEA_REPOS_DIR: f.repos, GITEA_LFS_DIR: f.lfs, CLONE_ROOT: f.vols });
    retire = {}; return o;
  };
  const a = gone(paused), b = gone(TWINMETA);
  t("G33 old already retired and the twin paused: sync resumed", a.code === 0 && a.calls.join("|") === `PATCH twin-x ${declared}`, a.calls.join("|") + " " + a.out.slice(-300));
  t("G33 ... a healthy twin is not touched", b.code === 0 && b.calls.length === 0, b.calls.join("|"));
}
// G34 runs never overlap: while another process holds the lock, a run fails without touching Gitea
{
  const d = mkdtempSync(join(tmpdir(), "lock-")), lock = join(d, "lock"), ready = join(d, "ready");
  const holder = spawn("flock", [lock, "sh", "-c", `touch ${ready}; exec sleep 30`], { stdio: "ignore", detached: true });
  for (let i = 0; i < 100 && !existsSync(ready); i++) spawnSync("sleep", ["0.1"]);
  const r = run([pub("back-api")], {}, { INIT_LOCK_FILE: lock, INIT_LOCK_WAIT: "1" });
  process.kill(-holder.pid!);
  t("G34 lock held elsewhere: exit 1 naming the lock, no Gitea call", r.code === 1 && /holds the lock/.test(r.out) && r.calls.length === 0 && r.curlArgv.length === 0, `code=${r.code} ${r.calls.join("|")} ${r.out.slice(-300)}`);
}
// G35 the wait is a real wait: a lock freed within INIT_LOCK_WAIT lets the run proceed
{
  const d = mkdtempSync(join(tmpdir(), "lock2-")), lock = join(d, "lock"), ready = join(d, "ready");
  spawn("flock", [lock, "sh", "-c", `touch ${ready}; exec sleep 2`], { stdio: "ignore" });
  for (let i = 0; i < 100 && !existsSync(ready); i++) spawnSync("sleep", ["0.1"]);
  const r = run([pub("back-api")], { "back-api": { empty: false, private: false } }, { INIT_LOCK_FILE: lock, INIT_LOCK_WAIT: "20" });
  t("G35 lock freed during the wait: the run proceeds, exit 0", r.code === 0 && !/holds the lock/.test(r.out) && r.curlArgv.length > 0, `code=${r.code} ${r.out.slice(-300)}`);
}
// G27-G30 the declaration
{
  const mp = build.gitea.mirror_policy;
  const rm: Record<string, string> = mp.retire_duplicates ?? {};
  const ap: string[] = mp.retire_apply ?? [];
  t("G27 retire_duplicates is declared and non-empty", Object.keys(rm).length > 0, JSON.stringify(rm));
  t("G27 ffront and cloud_db_lfs are NOT retired (twin unnamed, no LFS oid compare)", !("ffront" in rm) && !("cloud_db_lfs" in rm), JSON.stringify(Object.keys(rm)));
  t("G28 no twin is itself retired, and no repo is its own twin", Object.entries(rm).every(([o, w]) => o !== w && !(w in rm)), JSON.stringify(rm));
  t("G28 retire_apply only names declared duplicates", ap.every((n) => n in rm), JSON.stringify(ap));
  t("G28 an excluded repo is never a retire candidate or twin", Object.entries(rm).every(([o, w]) => !exclude.includes(o) && !exclude.includes(w)));
  const flake = readFileSync(join(here, "flake.nix"), "utf8");
  t("G29 flake.nix renders RETIRE_BLOCK and RETIRE_APPLY from mirror_policy", /RETIRE_BLOCK\s*=\s*retireBlock/.test(flake) && /retire_duplicates or \{\}/.test(flake) && /RETIRE_APPLY\s*=/.test(flake));
  // G30 "no declared config references the old name": scan the repo's declared sources for a
  // Gitea URL of a retired name (dist/ is generated, z_archive is retired, this dir documents them).
  const root = join(here, "../.."), hits: string[] = [];
  const names = Object.keys(rm).map((n) => n.replace(/[.]/g, "\\."));
  const re = new RegExp(`(?:3002|gitea[^\\s"']*|AGENT_GIT_FETCH_BASE[^\\s"']*)/(?:diego/)?(?:${names.join("|")})\\.git\\b`);
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if ([".git", "node_modules", "dist", "z_archive", "infra-dat_gitea"].includes(e.name)) continue;
      const pth = join(dir, e.name);
      if (e.isDirectory()) walk(pth);
      else if (/\.(json|nix|ya?ml|sh|tpl|ts|mjs|py)$/.test(e.name) && existsSync(pth) && statSync(pth).size < 2e6 && re.test(readFileSync(pth, "utf8"))) hits.push(pth.slice(root.length + 1));
    }
  };
  walk(root);
  t("G30 no declared config fetches a retired old name from Gitea", hits.length === 0, hits.join(", "));
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
