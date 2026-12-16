#!/usr/bin/env python3
"""
caddy-route-parity (#2124): prove that a re-homed Caddy kept EVERY route, gate and upstream.

NEVER SIMPLIFY (owner rule): moving the hub Caddy from gcp-proxy to oci-apps (and repointing the edge
caddy-public at it) may change addresses, never the route surface. This compares two RENDERED Caddyfiles
(dist/configs/Caddyfile before and after) as sets of directive paths:

    <site address> > <nested block header> > ... > <directive line>

e.g.  "c3-pvt.diegonmarcos.com > handle_path /cloudy-all-mcp/* > reverse_proxy 10.0.0.6:3120". Comments and
blank lines are ignored, whitespace is collapsed. Every path of OLD must exist in NEW after the declared address
moves (--map OLD=NEW, applied as plain substring replacement to OLD, longest first) — the map IS the reviewable
list of what moved. Paths only in NEW are additions and allowed (reported). A missing site, matcher, gate
(forward_auth, @wg / remote_ip, import of an auth snippet) or upstream is a failure.

  caddy-route-parity.py OLD NEW [--map A=B ...] [--label NAME]
  caddy-route-parity.py --self-test
"""
import re
import sys


def paths(text):
    out, stack = set(), []
    sites = set()
    for raw in text.splitlines():
        line = raw.split(" #", 1)[0] if not raw.lstrip().startswith("#") else ""
        line = re.sub(r"\s+", " ", line.strip())
        if not line:
            continue
        opens = line.endswith("{")
        closes = line == "}"
        if closes:
            if stack:
                stack.pop()
            continue
        head = line[:-1].strip() if opens else line
        if opens:
            if not stack:
                sites.add(head)
            stack.append(head)
            out.add(" > ".join(stack))
        else:
            out.add(" > ".join(stack + [head]) if stack else head)
    return out, sites


def apply_map(s, mp):
    for a, b in sorted(mp, key=lambda x: -len(x[0])):
        s = s.replace(a, b)
    return s


def compare(old_text, new_text, mp):
    old_p, old_s = paths(old_text)
    new_p, new_s = paths(new_text)
    old_p = {apply_map(p, mp) for p in old_p}
    old_s = {apply_map(s, mp) for s in old_s}
    missing_sites = sorted(old_s - new_s)
    missing = sorted(p for p in old_p - new_p if p.split(" > ")[0] not in missing_sites)
    added = sorted(new_p - old_p)
    return missing_sites, missing, added, len(old_s), len(old_p)


def run(old_f, new_f, mp, label):
    ms, mp_, ad, ns, np_ = compare(open(old_f).read(), open(new_f).read(), mp)
    print(f"caddy-route-parity [{label}]: old {ns} sites / {np_} directive paths; "
          f"missing sites {len(ms)}, missing paths {len(mp_)}, added paths {len(ad)}")
    for s in ms:
        print("  MISSING SITE  " + s)
    for p in mp_:
        print("  MISSING PATH  " + p)
    for p in ad[:40]:
        print("  added         " + p)
    if len(ad) > 40:
        print(f"  ... {len(ad) - 40} more added")
    return 1 if (ms or mp_) else 0


def self_test():
    old = """{
  admin localhost:2019
}
(gate) {
  forward_auth 172.18.0.3:9091 {
    uri /api/authz/forward-auth
  }
}
c3-pvt.diegonmarcos.com {
  bind 0.0.0.0 10.0.0.1
  @wg remote_ip 10.0.0.0/24
  handle_path /vault/* {
    import gate
    reverse_proxy 10.0.0.6:8200
  }
  handle_path /am-api/* {
    reverse_proxy 10.0.0.6:8095
  }
}
vpn.diegonmarcos.com {
  reverse_proxy 10.0.0.1:8080
}
"""
    mp = [("10.0.0.1:8080", "10.0.0.4:8080"), ("bind 0.0.0.0 10.0.0.1", "bind 0.0.0.0 10.0.0.6"), ("172.18.0.3:9091", "172.16.101.3:9091")]
    moved = apply_map(old, mp)
    bad = 0
    if compare(old, moved, mp)[:2] != ([], []):
        print("FAIL self-test: an address-only move is reported as a loss"); bad = 1
    for name, mut in {
        "route dropped": lambda t: t.replace("  handle_path /am-api/* {\n    reverse_proxy 10.0.0.6:8095\n  }\n", ""),
        "gate dropped": lambda t: t.replace("    import gate\n", ""),
        "wg matcher dropped": lambda t: t.replace("  @wg remote_ip 10.0.0.0/24\n", ""),
        "site dropped": lambda t: t.split("vpn.diegonmarcos.com {")[0],
        "upstream changed outside the map": lambda t: t.replace("10.0.0.6:8200", "10.0.0.9:8200"),
        "auth snippet target changed outside the map": lambda t: t.replace("172.16.101.3:9091", "172.16.101.7:9091"),
    }.items():
        ms, mpth, *_ = compare(old, mut(moved), mp)
        if not (ms or mpth):
            print(f"FAIL self-test: mutation not caught: {name}"); bad = 1
        else:
            print(f"  ok   mutation caught: {name}")
    print("caddy-route-parity self-test: " + ("FAIL" if bad else "PASS"))
    return bad


if __name__ == "__main__":
    a = sys.argv[1:]
    if a and a[0] == "--self-test":
        sys.exit(self_test())
    mp, label, files = [], "caddy", []
    i = 0
    while i < len(a):
        if a[i] == "--map":
            k, v = a[i + 1].split("=", 1); mp.append((k, v)); i += 2
        elif a[i] == "--label":
            label = a[i + 1]; i += 2
        else:
            files.append(a[i]); i += 1
    if len(files) != 2:
        print(__doc__); sys.exit(2)
    sys.exit(run(files[0], files[1], mp, label))
