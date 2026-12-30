#!/usr/bin/env python3
"""#2249 disk budget: runtime half. Runs ON a VM, fed to `python3 -` over ssh by health_disk-budget.yaml.

Why this and not a hard quota: `/` on the fleet VMs is ext4, so docker's storage-opt size is refused, and loop-mounted or
XFS project-quota volumes would mean moving live data. So the caps in disk-budget.json are MEASURED every run and the one
container that exceeds its cap is stopped (restart policy is "no", so it stays stopped): it fails alone, the VM keeps running.
json-file logs are already hard-capped by the compose defaults; tmpfs is memory, capped by the container's memory limit.

usage: python3 - <base64 of one VM block of disk-budget.json>
Output, one per line:  ALERT|<key>|<priority>|<text>   STOPPED|<container>|<reason>   INFO|<text>
"""
import base64, fcntl, json, os, re, subprocess, sys, time

GIB = 2 ** 30
# files a deploy ships into the project dir, not data a container grows (same rule as the CI guard)
SHIPPED = re.compile(r"^/opt/containers/[^/]+/(configs|assets|code|\.secrets)")


JOB_SCRATCH = "/tmp/runner/"
DF_TIMEOUT = 300  # below the DAG's 15-minute period
# All the du walks of one run together. 2026-12-25 on the 1 GB VM: the ssh session was dropped while du was still
# walking, the walk lived on, and every 15 minutes another one started on top of it (four at once, load 12).
DU_BUDGET = 480
UNMEASURED = []
LOCK = "/tmp/disk-budget.lock"
# #2340: written after a check without alerts; with "every_minutes" declared for a VM the next full walk waits that long.
STAMP = "/tmp/disk-budget.clean"


def evaluate(decl, m, quiet=None):
    """Pure decision. decl = the VM block; m = measured:
    {containers: {name: {rw, running, mounts: [{id, rw, anonymous}]}}, sizes: {id: bytes}, images: bytes, free: bytes,
     total_used: bytes}. id = volume name or bind source path. Returns (alerts, stops).
    Something without a cap alerts only when it holds more than undeclared_min_gb; smaller ones are collected in `quiet`."""
    alerts, stops = [], {}
    caps = dict(decl.get("volumes", {}))
    caps.update(decl.get("binds", {}))
    jobs = decl.get("job_dirs", {})  # work directories of host jobs: capped, also while no container mounts them
    caps.update(jobs)
    never = set(decl.get("never_stop", []))
    ignore = set(decl.get("observers", []))
    owner, rw_caps = {}, {}
    for project, svc in decl.get("services", {}).items():
        # #2485 old_names: a host that has not yet been shipped still runs the container under its previous name
        for c in svc.get("containers", []) + svc.get("old_names", []):
            owner[c], rw_caps[c] = project, svc["rw_gb"]
    rw_caps.update(decl.get("job_rw_gb", {}))
    default_rw = decl.get("default_rw_gb", 0.25)
    meaningful = decl.get("undeclared_min_gb", 0.5) * GIB
    burst = decl.get("ship_burst", {}).get("per_runner_gb", default_rw)
    quiet = [] if quiet is None else quiet

    def act(name, reason):
        if name in never:
            alerts.append(("protected-" + name, 5, "%s: %s is over its disk cap but is never_stop: %s" % (decl["name"], name, reason)))
        elif decl.get("mode") != "enforce":
            alerts.append(("would-stop-" + name, 4, "%s: %s over its disk cap (alert-only mode, not stopped): %s" % (decl["name"], name, reason)))
        else:
            stops[name] = reason

    users = {}
    for name, c in m["containers"].items():
        used = c["rw"]
        for mt in c["mounts"]:
            if not mt["rw"] or mt["id"] in decl.get("exempt_volumes", []) or SHIPPED.match(mt["id"]):
                continue
            if mt["anonymous"]:  # an image's VOLUME line: belongs to this container alone
                used += m["sizes"].get(mt["id"], 0)
            elif name not in ignore:
                users.setdefault(mt["id"], []).append(name)
        job = next((v for k, v in decl.get("job_rw_gb", {}).items() if k.endswith("*") and name.startswith(k[:-1])), None)
        cap = rw_caps.get(name, job)
        # a --rm container is a ship or job run, not a service: it is budgeted by the ship burst, not declared by name
        transient = cap is None and c.get("transient", False)
        if transient:
            cap = burst
        if cap is None:
            cap = default_rw
            if name not in owner:
                if used > meaningful:
                    alerts.append(("undeclared-" + name, 4, "%s: container %s (%.2f GiB) has no declared disk cap" % (decl["name"], name, used / GIB)))
                else:
                    quiet.append(name)
        if c["running"] and used > cap * GIB:
            reason = "writable layer %.2f GiB > cap %.2f GiB" % (used / GIB, cap)
            if name in owner or job is not None:
                act(name, reason)
            elif transient:
                alerts.append(("oversize-" + name, 4, "%s: job container %s over the ship burst budget: %s" % (decl["name"], name, reason)))
            else:  # nothing declares it, so nothing says it may be stopped
                alerts.append(("oversize-" + name, 4, "%s: undeclared %s: %s" % (decl["name"], name, reason)))

    for vid in jobs:
        if vid in m["sizes"]:
            users.setdefault(vid, [])

    for vid, names in sorted(users.items()):
        used = m["sizes"].get(vid)
        if vid.startswith(JOB_SCRATCH) and vid not in caps:  # a runner's work tree: same budget as the job itself
            if used is not None and used > burst * GIB:
                alerts.append(("scratch-" + vid, 4, "%s: job scratch %s %.2f GiB > ship burst %.2f GiB" % (decl["name"], vid, used / GIB, burst)))
            continue
        if used is None:
            alerts.append(("unmeasured-" + vid, 4, "%s: %s could not be measured" % (decl["name"], vid)))
            continue
        if vid not in caps:
            if used > meaningful:
                alerts.append(("undeclared-" + vid, 4, "%s: %s (%.2f GiB) has no declared disk cap" % (decl["name"], vid, used / GIB)))
            else:
                quiet.append(vid)
            continue
        if used <= caps[vid] * GIB:
            continue
        reason = "%s %.2f GiB > cap %.2f GiB" % (vid, used / GIB, caps[vid])
        alerts.append(("volume-" + vid, 5, "%s: %s" % (decl["name"], reason)))
        for name in names:
            if (name in owner or name in decl.get("job_rw_gb", {})) and m["containers"][name]["running"]:
                act(name, reason)

    budget = (decl["fs_gb"] - decl["os_reserve_gb"]) * decl.get("budget_pct", 95) / 100.0
    if m["total_used"] > budget * GIB:
        alerts.append(("budget", 5, "%s: containers+images use %.1f GiB > budget %.1f GiB" % (decl["name"], m["total_used"] / GIB, budget)))
    pend = decl.get("pending")
    if pend and m["total_used"] > min(pend["baseline_gb"], decl["fs_gb"] - decl["os_reserve_gb"] - decl["floor_free_gb"]) * GIB:
        alerts.append(("baseline", 5, "%s: containers+images use %.1f GiB, above the %.1f GiB baseline of pending ticket #%d" % (
            decl["name"], m["total_used"] / GIB, pend["baseline_gb"], pend["ticket"])))
    images_cap = sum(s.get("image_gb", 0) for s in decl.get("services", {}).values()) + decl.get("unmanaged_gb", 0)
    if m["images"] > images_cap * GIB:
        alerts.append(("images", 4, "%s: images use %.1f GiB > declared %.1f GiB" % (decl["name"], m["images"] / GIB, images_cap)))
    return alerts, stops


def sh(*args):
    return subprocess.run(args, capture_output=True, text=True, check=True).stdout


def du(path, deadline):
    left = int(deadline - time.monotonic())
    if left < 1:
        UNMEASURED.append(path)
        return None
    r = subprocess.run(["sudo", "-n", "timeout", str(left), "nice", "-n", "19", "du", "-sxk", path], capture_output=True, text=True)
    if r.returncode == 124:
        UNMEASURED.append(path)
        return None
    out = r.stdout.split()
    return int(out[0]) * 1024 if out else None  # a file vanishing mid-walk still prints a total


def parse_size(text):
    text = text.strip()
    for unit, mul in (("TB", 1e12), ("GB", 1e9), ("MB", 1e6), ("kB", 1e3), ("B", 1)):
        if text.endswith(unit):
            return float(text[: -len(unit)]) * mul
    raise ValueError(text)


def only_one(path=LOCK):
    """One check per VM at a time. Returns the held lock file, or None when another run still has it."""
    f = os.fdopen(os.open(path, os.O_RDWR | os.O_CREAT, 0o666), "r+")
    try:
        fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        f.close()
        return None
    return f


def measure(job_dirs=()):
    deadline = time.monotonic() + DU_BUDGET
    ids = sh("docker", "ps", "-aq").split()
    containers, sizes, vol_names = {}, {}, set()
    for c in json.loads(sh("docker", "inspect", *ids)) if ids else []:
        name = c["Name"].lstrip("/")
        # only Mounts, State, GraphDriver, HostConfig.AutoRemove are read; Config.Env is never touched
        mounts = []
        for mt in c.get("Mounts", []):
            if mt["Type"] == "volume":
                vid = mt["Name"]
                anon = len(vid) == 64 and all(ch in "0123456789abcdef" for ch in vid)
                vol_names.add(vid)
                path = mt["Source"]
            elif mt["Type"] == "bind":
                vid, anon, path = mt["Source"], False, mt["Source"]
                if path == "/" or path.startswith(("/var/run", "/run/", "/proc", "/sys", "/dev", "/nix", "/etc")):
                    continue
            else:
                continue
            mounts.append({"id": vid, "rw": bool(mt.get("RW")), "anonymous": anon})
            if mt.get("RW") and vid not in sizes:
                sizes[vid] = du(path, deadline)
        upper = (c.get("GraphDriver", {}).get("Data") or {}).get("UpperDir")
        containers[name] = {"rw": (du(upper, deadline) or 0) if upper else 0, "running": c["State"]["Running"], "mounts": mounts,
                            "transient": bool((c.get("HostConfig") or {}).get("AutoRemove"))}
    for path in job_dirs:
        if path not in sizes and os.path.isdir(path):
            sizes[path] = du(path, deadline)
    sizes = {k: v for k, v in sizes.items() if v is not None}
    # `docker system df` had not finished after 20 minutes on the 1 GB VM, and this runs every 15: unbounded copies piled up
    # and starved the nightly prune. Over the bound, images are not counted this run (no images alert, budget is a lower
    # bound) and main() says so; volume and container caps are measured with du and stay enforced.
    images, df_rows = 0, None
    try:
        df_rows = sh("timeout", str(DF_TIMEOUT), "docker", "system", "df", "--format", "{{.Type}}|{{.Size}}").splitlines()
    except subprocess.CalledProcessError as e:
        if e.returncode != 124:
            raise
    for row in df_rows or []:
        kind, size = row.split("|")
        if kind == "Images" or kind == "Build Cache":
            images += parse_size(size)
    vol_total = du("/var/lib/docker/volumes", deadline) or 0
    binds = sum(v for k, v in sizes.items() if k not in vol_names)
    total = images + vol_total + binds + sum(c["rw"] for c in containers.values())
    stat = sh("df", "-Pk", "/").splitlines()[1].split()
    return {"images_measured": df_rows is not None, "containers": containers, "sizes": sizes, "images": images, "total_used": total, "free": int(stat[3]) * 1024}


def main():
    decl = json.loads(base64.b64decode(sys.argv[1]))
    lock = only_one(LOCK)
    if lock is None:
        print("BUSY|%s: the previous disk budget check is still running, not started again" % decl["name"])
        sys.exit(3)
    every = decl.get("every_minutes", 0)
    if every:
        try:
            age = (time.time() - os.path.getmtime(STAMP)) / 60
        except OSError:
            age = None
        if age is not None and 0 <= age < every:
            print("SKIP|%s: last check without alerts %d min ago, the next full one after %d min" % (decl["name"], age, every))
            return
    quiet = []
    m = measure(decl.get("job_dirs", {}))
    alerts, stops = evaluate(decl, m, quiet)
    if not m["images_measured"]:
        print("INFO|%s: images NOT measured, the docker usage report took over %ds" % (decl["name"], DF_TIMEOUT))
    if UNMEASURED:
        print("INFO|%s: %d paths NOT measured within %ds, totals are a lower bound: %s" % (decl["name"], len(UNMEASURED), DU_BUDGET, " ".join(UNMEASURED[:5])))
    if quiet:
        print("INFO|%s: no cap, under %s GiB (not alerted): %s" % (decl["name"], decl.get("undeclared_min_gb", 0.5), " ".join(sorted(quiet))))
    for name, reason in sorted(stops.items()):
        r = subprocess.run(["docker", "stop", name], capture_output=True, text=True)
        if r.returncode == 0:
            print("STOPPED|%s|%s" % (name, reason))
            alerts.append(("stopped-" + name, 5, "%s: STOPPED %s: %s. Start it again after freeing space or raising its cap in disk-budget.json." % (decl["name"], name, reason)))
        else:
            alerts.append(("stopfail-" + name, 5, "%s: could not stop %s: %s" % (decl["name"], name, reason)))
    for key, prio, text in alerts:
        print("ALERT|%s|%d|%s" % (key, prio, text.replace("|", "/").replace("\n", " ")))
    if alerts:
        if os.path.exists(STAMP):
            os.remove(STAMP)
    else:
        open(STAMP, "w").close()
    print("INFO|%s checked, %d alert(s), %d stopped" % (decl["name"], len(alerts), len(stops)))


if __name__ == "__main__":
    main()
