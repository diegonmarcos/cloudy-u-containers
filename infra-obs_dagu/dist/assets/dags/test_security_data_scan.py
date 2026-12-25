#!/usr/bin/env python3
"""#2382 the digest step of security_data_scan under stub curl: one post per unresolved finding class, never per line,
no matched text in a post, a repeat is not re-posted, a class that is gone is resolved, an incomplete scan resolves
nothing. Each rule is red against a planted mutation. Run: python3 src/dags/test_security_data_scan.py (needs yaml, jq, sh)"""
import json, os, subprocess, sys, tempfile
import yaml

HERE = os.path.dirname(os.path.abspath(__file__))
TOPIC = "health_report_cloud-sec-data-report"
STEP = next(s for s in yaml.safe_load(open(os.path.join(HERE, "security_data_scan.yaml")))["steps"] if s["name"] == "alert-digest")
REPORT = "/var/lib/dagu/data/cloud-data/y_old/reports/dist/cloud_sec_data.json"


def check_(name, details, severity="Warning", passed=False):
    return {"name": name, "details": details, "severity": severity, "passed": passed}


FINDINGS = [
    check_("repo-scan:alpha:db_password_env", "a/one.env:3  [db_password_env]  SECRETLINE", "Critical"),
    check_("repo-scan:alpha:db_password_env", "a/one.env:9  [db_password_env]  SECRETLINE", "Critical"),
    check_("repo-scan:beta:hist:db_password_env", "commit 0123abcd  b/two.yml  [db_password_env]  SECRETLINE"),
    check_("repo-scan:beta:hist:activation_script:table_password", "commit 0123abcd  b/build.sh  [activation_script:table_password]  SECRETLINE"),
    check_("repo-scan:alpha", "scanned", "Info", True),
    check_("repo-scan: total", "4 findings", "Warning"),
]


def run(checks, state, mutate=None):
    d = tempfile.mkdtemp()
    log = os.path.join(d, "log")
    with open(os.path.join(d, "curl"), "w") as f:
        f.write('''#!/bin/sh
url=""; p=""; data=""
while [ $# -gt 0 ]; do case "$1" in
  -H) case "$2" in Priority:*) p="${2#Priority: }";; esac; shift 2;;
  -d) data="$2"; shift 2;; -X|-m) shift 2;; http*) url="$1"; shift;; *) shift;; esac; done
printf '%s|%s\\n' "${url##*/}" "$p" >> "$STUB_LOG"
printf '%s\\n' "$data" >> "$STUB_LOG.bodies"
''')
    os.chmod(os.path.join(d, "curl"), 0o755)
    report = os.path.join(d, "report.json")
    json.dump({"repo_checks": checks}, open(report, "w"))
    cmd = STEP["command"].replace(REPORT, report)
    if mutate:
        assert mutate[0] in cmd, "mutation anchor missing: " + mutate[0]
        cmd = cmd.replace(*mutate)
    env = dict(os.environ, PATH=d + os.pathsep + os.environ["PATH"], STUB_LOG=log, NTFY_URL="http://ntfy.test",
               ALERT_LIB=os.path.join(HERE, "lib", "alert-state.sh"), ALERT_STATE_DIR=state)
    r = subprocess.run(["sh", "-c", cmd], env=env, capture_output=True, text=True, timeout=60)
    read = lambda p: open(p).read() if os.path.exists(p) else ""
    return r.returncode, read(log).split(), read(log + ".bodies")


def verdict(mutate=None):
    bad = []
    state = tempfile.mkdtemp()
    rc, posts, bodies = run(FINDINGS, state, mutate)
    if rc or sorted(posts) != [TOPIC + "|3", TOPIC + "|4"]:
        bad.append(f"one post per class: rc={rc} {posts}")
    if "SECRETLINE" in bodies:
        bad.append("a matched line was posted")
    for want in ("3 unresolved finding(s): 2 in the current tree, 1 in git history.", "alpha a/one.env", "beta b/two.yml", "beta b/build.sh"):
        if want not in bodies:
            bad.append("body lacks " + want)
    if run(FINDINGS, state, mutate)[1]:
        bad.append("a repeat was re-posted")
    partial = [check_("repo-scan:alpha:repo-scan.git-failed", "git log: this repository was not fully scanned", "Critical")]
    posts = run(partial, state, mutate)[1]
    if posts != [TOPIC + "|4"]:
        bad.append(f"an incomplete scan must post itself and resolve nothing: {posts}")
    posts = run([check_("repo-scan:/repos/gone", "declared repo not present")], state, mutate)[1]
    if posts != [TOPIC + "|3"]:
        bad.append(f"a missing repository must resolve nothing: {posts}")
    posts = run([check_("repo-scan: total", "0 findings", "Info", True)], state, mutate)[1]
    if posts != ["alert_resolve|2"] * 4 or os.listdir(state):
        bad.append(f"a clean scan must resolve every class on alert_resolve: {posts}")
    if run([], tempfile.mkdtemp(), mutate)[0] == 0:
        bad.append("a report without a repository scan passed")
    return bad


bad = verdict()
if bad:
    sys.exit("FAIL: " + "; ".join(bad))
MUTANTS = {
    "a post per line": ("group_by(class)[]", ".[] | [.]"),
    "the matched line posted": ("+ $places[:10]", "+ map(.details)"),
    "resolved after an incomplete scan": ("not-scanned|repo-scan[.]git-failed", "nothing"),
    "a gone class stays open": ('|| alert_clear "$key"', '|| true "$key"'),
    "an empty report passes": ("(.repo_checks | length) > 0", "true"),
}
for name, m in MUTANTS.items():
    if not verdict(m):
        sys.exit(f"FAIL: mutant survived: {name}")
print(f"ok   security_data_scan digest: one post per unresolved class, resolve on a full scan only; {len(MUTANTS)} mutants red")
