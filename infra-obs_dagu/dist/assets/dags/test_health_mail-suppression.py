#!/usr/bin/env python3
"""#2315: health_mail-suppression raises one priority-5 alert while OCI suppresses an address of the fleet domain, and
never reads an unreadable list as clean. The DAG's step runs under sh with a stub docker (the OCI CLI) and curl.
Each rule is proven red by a planted mutant.  Run: python3 src/dags/test_health_mail-suppression.py   (needs yaml, jq)"""
import json, os, subprocess, sys, tempfile
import yaml

HERE = os.path.dirname(os.path.abspath(__file__))
DAG = yaml.safe_load(open(os.path.join(HERE, "health_mail-suppression.yaml")))
CMD = DAG["steps"][0]["command"]
ENV = {k: str(v) for e in DAG["env"] for k, v in e.items()}

DOCKER = """#!/bin/sh
[ "$1" = exec ] && [ "$2" = cloud-infra-mcp ] || exit 64
case "$5" in *'oci email suppression list --compartment-id "$OCI_TENANCY" --all'*) ;; *) exit 65 ;; esac
[ -f "$FIX/fail" ] && exit 1
cat "$FIX/oci"
"""
CURL = """#!/bin/sh
url=""; p=""; d=""
while [ $# -gt 0 ]; do case "$1" in
  -H) case "$2" in Priority:*) p="${2#Priority: }";; esac; shift 2;; -d) d="$2"; shift 2;; -X|-m) shift 2;; http*) url="$1"; shift;; *) shift;; esac; done
[ -f "$FIX/ntfy-down" ] && exit 22
echo "${url##*/}|$p" >> "$FIX/posts"
printf '%s' "$d" >> "$FIX/bodies"
"""


def rows(*addr):
    return json.dumps({"data": [{"email-address": a, "reason": "UNSUBSCRIBE", "time-created": "2026-07-04T10:00:00+00:00"}
                                for a in addr]})


def run(cmd, d, oci, fail=False, ntfy_down=False):
    for n, on in (("fail", fail), ("ntfy-down", ntfy_down)):
        if on:
            open(f"{d}/{n}", "w").close()
        elif os.path.exists(f"{d}/{n}"):
            os.remove(f"{d}/{n}")
    open(f"{d}/oci", "w").write(oci)
    open(f"{d}/posts", "w").close()
    env = dict(os.environ, **ENV)
    env.update(PATH=f"{d}:{os.environ['PATH']}", FIX=d, ALERT_STATE_DIR=f"{d}/state",
               ALERT_LIB=os.path.join(HERE, "lib", "alert-state.sh"))
    r = subprocess.run(["sh", "-ec", cmd], env=env, capture_output=True, text=True, timeout=60)
    return r.returncode, open(f"{d}/posts").read().split()


def verdict(cmd):
    bad = []
    with tempfile.TemporaryDirectory() as d:
        for n, body in (("docker", DOCKER), ("curl", CURL)):
            open(f"{d}/{n}", "w").write(body)
            os.chmod(f"{d}/{n}", 0o755)

        def want(name, got, rc_ok, posts):
            if (got[0] == 0) != rc_ok or got[1] != posts:
                bad.append(f"{name}: rc {got[0]} posts {got[1]}")

        other = rows("x@diegonmarcis.com", "y@gmail.com", "z@notdiegonmarcos.com")
        want("empty output", run(cmd, d, ""), True, [])
        want("only foreign addresses", run(cmd, d, other), True, [])
        hit = rows("y@gmail.com", "Me@DiegonMarcos.com", "postmaster@diegonmarcos.com")
        want("fleet address suppressed", run(cmd, d, hit), True, ["infra_mail-health|5"])
        body = open(f"{d}/bodies").read() if os.path.exists(f"{d}/bodies") else ""
        if "me@diegonmarcos.com" not in body or "postmaster@diegonmarcos.com" not in body or "gmail.com" in body:
            bad.append("the alert does not name exactly the suppressed fleet addresses")
        want("still suppressed", run(cmd, d, hit), True, [])
        want("unreadable list keeps the alert", run(cmd, d, "", fail=True), False, [])
        want("not a list", run(cmd, d, '{"data":{}}'), False, [])
        want("html answer", run(cmd, d, "<html>"), False, [])
        want("removed", run(cmd, d, other), True, ["alert_resolve|2"])
        want("alert cannot be published", run(cmd, d, hit, ntfy_down=True), False, [])
    return bad


bad = verdict(CMD)
if bad:
    sys.exit("FAIL: " + "; ".join(bad))
MUTANTS = [
    ("every domain alerts", 'select(.["email-address"] | endswith($d))', "select(true)"),
    ("case sensitive", '.["email-address"] |= ascii_downcase', "."),
    ("unreadable list is clean", '|| { echo "BLIND: the OCI suppression list could not be read"; exit 1; }', "|| true"),
    ("any JSON is a list", 'if (.data | type) != "array" then error("no data array") else . end', "."),
    ("no alert", "alert_fire mail_suppressed", ": alert_fire"),
    ("lost alert is silent", '|| { echo "the alert could not be published"; exit 1; }', "|| true"),
]
for name, a, b in MUTANTS:
    if a not in CMD:
        sys.exit(f"FAIL: mutant did not apply: {name}")
    if not verdict(CMD.replace(a, b)):
        sys.exit(f"FAIL: mutant survived: {name}")
print(f"ok   mail suppression watch: one priority-5 alert for fleet addresses, blind fails, {len(MUTANTS)} mutants red")
