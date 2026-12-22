#!/usr/bin/env python3
"""#2194: the endpoint check posts one incident per down endpoint, one probe-host incident when everything fails at once, and a resolve.
Runs the DAG step itself with a stub curl. Run: python3 src/dags/test_health_service-endpoints.py  (exit 0 = pass)"""
import json, os, shutil, stat, subprocess, sys, tempfile, yaml
HERE = os.path.dirname(os.path.abspath(__file__))
CMD = yaml.safe_load(open(os.path.join(HERE, "health_service-endpoints.yaml")))["steps"][0]["command"]
tmp = tempfile.mkdtemp()
targets = os.path.join(tmp, "targets.json")
json.dump({"endpoint_checks": [{"service": s, "url": "https://%s.example/" % s} for s in ("a", "b", "c")]}, open(targets, "w"))
curl = os.path.join(tmp, "curl")
open(curl, "w").write("""#!/bin/sh
case "$*" in
  *"-X POST"*) printf '%s\\n' "$*" >> "$POSTS"; exit 0 ;;
esac
for last; do :; done
h=${last#https://}; h=${h%%.*}
case " $DOWN " in *" $h "*) printf 000; exit 7 ;; esac
printf 200
""")
os.chmod(curl, os.stat(curl).st_mode | stat.S_IEXEC)
# the step must read the stub's targets, not a consolidated file of this machine
step = CMD.replace('[ -f "$p" ] && CONS="$p" && break', 'true')
posts = os.path.join(tmp, "posts")

def run(down):
    open(posts, "w").close()
    env = dict(os.environ, PATH=tmp + ":" + os.environ["PATH"], POSTS=posts, DOWN=down, NTFY_URL="http://ntfy.invalid",
               MON_TARGETS=targets, ALERT_LIB=os.path.join(HERE, "lib", "alert-state.sh"), ALERT_STATE_DIR=os.path.join(tmp, "state"))
    r = subprocess.run(["bash", "-e", "-c", step], env=env, capture_output=True, text=True, timeout=60)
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
shutil.rmtree(tmp)
print("FAILED" if fails else "PASS")
sys.exit(1 if fails else 0)
