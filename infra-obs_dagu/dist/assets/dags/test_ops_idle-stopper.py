#!/usr/bin/env python3
"""#2460: the sweep posts to the waker, a silent waker is one alert and a red run, and the container and
endpoint checks do not report a service that is stopped by design. Mutants go red.
Run: python3 src/dags/test_ops_idle-stopper.py  (exit 0 = pass)"""
import os, stat, subprocess, sys, tempfile, yaml

HERE = os.path.dirname(os.path.abspath(__file__))


def step(dag):
    return yaml.safe_load(open(os.path.join(HERE, dag)))["steps"][0]["command"]


CURL = """#!/bin/sh
case "$*" in
  *ntfy*) printf '%s\\n' "$*" >> "$POSTS"; exit 0 ;;
  *"/sweep"*) echo x >> "$POSTS.tries"
    case "$WAKER" in
      up) ;;
      recreating) [ "$(wc -l < "$POSTS.tries")" -gt 2 ] || exit 7 ;;  # refused twice, then the new container
      hung) exit 28 ;;
      *) exit 7 ;;
    esac
    echo '{"stopped": []}' ;;
  *"/status"*) [ "$WAKER" = up ] || exit 7; echo "$STATUS" ;;
  *"10.0.0.6:8199"*) echo "$LATEST" ;;
  *) exit 7 ;;
esac
"""


def run(cmd, **env):
    with tempfile.TemporaryDirectory() as tmp:
        curl = os.path.join(tmp, "curl")
        open(curl, "w").write(CURL)
        os.chmod(curl, os.stat(curl).st_mode | stat.S_IEXEC)
        posts = os.path.join(tmp, "posts")
        jev = os.path.join(tmp, "jev.sh")
        open(jev, "w").write("exit 0\n")
        full = dict(os.environ, PATH=tmp + os.pathsep + os.environ["PATH"], POSTS=posts, NTFY_URL="http://ntfy",
                    WAKER_URL="http://waker", JEV_ASK=jev, ALERT_STATE_DIR=os.path.join(tmp, "state"),
                    ALERT_LIB=os.path.join(HERE, "lib/alert-state.sh"), **env)
        sleep = os.path.join(tmp, "sleep")
        open(sleep, "w").write("#!/bin/sh\nexit 0\n")
        os.chmod(sleep, 0o755)
        r = subprocess.run(["sh", "-c", cmd], env=full, capture_output=True, text=True, timeout=60)
        tries = posts + ".tries"
        run.tries = len(open(tries).readlines()) if os.path.exists(tries) else 0
        return r.returncode, r.stdout, open(posts).read() if os.path.exists(posts) else ""


failed = []


def check(label, ok):
    if not ok:
        failed.append(label)


sweep = step("ops_idle-stopper.yaml")
code, out, posts = run(sweep, WAKER="up")
check("sweep reaches the waker", code == 0 and "stopped" in out and not posts)
code, out, posts = run(sweep, WAKER="down")
check("a silent waker is red with one alert", code == 1 and posts.count("health_containers") == 1 and run.tries == 7)
code, out, posts = run(sweep, WAKER="recreating")
check("a waker being recreated by a Ship is waited for, no alert", code == 0 and "stopped" in out and not posts and run.tries == 3)
code, out, posts = run(sweep, WAKER="hung")
check("a sweep past its time limit is not repeated", code == 1 and run.tries == 1 and "health_containers" in posts)
# mutant: no retry -> the redeploy gap is reported as an outage again
mutant = sweep.replace('[ "$try" -ge 7 ]', '[ "$try" -ge 1 ]')
check("mutant anchor (retry)", mutant != sweep)
code, out, posts = run(mutant, WAKER="recreating")
check("mutant: one refused connection stays quiet", code == 1 and "health_containers" in posts)

health = step("health_docker-containers.yaml")
latest = '{"containers":[{"name":"revealmd_app","health":"exited","status":"Exited (143)"}]}'
idle = '{"idle_containers":["revealmd_app"]}'
code, out, posts = run(health, WAKER="up", STATUS=idle, LATEST=latest)
check("a service stopped by design is not reported", code == 0 and "revealmd_app" not in posts)
code, out, posts = run(health, WAKER="up", STATUS='{"idle_containers":[]}', LATEST=latest)
check("any other exited container still is", code == 1 and "revealmd_app" in out)
code, out, posts = run(health, WAKER="down", STATUS=idle, LATEST=latest)
check("without the waker nothing is excused", code == 1 and "revealmd_app" in out)
# mutant: the exclusion removed -> the idle service is reported as down
mutant = health.replace('grep -vxF -f "$IDLE_FILE"', "cat")
check("mutant anchor", mutant != health)
code, out, posts = run(mutant, WAKER="up", STATUS=idle, LATEST=latest)
check("mutant: stopped idle service reported as down stays green", code == 1)
check("endpoint probe identifies itself", "-A c3-health-probe" in step("health_service-endpoints.yaml"))

if failed:
    print("\n".join("FAIL " + f for f in failed))
    sys.exit(1)
print("idle stopper and idle-aware health OK")
