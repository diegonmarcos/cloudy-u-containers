#!/usr/bin/env python3
"""Guard (#2197 #2201): Dagu's run history and step logs must survive a redeploy. Dagu's default is ~/.local/share/dagu inside
the container, which every redeploy throws away (2026-12-23: the report_daily run and its mail log were gone the same morning).
Both directories must be set, and each must lie under a mount backed by a volume this compose file declares.
Run: python3 src/dags/test_dag-persistence.py   (exit 0 = pass)"""
import os, re, sys

COMPOSE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "compose.nix")
KEYS = ("DAGU_DAG_RUNS_DIR", "DAGU_LOG_DIR")


def problems(src):
    env = dict(re.findall(r'"(DAGU_[A-Z_]+)=([^"]*)"', src))
    declared = set()
    block = re.search(r"\n  volumes = \{(.*?)\n  \};", src, re.S)
    if block:
        declared = set(re.findall(r"^\s*([A-Za-z0-9_-]+) = ", block.group(1), re.M))
    mounts = [m for m in re.findall(r'"([A-Za-z0-9_-]+):(/[^":]+)"', src) if m[0] in declared]
    out = []
    for key in KEYS:
        path = env.get(key)
        if not path:
            out.append("%s is not set" % key)
        elif not any(path.startswith(target + "/") for _, target in mounts):
            out.append("%s=%s is under no declared volume" % (key, path))
    return out


src = open(COMPOSE).read()
bad = problems(src)
# the guard can fail: one mutant per key (unset, and moved into the container's own filesystem), and the volume undeclared
for key in KEYS:
    if not problems(src.replace('"%s=' % key, '"UNSET_%s=' % key)):
        bad.append("mutant survived: %s removed" % key)
    if not problems(re.sub(r'"%s=[^"]*"' % key, '"%s=/root/.local/share/dagu/x"' % key, src)):
        bad.append("mutant survived: %s off the volume" % key)
if not problems(src.replace("dagu_data = {};", "")):
    bad.append("mutant survived: volume not declared")
for b in bad:
    print("FAIL: " + b)
print("FAILED" if bad else "PASS")
sys.exit(1 if bad else 0)
