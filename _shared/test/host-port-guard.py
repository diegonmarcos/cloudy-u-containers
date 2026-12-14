#!/usr/bin/env python3
"""
host-port-guard (#1882): no two services may claim the same host:port.

Every <svc>/build.json declares `ports` (name -> number), a deploy host and optionally a bind_host; containers.*.port is a claim too.
Two services on the same deploy host with the same port clash unless both bind distinct, explicit addresses (a service without
bind_host claims every address of the host). A service with "enabled": false claims nothing.

The clashes that existed when this guard was written are listed in _shared/test/host-port-clashes.allow (one `host:port a b` per
line, with the reason after `#`); the guard fails on any clash NOT in that list (a new one) and on a listed clash that no longer
exists (stale entry: delete it), so the list can only shrink.

  host-port-guard.py [ROOT]          check ROOT (default: the repository)
  host-port-guard.py --self-test     plant a duplicate in a scratch copy: the guard must go red
"""
import glob
import json
import os
import shutil
import sys
import tempfile


def claims(root):
    out = {}
    for f in sorted(glob.glob(os.path.join(root, "*", "build.json"))):
        try:
            d = json.load(open(f))
        except Exception:
            continue
        if d.get("enabled") is False:
            continue
        svc = os.path.basename(os.path.dirname(f))
        host = (d.get("deploy") or {}).get("host")
        if not host:
            continue
        bind = d.get("bind_host")
        ports = set()
        for v in (d.get("ports") or {}).values():
            if isinstance(v, int):
                ports.add(v)
        for c in (d.get("containers") or {}).values():
            if isinstance(c, dict) and isinstance(c.get("port"), int):
                ports.add(c["port"])
        for p in ports:
            out.setdefault((host, p), []).append((svc, bind))
    return out


def clashes(root):
    found = {}
    for (host, port), owners in claims(root).items():
        if len(owners) < 2:
            continue
        hit = set()
        for i, (a, ba) in enumerate(owners):
            for b, bb in owners[i + 1:]:
                if ba is None or bb is None or ba == bb:
                    hit.update((a, b))
        if hit:
            found["%s:%d" % (host, port)] = sorted(hit)
    return found


def allowed(root):
    path = os.path.join(root, "_shared", "test", "host-port-clashes.allow")
    out = {}
    if os.path.exists(path):
        for line in open(path):
            line = line.split("#", 1)[0].strip()
            if line:
                key, *svcs = line.split()
                out[key] = sorted(svcs)
    return out


def check(root):
    found, ok = clashes(root), allowed(root)
    bad = 0
    for key, svcs in sorted(found.items()):
        if ok.get(key) != svcs:
            print("FAIL new host:port clash %s: %s" % (key, ", ".join(svcs)))
            bad += 1
    for key in sorted(ok):
        if key not in found:
            print("FAIL stale allow entry %s (no longer a clash): delete it" % key)
            bad += 1
    print("host-port-guard: %d service claim(s), %d clash(es), %d allowed, %d problem(s)" % (sum(len(v) for v in claims(root).values()), len(found), len(ok), bad))
    return bad


def self_test(root):
    tmp = tempfile.mkdtemp(prefix="hostport-")
    try:
        for f in glob.glob(os.path.join(root, "*", "build.json")):
            d = os.path.join(tmp, os.path.basename(os.path.dirname(f)))
            os.makedirs(d)
            shutil.copy(f, os.path.join(d, "build.json"))
        os.makedirs(os.path.join(tmp, "_shared", "test"))
        shutil.copy(os.path.join(root, "_shared", "test", "host-port-clashes.allow"), os.path.join(tmp, "_shared", "test"))
        if check(tmp) != 0:
            print("self-test: the clean copy must pass")
            return 1
        # mutant: a new service claims a taken port on the same host
        victim = json.load(open(os.path.join(root, "infra-api_c3-public-go-api", "build.json")))
        os.makedirs(os.path.join(tmp, "zz_planted"))
        victim["name"] = "planted"
        victim["ports"] = {"app": 8097}
        victim["containers"] = {}
        victim.pop("bind_host", None)
        json.dump(victim, open(os.path.join(tmp, "zz_planted", "build.json"), "w"))
        if check(tmp) == 0:
            print("self-test: a planted duplicate host:port was NOT caught")
            return 1
        print("self-test: planted duplicate caught")
        return 0
    finally:
        shutil.rmtree(tmp)


if __name__ == "__main__":
    here = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
    if sys.argv[1:] == ["--self-test"]:
        sys.exit(self_test(here))
    sys.exit(1 if check(sys.argv[1] if len(sys.argv) > 1 else here) else 0)
