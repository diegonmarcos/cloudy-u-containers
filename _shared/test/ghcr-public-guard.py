#!/usr/bin/env python3
"""
ghcr-public-guard (#2178, owner rule: every container image built from a PUBLIC repo is PUBLIC on ghcr.io, no pull credential).

Every ghcr.io/diegonmarcos/<package> an ACTIVE declaration (*/build.json, not enabled:false, not ship_hold) names must be pullable
ANONYMOUSLY: an anonymous registry token plus GET /v2/diegonmarcos/<package>/manifests/latest must answer 200. A package that is
private (or missing) answers 401/403/404 and fails here, naming the package and the declaring service. The fix for a package born
private is to delete it and re-push it from GitHub Actions (the image carries org.opencontainers.image.source = the public repo).

  ghcr-public-guard.py [--declared ROOT]   live: probes ghcr.io over HTTPS
  ghcr-public-guard.py --self-test         the judge on a stubbed registry: every planted mutation must turn it red
"""
import glob
import json
import os
import re
import sys
import urllib.error
import urllib.request

# a value that IS an image reference (prose that merely mentions one, and the per-repo cgc-db-* data packages whose visibility
# mirrors their own repo by design, are not images of a public service)
PKG = re.compile(r"^ghcr\.io/diegonmarcos/([a-z0-9](?:[a-z0-9._-]*[a-z0-9])?)(?::[A-Za-z0-9._-]+)?$", re.I)


# keys whose images are DATA packages with their own visibility policy (cloud-cgc-db-package.sh: private unless its repo is public,
# force-corrected at publish), not service images
DATA_KEYS = {"db_publish"}


def image_refs(node):
    if isinstance(node, str):
        m = PKG.match(node.strip())
        if m:
            yield m.group(1).lower()
    elif isinstance(node, dict):
        for k, v in node.items():
            if k not in DATA_KEYS:
                yield from image_refs(v)
    elif isinstance(node, list):
        for v in node:
            yield from image_refs(v)
ACCEPT = "application/vnd.oci.image.index.v1+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json"


def declared_packages(root):
    """{package: [service, ...]} for every active declaration."""
    out = {}
    for f in sorted(glob.glob(os.path.join(root, "*", "build.json"))):
        d = os.path.basename(os.path.dirname(f))
        if d.startswith(("z_", "_")):
            continue
        try:
            b = json.load(open(f))
        except Exception:
            continue
        if b.get("enabled") is False or (b.get("build") or {}).get("ship_hold") not in (None, False):
            continue
        for p in set(image_refs(b)):
            out.setdefault(p, []).append(d)
    return out


def judge(packages, status_of):
    """status_of(package) -> HTTP status of an anonymous manifest GET. Anything but 200 is a failure."""
    bad = []
    for p, svcs in sorted(packages.items()):
        s = status_of(p)
        if s != 200:
            bad.append(f"ghcr.io/diegonmarcos/{p} is not anonymously pullable (HTTP {s}); declared by {', '.join(sorted(svcs))}: make it public (delete the private package, re-push from GHA)")
    return bad


def live_status(package):
    try:
        with urllib.request.urlopen(f"https://ghcr.io/token?scope=repository:diegonmarcos/{package}:pull", timeout=20) as r:
            tok = json.load(r).get("token", "")
        req = urllib.request.Request(f"https://ghcr.io/v2/diegonmarcos/{package}/manifests/latest",
                                     headers={"Authorization": f"Bearer {tok}", "Accept": ACCEPT})
        with urllib.request.urlopen(req, timeout=20) as r:
            return r.status
    except urllib.error.HTTPError as e:
        return e.code
    except Exception:
        return 0


def self_test():
    import tempfile
    with tempfile.TemporaryDirectory() as t:
        def mk(name, body):
            os.makedirs(os.path.join(t, name))
            json.dump(body, open(os.path.join(t, name, "build.json"), "w"))
        mk("svc-a", {"name": "a", "containers": {"app": {"image": "ghcr.io/diegonmarcos/a-binaries:latest"}}})
        mk("svc-held", {"name": "h", "build": {"ship_hold": "why"}, "containers": {"app": {"image": "ghcr.io/diegonmarcos/h-binaries:latest"}}})
        mk("svc-off", {"name": "o", "enabled": False, "image": "ghcr.io/diegonmarcos/o-binaries:latest"})
        mk("svc-db", {"name": "d", "db_publish": {"image": "ghcr.io/diegonmarcos/d-octocode-db"}})
        mk("svc-ext", {"name": "e", "image": "docker.io/library/redis:7"})
        pk = declared_packages(t)
    assert pk == {"a-binaries": ["svc-a"]}, f"declaration scan wrong: {pk}"
    assert judge(pk, lambda p: 200) == [], "green baseline must pass"
    muts = {
        "package private (401)": lambda: judge(pk, lambda p: 401),
        "package private (403)": lambda: judge(pk, lambda p: 403),
        "package missing (404)": lambda: judge(pk, lambda p: 404),
        "registry unreachable": lambda: judge(pk, lambda p: 0),
        "one of two private": lambda: judge({**pk, "b-binaries": ["svc-b"]}, lambda p: 200 if p == "a-binaries" else 401),
    }
    for m, f in muts.items():
        r = f()
        assert r, f"mutation not caught: {m}"
    assert len(muts["one of two private"]()) == 1, "exactly the private package must be named"
    print(f"ghcr-public-guard self-test: baseline green, scan ignores held/disabled/external images, {len(muts)} mutations caught")


def main(argv):
    if "--self-test" in argv:
        return self_test()
    a = dict(zip(argv[::2], argv[1::2]))
    pk = declared_packages(a.get("--declared", "."))
    bad = judge(pk, live_status)
    for m in bad:
        print("FAIL", m)
    print(f"ghcr-public-guard: {len(pk)} declared packages, {len(bad)} not anonymously pullable")
    sys.exit(1 if bad else 0)


if __name__ == "__main__":
    main(sys.argv[1:])
