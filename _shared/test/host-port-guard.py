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
        # #2124: bind_host may list several explicit addresses (unbound-dns64 binds 10.0.0.4, 10.1.0.1
        # and its v6 list); two services clash on a port when either has none or their sets intersect.
        if isinstance(bind, list):
            bind = frozenset(bind) if bind else None
        elif isinstance(bind, str):
            bind = frozenset([bind])
        if (d.get("build") or {}).get("ship_hold"):
            continue  # held: not deployed, claims nothing (the hold is the superseded/shadow marker; lifting it makes the claim count)
        named = d.get("ports") or {}
        ports = set()
        for k, v in named.items():
            if not isinstance(v, int) or k.endswith("_host") or k.endswith("_legacy_host"):
                continue
            # `<name>_host` / `<name>_legacy_host` is the port the container is PUBLISHED on when it differs from the one it listens on
            pub = named.get(k + "_host", named.get(k + "_legacy_host", v))
            ports.add(pub if isinstance(pub, int) else v)
        for c in (d.get("containers") or {}).values():
            if isinstance(c, dict) and isinstance(c.get("port"), int):
                key = next((k for k, v in named.items() if v == c["port"] and not k.endswith("_host") and not k.endswith("_legacy_host")), None)
                pub = named.get(key + "_host", named.get(key + "_legacy_host")) if key else None
                ports.add(pub if isinstance(pub, int) else c["port"])
        for p in ports:
            out.setdefault((host, p), []).append((svc, bind))
    # host-level listeners (home-manager httpd, ...) are claims without a bind address (#1882, 2026-12-14)
    res = os.path.join(root, "_shared", "test", "host-reserved-ports.json")
    if os.path.exists(res):
        for host, m in json.load(open(res)).items():
            if host.startswith("_") or not isinstance(m, dict):
                continue
            for p, why in m.items():
                out.setdefault((host, int(p)), []).append(("host:" + why.split(" (")[0].replace(" ", "-"), None))
    return out


def clashes(root):
    found = {}
    for (host, port), owners in claims(root).items():
        if len(owners) < 2:
            continue
        hit = set()
        for i, (a, ba) in enumerate(owners):
            for b, bb in owners[i + 1:]:
                if ba is None or bb is None or (ba & bb):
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
        if os.path.exists(os.path.join(root, "_shared", "test", "host-reserved-ports.json")):
            shutil.copy(os.path.join(root, "_shared", "test", "host-reserved-ports.json"), os.path.join(tmp, "_shared", "test"))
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
        # mutant 2: a container claims a port a host-level listener holds (the 2026-12-14 :8099 crash)
        os.remove(os.path.join(tmp, "zz_planted", "build.json"))
        res = json.load(open(os.path.join(tmp, "_shared", "test", "host-reserved-ports.json")))
        host, m = next((h, m) for h, m in res.items() if isinstance(m, dict))
        victim["ports"] = {"app": int(next(iter(m)))}
        victim["deploy"] = dict(victim.get("deploy") or {}, host=host)
        json.dump(victim, open(os.path.join(tmp, "zz_planted", "build.json"), "w"))
        if check(tmp) == 0:
            print("self-test: a container on a host-level listener's port was NOT caught")
            return 1
        print("self-test: host-level listener clash caught")
        return 0
    finally:
        shutil.rmtree(tmp)


if __name__ == "__main__":
    here = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
    if sys.argv[1:] == ["--self-test"]:
        sys.exit(self_test(here))
    sys.exit(1 if check(sys.argv[1] if len(sys.argv) > 1 else here) else 0)
