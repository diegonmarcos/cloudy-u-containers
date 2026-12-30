#!/usr/bin/env python3
"""#2462: ops_configs-sync starts the data repo's configs-sync workflow; a refused start or a failed last run is one
alert and a red run; the token is never on a command line. Mutants go red.
Run: python3 src/dags/test_ops_configs-sync.py  (exit 0 = pass)"""
import os, subprocess, sys, tempfile, yaml

HERE = os.path.dirname(os.path.abspath(__file__))
DAG = yaml.safe_load(open(os.path.join(HERE, "ops_configs-sync.yaml")))
STEP = DAG["steps"][0]["command"]

CURL = """#!/bin/sh
printf '%s\\n' "$*" >> "$ARGV"
case "$*" in
  *ntfy*) printf '%s\\n' "$*" >> "$POSTS" ;;
  */dispatches) cat >/dev/null; echo x >> "$STARTS"; printf '%s' "$CODE" ;;
  */runs*) cat >/dev/null
    # newest first, as GitHub lists them: a running one (only without status=completed), then LAST, then OLDER
    R='{"conclusion":"%s","html_url":"u"}'
    L="$(printf "$R" "$LAST"),$(printf "$R" "$OLDER")"
    case "$*" in *status=completed*) ;; *) L="{\\"conclusion\\":null,\\"html_url\\":\\"u\\"},$L" ;; esac
    printf '{"workflow_runs":[%s]}' "$L" ;;
  *) exit 7 ;;
esac
"""


def run(cmd, code="204", last="success", older="success"):
    with tempfile.TemporaryDirectory() as tmp:
        curl = os.path.join(tmp, "curl")
        open(curl, "w").write(CURL)
        os.chmod(curl, 0o755)
        f = {n: os.path.join(tmp, n) for n in ("ARGV", "POSTS", "STARTS")}
        env = dict(os.environ, PATH=tmp + os.pathsep + os.environ["PATH"], LIB=os.path.join(HERE, "lib"),
                   NTFY_URL="http://ntfy", GH_WORKFLOW="o/r/actions/workflows/w.yml", GITHUB_TOKEN="sekret",
                   ALERT_STATE_DIR=os.path.join(tmp, "state"), CODE=code, LAST=last, OLDER=older, **f)
        r = subprocess.run(["sh", "-ec", cmd], env=env, capture_output=True, text=True, timeout=60)
        read = lambda p: open(p).read() if os.path.exists(p) else ""
        return r.returncode, read(f["STARTS"]), read(f["POSTS"]), read(f["ARGV"]) + r.stdout + r.stderr


failed = []


def check(label, ok):
    if not ok:
        failed.append(label)


code, starts, posts, seen = run(STEP)
check("a run is started, green and quiet", code == 0 and starts and not posts)
check("the token is not on a command line or in the log", "sekret" not in seen)
code, starts, posts, _ = run(STEP, code="403")
check("a refused start is red with one alert", code == 1 and posts.count("ops_reports") == 1)
code, starts, posts, _ = run(STEP, last="failure")
check("a failed last run is red, and a new run is still started", code == 1 and starts and "ops_reports" in posts)
code, _, posts, _ = run(STEP, older="failure")
check("an older failure behind a successful newest completed run is quiet", code == 0 and not posts)
check("the clock is at most 30 minutes", DAG["schedule"] in ("*/15 * * * *", "*/30 * * * *", "*/10 * * * *"))
# mutants
m = STEP.replace('"$API/dispatches"', '"$API/nothing"')
check("mutant anchor (dispatch)", m != STEP)
check("mutant: nothing started is red", run(m)[0] == 1)
m = STEP.replace('[ "$HTTP" = 204 ]', 'true')
check("mutant anchor (status)", m != STEP)
check("mutant: a refused start passes (the checks above would catch it)", run(m, code="403")[0] == 0)

m = STEP.replace("status=completed&", "")
check("mutant anchor (completed)", m != STEP)
check("mutant: judging a run still in progress posts with a green newest run", run(m)[0] == 1)
m = STEP.replace(".workflow_runs[0]", ".workflow_runs[1]")
check("mutant anchor (newest)", m != STEP)
check("mutant: judging an older run posts an old failure", run(m, older="failure")[0] == 1)

if failed:
    print("FAIL: " + "; ".join(failed))
    sys.exit(1)
print("test_ops_configs-sync: OK")
