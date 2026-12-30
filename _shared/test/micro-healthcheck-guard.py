#!/usr/bin/env python3
"""#2486 no container healthcheck on a micro host (_shared/host-classes.json) starts an interpreter per tick, and none ticks
faster than the class allows. Reads the committed compose (what ships) and the src nix (what the next render will ship).
--self-test proves it goes red on planted faults."""
import glob, json, os, re, sys

import yaml

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
INTERPRETER = re.compile(r"(?<![\w/.-])(?:/usr/(?:local/)?bin/)?(node|nodejs|python3?|ruby|perl|php|java|deno|bun)(?![\w.-])")
SRC_TEST = re.compile(r"\btest\s*[=:]\s*(.{0,400})", re.S)


def seconds(v):
    parts = re.findall(r"(\d+)([hms])", str(v or "30s"))
    return sum(int(n) * {"h": 3600, "m": 60, "s": 1}[u] for n, u in parts)


def check_compose(name, doc, min_s):
    bad = []
    for svc, spec in (doc.get("services") or {}).items():
        hc = spec.get("healthcheck")
        if not hc or hc.get("disable"):
            continue
        test = hc.get("test")
        text = " ".join(map(str, test)) if isinstance(test, list) else str(test)
        m = INTERPRETER.search(text)
        if m:
            bad.append(f"{name}: {svc} healthcheck starts {m.group(1)} every tick")
        if seconds(hc.get("interval")) < min_s:
            bad.append(f"{name}: {svc} healthcheck interval {hc.get('interval') or '30s (default)'} is under {min_s}s")
    return bad


def check_src(name, text):
    bad = []
    code = "\n".join(l for l in text.splitlines() if not l.lstrip().startswith("#"))
    for block in re.split(r"\bhealthcheck\b", code)[1:]:
        m = SRC_TEST.search(block[:600])
        hit = m and INTERPRETER.search(m.group(1).split("interval")[0])
        if hit:
            bad.append(f"{name}: healthcheck source starts {hit.group(1)}")
    return bad


def run(root=ROOT):
    cls = json.load(open(os.path.join(root, "_shared/host-classes.json")))["classes"]["micro"]
    bad, seen = [], 0
    for bj in sorted(glob.glob(os.path.join(root, "*/build.json"))):
        svc = os.path.dirname(bj)
        if (json.load(open(bj)).get("deploy") or {}).get("host") not in cls["hosts"]:
            continue
        name = os.path.basename(svc)
        for f in glob.glob(svc + "/dist/compose/docker-compose.yml") + glob.glob(svc + "/dist/docker-compose.yml"):
            seen += 1
            bad += check_compose(name, yaml.safe_load(open(f)) or {}, cls["healthcheck_min_interval_s"])
        for f in glob.glob(svc + "/src/*.nix"):
            bad += check_src(name, open(f).read())
    if not seen:
        bad.append("no compose of a micro host was read: the guard checks nothing")
    return bad


def self_test():
    doc = lambda test, interval="120s": {"services": {"x": {"healthcheck": {"test": test, "interval": interval}}}}
    node = ["CMD-SHELL", "node -e \"require('http')\""]
    mutants = {
        "node healthcheck": check_compose("m", doc(node), 60),
        "python healthcheck": check_compose("m", doc(["CMD", "/usr/local/bin/python3", "-c", "1"]), 60),
        "30s interval": check_compose("m", doc(["CMD", "test", "-d", "/run"], "30s"), 60),
        "node in src": check_src("m", 'healthcheck = { test = [ "CMD-SHELL" ("node -e 1") ]; };'),
    }
    ok = check_compose("m", doc(["CMD", "bash", "-c", "exec 3<>/dev/tcp/10.0.0.4/8124"]), 60) \
        + check_compose("m", doc(["CMD", "/usr/local/bin/git-proxy-api", "-healthcheck", "http://node.mesh/health"]), 60)
    failed = [n for n, r in mutants.items() if not r] + (["a clean healthcheck: %s" % ok] if ok else [])
    for f in failed:
        print("self-test FAILED:", f)
    print("self-test: %d mutants killed" % len(mutants) if not failed else "")
    return 1 if failed else 0


if __name__ == "__main__":
    if "--self-test" in sys.argv:
        sys.exit(self_test())
    found = run()
    for line in found:
        print("FAIL", line)
    print("micro-healthcheck guard:", "%d problem(s)" % len(found) if found else "OK")
    sys.exit(1 if found else 0)
