#!/usr/bin/env python3
"""#2382 the hedgedoc database password equals its user (accepted: allow-listed in the repo secret scan), which holds only
while the database is reachable from its compose network alone: no published port, no host networking, in the source
and in the rendered compose. Each rule is red against a planted mutation. Run: python3 src/test-db-not-published.py"""
import copy, json, pathlib, re, sys

SVC = pathlib.Path(__file__).resolve().parents[1]
NIX = (SVC / "src/compose.nix").read_text()
RENDERED = json.loads("\n".join(l for l in (SVC / "dist/compose/docker-compose.yml").read_text().splitlines() if not l.startswith("#")))


def verdict(nix, compose):
    bad = []
    db = compose["services"]["postgres"]
    for key in ("ports", "network_mode"):
        if db.get(key):
            bad.append(f"rendered: postgres declares {key}")
    block = re.search(r"^    postgres = \{$(.*?)^    \};$", nix, re.M | re.S)
    if not block:
        bad.append("source: no postgres service block")
    elif re.search(r"^\s*(ports|network_mode)\b", block.group(1), re.M):
        bad.append("source: postgres declares ports or network_mode")
    return bad


bad = verdict(NIX, RENDERED)
if bad:
    sys.exit("FAIL: " + "; ".join(bad))


def rendered(key, value):
    c = copy.deepcopy(RENDERED)
    c["services"]["postgres"][key] = value
    return c


MUTANTS = {
    "a published port": (NIX, rendered("ports", ["5439:5439"])),
    "host networking": (NIX, rendered("network_mode", "host")),
    "a port in the source": (NIX.replace("    postgres = {\n", "    postgres = {\n      ports = [ \"5439:5439\" ];\n"), RENDERED),
}
for name, args in MUTANTS.items():
    if not verdict(*args):
        sys.exit(f"FAIL: mutant survived: {name}")
print(f"ok   hedgedoc database is not published; {len(MUTANTS)} mutants red")
