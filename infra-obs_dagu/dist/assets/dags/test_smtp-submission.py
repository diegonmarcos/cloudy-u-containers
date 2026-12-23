#!/usr/bin/env python3
"""#2258: Dagu sends mail through maddy's mesh-only STARTTLS submission port, with the certificate verified.
base.yaml.tpl's smtp block must name maddy's declared mesh dns and its :587 port and carry no option that weakens TLS."""
import json, pathlib, re, sys

ROOT = pathlib.Path(__file__).resolve().parents[3]
maddy = json.loads((ROOT / "user-comm_tools-maddy/build.json").read_text())
tpl = (ROOT / "infra-obs_dagu/src/templates/base.yaml.tpl").read_text()
INSECURE = re.compile(r"skip_?verify|insecure|no_?tls|starttls:\s*(no|false)", re.I)


def check(text):
    block = re.search(r"^smtp:\n((?:[ \t]+.*\n)+)", text, re.M)
    if not block:
        return "no smtp block"
    conf = "".join(l for l in block.group(1).splitlines(True) if not l.lstrip().startswith("#"))
    keys = dict(re.findall(r'^  (\w+):\s*"?([^"\n]*)"?\s*$', conf, re.M))
    if keys.get("host") != maddy["dns"]:
        return f"host is {keys.get('host')!r}, not maddy's mesh name {maddy['dns']!r}"
    if keys.get("port") != "587":
        return f"port is {keys.get('port')!r}, not 587"
    if INSECURE.search(conf):
        return "the smtp block weakens TLS"
    return None


if not any(p["port"] == 587 for p in maddy["containers"]["app"]["extra_ports"]):
    sys.exit("FAIL: maddy declares no :587 listener")
err = check(tpl)
if err:
    sys.exit(f"FAIL: {err}")
for name, old, new in (("ip host", f"host: {maddy['dns']}", "host: 10.0.0.3"),
                       ("implicit TLS port", 'port: "587"', 'port: "465"'),
                       ("skip verify", 'port: "587"\n', 'port: "587"\n  tls_skip_verify: true\n')):
    mutant = tpl.replace(old, new)
    if mutant == tpl:
        sys.exit(f"FAIL: mutant did not apply: {name}")
    if check(mutant) is None:
        sys.exit(f"FAIL: mutant survived: {name}")
print(f"ok   dagu smtp: {maddy['dns']}:587, no TLS-weakening option; 3 mutants red")
