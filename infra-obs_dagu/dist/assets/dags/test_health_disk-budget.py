#!/usr/bin/env python3
"""#2249 tester: lib/disk_budget.py stops ONLY the container over its cap, never a protected or undeclared one, and
the second step of health_disk-guard runs it on every declared VM and posts what it says. Each rule has a mutant that must go red."""
import base64, json, os, subprocess, sys, tempfile
import yaml
sys.dont_write_bytecode = True
here = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(here, "lib"))
import disk_budget as db

G = db.GIB
fails = 0


def check(name, cond):
    global fails
    print(("ok   " if cond else "FAIL ") + name)
    fails += 0 if cond else 1


DECL = {"name": "vm", "mode": "enforce", "fs_gb": 100, "os_reserve_gb": 20, "floor_free_gb": 12, "budget_pct": 95,
        "services": {"p-a": {"containers": ["a"], "rw_gb": 1, "image_gb": 1}, "p-b": {"containers": ["b"], "rw_gb": 1, "image_gb": 1},
                     "p-d": {"containers": ["dagu"], "rw_gb": 1, "image_gb": 1},
                     "p-j": {"containers": ["janitor"], "rw_gb": 1, "image_gb": 0.1}},
        "volumes": {"va": 5, "vb": 5}, "binds": {}, "never_stop": ["dagu"], "observers": ["janitor"]}


def mt(i, anon=False, rw=True):
    return {"id": i, "rw": rw, "anonymous": anon}


def measured(**kw):
    m = {"containers": {"a": {"rw": 0, "running": True, "mounts": [mt("va")]}, "b": {"rw": 0, "running": True, "mounts": [mt("vb")]},
                        "dagu": {"rw": 0, "running": True, "mounts": []}, "janitor": {"rw": 0, "running": True, "mounts": [mt("va"), mt("vb")]},
                        "stray": {"rw": 0, "running": True, "mounts": []}},
         "sizes": {"va": 1 * G, "vb": 1 * G}, "images": 2 * G, "total_used": 10 * G, "free": 50 * G}
    m.update(kw)
    return m


def run(mod=db, decl=DECL, **kw):
    m = measured()
    for k, v in kw.items():
        if k in ("sizes",):
            m[k].update(v)
        elif k == "rw":
            for c, b in v.items():
                m["containers"][c]["rw"] = b
        else:
            m[k] = v
    alerts, stops = mod.evaluate(decl, m)
    return [a[0] for a in alerts], sorted(stops)


keys, stops = run()
check("B1 within caps: nothing stopped, nothing alerted (an empty uncapped container is not a breach)", stops == [] and keys == [])
quiet = []
db.evaluate(DECL, measured(), quiet)
check("B1b the empty uncapped container is still listed", quiet == ["stray"])
keys, stops = run(rw={"stray": int(0.6 * G)})
check("B1c an uncapped container holding real data is alerted", "undeclared-stray" in keys and stops == [])
keys, stops = run(sizes={"va": 6 * G})
check("B2 volume over its cap stops its writer only (not b, not the observer)", stops == ["a"] and "volume-va" in keys)
keys, stops = run(rw={"b": 2 * G})
check("B3 writable layer over its cap stops that container only", stops == ["b"])
keys, stops = run(rw={"dagu": 2 * G})
check("B4 a never_stop container is alerted, not stopped", stops == [] and "protected-dagu" in keys)
keys, stops = run(rw={"stray": 2 * G})
check("B5 an undeclared container is alerted, not stopped", stops == [] and "oversize-stray" in keys)
renamed = dict(DECL, services=dict(DECL["services"], **{"p-b": {"containers": ["B_New"], "old_names": ["b"], "rw_gb": 1, "image_gb": 1}}))
keys, stops = run(decl=renamed, rw={"b": 2 * G})
check("B6 a container still running under its old name is declared under it", stops == ["b"])
keys, stops = run(decl=dict(DECL, mode="alert"), sizes={"va": 6 * G})
check("B6 alert mode reports and stops nothing", stops == [] and "would-stop-a" in keys)
m = measured()
m["containers"]["a"]["mounts"] = [mt("x" * 64, anon=True)]
m["sizes"]["x" * 64] = 2 * G
check("B7 an anonymous volume counts against its container", sorted(db.evaluate(DECL, m)[1]) == ["a"])
check("B8 total over (fs-os)x95% alerts", "budget" in run(total_used=77 * G)[0] and "budget" not in run(total_used=75 * G)[0])
check("B9 free below floor_free_gb posts nothing: the floor plans the caps, check-disk pages on free space", run(free=11 * G)[0] == [])
pend = dict(DECL, pending={"ticket": 2249, "baseline_gb": 30, "measured_gb": 30})
check("B10 pending: usage above the baseline alerts", "baseline" in run(decl=pend, total_used=31 * G)[0] and "baseline" not in run(decl=pend, total_used=29 * G)[0])
check("B11 a volume with no cap is reported, never silent", "undeclared-va" in run(decl=dict(DECL, volumes={"vb": 5}))[0])
check("B12 images above the declared sum alert", "images" in run(images=4 * G)[0] and "images" not in run(images=2 * G)[0])

small = measured()
small["sizes"]["va"] = int(0.01 * G)
check("B11b an almost empty uncapped volume is not alerted", "undeclared-va" not in [k for k, _, _ in db.evaluate(dict(DECL, volumes={"vb": 5}), small)[0]])

def job(rw, mounts=(), sizes=None):
    m = measured()
    m["containers"]["epic_pike"] = {"rw": rw, "running": True, "mounts": [mt(i) for i in mounts], "transient": True}
    m["sizes"].update(sizes or {})
    return [k for k, _, _ in db.evaluate(dict(DECL, ship_burst={"per_runner_gb": 4}), m)[0]]


tr = "/tmp/runner/oci-apps-ship-infra-2/work/_temp/traces"
check("B14 a --rm job container and its runner scratch are no undeclared service", job(int(0.6 * G), [tr], {tr: int(0.6 * G)}) == [])
check("B15 a job over the ship burst is still alerted", "oversize-epic_pike" in job(5 * G) and "scratch-" + tr in job(0, [tr], {tr: 5 * G}))

m = measured()
m["containers"]["a"]["mounts"] += [mt("tmp_vol"), mt("/opt/containers/p/assets/dags")]
m["sizes"].update({"tmp_vol": G, "/opt/containers/p/assets/dags": G})
check("B13 tmpfs volumes declared exempt and shipped project files need no cap",
      not [k for k, _, _ in db.evaluate(dict(DECL, exempt_volumes=["tmp_vol"]), m)[0] if k.startswith("undeclared-/") or k == "undeclared-tmp_vol"])

# host-job work directories (#2399): measured with no container mounting them
JD = "/home/u/.cache/job/work"
capped = dict(DECL, job_dirs={JD: 10})


def keys(decl, path, gib, mod=db):
    return [k for k, _, _ in run(mod, decl=decl, sizes={path: int(gib * G)})[0]]


def job_dir(mod=db):
    m = measured()
    m["sizes"][JD] = 11 * G
    return [k for k, _, _ in mod.evaluate(capped, m)[0]]


check("B16 a declared job directory under its cap is quiet", run(decl=capped, sizes={JD: int(5.71 * G)}) == ([], []))
check("B17 a declared job directory over its cap alerts with nothing mounting it", "volume-" + JD in job_dir())
m = measured()
m["containers"]["epic_pike"] = {"rw": 0, "running": True, "mounts": [mt(JD)], "transient": True}
m["sizes"][JD] = 6 * G
check("B18 the same size in an undeclared directory alerts", "undeclared-" + JD in [k for k, _, _ in db.evaluate(DECL, m)[0]])
check("B19 mounted by the job container, the declared directory under cap is quiet", db.evaluate(capped, m) == ([], {}))

# mutants of the decision code: each must break the behaviour above
SRC = open(os.path.join(here, "lib", "disk_budget.py")).read()


def mutant(name, old, new, probe):
    if old not in SRC:
        return check("M %s (mutation point exists)" % name, False)
    ns = {"__name__": "mutant"}
    exec(compile(SRC.replace(old, new), "mutant", "exec"), ns)
    mod = type("M", (), {"evaluate": staticmethod(ns["evaluate"])})
    check("M %s is proven red" % name, not probe(mod))


mutant("never_stop ignored", "if name in never:", "if False:", lambda m: run(m, rw={"dagu": 2 * G})[1] == [])
mutant("size threshold ignored", 'meaningful = decl.get("undeclared_min_gb", 0.5) * GIB', "meaningful = -1", lambda m: run(m)[0] == [])
mutant("uncapped never alerted", 'meaningful = decl.get("undeclared_min_gb", 0.5) * GIB', "meaningful = 10 ** 18", lambda m: "undeclared-va" in run(m, decl=dict(DECL, volumes={"vb": 5}))[0])
mutant("volume cap ignored", "if used <= caps[vid] * GIB:", "if True:", lambda m: run(m, sizes={"va": 6 * G})[1] == ["a"])
mutant("rw cap ignored", 'if c["running"] and used > cap * GIB:', "if False:", lambda m: run(m, rw={"b": 2 * G})[1] == ["b"])
mutant("job directory cap dropped", "    caps.update(jobs)\n", "", lambda m: "volume-" + JD in job_dir(m))
mutant("job directory only seen when mounted", "            users.setdefault(vid, [])", "            pass", lambda m: "volume-" + JD in job_dir(m))
mutant("observers stopped too", "elif name not in ignore:", "else:", lambda m: run(m, sizes={"va": 6 * G})[1] == ["a"])
mutant("floor alert back", '    images_cap = sum(', '    if m["free"] < decl["floor_free_gb"] * GIB:\n        alerts.append(("floor", 5, "low"))\n    images_cap = sum(', lambda m: run(m, free=11 * G)[0] == [])
mutant("baseline ignored", 'if pend and m["total_used"]', 'if False and m["total_used"]', lambda m: "baseline" in run(m, decl=pend, total_used=31 * G)[0])

# one check per VM, and no du walk outlives its share of the period
lp = os.path.join(tempfile.mkdtemp(), "lock")
held = db.only_one(lp)
check("L1 a second check of the same VM does not start while one runs", held is not None and db.only_one(lp) is None)
held.close()
check("L2 the next one starts once it ended", db.only_one(lp) is not None)
calls = []


class Fake:
    def __init__(self, rc, out):
        self.returncode, self.stdout = rc, out


real_run = db.subprocess.run
db.subprocess.run = lambda args, **kw: (calls.append(args), Fake(124, ""))[1]
db.UNMEASURED.clear()
got = db.du("/x", db.time.monotonic() + 100)
check("L3 du runs under timeout and a cut walk is named, not counted as zero silently",
      got is None and calls[-1][2] == "timeout" and 90 <= int(calls[-1][3]) <= 100 and db.UNMEASURED == ["/x"])
n = len(calls)
check("L4 past the deadline no further walk starts", db.du("/y", db.time.monotonic() - 1) is None and len(calls) == n and db.UNMEASURED == ["/x", "/y"])
db.subprocess.run = real_run
check("L5 the budget of all walks is under the 15 minute period with the docker report's", db.DU_BUDGET + db.DF_TIMEOUT < 900)


def main_under_a_held_lock(take=db.only_one):
    """main() while another run holds the lock -> (exit code, whether it measured)."""
    keep = db.LOCK, db.only_one, db.measure, db.sys.argv
    ran = []

    def measure(job_dirs=()):
        ran.append(1)
        raise SystemExit(0)

    db.LOCK, db.only_one, db.measure = lp, take, measure
    db.sys.argv = ["-", base64.b64encode(json.dumps(DECL).encode()).decode()]
    other = keep[1](lp + ".held")
    db.LOCK = lp + ".held"
    try:
        db.main()
        code = 0
    except SystemExit as e:
        code = e.code
    finally:
        db.LOCK, db.only_one, db.measure, db.sys.argv = keep
        other.close()
    return code, bool(ran)


check("L6 main does not measure while another run holds the lock", main_under_a_held_lock() == (3, False))
check("M lock ignored is proven red", main_under_a_held_lock(lambda path: True) == (0, True))

# the DAG: every non-held VM of the real declaration is checked, alerts are posted, a failed check is never silent
doc = yaml.safe_load(open(os.path.join(here, "health_disk-guard.yaml")))
step = [x for x in doc["steps"] if x["name"] == "enforce-disk-caps"][0]
cmd = step["command"]
real = json.load(open(os.path.join(here, "lib", "disk-budget.json")))
live = sorted(n for n, v in real["vms"].items() if not v.get("held"))
check("D1 every 15 minutes, and a red check-disk step does not skip the enforcement",
      doc["schedule"] == "*/15 * * * *" and doc["steps"][0].get("continue_on", {}).get("failure") is True)


def dag(out, command=cmd, state=None, drops=0):
    d = tempfile.mkdtemp()
    # fake ssh: records "target decl-name budget_pct", swallows the script on stdin, prints the canned output
    open(os.path.join(d, "ssh"), "w").write('#!/bin/sh\ncat >/dev/null\nfor a in "$@"; do last="$a"; done\nprintf "%%s %%s\\n" "$1" "$(printf %%s "$last" | base64 -d | jq -r \'.name + " " + (.budget_pct|tostring)\')" >> %s/calls\n[ "$(grep -c . %s/calls)" -gt %d ] || exit 255\ncat %s/out\n' % (d, d, drops, d))
    open(os.path.join(d, "curl"), "w").write('#!/bin/sh\nfor a in "$@"; do case "$a" in Title:*) echo "$a" >> %s/titles;; esac; done\n' % d)
    open(os.path.join(d, "out"), "w").write(out)
    for f in ("ssh", "curl"):
        os.chmod(os.path.join(d, f), 0o755)
    env = {"PATH": d + ":" + os.environ["PATH"], "SSH": "ssh", "NTFY_URL": "http://x", "ALERT_LIB": os.path.join(here, "lib", "alert-state.sh"),
           "ALERT_STATE_DIR": state or os.path.join(d, "state"), "RETRY_SLEEP": "0"}
    r = subprocess.run(["bash", "-ec", command], env=env, capture_output=True, text=True, timeout=60)
    read = lambda f: open(os.path.join(d, f)).read().splitlines() if os.path.exists(os.path.join(d, f)) else []
    return r, read("calls"), read("titles")


r, calls, titles = dag("INFO|ok\n")
check("D2 every live VM is checked with its own block and the 95%% budget (%s)" % calls,
      sorted(c.split()[1] for c in calls) == live and all(c.endswith(" 95") for c in calls))
check("D3 healthy: exit 0, no post", r.returncode == 0 and titles == [])
state = tempfile.mkdtemp()
r, _, titles = dag("ALERT|volume-va|5|over\nINFO|ok\n", state=state)
check("D4 an ALERT line is posted and the run is red", r.returncode == 1 and len(titles) == len(live))
r, _, titles = dag("INFO|ok\n", state=state)
check("D5 a cleared alert posts one OK", r.returncode == 0 and len(titles) == len(live) and all("OK" in t for t in titles))
state = tempfile.mkdtemp()
dag("ALERT|floor|5|low\nINFO|ok\n", state=state)
dag("INFO|ok\n", state=state)
r, _, titles = dag("ALERT|floor|5|low\nINFO|ok\n", state=state)
check("D7 a breach that cleared and came back within a day is not posted again", r.returncode == 1 and titles == [])
bad = cmd.replace('echo "$AT $AP" > "$DAY"', ":")
state = tempfile.mkdtemp()
dag("ALERT|floor|5|low\nINFO|ok\n", bad, state=state)
dag("INFO|ok\n", bad, state=state)
r, _, titles = dag("ALERT|floor|5|low\nINFO|ok\n", bad, state=state)
check("M day marker dropped is proven red", len(titles) == len(live))
state = tempfile.mkdtemp()
dag("ALERT|undeclared-x|4|no cap\nINFO|ok\n", state=state)
r, _, titles = dag("INFO|ok\n", state=state)
check("D8 a missing-cap key goes away without a post", r.returncode == 0 and titles == [])

state = tempfile.mkdtemp()
B = "ALERT|baseline|5|above\nINFO|ok\n"
seen = [dag(B, state=state) for _ in range(3)]
check("D9 the baseline is posted only in the third run in a row", [len(x[2]) for x in seen] == [0, 0, len(live)] and [x[0].returncode for x in seen] == [0, 0, 1])
state = tempfile.mkdtemp()
dag(B, state=state); dag(B, state=state); dag("INFO|ok\n", state=state)
check("D10 a quiet run resets the count", dag(B, state=state)[2] == [])
h = doc.get("handler_on", {})
check("D11 the DAG-failed post is once a day and cleared on success", 'alert_fire "disk-guard-dag" ci_dagu' in h.get("failure", {}).get("command", "")
      and 'alert_clear "disk-guard-dag"' in h.get("success", {}).get("command", ""))

r, calls, titles = dag("INFO|ok\n", drops=2)
check("D12 two dropped ssh connections are retried: green, no post", r.returncode == 0 and titles == [] and len(calls) == len(live) + 2)
r, _, titles = dag("INFO|ok\n", drops=99)
check("D13 an unreachable VM is named and posted, never a silent exit", r.returncode == 1 and r.stdout.count("NOT CHECKED") == len(live) and len(titles) == len(live))
r, _, titles = dag("INFO|ok\n", cmd.replace('2>&1) || true', '2>&1)'), drops=99)
check("M '|| true' removed is proven red (errexit ends the step silently)", titles == [] and "NOT CHECKED" not in r.stdout)
r, _, titles = dag("Traceback\n")
check("D6 a check that did not finish is red and posted", r.returncode == 1 and len(titles) == len(live))
r, _, _ = dag("ALERT|volume-va|5|over\nINFO|ok\n", cmd.replace('[ "$KIND" = ALERT ] || continue', "continue"))
check("M ALERT lines dropped is proven red", r.returncode == 0)
# #2340 "every_minutes": after a check without alerts the full walk waits, the DAG leaves open alerts alone
def main_twice(decl, src=SRC, alerts=()):
    """two main() runs -> how many of them measured."""
    ns = {"__name__": "every"}
    exec(compile(src, "every", "exec"), ns)
    d = tempfile.mkdtemp()
    ran = []
    ns.update(LOCK=os.path.join(d, "lock"), STAMP=os.path.join(d, "stamp"), evaluate=lambda *_: (list(alerts), {}),
              measure=lambda job_dirs=(): (ran.append(1), {"images_measured": True})[1])
    keep, ns["sys"].argv = ns["sys"].argv, ["-", base64.b64encode(json.dumps(decl).encode()).decode()]
    try:
        ns["main"](); ns["main"]()
    finally:
        ns["sys"].argv = keep
    return len(ran)


E = dict(DECL, every_minutes=180)
check("E1 a clean check is not repeated inside every_minutes", main_twice(E) == 1)
check("E2 without every_minutes every run measures", main_twice(DECL) == 2)
check("E3 a check with alerts is repeated on the next run", main_twice(E, alerts=[("k", 4, "t")]) == 2)
check("M every_minutes ignored is proven red", main_twice(E, SRC.replace('every = decl.get("every_minutes", 0)', "every = 0")) == 2)
state = tempfile.mkdtemp()
dag("ALERT|volume-va|5|over\nINFO|ok\n", state=state)
r, _, titles = dag("SKIP|vm: not now\n", state=state)
check("E4 a skipped measurement is green, posts nothing and clears nothing", r.returncode == 0 and titles == [] and any("volume-va" in f for f in os.listdir(state)))
r, _, titles = dag("SKIP|vm: not now\n", cmd.replace("grep -q '^SKIP|'", "grep -q '^NEVER|'"), state=state)
check("M SKIP handling dropped is proven red", r.returncode == 1)
check("E5 only the 1 GB hub spaces the walk", [n for n, v in real["vms"].items() if v.get("every_minutes")] == ["oci-analytics"])
sys.exit(1 if fails else 0)
