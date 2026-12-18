#!/usr/bin/env python3
"""
vm-arch-guard (#2178): the arch a service's image is built for (build.json docker.arch) must match the CPU arch of the VM it is
deployed on. oci-apps is arm64; oci-analytics, oci-mail and gcp-proxy are x86_64. A mismatch deploys fine from CI and then fails
on the VM with "no matching manifest for linux/amd64" (mesh-v6-shim-analytics / -mail, Ship 50297724002).
A multi-arch declaration ("amd64,arm64") satisfies any VM it lists.

  vm-arch-guard.py [ROOT]        judge every */build.json     vm-arch-guard.py --self-test
"""
import glob
import json
import os
import sys

VM_ARCH = {"oci-apps": "arm64", "oci-analytics": "amd64", "oci-mail": "amd64", "gcp-proxy": "amd64"}


def judge(services):
    bad = []
    for name, b in sorted(services.items()):
        vm = (b.get("deploy") or {}).get("host")
        arch = (b.get("docker") or {}).get("arch")
        if vm not in VM_ARCH or not arch:
            continue
        if VM_ARCH[vm] not in [a.strip() for a in str(arch).split(",")]:
            bad.append(f"{name}: deployed on {vm} ({VM_ARCH[vm]}) but docker.arch is {arch}: the image would fail to pull there (no matching manifest)")
    return bad


def load(root):
    out = {}
    for f in sorted(glob.glob(os.path.join(root, "*", "build.json"))):
        d = os.path.basename(os.path.dirname(f))
        try:
            out[d] = json.load(open(f))
        except Exception:
            pass
    return out


def self_test():
    mk = lambda vm, arch: {"deploy": {"host": vm}, "docker": {"arch": arch}}
    ok = {"a": mk("oci-apps", "arm64"), "b": mk("oci-analytics", "amd64"), "c": mk("oci-mail", "amd64"), "d": mk("oci-mail", "amd64,arm64"),
          "e": mk("local", "arm64"), "f": {"deploy": {"host": "oci-mail"}}}
    assert judge(ok) == [], "green baseline must pass"
    muts = {
        "arm64 image on oci-analytics": {"x": mk("oci-analytics", "arm64")},
        "arm64 image on oci-mail": {"x": mk("oci-mail", "arm64")},
        "amd64 image on oci-apps": {"x": mk("oci-apps", "amd64")},
        "multi-arch that omits the VM arch": {"x": mk("oci-apps", "amd64,s390x")},
    }
    for m, s in muts.items():
        assert len(judge(s)) == 1, f"mutation not caught: {m}"
    print(f"vm-arch-guard self-test: baseline green, {len(muts)} mutations caught")


def main(argv):
    if "--self-test" in argv:
        return self_test()
    bad = judge(load(argv[0] if argv else "."))
    for m in bad:
        print("FAIL", m)
    print(f"vm-arch-guard: {len(bad)} arch mismatches")
    sys.exit(1 if bad else 0)


if __name__ == "__main__":
    main(sys.argv[1:])
