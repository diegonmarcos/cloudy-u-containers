#!/usr/bin/env python3
"""#2194: the endpoint check posts one incident per down endpoint, one probe-host incident when everything fails at once, and a resolve.
Runs the DAG step itself with a stub curl. Run: python3 src/dags/test_health_service-endpoints.py  (exit 0 = pass)"""
import json, os, shutil, stat, subprocess, sys, tempfile, yaml
HERE = os.path.dirname(os.path.abspath(__file__))
CMD = yaml.safe_load(open(os.path.join(HERE, "health_service-endpoints.yaml")))["steps"][0]["command"]
tmp = tempfile.mkdtemp()
targets = os.path.join(tmp, "_cloud-data-consolidated.json")
# "c" declares no service field: its key names it, never "null" (#2200)
json.dump({"services": {s: {"domain": s + ".example", "monitoring": {"endpoint_check": True}, **({"service": s} if s != "c" else {})} for s in "abc"}},
          open(targets, "w"))
curl = os.path.join(tmp, "curl")
open(curl, "w").write("""#!/bin/sh
case "$*" in
  *"-X POST"*) printf '%s\\n' "$*" >> "$POSTS"; exit 0 ;;
esac
for last; do :; done
h=${last#https://}; h=${h%%.*}
case " $DOWN " in *" $h "*) printf 000; exit 7 ;; esac
case " $SLOW " in *" $h "*) if [ ! -e "$POSTS.$h" ]; then : > "$POSTS.$h"; printf 000; exit 28; fi ;; esac
printf 200
""")
os.chmod(curl, os.stat(curl).st_mode | stat.S_IEXEC)
# the step must read the stub's targets, not a consolidated file of this machine
FIRST = "/var/lib/dagu/data/cloud-source/1_cloud-configs/dist/_cloud-data-consolidated.json"
assert FIRST in CMD
step = CMD.replace(FIRST, targets)
posts = os.path.join(tmp, "posts")

def run(down, slow="", src=None):
    open(posts, "w").close()
    env = dict(os.environ, PATH=tmp + ":" + os.environ["PATH"], POSTS=posts, DOWN=down, SLOW=slow, PROBE_BACKOFF_SECONDS="0", NTFY_URL="http://ntfy.invalid",
               ALERT_LIB=os.path.join(HERE, "lib", "alert-state.sh"), ALERT_STATE_DIR=os.path.join(tmp, "state"))
    r = subprocess.run(["bash", "-e", "-c", src or step], env=env, capture_output=True, text=True, timeout=60)
    return r, open(posts).read()

fails = 0
def check(name, ok, info=""):
    global fails
    print(("ok:   " if ok else "FAIL: ") + name + ("" if ok else "  " + info))
    fails += 0 if ok else 1

r, p = run("b")
check("one down endpoint: one page naming it", r.returncode == 1 and p.count("Title: ") == 1 and "DOWN: b" in p and "HTTP 000000" not in p and "-> HTTP 000" in p, p + r.stderr)
r, p = run("b")
check("still down: not re-posted", r.returncode == 1 and p == "", p)
r, p = run("")
check("back up: one resolve", r.returncode == 0 and p.count("Title: ") == 1 and "Service Endpoint OK: b" in p, p + r.stderr)
r, p = run("a b c")
check("all down at once: one probe-host incident, no endpoint page", r.returncode == 1 and p.count("Title: ") == 1 and "cannot reach anything" in p and "Endpoint DOWN" not in p, p)
r, p = run("")
check("probe back: one resolve", r.returncode == 0 and p.count("Title: ") == 1 and "probe OK" in p, p)
r, p = run("c")
check("an endpoint without a service field is named by its key, never null", "DOWN: c" in p and "null" not in p, p)
run("")  # close what the runs above left open
r, p = run("", slow="a")
check("one slow answer is not an outage: no page, run green", r.returncode == 0 and p == "", p + r.stderr)
os.remove(posts + ".a")
once = step.replace("for try in 1 2 3; do", "for try in 3; do")
assert once != step
r, p = run("", slow="a", src=once)
check("red on mutant: without the retry the slow answer pages", "DOWN: a" in p, p)
os.remove(targets)
r, p = run("")
check("no consolidated copy: the run fails loudly and checks nothing", r.returncode == 1 and "not found" in r.stderr and p == "" if not any(
    os.path.exists(x) for x in ("/var/lib/dagu/data/cloud-data/_cloud-data-consolidated.json", "/app/_cloud-data-consolidated.json")) else True, r.stderr)
shutil.rmtree(tmp)
print("FAILED" if fails else "PASS")
sys.exit(1 if fails else 0)
