#!/usr/bin/env python3
"""
service-liveness-guard (#2178): a declared, ACTIVE service must have a running container and a reachable mesh endpoint.

Active = build.json without "enabled": false, without build.ship_hold (held on purpose), without "on_demand" (stopped by design),
deployed on a real VM (deploy.host is not "local"/"all"). For each active service:
  R1 its app container (containers.app.container_name, else name) must be in the running set of its deploy VM;
  R2 its alert channel (svc:<name> / site:<name>) must not be "down" in the live catalogue (GET /alerts/channels): "unknown" is
     judged elsewhere (held / not probed with a stated reason), "down" is a real failure and is never excused here.
The live inputs come from CI over the mesh transport (fleet-liveness-guard.yml in cloudy-t-infra); this script is the pure judge.

  service-liveness-guard.py --declared ROOT --running running.json --channels channels.json
        running.json  {"<deploy.host>": ["container", ...], ...}   channels.json  the /alerts/channels answer
  service-liveness-guard.py --self-test     the judge on planted services: every mutation must turn it red
"""
import glob
import json
import os
import sys

LOCAL = {"local", "all", None, ""}


def active_services(root):
    out = {}
    for f in sorted(glob.glob(os.path.join(root, "*", "build.json"))):
        d = os.path.basename(os.path.dirname(f))
        if d.startswith(("z_", "_")):
            continue
        try:
            b = json.load(open(f))
        except Exception:
            continue
        out[d] = b
    return out


def is_active(b):
    host = (b.get("deploy") or {}).get("host")
    if b.get("enabled") is False or host in LOCAL:
        return False
    if (b.get("build") or {}).get("ship_hold") not in (None, False):
        return False
    if b.get("on_demand") not in (None, False, "false"):
        return False
    return True


def app_containers(b):
    """The containers whose absence means the service is down: containers.app when it exists; otherwise every containers.*
    entry that has a container_name and is neither enabled:false nor on_demand (auth-broker has google/github/cloudflare/email,
    no app); otherwise the service name."""
    c = b.get("containers")
    if isinstance(c, dict):
        app = c.get("app")
        if isinstance(app, dict) and app.get("container_name"):
            return [app["container_name"]]
        names = [
            v["container_name"] for v in c.values()
            if isinstance(v, dict) and v.get("container_name") and v.get("enabled") is not False
            and v.get("on_demand") not in (True, "true", "True")
        ]
        if names:
            return names
    return [b.get("name")]


def judge(services, running, channels):
    """Return the list of failures (empty = green): one per missing container, one per down channel."""
    bad = []
    rows = {r["id"]: r for r in (channels or {}).get("rows", [])}
    for d, b in sorted(services.items()):
        if not is_active(b):
            continue
        name, host = b.get("name") or d, b["deploy"]["host"]
        if host in running:
            for cn in app_containers(b):
                if cn not in running[host]:
                    bad.append(f"{name}: declared active on {host} but container '{cn}' is not running there")
        for rid in (f"svc:{name}", f"site:{name}"):
            r = rows.get(rid)
            if r and r.get("status") == "down":
                bad.append(f"{name}: channel {rid} is down: {r.get('status_reason')}")
    return bad


def self_test():
    svc = {"a": {"name": "a", "deploy": {"host": "vm1"}, "containers": {"app": {"container_name": "a-c"}}}}
    run = {"vm1": ["a-c"]}
    up = {"rows": [{"id": "svc:a", "status": "up"}]}
    assert judge(svc, run, up) == [], "green baseline must pass"
    muts = {
        "container not running": lambda: judge(svc, {"vm1": []}, up),
        "endpoint down": lambda: judge(svc, run, {"rows": [{"id": "svc:a", "status": "down", "status_reason": "x"}]}),
        "website channel down": lambda: judge(svc, run, {"rows": [{"id": "site:a", "status": "down", "status_reason": "x"}]}),
        "declared on a VM where it does not run": lambda: judge({"a": {**svc["a"], "deploy": {"host": "vm2"}}}, {"vm1": ["a-c"], "vm2": []}, up),
    }
    four = {"ab": {"name": "ab", "deploy": {"host": "vm1"}, "containers": {k: {"container_name": f"ab-{k}"} for k in "wxyz"}}}
    all4 = {"vm1": [f"ab-{k}" for k in "wxyz"]}
    assert judge(four, all4, {"rows": []}) == [], "multi-container service with every container running must pass"
    one_missing = judge(four, {"vm1": all4["vm1"][:3]}, {"rows": []})
    assert len(one_missing) == 1 and "ab-z" in one_missing[0], "one missing container must give exactly one failure"
    assert len(judge(four, {"vm1": ["ab"]}, {"rows": []})) == 4, "a container named after the service does not satisfy a multi-container service"
    skip = {"ab": {**four["ab"], "containers": {**four["ab"]["containers"], "w": {"container_name": "ab-w", "on_demand": True}}}}
    assert judge(skip, {"vm1": ["ab-x", "ab-y", "ab-z"]}, {"rows": []}) == [], "an on_demand container is not required"
    for m, f in muts.items():
        assert f(), f"mutation not caught: {m}"
    exempt = {
        "disabled": {**svc["a"], "enabled": False},
        "held": {**svc["a"], "build": {"ship_hold": "why"}},
        "on demand": {**svc["a"], "on_demand": "true"},
        "local": {**svc["a"], "deploy": {"host": "local"}},
    }
    for m, b in exempt.items():
        assert judge({"a": b}, {"vm1": []}, {"rows": [{"id": "svc:a", "status": "down"}]}) == [], f"exempt wrongly judged: {m}"
    print(f"service-liveness-guard self-test: baseline green, multi-container cases ok, {len(muts)} mutations caught, {len(exempt)} exemptions honoured")


def main(argv):
    if "--self-test" in argv:
        return self_test()
    a = dict(zip(argv[::2], argv[1::2]))
    services = active_services(a.get("--declared", "."))
    bad = judge(services, json.load(open(a["--running"])), json.load(open(a["--channels"])))
    for m in bad:
        print("FAIL", m)
    n = sum(1 for b in services.values() if is_active(b))
    print(f"service-liveness-guard: {n} active declared services, {len(bad)} failing")
    sys.exit(1 if bad else 0)


if __name__ == "__main__":
    main(sys.argv[1:])
