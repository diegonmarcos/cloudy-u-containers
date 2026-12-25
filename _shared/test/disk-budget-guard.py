#!/usr/bin/env python3
"""#2249 disk budget, CI half. Declaration: infra-obs_dagu/src/dags/lib/disk-budget.json (the DAG reads the same file).
Per VM: images + volume and bind caps + writable-layer caps + worst-case json logs <= (filesystem - OS reserve) x 95%,
and filesystem - OS reserve - that sum >= the VM's free floor. Red when a deployed service, container, writable volume or
writable bind has no cap. tmpfs is RAM (charged to the container's memory limit, _shared/memory-ceiling.nix), not disk.
usage: disk-budget-guard.py [--self-test]"""
import copy, glob, json, os, re, sys

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
DECL = os.path.join(ROOT, "infra-obs_dagu/src/dags/lib/disk-budget.json")
# Not a VM's growing data: the docker socket, host runtime and read-only host trees; inside a project: its shipped files.
HOST_EXEMPT = re.compile(r"^/(var/run|run|proc|sys|dev|nix|etc)(/|$)")
SHIPPED = re.compile(r"^\./(configs|assets|code|\.secrets)")
# The one pending entry allowed (#2249): oci-apps, until hard caps on the big volumes ship.
PENDING_VM, PENDING_TICKET, PENDING_BASELINE_GB = "oci-apps", 2249, 106.7


def load_compose(path):
    body = "\n".join(l for l in open(path).read().split("\n") if not l.startswith("#"))
    return json.loads(body)


def projects(root):
    """[(dir, host, compose, project_name, deploy_dir)] for every deployed container project. compose is None when the
    project commits no dist/compose render; extra = the container names its build.json declares."""
    out = []
    for f in sorted(glob.glob(os.path.join(root, "*/build.json"))):
        d = os.path.basename(os.path.dirname(f))
        if d.startswith("z_"):
            continue
        b = json.load(open(f))
        deploy = b.get("deploy") or {}
        c = os.path.join(root, d, "dist/compose/docker-compose.yml")
        if not deploy.get("host"):
            continue
        compose = load_compose(c) if os.path.exists(c) else None
        if compose is not None and not compose.get("services"):
            continue
        if compose is None:
            if not any(os.path.exists(os.path.join(root, d, x)) for x in ("src/compose.nix", "dist/docker-compose.yml")):
                continue
            names = sorted(x["container_name"] for x in (b.get("containers") or {}).values() if x.get("container_name"))
            compose = {"unrendered": True, "names": names}
        rdir = (deploy.get("remote_path") or "/opt/containers/%s" % b.get("name", d)).rstrip("/")
        out.append((d, deploy["host"], compose, compose.get("name") or os.path.basename(rdir), rdir))
    return out


def mounts(compose, project, rdir):
    """(service, volume-or-host-path) for every writable mount that needs a cap."""
    top = compose.get("volumes") or {}
    for s, svc in compose["services"].items():
        for v in svc.get("volumes") or []:
            if isinstance(v, str):
                parts = v.split(":")
                if len(parts) < 2:
                    continue  # anonymous: measured with the container's writable layer
                src, opts = parts[0], parts[2:]
                ro = any("ro" in o.split(",") for o in opts)
            else:
                src, ro = v.get("source", ""), bool(v.get("read_only"))
            if ro or not src:
                continue
            if src.startswith("~/"):
                src = "/home/ubuntu" + src[1:]
            if src.startswith("/"):
                if HOST_EXEMPT.match(src):
                    continue
                yield s, src.rstrip("/")
            elif src.startswith("."):
                if SHIPPED.match(src):
                    continue
                yield s, rdir + "/" + src[2:].rstrip("/")
            else:
                spec = top.get(src) or {}
                if (spec.get("driver_opts") or {}).get("type") == "tmpfs":
                    continue
                yield s, spec.get("name") or "%s_%s" % (project, src)


def log_gb(svc):
    o = (svc.get("logging") or {}).get("options") or {}
    m = re.match(r"^(\d+)([kmg])$", str(o.get("max-size", "")), re.I)
    if not m:
        return None
    return int(m.group(1)) * {"k": 1 / 1024 ** 2, "m": 1 / 1024, "g": 1}[m.group(2).lower()] * int(o.get("max-file", 1))


def positive(x):
    return isinstance(x, (int, float)) and not isinstance(x, bool) and x > 0


def check(decl, projs):
    """Returns (failures, report lines)."""
    bad, rep = [], []
    pct = decl.get("budget_pct")
    if pct != 95:
        bad.append("budget_pct is %r, must be 95" % pct)
    d = json.load(open(os.path.join(ROOT, "_shared/compose-defaults.json")))["defaults"]
    decl = dict(decl, default_log_gb=log_gb(d) or 0)
    if not decl["default_log_gb"]:
        bad.append("the fleet default has no log cap")
    for host in sorted({p[1] for p in projs} - {"all", "local"} - set(decl["vms"])):
        bad.append("%s: services are deployed there but it declares no budget" % host)
    for vm, v in sorted(decl["vms"].items()):
        if v.get("held"):
            rep.append("%s: HELD (not running), not budgeted" % vm)
            continue
        missing = [k for k in ("disk_gb", "fs_gb", "os_reserve_gb", "floor_free_gb") if not positive(v.get(k))]
        if missing:
            bad.append("%s: missing %s" % (vm, ", ".join(missing)))
            continue
        if vm == PENDING_VM and v["floor_free_gb"] < 12:
            bad.append("%s: floor_free_gb %s is below the declared 12" % (vm, v["floor_free_gb"]))
        caps = dict(v.get("volumes", {}))
        caps.update(v.get("binds", {}))
        used, logs, images, rw = set(), 0.0, float(v.get("unmanaged_gb", 0)), 0.0
        here = [p for p in projs if p[1] in (vm, "all")]
        services = v.get("services", {})
        for d, _, compose, project, rdir in here:
            entry = services.get(d)
            if entry is None:
                bad.append("%s: %s declares no disk cap" % (vm, d))
                continue
            if not positive(entry.get("rw_gb")):
                bad.append("%s: %s has no writable-layer cap (rw_gb)" % (vm, d))
            if not positive(entry.get("image_gb")):
                bad.append("%s: %s has no image size (image_gb)" % (vm, d))
            if compose.get("unrendered"):
                # no committed render to read: the declaration lists the containers and the volumes/binds it writes
                names = sorted(entry.get("containers", []))
                if not names or not set(compose["names"]) <= set(names):
                    bad.append("%s: %s containers declared %s, build.json names %s" % (vm, d, names, compose["names"]))
                images += entry.get("image_gb") or 0
                rw += (entry.get("rw_gb") or 0) * len(names)
                logs += len(names) * decl["default_log_gb"]
                for src in entry.get("volumes", []):
                    used.add(src)
                    if not positive(caps.get(src)):
                        bad.append("%s: %s writes %s which has no cap" % (vm, d, src))
                continue
            names = sorted(s.get("container_name") or "%s-%s-1" % (project, k) for k, s in compose["services"].items())
            if sorted(entry.get("containers", [])) != names:
                bad.append("%s: %s containers declared %s, rendered %s" % (vm, d, sorted(entry.get("containers", [])), names))
            images += entry.get("image_gb") or 0
            rw += (entry.get("rw_gb") or 0) * len(names)
            for k, s in compose["services"].items():
                g = log_gb(s)
                if g is None:
                    bad.append("%s: %s/%s has no log cap" % (vm, d, k))
                logs += g or 0
            if d in v.get("observer_projects", []):
                continue
            for _, src in mounts(compose, project, rdir):
                used.add(src)
                if not positive(caps.get(src)):
                    bad.append("%s: %s writes %s which has no cap" % (vm, d, src))
        for d in sorted(set(services) - {p[0] for p in here}):
            bad.append("%s: %s is declared but not deployed there (stale)" % (vm, d))
        for src in sorted(set(caps) - used - set(v.get("unmanaged_volumes", []))):
            bad.append("%s: cap for %s which no service writes (stale)" % (vm, src))
        jobs = sum(v.get("job_rw_gb", {}).values())
        ship = [c for e in services.values() for c in e.get("containers", []) if c.startswith("%s-ship-" % vm)]
        burst = v.get("ship_burst")
        if ship:  # self-hosted ship runners: every one of them may pull, extract and build at the same time
            if not burst or not positive(burst.get("per_runner_gb")) or burst.get("runners") != len(ship):
                bad.append("%s: %d ship runners but ship_burst declares %s" % (vm, len(ship), burst))
            else:
                jobs += burst["per_runner_gb"] * burst["runners"] - v.get("job_rw_gb", {}).get("cloud-builder-*", 0)
        # work directories of host jobs: no compose writes them, the runtime measures them by path
        job_dirs = v.get("job_dirs", {})
        for src, cap in sorted(job_dirs.items()):
            if not positive(cap):
                bad.append("%s: job directory %s has no cap" % (vm, src))
            if src in v.get("exempt_volumes", []):
                bad.append("%s: job directory %s is also exempt, its cap would never alert" % (vm, src))
        total = images + sum(caps.values()) + sum(c for c in job_dirs.values() if positive(c)) + rw + jobs + logs
        budget = (v["fs_gb"] - v["os_reserve_gb"]) * 0.95
        limit = min(budget, v["fs_gb"] - v["os_reserve_gb"] - v["floor_free_gb"])
        line = "%s: images %.1f + volumes/binds %.1f + writable layers %.1f + logs %.1f = %.1f GiB; limit %.1f (95%% rule %.1f, floor %g)" % (
            vm, images, sum(caps.values()), rw + jobs, logs, total, limit, budget, v["floor_free_gb"])
        rep.append(line)
        pend = v.get("pending")
        if pend is not None:
            if vm != PENDING_VM or pend.get("ticket") != PENDING_TICKET:
                bad.append("%s: a pending entry is allowed only for %s, ticket #%d" % (vm, PENDING_VM, PENDING_TICKET))
            else:
                rep.append("PENDING #%d: %s sum of caps is over the limit by %.1f GiB (reported, not enforced); actual usage is enforced: "
                           "recorded %.1f GiB, baseline %.1f" % (PENDING_TICKET, vm, max(0, total - limit), pend.get("measured_gb", -1), PENDING_BASELINE_GB))
                if pend.get("baseline_gb") != PENDING_BASELINE_GB:
                    bad.append("%s: pending baseline must be %.1f" % (vm, PENDING_BASELINE_GB))
                m = pend.get("measured_gb")
                if not positive(m):
                    bad.append("%s: pending without a measured_gb" % vm)
                elif m > min(PENDING_BASELINE_GB, limit):
                    bad.append("%s: measured usage %.1f GiB is above the baseline %.1f / limit %.1f" % (vm, m, PENDING_BASELINE_GB, limit))
                if total <= limit:
                    bad.append("%s: the caps now fit; remove the pending entry" % vm)
        elif total > limit:
            bad.append("%s: over budget by %.1f GiB: %s" % (vm, total - limit, line))
    return bad, rep


def self_test(decl, projs):
    base = check(decl, projs)[0]
    fails = 0

    def expect(name, mutate, needle):
        nonlocal fails
        d, p = copy.deepcopy(decl), copy.deepcopy(projs)
        mutate(d, p)
        new = [b for b in check(d, p)[0] if b not in base]
        ok = any(needle in b for b in new)
        print(("ok   " if ok else "FAIL ") + "mutant goes red: " + name)
        fails += 0 if ok else 1

    mail = lambda d: d["vms"]["oci-mail"]
    svc = lambda d: mail(d)["services"]["user-comm_tools-maddy"]
    expect("service without any cap", lambda d, p: mail(d)["services"].pop("user-comm_tools-maddy"), "declares no disk cap")
    expect("unrendered project without a cap", lambda d, p: d["vms"]["oci-apps"]["services"].pop("infra-net_cloudflared"), "declares no disk cap")
    expect("unrendered project volume without a cap", lambda d, p: d["vms"]["oci-apps"]["volumes"].pop("backup-bup_bup_data"), "which has no cap")
    expect("ship runners without a burst", lambda d, p: d["vms"]["oci-apps"].pop("ship_burst"), "ship_burst declares")
    expect("one more ship runner than budgeted", lambda d, p: d["vms"]["oci-apps"]["ship_burst"].__setitem__("runners", 4), "ship_burst declares")
    expect("no writable-layer cap", lambda d, p: svc(d).pop("rw_gb"), "no writable-layer cap")
    expect("no image size", lambda d, p: svc(d).pop("image_gb"), "no image size")
    expect("volume without a cap", lambda d, p: mail(d)["volumes"].pop("maddy_maddy_data"), "which has no cap")
    expect("caps over budget", lambda d, p: mail(d)["volumes"].__setitem__("maddy_maddy_data", 500), "over budget")
    expect("floor broken", lambda d, p: mail(d).__setitem__("floor_free_gb", 40), "over budget")
    expect("new writable volume in a compose", lambda d, p: [c["services"]["maddy"]["volumes"].append("new_vol:/x") for n, h, c, pr, r in p if n == "user-comm_tools-maddy"], "which has no cap")
    expect("log cap removed", lambda d, p: [s.pop("logging") for n, h, c, pr, r in p if n == "user-comm_tools-maddy" for s in c["services"].values()], "no log cap")
    wd = "/home/ubuntu/.cache/git-drive-backup/work"
    apps = lambda d: d["vms"]["oci-apps"]
    expect("job directory without a cap", lambda d, p: apps(d)["job_dirs"].__setitem__(wd, 0), "has no cap")
    expect("job directory also exempt", lambda d, p: apps(d)["exempt_volumes"].append(wd), "also exempt")
    expect("job directory counted in the budget", lambda d, p: mail(d).__setitem__("job_dirs", {"/x": 500}), "over budget")
    expect("new VM without a budget", lambda d, p: d["vms"].pop("oci-mail"), "declares no budget")
    expect("pending on another VM", lambda d, p: mail(d).__setitem__("pending", {"ticket": 2249, "baseline_gb": 106.7, "measured_gb": 1}), "allowed only for")
    if decl["vms"]["oci-apps"].get("pending"):
        pend = lambda d: d["vms"]["oci-apps"]["pending"]
        expect("measured usage above the baseline", lambda d, p: pend(d).__setitem__("measured_gb", 107.5), "above the baseline")
        expect("baseline raised", lambda d, p: pend(d).__setitem__("baseline_gb", 120), "baseline must be")
        expect("pending without measurement", lambda d, p: pend(d).pop("measured_gb"), "without a measured_gb")
        expect("floor lowered on oci-apps", lambda d, p: d["vms"]["oci-apps"].__setitem__("floor_free_gb", 5), "below the declared 12")
    return fails


def main():
    decl, projs = json.load(open(DECL)), projects(ROOT)
    if "--self-test" in sys.argv:
        sys.exit(1 if self_test(decl, projs) else 0)
    bad, rep = check(decl, projs)
    print("\n".join(rep))
    for b in bad:
        print("FAIL " + b)
    sys.exit(1 if bad else 0)


if __name__ == "__main__":
    main()
