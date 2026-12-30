#!/usr/bin/env python3
"""
service-liveness-guard (#2178): a declared, ACTIVE service must have a running container and a reachable mesh endpoint.

Active = build.json without "enabled": false, without build.ship_hold (held on purpose), without "on_demand" (stopped by design),
deployed on a real VM (deploy.host is not "local"/"all"). For each active service:
  R1 its app container (containers.app.container_name, else name) must be in the running set of its deploy VM;
  R2 its alert channel (svc:<name> / site:<name>) must not be "down" in the live catalogue (GET /alerts/channels): "unknown" is
     judged elsewhere (held / not probed with a stated reason), "down" is a real failure and is never excused here.
  R3 (#2178, mesh IPv6) a mesh name that has an AAAA record must ANSWER on IPv6 at its declared port, not only on IPv4: a client that
     tries IPv6 first (the owner's phone, whose VPN routes the mesh /64) gets "connection refused" otherwise. Any HTTP answer is up.
  R4 (#2496) every running container of a VM is declared for that VM in containers-declared.json (the document derived from every build.json).
The live inputs come from CI over the mesh transport (fleet-liveness-guard.yml in cloudy-t-infra); this script is the pure judge.

  service-liveness-guard.py --declared ROOT --running running.json --channels channels.json [--v6 v6.json]
        --catalog containers-declared.json  turns R4 on
        v6.json       {"<dns name>:<port>": {"aaaa": "fd0c:..."|"", "http6": <status, 0 = no answer>}, ...}
        running.json  {"<deploy.host>": ["container", ...], ...}   channels.json  the /alerts/channels answer
  service-liveness-guard.py --deploy-paths ROOT   every service declared on a VM has a Ship target or a clock (#2462)
  service-liveness-guard.py --self-test     the judge on planted services: every mutation must turn it red
"""
import glob
import json
import re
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


def waker_managed(services):
    """#2460 containers the idle waker stops by design (its build.json waker.targets): not running is "idle ok"."""
    waker = services.get("infra-ops_idle-waker") or {}
    return {c for t in (waker.get("waker") or {}).get("targets", []) for c in t["containers"]}


app_container = app_containers  # #2178: the name the owner spec uses; always a list


def judge(services, running, channels):
    """Return the list of failures (empty = green): one per missing container, one per down channel."""
    bad = []
    rows = {r["id"]: r for r in (channels or {}).get("rows", [])}
    managed = waker_managed(services)
    for d, b in sorted(services.items()):
        if not is_active(b):
            continue
        name, host = b.get("name") or d, b["deploy"]["host"]
        if host in running:
            for cn in app_containers(b):
                if cn not in running[host] and cn not in managed:
                    bad.append(f"{name}: declared active on {host} but container '{cn}' is not running there")
        for rid in (f"svc:{name}", f"site:{name}"):
            r = rows.get(rid)
            if r and r.get("status") == "down":
                bad.append(f"{name}: channel {rid} is down: {r.get('status_reason')}")
    return bad


def mesh_targets(services):
    """{"dns:port": service} of every active service's HTTP mesh endpoint: containers.*.dns+port, else the top-level dns + port."""
    out = {}
    for d, b in services.items():
        if not is_active(b):
            continue
        if b.get("bind_host") in ("127.0.0.1", "::1", "localhost"):
            continue  # loopback by design: no mesh endpoint on either family (the catalogue probes it on its VM)
        c = b.get("containers")
        for v in (c.values() if isinstance(c, dict) else []):
            if isinstance(v, dict) and v.get("dns") and str(v.get("port", "")).isdigit() and v.get("protocol") not in ("none", "tcp", "udp", "smtp", "imap", "dns"):
                out[f"{v['dns']}:{v['port']}"] = b.get("name") or d
        port = b.get("port") or (b.get("ports") or {}).get("app")
        if b.get("dns") and str(port or "").isdigit():
            out.setdefault(f"{b['dns']}:{port}", b.get("name") or d)
    return out


def judge_v6(services, v6):
    """R3: every active mesh endpoint whose name has an AAAA must answer over IPv6. A name with no AAAA is v4-only by declaration."""
    bad = []
    for key, name in sorted(mesh_targets(services).items()):
        if re.search(r"chat|mattermost", f"{name} {key}"):
            continue  # Cloud Chat / Mattermost is audited apart (#2178 owner scope)
        r = (v6 or {}).get(key)
        if r and r.get("aaaa") and not r.get("http6"):
            bad.append(f"{name}: {key} has AAAA {r['aaaa']} but nothing answers on IPv6; bind or publish the port on the VM's ULA too, or drop the AAAA")
    return bad


def judge_undeclared(catalog, running):
    """R4 (#2496): a container running on a VM that no declaration names for that VM (or for every VM, host "all")."""
    bad = []
    entries = [e for e in (catalog or {}).get("containers", []) if e.get("role") != "repo"]
    for host, names in sorted(running.items()):
        here = {e.get("name") for e in entries if e.get("host") in (host, "all")}
        bad += [f"{cn}: running on {host} but no build.json declares it there" for cn in names if cn not in here]
    return bad


def deploy_path_failures(services, root):
    """#2462 a service declared on a VM must have something that deploys or runs it: a Ship target (build.sh, not held), or a
    declared clock (runner.dagu: a DAG in this repo with a schedule). A held service that is not on_demand is held on purpose."""
    bad = []
    for d, b in sorted(services.items()):
        host = (b.get("deploy") or {}).get("host")
        if b.get("enabled") is False or host in LOCAL:
            continue
        held = (b.get("build") or {}).get("ship_hold") not in (None, False)
        dag = (b.get("runner") or {}).get("dagu")
        if dag:
            path = os.path.join(root, dag)
            if not (os.path.isfile(path) and re.search(r"(?m)^schedule:", open(path).read())):
                bad.append(f"{d}: runner.dagu '{dag}' is not a scheduled DAG of this repo")
        elif held and b.get("on_demand") not in (None, False, "false"):
            bad.append(f"{d}: declared on {host}, held out of Ship and on_demand, with no runner: nothing ever runs it")
        elif not held and not os.path.lexists(os.path.join(root, d, "build.sh")):  # a symlink to the engine in the infra repo
            bad.append(f"{d}: declared on {host} with no Ship target (build.sh) and no runner")
    return bad


def self_test_deploy_paths():
    import tempfile
    with tempfile.TemporaryDirectory() as root:
        for d in ("shipped", "nobuild"):
            os.makedirs(os.path.join(root, d))
        open(os.path.join(root, "shipped", "build.sh"), "w").close()
        open(os.path.join(root, "clock.yaml"), "w").write('schedule: "*/15 * * * *"\n')
        open(os.path.join(root, "manual.yaml"), "w").write("steps: []\n")
        on = {"deploy": {"host": "vm1"}}
        job = {**on, "on_demand": True, "build": {"ship_hold": "why"}, "runner": {"dagu": "clock.yaml"}}
        ok = {"shipped": on, "job": job, "retired": {**on, "build": {"ship_hold": "why"}}}
        assert deploy_path_failures(ok, root) == [], "shipped, clocked and held-on-purpose services must pass"
        muts = {
            "runner removed": {"job": {k: v for k, v in job.items() if k != "runner"}},
            "runner DAG missing": {"job": {**job, "runner": {"dagu": "gone.yaml"}}},
            "runner DAG without a schedule": {"job": {**job, "runner": {"dagu": "manual.yaml"}}},
            "no Ship target": {"nobuild": on},
        }
        for m, s in muts.items():
            assert deploy_path_failures(s, root), f"mutation not caught: {m}"
    print(f"service-liveness-guard deploy paths: baseline green, {len(muts)} mutations caught")


def self_test():
    self_test_deploy_paths()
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
    v6svc = {"a": {**svc["a"], "dns": "a.mesh.x", "port": 80}}
    assert judge_v6(v6svc, {"a.mesh.x:80": {"aaaa": "fd0c::6", "http6": 200}}) == [], "an answering AAAA name must pass"
    assert judge_v6(v6svc, {"a.mesh.x:80": {"aaaa": "fd0c::6", "http6": 0}}), "mutation not caught: AAAA name refusing IPv6"
    assert judge_v6(v6svc, {"a.mesh.x:80": {"aaaa": "", "http6": 0}}) == [], "a name without AAAA is v4-only by declaration"
    assert judge_v6({"a": {**v6svc["a"], "bind_host": "127.0.0.1"}}, {"a.mesh.x:80": {"aaaa": "fd0c::6", "http6": 0}}) == [], "loopback-bound service has no mesh endpoint"
    mm = {"m": {"name": "chat-mattermost", "deploy": {"host": "vm1"}, "dns": "mattermost.mesh.x", "port": 8065}}
    assert judge_v6(mm, {"mattermost.mesh.x:8065": {"aaaa": "fd0c::6", "http6": 0}}) == [], "chat/Mattermost is out of the R3 audit scope"
    assert judge_v6({"a": {**v6svc["a"], "enabled": False}}, {"a.mesh.x:80": {"aaaa": "fd0c::6", "http6": 0}}) == [], "inactive service exempt from R3"
    # #2460 a stopped idle service is not "down": only what the waker manages is excused
    managed = {**svc, "infra-ops_idle-waker": {"name": "idle-waker", "deploy": {"host": "local"}, "waker": {"targets": [{"containers": ["a-c"]}]}}}
    assert judge(managed, {"vm1": []}, up) == [], "a container the waker stopped by design must not be reported"
    cat = {"containers": [{"name": "a-c", "host": "vm1"}, {"name": "x", "host": "all"}, {"name": "r", "host": "vm1", "role": "repo"}]}
    assert judge_undeclared(cat, {"vm1": ["a-c", "x"], "vm2": ["x"]}) == [], "declared containers pass"
    muts["running container with no declaration"] = lambda: judge_undeclared(cat, {"vm1": ["a-c", "happy_shirley"]})
    muts["declared for another VM only"] = lambda: judge_undeclared(cat, {"vm2": ["a-c"]})
    muts["a repo row is not a container declaration"] = lambda: judge_undeclared(cat, {"vm1": ["r"]})
    muts["stopped idle service no longer excused"] = lambda: judge(svc, {"vm1": []}, up)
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
    if "--deploy-paths" in argv:
        root = argv[argv.index("--deploy-paths") + 1]
        bad = deploy_path_failures(active_services(root), root)
        for m in bad:
            print("FAIL", m)
        print(f"service-liveness-guard deploy paths: {len(bad)} failing")
        sys.exit(1 if bad else 0)
    a = dict(zip(argv[::2], argv[1::2]))
    services = active_services(a.get("--declared", "."))
    bad = deploy_path_failures(services, a.get("--declared", "."))
    bad += judge(services, json.load(open(a["--running"])), json.load(open(a["--channels"])))
    if "--catalog" in a:
        bad += judge_undeclared(json.load(open(a["--catalog"])), json.load(open(a["--running"])))
    if "--v6" in a:
        bad += judge_v6(services, json.load(open(a["--v6"])))
    for m in bad:
        print("FAIL", m)
    n = sum(1 for b in services.values() if is_active(b))
    print(f"service-liveness-guard: {n} active declared services, {len(bad)} failing")
    sys.exit(1 if bad else 0)


if __name__ == "__main__":
    main(sys.argv[1:])
