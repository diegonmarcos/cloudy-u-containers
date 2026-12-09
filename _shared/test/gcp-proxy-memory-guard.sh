#!/bin/sh
# #1898: the gcp-proxy hub has 944 MB. Every container deployed there must carry a memory limit in
# its RENDERED compose (dist), the auth plane (caddy, authelia, introspect-proxy; mcp-oauth on its new home) must
# have memswap_limit == the memory limit (no swap: a swapped-out gate refaults at HDD speed and
# stalls the edge), caddy and the ws tunnel must carry oom_score_adj -900, and the postlite-*
# sidecars must be capped (postlite-authelia >= 64 MB; measured peak 4-10 MB). Since #2063 the other
# postlite-* sidecars must be ABSENT from the hub (REMOVED_FROM_HUB_COMPOSE).
#
# #2063 (owner order 2026-12-09, option 1-A: gcp-proxy goes to the free e2-micro after hub services move
# off or slim down): a service whose build.json lists gcp-proxy in deploy.retired_hosts is declared ABSENT
# on the hub (the ship engine brings it down there). It is excluded from hub discovery, and the services
# in RETIRED_FROM_HUB below must stay retired: each must declare gcp-proxy in deploy.retired_hosts and must
# not appear in the rendered hub compose. HUB_LIMIT_BUDGET_MB caps the SUM of the hub memory limits; it
# ratchets DOWN with each service taken off the hub, never up without a ticket.
# Every check is proven red by an in-memory mutation at the end (a guard that cannot fail is not a guard).
# Usage: sh _shared/test/gcp-proxy-memory-guard.sh [repo-root]
set -eu
ROOT="${1:-$(cd "$(dirname "$0")/../.." && pwd)}"
python3 - "$ROOT" <<'PY'
import sys, os, json, glob, re, copy
import yaml
root = sys.argv[1]

# #2063 1-A: retired from the hub. cloudy-mail-http-to-smtp-api: decommissioned 2026-05-21, no Caddy route
# reaches it (/pub/mail/http-to-smtp goes to c3-public-api on oci-apps), its own log holds start-up lines only.
RETIRED_FROM_HUB = {"cloudy-mail-http-to-smtp-api": "infra-api_cloudy-mail-http-to-smtp-api"}
# #2063 1-A: dropped from a hub compose that still ships (infra-db_postlite keeps postlite-authelia, authelia's
# sidecar): served empty dirs with no connections, their apps run on oci-apps. Must stay out of the hub compose.
REMOVED_FROM_HUB_COMPOSE = ("postlite-npm", "postlite-ntfy", "postlite-vaultwarden")
# #2063 1-A: MOVED off the hub. deploy.host is the new home, deploy.retired_hosts lists gcp-proxy (the engine's
# step_retire_moved_hosts takes the old copy down after the new one is healthy). Every moved container keeps a
# memory limit in its rendered compose; an auth-plane one (AUTH_PLANE_MOVED) also keeps the #1898 rule there:
# memswap_limit == memory limit. redis: empty keyspace, no consumer besides its own healthcheck (measured).
MOVED_FROM_HUB = {"mcp-oauth": ("infra-sec_mcp-oauth", "oci-apps"), "redis": ("infra-db_redis", "oci-apps")}
AUTH_PLANE_MOVED = ("mcp-oauth",)
HUB_LIMIT_BUDGET_MB = 800

def mb(v):
    if v is None: return None
    m = re.fullmatch(r"(\d+(?:\.\d+)?)\s*([kKmMgG]?)[bB]?", str(v).strip())
    if not m: return None
    n = float(m.group(1)); u = m.group(2).lower()
    return n * {"": 1/1048576, "k": 1/1024, "m": 1, "g": 1024}[u]
def limit(svc):
    l = (((svc.get("deploy") or {}).get("resources") or {}).get("limits") or {}).get("memory")
    return l if l is not None else svc.get("mem_limit")

def discover():
    services = {}   # container_name -> (dir, svc)
    dirs, retired = [], {}   # retired: dir -> deploy.retired_hosts
    moved = {}   # dir -> (deploy.host, deploy.retired_hosts, {container_name: svc} of its rendered compose)
    for b in sorted(glob.glob(os.path.join(root, "*/build.json"))):
        try: j = json.load(open(b))
        except Exception: continue
        dep = j.get("deploy") or {}
        d0 = os.path.basename(os.path.dirname(b))
        if d0 in {v[0] for v in MOVED_FROM_HUB.values()}:
            svcs = {}
            for f in glob.glob(os.path.join(os.path.dirname(b), "dist", "**", "docker-compose.yml"), recursive=True):
                for k, s in ((yaml.safe_load(open(f)) or {}).get("services") or {}).items():
                    svcs[s.get("container_name", k)] = s
            moved[d0] = (dep.get("host"), dep.get("retired_hosts") or [], svcs)
        if dep.get("host") != "gcp-proxy": continue
        d = os.path.dirname(b)
        if "gcp-proxy" in (dep.get("retired_hosts") or []):
            retired[os.path.basename(d)] = dep.get("retired_hosts"); continue
        dirs.append(os.path.basename(d))
        for f in glob.glob(os.path.join(d, "dist", "**", "docker-compose.yml"), recursive=True):
            y = yaml.safe_load(open(f)) or {}
            for k, s in (y.get("services") or {}).items():
                services[s.get("container_name", k)] = (os.path.basename(d), s)
    return {"services": services, "dirs": dirs, "retired": retired, "moved": moved}

def check(D, out=True):
    fails = []
    def ck(n, ok, d=""):
        if out: print(("  ok   " if ok else "  FAIL ") + n + ("" if ok else "  (" + d + ")"))
        if not ok: fails.append(n)
    services, dirs, retired, moved = D["services"], D["dirs"], D["retired"], D["moved"]
    ck("discovery: gcp-proxy services found", len(dirs) >= 7 and len(services) >= 8, f"{len(dirs)} dirs, {len(services)} containers")
    for name, (d, s) in sorted(services.items()):
        ck(f"{d}/{name} declares a memory limit", limit(s) is not None)
    for n in ("postlite-authelia",):
        s = services.get(n)
        ck(f"{n} present in the rendered hub compose", s is not None)
        floor = 64
        if s: ck(f"{n} memory limit >= {floor}M", (mb(limit(s[1])) or 0) >= floor, str(limit(s[1])))
    for n in REMOVED_FROM_HUB_COMPOSE:
        ck(f"{n} absent from the rendered hub compose (#2063 1-A)", n not in services)
    for n in ("caddy", "authelia", "introspect-proxy"):
        s = services.get(n)
        ck(f"{n} present in the rendered hub compose", s is not None)
        if s:
            m, w = limit(s[1]), s[1].get("memswap_limit")
            ck(f"{n} memswap_limit == memory limit", m is not None and mb(w) == mb(m), f"mem={m} memswap={w}")
    for cname, (d, home) in sorted(MOVED_FROM_HUB.items()):
        h, rh, svcs = moved.get(d, (None, [], {}))
        ck(f"{cname} moved to {home} ({d} deploy.host)", h == home, str(h))
        ck(f"{cname} old copy retired ({d} deploy.retired_hosts has gcp-proxy)", "gcp-proxy" in rh, str(rh))
        ck(f"{cname} absent from the rendered hub compose", cname not in services)
        s = svcs.get(cname)
        m, w = (limit(s), s.get("memswap_limit")) if s else (None, None)
        ck(f"{cname} on {home}: memory limit set", m is not None, f"mem={m}")
        if cname in AUTH_PLANE_MOVED:
            ck(f"{cname} on {home}: memswap_limit == memory limit (auth plane)", m is not None and mb(w) == mb(m), f"mem={m} memswap={w}")
    for n in ("caddy", "wireguard-mesh-ws-tunnel"):
        s = services.get(n)
        ck(f"{n} oom_score_adj -900", s is not None and s[1].get("oom_score_adj") == -900, str(s and s[1].get("oom_score_adj")))
    # #2063 1-A placement + budget
    for cname, d in sorted(RETIRED_FROM_HUB.items()):
        ck(f"{cname} retired from the hub ({d} deploy.retired_hosts has gcp-proxy)", "gcp-proxy" in (retired.get(d) or []))
        ck(f"{cname} absent from the rendered hub compose", cname not in services)
    total = sum(mb(limit(s)) or 0 for _, s in services.values())
    ck(f"hub memory limits sum {total:.0f} MB <= budget {HUB_LIMIT_BUDGET_MB} MB", total <= HUB_LIMIT_BUDGET_MB, f"{total:.0f} MB")
    return fails

D = discover()
if check(D):
    print("FAIL"); sys.exit(1)

def mutated(f):
    M = copy.deepcopy(D); f(M); return M
def drop_limit(s):
    s.pop("mem_limit", None); ((s.get("deploy") or {}).get("resources") or {}).get("limits", {}).pop("memory", None)
first = sorted(RETIRED_FROM_HUB.items())[0]
mv_c, (mv_d, _) = sorted(MOVED_FROM_HUB.items())[0]
def mv_set(M, i, v):
    t = list(M["moved"][mv_d]); t[i] = v; M["moved"][mv_d] = tuple(t)
muts = {
    "a hub container without a memory limit": lambda M: drop_limit(M["services"]["caddy"][1]),
    "caddy swap allowed": lambda M: M["services"]["caddy"][1].__setitem__("memswap_limit", "1G"),
    "caddy oom_score_adj lost": lambda M: M["services"]["caddy"][1].pop("oom_score_adj", None),
    "postlite-authelia dropped": lambda M: M["services"].pop("postlite-authelia"),
    "retired service back on the hub (retired_hosts removed)": lambda M: M["retired"].pop(first[1]),
    "retired container rendered on the hub again": lambda M: M["services"].__setitem__(first[0], (first[1], {"mem_limit": "32M"})),
    "postlite-npm rendered on the hub again": lambda M: M["services"].__setitem__("postlite-npm", ("infra-db_postlite", {"mem_limit": "32m", "memswap_limit": "32m"})),
    "budget exceeded": lambda M: M["services"].__setitem__("x-new", ("x", {"mem_limit": f"{HUB_LIMIT_BUDGET_MB}M"})),
    "moved service back on the hub (deploy.host)": lambda M: mv_set(M, 0, "gcp-proxy"),
    "moved service's old copy not retired": lambda M: mv_set(M, 1, []),
    "moved container rendered on the hub again": lambda M: M["services"].__setitem__(mv_c, (mv_d, {"mem_limit": "96M", "memswap_limit": "96M"})),
    "moved service swaps on its new home": lambda M: M["moved"][mv_d][2][mv_c].__setitem__("memswap_limit", "1G"),
    "moved redis back on the hub (deploy.host)": lambda M: M["moved"].__setitem__("infra-db_redis", ("gcp-proxy",) + tuple(M["moved"]["infra-db_redis"][1:])),
    "moved redis without a memory limit": lambda M: drop_limit(M["moved"]["infra-db_redis"][2]["redis"]),
}
weak = [n for n, f in muts.items() if not check(mutated(f), out=False)]
for n in muts: print(("  ok   mutation caught: " if n not in weak else "  FAIL mutation NOT caught: ") + n)
if weak:
    print("FAIL"); sys.exit(1)
print("PASS")
PY
