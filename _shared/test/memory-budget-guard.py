#!/usr/bin/env python3
"""#2340 memory budget, per VM in _shared/memory-budget.json: every container deployed there declares mem_limit and
mem_reservation in its build.json (reservation <= limit), the limits sum to at most (RAM - OS reserve) x 95%, and no
compose source writes a memory number of its own.
usage: memory-budget-guard.py [--self-test]"""
import glob, json, math, os, re, sys

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))


def mib(v):
    m = re.fullmatch(r"(\d+)([mMgG])", str(v or ""))
    return int(m.group(1)) * (1024 if m.group(2) in "gG" else 1) if m else None


def load(root):
    """(declaration, {project: (build.json, {compose source: text})})"""
    decl = json.load(open(os.path.join(root, "_shared/memory-budget.json")))
    projects = {}
    for f in sorted(glob.glob(os.path.join(root, "*/build.json"))):
        d = os.path.basename(os.path.dirname(f))
        if d.startswith("z_"):
            continue
        texts = {}
        for n in ("src/compose.nix", "src/flake.nix"):
            p = os.path.join(root, d, n)
            if os.path.exists(p):
                texts[n] = open(p).read()
        projects[d] = (json.load(open(f)), texts)
    return decl, projects


def check(decl, projects):
    errors = []
    for vm, spec in decl["vms"].items():
        budget = math.floor((spec["ram_mib"] - spec["os_reserve_mib"]) * 0.95)
        total, seen = 0, 0
        for d, (b, texts) in projects.items():
            if (b.get("deploy") or {}).get("host") != vm or b.get("disabled"):
                continue
            for role, c in (b.get("containers") or {"app": {}}).items():
                r = c.get("resources") or b.get("resources") or {}
                lim, res = mib(r.get("mem_limit")), mib(r.get("mem_reservation"))
                seen += 1
                if lim is None or res is None:
                    errors.append("%s/%s on %s declares no mem_limit and mem_reservation" % (d, role, vm))
                    continue
                if res > lim:
                    errors.append("%s/%s: mem_reservation %d > mem_limit %d" % (d, role, res, lim))
                total += lim
            for n, t in texts.items():
                code = "\n".join(l.split("#")[0] for l in t.split("\n"))
                if re.search(r'(memory|memswap_limit|memLimit|mem_limit|memReservation)\s*[=:]\s*"?\d', code):
                    errors.append("%s/%s writes a memory number; read it from build.json" % (d, n))
        if not seen:
            errors.append("%s: no deployed container found" % vm)
        if total > budget:
            errors.append("%s: declared limits %d MiB exceed the budget %d MiB ((%d - %d) x 95%%)"
                          % (vm, total, budget, spec["ram_mib"], spec["os_reserve_mib"]))
        print("%s: %d containers, limits %d MiB of %d MiB" % (vm, seen, total, budget))
    return errors


def self_test():
    decl = {"vms": {"v": {"ram_mib": 1000, "os_reserve_mib": 400}}}

    def project(lim="200M", res="100M", text='memory = buildJson.resources.mem_limit;'):
        return {"p": ({"deploy": {"host": "v"}, "resources": {"mem_limit": lim, "mem_reservation": res}},
                      {"src/compose.nix": text})}
    cases = [("clean", project(), False), ("over budget", project("571M"), True),
             ("no limit", project(None), True), ("no reservation", project("200M", None), True),
             ("reservation over limit", project("100M", "200M"), True),
             ("hand-set number", project(text='limits = { memory = "64M"; };'), True),
             ("nothing deployed", {}, True)]
    bad = [n for n, p, red in cases if bool(check(decl, p)) != red]
    print("self-test FAILED: %s" % bad if bad else "self-test ok (%d cases)" % len(cases))
    return 1 if bad else 0


if __name__ == "__main__":
    if "--self-test" in sys.argv:
        sys.exit(self_test())
    errors = check(*load(ROOT))
    for e in errors:
        print("FAIL " + e)
    sys.exit(1 if errors else 0)
