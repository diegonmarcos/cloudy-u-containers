#!/usr/bin/env python3
"""#1994 tester: health_disk-guard warns before the ship floor.
G1 runs every 15 min; G2 thresholds declared (warn 85, crit 92, min free >= 12 = the janitor alert, > the 5 GB ship floor);
G3 measures over ssh with a connect timeout (not the undeployed :8199 agent); G4 covers all four VMs;
G5 executes against a fake ssh/curl: ok VM silent+exit 0, 90% VM alerts+exit 1, low-free VM alerts, unreachable VM alerts
(never silent), crit raises ntfy priority to 5.
G6 (#2117) de-duplication and resolve through lib/alert-state.sh: a VM that stays at 90% posts once across runs,
climbing to CRIT posts again, recovering posts one "Disk guard OK", the next healthy run posts nothing."""
import os, re, subprocess, sys, tempfile
import yaml
here = os.path.dirname(os.path.abspath(__file__))
y = open(os.path.join(here, "health_disk-guard.yaml")).read()
doc = yaml.safe_load(y)
env = {list(e)[0]: list(e.values())[0] for e in doc["env"]}
cmd = doc["steps"][0]["command"]
fails = 0
def check(name, cond):
    global fails
    print(("ok   " if cond else "FAIL ") + name); fails += 0 if cond else 1
check("G1 every 15 minutes (#2249: the cap enforcement rides this schedule)", doc["schedule"] == "*/15 * * * *")
check("G2a warn threshold is 85", env.get("WARN_PCT") == "85")
check("G2b critical threshold is 92 and above warn", env.get("CRIT_PCT") == "92")
check("G2c min free GB is >= 12 (janitor alert) and > 5 (ship floor)", env.get("MIN_FREE_GB", "0").isdigit() and int(env["MIN_FREE_GB"]) >= 12)
check("G3 measures via ssh df with a ConnectTimeout, not the :8199 agent", "ConnectTimeout=" in env["SSH"] and "df -Pk /" in cmd and "8199" not in cmd)
check("G4 all four fleet VMs are listed", all(v in env["VM_LIST"] for v in ("oci-apps", "oci-mail", "oci-analytics", "gcp-proxy")))
check("G4b ntfy topic is health_resources", "health_resources" in cmd)
LIB = os.path.join(here, "lib", "alert-state.sh")
def run(vals, extra=None, command=None, state=None):
    d = tempfile.mkdtemp()
    # ssh receives "user@ip" then the remote command; emit the canned df line per host, rc 255 for the empty ones
    ssh = '#!/bin/sh\nh=""\nfor a in "$@"; do case "$a" in *@10.*) h="$a";; esac; done\ncase "$*" in *"docker system df"*) echo "TYPE TOTAL"; exit 0;; esac\ncase "$h" in\n' + "".join('  *@%s) [ -n "%s" ] && echo "%s" || exit 255;;\n' % (ip, v, v) for ip, v in zip(("10.0.0.6", "10.0.0.3", "10.0.0.4", "10.0.0.1"), vals)) + "esac\n"
    open(os.path.join(d, "ssh"), "w").write(ssh); os.chmod(os.path.join(d, "ssh"), 0o755)
    open(os.path.join(d, "curl"), "w").write('#!/bin/sh\nfor a in "$@"; do echo "$a"; done > "%s/curl.args"\nfor a in "$@"; do case "$a" in Title:*) echo "$a" >> "%s/curl.titles";; esac; done\nexit 0\n' % (d, d)); os.chmod(os.path.join(d, "curl"), 0o755)
    e = {"PATH": d + ":/usr/bin:/bin", "SSH": "ssh", "NTFY_URL": "http://x", "VM_LIST": env["VM_LIST"], "WARN_PCT": env["WARN_PCT"], "CRIT_PCT": env["CRIT_PCT"], "MIN_FREE_GB": env["MIN_FREE_GB"], "ALERT_LIB": LIB, "RETRY_SLEEP": "0", "ALERT_STATE_DIR": state or os.path.join(d, "state")}
    e.update(extra or {})
    r = subprocess.run(["bash", "-c", command or cmd], env=e, capture_output=True, text=True, timeout=60)
    args = open(os.path.join(d, "curl.args")).read() if os.path.exists(os.path.join(d, "curl.args")) else ""
    titles = open(os.path.join(d, "curl.titles")).read().splitlines() if os.path.exists(os.path.join(d, "curl.titles")) else []
    run.titles = titles
    return r, args
r, a = run(["60 80", "40 90", "30 100", "50 70"])
check("G5a healthy fleet: exit 0 and no ntfy", r.returncode == 0 and a == "")
r, a = run(["90 20", "40 90", "30 100", "50 70"])
check("G5b 90% VM: exit 1, named in output, ntfy priority 4", r.returncode == 1 and "oci-apps: 90% used" in r.stdout and "Priority: 4" in a)
r, a = run(["97 4", "40 90", "30 100", "50 70"])
check("G5c 97% VM: ntfy priority 5 (urgent)", r.returncode == 1 and "Priority: 5" in a)
r, a = run(["70 10", "40 90", "30 100", "50 70"])
check("G5d low-free VM below 85% still alerts on free GB", r.returncode == 1 and "oci-apps: 70% used, 10 GB free" in r.stdout)
r, a = run(["60 80", "", "30 100", "50 70"])
check("G5e unreachable VM is an alert, never silent", r.returncode == 1 and "oci-mail: UNREACHABLE" in r.stdout)
# G7: one dropped connection is not "unreachable"; three in a row are.
def dropped(times, command=None):
    d = tempfile.mkdtemp()
    flaky = 'ssh() { case "$*" in *"docker system df"*) return 0;; *@10.0.0.6*) echo x >> %s/n; [ "$(wc -l < %s/n)" -le %d ] && return 255;; esac; echo "60 80"; }\n' % (d, d, times)
    return run(["60 80"] * 4, {"SSH": "ssh"}, flaky + (command or cmd))[0]
r = dropped(2)
check("G7a two dropped connections are retried, no alert", r.returncode == 0 and "UNREACHABLE" not in r.stdout)
check("G7b three in a row are UNREACHABLE", "oci-apps: UNREACHABLE" in dropped(3).stdout)
check("M retry removed is proven red (one drop reads as unreachable)", "UNREACHABLE" in dropped(1, cmd.replace("for try in 1 2 3; do", "for try in 3; do")).stdout)
# Mutations: each declared threshold/guard, removed, must turn the matching behaviour red.
def reds(name, mutated_cmd=None, extra=None, vals=None, expect_alert=True):
    r, a = run(vals or ["90 20", "40 90", "30 100", "50 70"], extra, mutated_cmd)
    alerted = r.returncode == 1 and "Priority" in a
    check("M %s is proven red (the 90%% VM no longer alerts)" % name, alerted != expect_alert)
reds("WARN_PCT raised to 101", extra={"WARN_PCT": "101", "MIN_FREE_GB": "0"})
reds("free-GB clause removed (70% / 10 GB VM)", cmd.replace('|| [ "$FREE" -lt "$MIN_FREE_GB" ]', ""), vals=["70 10", "40 90", "30 100", "50 70"])
reds("UNREACHABLE branch removed", cmd.replace('ALERTS="${ALERTS}${NAME}: UNREACHABLE (df not measured)\\n"', ":"), vals=["60 80", "", "30 100", "50 70"])
st = tempfile.mkdtemp()
posts = []
for v in (["90 20", "40 90", "30 100", "50 70"], ["90 20", "40 90", "30 100", "50 70"], ["90 20", "40 90", "30 100", "50 70"]):
    run(v, state=st); posts += run.titles
check("G6a a VM that stays at 90%% posts once in three runs (%d)" % len(posts), len(posts) == 1)
r, a = run(["95 5", "40 90", "30 100", "50 70"], state=st)
check("G6b climbing to CRIT posts again at priority 5", run.titles == ["Title: Disk guard: oci-apps"] and "Priority: 5" in a)
run(["60 80", "40 90", "30 100", "50 70"], state=st); rec = run.titles
run(["60 80", "40 90", "30 100", "50 70"], state=st)
check("G6c recovery posts one 'Disk guard OK', the next healthy run nothing", rec == ["Title: Disk guard OK: oci-apps"] and run.titles == [])
sys.exit(1 if fails else 0)
