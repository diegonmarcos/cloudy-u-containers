#!/usr/bin/env python3
"""Errors only: a success, recovery or routine report never posts to an alert topic; it goes to alert_resolve (tagged from-<topic>,
so the Cloud Chat router still resolves the error post). A failure stays in its alert topic.
  S  every DAG: a curl post that is priority 2 or tagged white_check_mark goes to alert_resolve
  G  dev_gha-status run with a stubbed GitHub API: success / cancelled / skipped -> nothing, failure / timed_out -> ci_gha,
     the success after a failure -> alert_resolve, the same finished run is posted once
  L  alert_clear (lib/alert-state.sh) posts to alert_resolve tagged from-<topic>; alert_fire stays in the alert topic
  P  weekly capacity and connection reports: priority 2 -> alert_resolve, priority 3 (flags something) stays
  H  a failed Ship whose Deploy gate is annotated verdict='held' -> one priority-2 info to alert_resolve (from-deploy_ship)
     with the dispatch line and no priority-4 post; any other failed Ship (or unreadable annotations) -> ci_gha and deploy_ship
  F  every curl post to alert_resolve carries a from-<topic> tag
  C  no channel declaration lists alert_resolve (ntfy topics, C3 channel catalogue, router topic_channels)
Each is run again against a planted mutation and must turn red.   Run: python3 src/dags/test_errors_only_routing.py"""
import datetime, json, os, re, subprocess, sys, tempfile
import yaml

HERE = os.path.dirname(os.path.abspath(__file__))
INFO = "alert_resolve"
ALERT = re.compile(r"^(ci_|health_|sec_|infra_|ops_backups$|ops_reports$|logs_journal$|fleet_advisory$)")
DAGS = {f: open(os.path.join(HERE, f)).read() for f in sorted(os.listdir(HERE)) if f.endswith(".yaml")}
LIB = open(os.path.join(HERE, "lib", "alert-state.sh")).read()
fails = []


def check(name, cond, detail=""):
    print(("ok   " if cond else "FAIL ") + name + ("" if cond else f"  {detail}"))
    if not cond: fails.append(name)


def posts(src):
    """(topic, segment) of every literal curl post of one DAG"""
    body = src.replace("\\\n", " ")
    for seg in re.split(r"(?=\bcurl )", body):
        line = seg.split("\n")[0]
        m = re.search(r'\$NTFY_URL/([A-Za-z0-9_-]+)"', line)
        if m: yield m.group(1), line


def static(dags):
    bad = []
    for f, src in dags.items():
        for topic, seg in posts(src):
            success = re.search(r'Priority: [12]"', seg) or "white_check_mark" in seg
            if success and ALERT.match(topic): bad.append(f"{f}: a success/routine post goes to {topic}")
    return bad


def tagged(dags):
    return [f"{f}: a post to {INFO} without a from- tag" for f, src in dags.items() for topic, seg in posts(src)
            if topic == INFO and not re.search(r'Tags: [^"]*\bfrom-[a-z]', seg)]


ROOT = os.path.join(HERE, "..", "..", "..")


def declared():
    load = lambda *p: json.load(open(os.path.join(ROOT, *p)))
    ntfy = load("infra-obs_ntfy", "build.json")
    return {"ntfy topics": ntfy["topics"], "ntfy infra_extra": ntfy["alert_channels"]["infra_extra"],
            "C3 channel catalogue": load("infra-api_cloudy-c3-api", "src", "code", "api", "alert-channels.json")["channels"],
            "router topic_channels": load("user-comm_chat-mattermost", "build.json")["containers"]}


def listed(decl):
    """the declarations naming the control topic as a channel, a topic or an alias"""
    def has(o, key=None):
        if isinstance(o, dict):
            return any((key == "topic_channels" and INFO == k) or has(v, k) for k, v in o.items())
        if isinstance(o, list): return any(has(v, key) for v in o)
        return o == INFO and key not in ("info_topic",)
    return [f"{n} lists {INFO}" for n, o in decl.items() if has(o, n.split()[-1])]


STUB_CURL = r'''#!/bin/sh
out=; url=; tags=
while [ $# -gt 0 ]; do
  case "$1" in -o) out=$2; shift ;; -H) case "$2" in "Tags: "*) tags=${2#Tags: } ;; esac; shift ;; -d|-w|-X|-m) shift ;; http*) url=$1 ;; esac
  shift
done
case "$url" in
  https://api.github.com/*) repo=${url#*/repos/o/}; repo=${repo%%/*}; cat "$FIX/$repo.json" > "$out"; printf 200 ;;
  *) echo "${url##*/}|$tags" >> "$FIX/posts" ;;
esac
'''


def gha(src, runs, times=2, failed=()):
    step = yaml.safe_load(src)["steps"][0]["command"]
    now = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    with tempfile.TemporaryDirectory() as d:
        open(f"{d}/curl", "w").write(STUB_CURL); os.chmod(f"{d}/curl", 0o755)
        os.makedirs(f"{d}/seen")
        for repo, conclusion in runs.items():
            json.dump({"workflow_runs": [{"name": "w", "status": "completed", "conclusion": conclusion, "head_branch": "main",
                                          "created_at": now, "html_url": f"https://x/{repo}/1"}]}, open(f"{d}/{repo}.json", "w"))
        for repo in failed:
            open(f"{d}/seen/{repo}.open", "w").write("0 2000-01-01T00:00:00Z\n")
        env = dict(os.environ, PATH=f"{d}:{os.environ['PATH']}", FIX=d, GH_ORG="o", GH_REPOS=",".join(runs), NTFY_URL="http://n",
                   GITHUB_TOKEN="x", GHA_STATE_DIR=f"{d}/seen", PROOF_ALWAYS="", PROOF_DISPATCH="")
        for _ in range(times):
            r = subprocess.run(["sh", "-ec", step], env=env, capture_output=True, text=True)
            assert r.returncode == 0, r.stderr
        return open(f"{d}/posts").read().split() if os.path.exists(f"{d}/posts") else []


def gha_check(src):
    got = gha(src, {"a": "success", "b": "failure", "c": "cancelled", "e": "timed_out", "f": "skipped", "g": "success"}, failed=("g",))
    want = sorted(["ci_gha|x", "ci_gha|hourglass_flowing_sand", "alert_resolve|white_check_mark,from-ci_gha"])
    return [] if sorted(got) == want else [f"gha posts {got}"]


STUB_SHIP = r'''#!/bin/sh
out=; url=; prio=; body=; tags=
while [ $# -gt 0 ]; do
  case "$1" in -o) out=$2; shift ;; -H) case "$2" in "Priority: "*) prio=${2#Priority: } ;; "Tags: "*) tags=${2#Tags: } ;; esac; shift ;; -d) body=$2; shift ;; -w|-X|-m) shift ;; http*) url=$1 ;; esac
  shift
done
case "$url" in
  */annotations) cat "$FIX/annotations.json" ;;
  */jobs\?*) cat "$FIX/jobs.json" ;;
  https://api.github.com/*) cat "$FIX/runs.json" > "$out"; printf 200 ;;
  *) echo "${url##*/}|$prio|$tags|$(printf '%s' "$body" | tr '\n' ' ')" >> "$FIX/posts" ;;
esac
'''


def ship_posts(src, message, annotations_ok=True):
    step = yaml.safe_load(src)["steps"][0]["command"]
    now = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    with tempfile.TemporaryDirectory() as d:
        open(f"{d}/curl", "w").write(STUB_SHIP); os.chmod(f"{d}/curl", 0o755)
        os.makedirs(f"{d}/seen")
        json.dump({"workflow_runs": [{"id": 7, "run_attempt": 1, "name": "Ship", "status": "completed", "conclusion": "failure",
                                      "head_branch": "main", "created_at": now, "updated_at": now, "html_url": "https://x/7",
                                      "path": ".github/workflows/ship.yml", "event": "repository_dispatch"}]}, open(f"{d}/runs.json", "w"))
        json.dump({"jobs": [{"id": 9, "name": "Deploy gate", "conclusion": "failure"}]}, open(f"{d}/jobs.json", "w"))
        open(f"{d}/annotations.json", "w").write(json.dumps([{"message": message}]) if annotations_ok else '{"message": "Forbidden"}')
        env = dict(os.environ, PATH=f"{d}:{os.environ['PATH']}", FIX=d, GH_ORG="o", GH_REPOS="cloudy-t-infra", NTFY_URL="http://n",
                   GITHUB_TOKEN="x", GHA_STATE_DIR=f"{d}/seen", PROOF_ALWAYS="", PROOF_DISPATCH="",
                   DEPLOY_WORKFLOWS="cloudy-t-infra/ship.yml")
        for _ in range(2):
            r = subprocess.run(["sh", "-ec", step], env=env, capture_output=True, text=True)
            assert r.returncode == 0, r.stderr
        return open(f"{d}/posts").read().splitlines() if os.path.exists(f"{d}/posts") else []


def held_check(src):
    held = ("verdict='held': every changed service is auth plane (infra-sec_caddy) and was held out of the automatic Ship (#1886). "
            "Nothing was deployed. Ship it with an approved workflow_dispatch: services=infra-sec_caddy.")
    bad = []
    got = ship_posts(src, held)
    line = "gh workflow run ship.yml -R o/cloudy-t-infra -f services=infra-sec_caddy"
    if len(got) != 1 or not got[0].startswith("alert_resolve|2|lock,from-deploy_ship|") or line not in got[0]: bad.append(f"held posts {got}")
    for label, args in (("real failure", ("detect required a ship (verdict='ship')",)), ("unreadable annotations", (held, False))):
        got = sorted(p.split("|")[0] + "|" + p.split("|")[1] for p in ship_posts(src, *args))
        if got != ["ci_gha|4", "deploy_ship|4"]: bad.append(f"{label} posts {got}")
    return bad


def lib_check(lib):
    with tempfile.TemporaryDirectory() as d:
        open(f"{d}/lib.sh", "w").write(lib)
        open(f"{d}/curl", "w").write(STUB_CURL); os.chmod(f"{d}/curl", 0o755)
        env = dict(os.environ, PATH=f"{d}:{os.environ['PATH']}", FIX=d, NTFY_URL="http://n", ALERT_STATE_DIR=f"{d}/st")
        env.pop("ALERT_INFO_TOPIC", None)
        subprocess.run(["sh", "-ec", f". {d}/lib.sh; alert_fire k health_dns 4 T b; alert_clear k health_dns OK fine"], env=env, check=True, capture_output=True)
        got = open(f"{d}/posts").read().split()
    return [] if got == ["health_dns|warning", "alert_resolve|white_check_mark,from-health_dns"] else [f"lib posts {got}"]


def prio_check(dags):
    bad = []
    for f, origin in (("ops_capacity-review.yaml", "ops_reports"), ("security_auth-events.yaml", "sec_connections")):
        m = re.search(r"^\s*(TOPIC=alert_resolve; .*)$", dags[f], re.M)
        if not m or '"$NTFY_URL/$TOPIC"' not in dags[f]: bad.append(f"{f}: no priority topic choice"); continue
        for prio, want in (("2", "alert_resolve"), ("3", origin)):
            got = subprocess.run(["sh", "-ec", f"PRIO={prio}; {m.group(1)}\necho $TOPIC"], capture_output=True, text=True).stdout.strip()
            if got != want: bad.append(f"{f}: priority {prio} -> {got!r}, want {want}")
    return bad


for name, fn, src in (("S static DAG posts", static, DAGS), ("G dev_gha-status", gha_check, DAGS["dev_gha-status.yaml"]),
                      ("H held Ship is one info, not an error", held_check, DAGS["dev_gha-status.yaml"]),
                      ("L alert-state clear/fire", lib_check, LIB), ("P priority decides the report topic", prio_check, DAGS),
                      ("F alert_resolve posts are from- tagged", tagged, DAGS), ("C no channel lists alert_resolve", listed, declared())):
    r = fn(src); check(name, not r, r)


def mutate(src, old, new):
    out = src.replace(old, new)
    assert out != src, "mutant did not apply: " + old
    return out


MUT = [
    ("a mail OK post returns to the alert topic", static, {**DAGS, "health_mail-full.yaml": mutate(DAGS["health_mail-full.yaml"], '$NTFY_URL/alert_resolve"', '$NTFY_URL/infra_mail-health"')}),
    ("a successful run posts to ci_gha", gha_check, mutate(DAGS["dev_gha-status.yaml"], 'TOPIC=alert_resolve ;;\n            skipped', 'TOPIC=ci_gha ;;\n            skipped')),
    ("a held Ship is posted as a failure again", held_check, mutate(DAGS["dev_gha-status.yaml"], 'if [ -n "$HELD" ]; then', 'if false; then')),
    ("a success with no open failure posts", gha_check, mutate(DAGS["dev_gha-status.yaml"], """'BEGIN { exit !(a > b) }' || continue""", """'BEGIN { exit !(a > b) }' || :""")),
    ("a cancelled run posts an info message", gha_check, mutate(DAGS["dev_gha-status.yaml"], 'skipped|neutral|cancelled) continue ;;', 'cancelled) PRIORITY=2; TAG=x ;;')),
    ("an info post on an alert topic", static, {"x.yaml": 'curl -X POST "$NTFY_URL/ci_gha" -H "Priority: 1"'}),
    ("an untagged post to alert_resolve", tagged, {**DAGS, "ops_docker-prune.yaml": mutate(DAGS["ops_docker-prune.yaml"], ",from-ops_reports", "")}),
    ("a ntfy topic lists alert_resolve", listed, {"ntfy topics": [{"name": INFO}]}),
    ("a catalogue channel lists alert_resolve", listed, {"C3 channel catalogue": [{"aliases": [INFO]}]}),
    ("the router gives alert_resolve a channel", listed, {"router topic_channels": {"routing": {"topic_channels": {INFO: "c3"}}}}),
    ("the same run is re-posted", gha_check, mutate(DAGS["dev_gha-status.yaml"], '&& continue\n', '&& :\n')),
    ("a recovery returns to the alert topic", lib_check, mutate(LIB, '"${ALERT_INFO_TOPIC:-alert_resolve}" "$3"', '"$2" "$3"')),
    ("the clean report returns to the alert topic", prio_check, {**DAGS, "ops_capacity-review.yaml": mutate(DAGS["ops_capacity-review.yaml"], "TOPIC=alert_resolve;", "TOPIC=ops_reports;")}),
]
for name, fn, src in MUT:
    check("red on mutant: " + name, bool(fn(src)))
print("FAILED" if fails else "PASS")
sys.exit(1 if fails else 0)
