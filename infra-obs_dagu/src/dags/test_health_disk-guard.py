#!/usr/bin/env python3
"""#1994 tester: health_disk-guard warns before the ship floor.
G1 runs every 15 min; G2 the #2249 reserve rule (CRIT free < R = ceil(5% x (disk - OS)) MiB, WARN free < R + burst + 1 GiB);
G3 measures over ssh with a connect timeout (not the undeployed :8199 agent); G4 covers all four VMs;
G5 executes against a fake ssh/curl: ok VM silent+exit 0, VM short on free alerts+exit 1, low-free VM alerts, unreachable VM alerts
(never silent), crit raises ntfy priority to 5.
G6 (#2117) de-duplication and resolve through lib/alert-state.sh: a VM that stays at WARN posts once across runs,
climbing to CRIT posts again, recovering posts one "Disk guard OK", the next healthy run posts nothing."""
import json, os, re, subprocess, sys, tempfile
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
vms = json.load(open(os.path.join(here, "lib", "disk-budget.json")))["vms"]
check("G2a every live VM declares os_reserve_gb and a ship burst; oci-apps the measured 3612 MiB",
      all(v.get("os_reserve_gb", 0) > 0 and v.get("alert_burst_mib", 0) >= 1024 for v in vms.values() if not v.get("held")) and vms["oci-apps"]["alert_burst_mib"] == 3612)
check("G2b no percent or fixed-GB threshold is left", not {"WARN_PCT", "CRIT_PCT", "MIN_FREE_GB"} & set(env))
check("G3 measures via ssh df with a ConnectTimeout, not the :8199 agent", "ConnectTimeout=" in env["SSH"] and "df -Pk /" in cmd and "8199" not in cmd)
check("G4 all four fleet VMs are listed", all(v in env["VM_LIST"] for v in ("oci-apps", "oci-mail", "oci-analytics", "gcp-proxy")))
check("G4b ntfy topic is health_resources", "health_resources" in cmd)
LIB = os.path.join(here, "lib", "alert-state.sh")
# df -Pm totals of 2026-12-23; with the declared OS reserves R = 6567 / 1284 / 1249 MiB (ship_runtime_reserve_mib)
TOTALS = (147719, 45130, 48527, 45568)
def df(v, total):  # "<used%> <free GiB>" or "<used%> <free>m" (MiB) -> the remote awk output
    p, f = v.split()
    return "%s %d %d" % (p, int(f[:-1]) if f.endswith("m") else int(f) * 1024, total)
def run(vals, extra=None, command=None, state=None):
    d = tempfile.mkdtemp()
    # ssh receives "user@ip" then the remote command; emit the canned df line per host, rc 255 for the empty ones
    ssh = '#!/bin/sh\nh=""\nfor a in "$@"; do case "$a" in *@10.*) h="$a";; esac; done\ncase "$*" in *"docker system df"*) echo "TYPE TOTAL"; exit 0;; esac\ncase "$h" in\n' + "".join('  *@%s) [ -n "%s" ] && echo "%s" || exit 255;;\n' % (ip, v, v) for ip, v in zip(("10.0.0.6", "10.0.0.3", "10.0.0.4", "10.0.0.1"), [v and df(v, t) for v, t in zip(vals, TOTALS)])) + "esac\n"
    open(os.path.join(d, "ssh"), "w").write(ssh); os.chmod(os.path.join(d, "ssh"), 0o755)
    open(os.path.join(d, "curl"), "w").write('#!/bin/sh\nfor a in "$@"; do echo "$a"; done > "%s/curl.args"\nfor a in "$@"; do case "$a" in Title:*) echo "$a" >> "%s/curl.titles";; esac; done\nexit 0\n' % (d, d)); os.chmod(os.path.join(d, "curl"), 0o755)
    e = {"PATH": d + ":/usr/bin:/bin", "SSH": "ssh", "NTFY_URL": "http://x", "VM_LIST": env["VM_LIST"], "ALERT_LIB": LIB, "RETRY_SLEEP": "0", "ALERT_STATE_DIR": state or os.path.join(d, "state")}
    e.update(extra or {})
    r = subprocess.run(["bash", "-c", command or cmd], env=e, capture_output=True, text=True, timeout=60)
    args = open(os.path.join(d, "curl.args")).read() if os.path.exists(os.path.join(d, "curl.args")) else ""
    titles = open(os.path.join(d, "curl.titles")).read().splitlines() if os.path.exists(os.path.join(d, "curl.titles")) else []
    run.titles = titles
    return r, args
r, a = run(["60 80", "40 90", "30 100", "50 70"])
check("G5a healthy fleet: exit 0 and no ntfy", r.returncode == 0 and a == "")
r, a = run(["90 10", "40 90", "30 100", "50 70"])
check("G5b VM under R + burst + 1 GiB: exit 1, named in output, ntfy priority 4", r.returncode == 1 and "oci-apps: 90% used" in r.stdout and "Priority: 4" in a)
r, a = run(["97 4", "40 90", "30 100", "50 70"])
check("G5c VM under R: ntfy priority 5 (urgent)", r.returncode == 1 and "Priority: 5" in a)
r, a = run(["70 10", "40 90", "30 100", "50 70"])
check("G5d low-free VM alerts on free space whatever the used%", r.returncode == 1 and "oci-apps: 70% used, 10 GB free" in r.stdout)
r, a = run(["90 15", "40 90", "30 100", "50 70"])
check("G5f 90% used with 15 GiB free is neither WARN nor CRIT", r.returncode == 0 and a == "")
# the exact edges per VM, in MiB: WARN need = R + burst + 1024
def level(i, free, command=None):
    vals = ["60 80", "40 40", "30 40", "50 40"]
    vals[i] = "90 %dm" % free
    r, a = run(vals, {"HELD_VMS": ""}, command)
    return "crit" if "Priority: 5" in a else "warn" if "Priority: 4" in a else "ok"
for i, name, R, need in ((0, "oci-apps", 6567, 11203), (1, "oci-mail", 1284, 3332), (2, "oci-analytics", 1249, 3297), (3, "gcp-proxy (no OS reserve: 5% of the disk)", 2279, 4327)):
    got = [level(i, need), level(i, need - 1), level(i, R), level(i, R - 1)]
    check("G2c %s: R=%d CRIT below it, WARN below %d (%s)" % (name, R, need, got), got == ["ok", "warn", "warn", "crit"])
# #2249 floor_free_gb plans the caps fit, so it must not sit under the WARN line of the same disk. The line is read from
# the DAG itself (run on the measured totals), never recomputed here.
def under_warn(budget):
    r, _ = run(["60 80"] * 4, {"HELD_VMS": ""})
    need = {m[1]: int(m[2]) for m in re.finditer(r"^(\S+): .*warn<(\d+) MiB", r.stdout, re.M)}
    live = {n: v for n, v in budget.items() if not v.get("held")}
    return sorted(n for n, v in live.items() if n not in need or v["floor_free_gb"] * 1024 < need[n])
check("G8 floor_free_gb is at least the WARN threshold on every live host %s" % under_warn(vms), under_warn(vms) == [])
check("M floor under WARN is proven red", under_warn(dict(vms, **{"oci-apps": dict(vms["oci-apps"], floor_free_gb=10)})) == ["oci-apps"])
def mutant(name, old, new, probe):
    check("M %s is proven red" % name, old in cmd and probe(cmd) and not probe(cmd.replace(old, new)))
mutant("R ignoring os_reserve", "TOTAL_MIB - OS_GB * 1024", "TOTAL_MIB", lambda c: level(0, 6567, c) == "warn")
mutant("WARN without the burst", "R + BURST + 1024", "R + 1024", lambda c: level(0, 11202, c) == "warn")
mutant("CRIT clause removed", 'if [ "$FREE_MIB" -lt "$R" ]; then PRIO=5; VMPRIO=5; fi', ":", lambda c: level(0, 6566, c) == "crit")
mutant("old 85% constant reintroduced", 'if [ "$FREE_MIB" -lt "$NEED" ]; then', 'if [ "$FREE_MIB" -lt "$NEED" ] || [ "$PCT" -ge 85 ]; then', lambda c: level(0, 15360, c) == "ok")
r, a = run(["60 80", "", "30 100", "50 70"])
check("G5e unreachable VM is an alert, never silent", r.returncode == 1 and "oci-mail: UNREACHABLE" in r.stdout)
# G7: one dropped connection is not "unreachable"; three in a row are.
def dropped(times, command=None):
    d = tempfile.mkdtemp()
    flaky = 'ssh() { case "$*" in *"docker system df"*) return 0;; *@10.0.0.6*) echo x >> %s/n; [ "$(wc -l < %s/n)" -le %d ] && return 255;; esac; echo "60 81920 147719"; }\n' % (d, d, times)
    return run(["60 80"] * 4, {"SSH": "ssh"}, flaky + (command or cmd))[0]
r = dropped(2)
check("G7a two dropped connections are retried, no alert", r.returncode == 0 and "UNREACHABLE" not in r.stdout)
check("G7b three in a row are UNREACHABLE", "oci-apps: UNREACHABLE" in dropped(3).stdout)
check("M retry removed is proven red (one drop reads as unreachable)", "UNREACHABLE" in dropped(1, cmd.replace("for try in 1 2 3; do", "for try in 3; do")).stdout)
# Mutations: each guard, removed, must turn the matching behaviour red.
def reds(name, mutated_cmd=None, extra=None, vals=None, expect_alert=True):
    r, a = run(vals or ["90 10", "40 90", "30 100", "50 70"], extra, mutated_cmd)
    alerted = r.returncode == 1 and "Priority" in a
    check("M %s is proven red (the short VM no longer alerts)" % name, alerted != expect_alert)
reds("WARN clause removed", cmd.replace('if [ "$FREE_MIB" -lt "$NEED" ]; then', "if false; then"))
reds("UNREACHABLE branch removed", cmd.replace('ALERTS="${ALERTS}${NAME}: UNREACHABLE (df not measured)\\n"', ":"), vals=["60 80", "", "30 100", "50 70"])
st = tempfile.mkdtemp()
posts = []
for v in (["90 10", "40 90", "30 100", "50 70"], ["90 10", "40 90", "30 100", "50 70"], ["90 10", "40 90", "30 100", "50 70"]):
    run(v, state=st); posts += run.titles
check("G6a a VM that stays at WARN posts once in three runs (%d)" % len(posts), len(posts) == 1)
r, a = run(["95 5", "40 90", "30 100", "50 70"], state=st)
check("G6b climbing to CRIT posts again at priority 5", run.titles == ["Title: Disk guard: oci-apps"] and "Priority: 5" in a)
run(["60 80", "40 90", "30 100", "50 70"], state=st); rec = run.titles
run(["60 80", "40 90", "30 100", "50 70"], state=st)
check("G6c recovery posts one 'Disk guard OK', the next healthy run nothing", rec == ["Title: Disk guard OK: oci-apps"] and run.titles == [])
sys.exit(1 if fails else 0)
