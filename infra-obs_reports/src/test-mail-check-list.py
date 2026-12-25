#!/usr/bin/env python3
"""#2341 the mail health engine's public probes against the fleet declarations.

No probe on a retired endpoint (a service with enabled=false or deploy.retired_hosts), no probe on a name nothing
declares, and no live mail-facing name without a probe. Mutants must go red. No network: reads build.json files.
"""
import json, pathlib, re, sys

HERE = pathlib.Path(__file__).resolve().parent
ROOT = HERE.parent.parent
CRATE = HERE / "src" / "cloud-mail-health-full" / "src"
ZONE = "diegonmarcos.com"
# The services a mail user reaches by name: each public name they declare needs a probe.
MAIL_FACING = ("user-comm_tools-maddy", "user-comm_tools-stalwart", "user-comm_cloud-webmail", "infra-sec_authelia")


def names(node):
    """Every declared public name of a build.json: the values of domain / sni keys and l4 host lists."""
    if isinstance(node, dict):
        if isinstance(node.get("target_domain"), str) and isinstance(node.get("path"), str):
            yield node["target_domain"] + node["path"]  # a well_known route
        for k, v in node.items():
            if k in ("domain", "sni", "parent_domain") and isinstance(v, str):
                yield v
            elif k == "hosts" and isinstance(v, list):
                yield from (x for x in v if isinstance(x, str))
            else:
                yield from names(v)
    elif isinstance(node, list):
        for v in node:
            yield from names(v)


def declarations():
    live, retired, per = set(), set(), {}
    for f in sorted(ROOT.glob("*/build.json")):
        b = json.loads(f.read_text())
        mine = {n.rstrip("/") for n in names(b) if ZONE in n and ".mesh." not in n}
        dead = b.get("enabled") is False
        (retired if dead else live).update(mine)
        per[f.parent.name] = set() if dead else {n for n in mine if "/" not in n}
    return live, retired, per


def probes(constants, phases):
    """The public URLs and names the engine dials: every https constant, and the phases.rs uses of *_DOMAIN."""
    consts = dict(re.findall(r'pub const (\w+): &str = "([^"]*)";', constants))
    out = set(re.findall(r'"https://([a-z0-9.-]*%s[^"]*)"' % re.escape(ZONE), constants))
    for line in phases.splitlines():
        code = "" if line.lstrip().startswith("//") else line
        for m in re.finditer(r'"https://\{\}([^"{]*)[^"]*",\s*(\w+_DOMAIN)', code):
            out.add(consts[m.group(2)] + m.group(1))
        for m in re.finditer(r'openssl_connect\((\w+_DOMAIN)', code):
            out.add(consts[m.group(1)])
    return {re.sub(r":\d+(?=/|$)", "", u).rstrip("/") for u in out}


def problems(constants, phases):
    live, retired, per = declarations()
    found = probes(constants, phases)
    out = []
    for url in sorted(found):
        # the longest declaration that covers the URL owns it
        cover = [d for d in live | retired if url == d or url.startswith(d + "/")]
        if not cover:
            out.append(f"probe of {url}: nothing declares it")
        elif max(cover, key=len) not in live:
            out.append(f"probe of {url}: retired endpoint ({max(cover, key=len)})")
    hosts = {u.split("/")[0] for u in found}
    for svc in MAIL_FACING:
        for name in sorted(per.get(svc, ()) - {ZONE}):
            if name not in hosts:
                out.append(f"{name} ({svc}) is live and has no probe")
    return out


def main():
    c = (CRATE / "constants.rs").read_text()
    p = (CRATE / "phases.rs").read_text()
    real = problems(c, p)
    failures = list(real)
    mutants = {
        "probe back on the retired bridge": (c.replace("/pub/mail/http-to-smtp\"", "/http-to-smtp-proxy-api\""), p),
        "probe on an undeclared name": (c.replace('"https://jmap.diegonmarcos.com/"', '"https://gone.diegonmarcos.com/"'), p),
        "webmail loses its probes": (c, p.replace("WEBMAIL_DOMAIN", "MAIL_DOMAIN")),
    }
    for label, (mc, mp) in mutants.items():
        if (mc, mp) == (c, p) or not set(problems(mc, mp)) - set(real):
            failures.append(f"mutant stayed green: {label}")
    for f in failures:
        print("FAIL:", f)
    if not failures:
        print(f"ok: {len(probes(c, p))} public probes, all declared and live; {len(mutants)} mutants red")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
