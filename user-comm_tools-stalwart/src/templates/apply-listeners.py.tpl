#!/usr/bin/env python3
# #2027 PROXY-protocol listeners, declared: build.json#proxy_listeners (emitted
# by the flake as configs/proxy-listeners.json) is reconciled into Stalwart's
# x:NetworkListener registry objects, matched by name. Only the declared
# listeners are touched; the standard 993/465/25/443/8080 listeners stay as
# they are.
#
# Why: every connection through a docker published port arrives from the
# stalwart_default gateway 172.16.100.1, so Stalwart cannot see who it talks
# to and any auto-ban lands on the address all clients share (outage
# 2026-12-02). The hub's layer4 SNI routes for imap./smtps. send a PROXY v2
# header to these dedicated listeners instead, so Stalwart sees the real
# client. Dedicated listeners, not the standard ones: in v0.16.5 a source
# inside a listener's trusted networks MUST send a PROXY header or the
# connection is dropped (crates/common/src/network/listen.rs, ProxyError), and
# the standard ports are also used directly, without a header, by cloud-mail-mcp
# and the health probes through the same gateway.
#
# Schema: stalwartlabs/stalwart v0.16.5 crates/registry/src/schema/structs.rs
#   NetworkListener { name, bind: Map<SocketAddr>, protocol (smtp|lmtp|http|
#   imap|pop3|manageSieve), overrideProxyTrustedNetworks: Map<IpAddrOrMask>,
#   useTls, tlsImplicit, ... }   (Map = {"<item>": true})
# Listeners are bound at start-up, so a created or changed listener needs one
# container restart; this helper reports it as restart=1 and activate.sh does it.
#
# argv: <proxy-listeners.json> <base-url>; credentials from env
# ADMIN_EMAIL/ADMIN_PW (never argv). Prints one
# "[listeners] RESULT restart=<0|1> changed=<names>" line; exit 0 on success
# (also when nothing is declared), 1 when it could not apply.
import sys, os, json, ssl, base64
from urllib import request as ur, error as ue

PROTOCOLS = {"smtp", "lmtp", "http", "imap", "pop3", "manageSieve"}
FIELDS = ("bind", "protocol", "overrideProxyTrustedNetworks", "useTls", "tlsImplicit")

def done(restart, changed, rc):
    print(f"[listeners] RESULT restart={restart} changed={','.join(changed)}")
    sys.exit(rc)

if len(sys.argv) < 3:
    print("usage: apply-listeners.py <proxy-listeners.json> <base-url>", file=sys.stderr)
    sys.exit(2)
cfg_path, base = sys.argv[1:3]
with open(cfg_path) as f:
    cfg = json.load(f)
want = {}
for d in cfg or []:
    name, proto = d.get("name"), d.get("protocol")
    trusted = d.get("proxy_trusted") or []
    if not name or proto not in PROTOCOLS or not d.get("bind") or not trusted:
        print(f"  [listeners] FAIL invalid declaration (name, protocol, bind and proxy_trusted are required): {d}")
        done(0, [], 1)
    want[name] = {"name": name, "bind": {d["bind"]: True}, "protocol": proto,
                  "overrideProxyTrustedNetworks": {c: True for c in trusted},
                  "useTls": bool(d.get("tls", True)), "tlsImplicit": bool(d.get("tls", True))}
if not want:
    print("  [listeners] nothing declared — skipping")
    done(0, [], 0)

AUTH = "Basic " + base64.b64encode(
    f'{os.environ["ADMIN_EMAIL"]}:{os.environ["ADMIN_PW"]}'.encode()).decode()
ctx = ssl._create_unverified_context()

def call(path, body=None):
    req = ur.Request(base + path, data=None if body is None else json.dumps(body).encode(),
                     method="GET" if body is None else "POST",
                     headers={"Content-Type": "application/json", "Authorization": AUTH})
    return json.loads(ur.urlopen(req, context=ctx, timeout=20).read())

def jmap(calls):
    try:
        return call("/jmap/", {"using": ["urn:ietf:params:jmap:core", "urn:stalwart:jmap"],
                               "methodCalls": calls})
    except ue.HTTPError as e:
        return {"err": e.code, "body": e.read().decode(errors="replace")[:300]}

try:
    s = call("/jmap/session")
except Exception as e:
    print(f"  [listeners] FAIL session: {e}")
    done(0, [], 1)
acct = s.get("primaryAccounts", {}).get("urn:stalwart:jmap") or next(iter(s.get("accounts", {})), None)

r = jmap([["x:NetworkListener/get", {"accountId": acct, "ids": None}, "0"]])
try:
    live = {o.get("name"): o for o in r["methodResponses"][0][1].get("list", [])}
except Exception:
    print(f"  [listeners] FAIL x:NetworkListener/get: {str(r)[:200]}")
    done(0, [], 1)

changed, failed = [], False
for name, obj in sorted(want.items()):
    cur = live.get(name)
    if cur is None:
        rr = jmap([["x:NetworkListener/set", {"accountId": acct, "create": {"n": obj}}, "0"]])
        res = (rr.get("methodResponses") or [[None, {}]])[0][1]
        ok = bool((res.get("created") or {}).get("n"))
        print(f"  [listeners] {name} -> {'created' if ok else 'FAIL ' + str(res.get('notCreated') or rr)[:200]}")
    else:
        patch = {k: obj[k] for k in FIELDS if cur.get(k) != obj[k]}
        if not patch:
            print(f"  [listeners] {name} already as declared")
            continue
        rr = jmap([["x:NetworkListener/set", {"accountId": acct, "update": {cur["id"]: patch}}, "0"]])
        res = (rr.get("methodResponses") or [[None, {}]])[0][1]
        ok = cur["id"] in (res.get("updated") or {})
        print(f"  [listeners] {name} {sorted(patch)} -> {'updated' if ok else 'FAIL ' + str(res.get('notUpdated') or rr)[:200]}")
    if ok:
        changed.append(name)
    else:
        failed = True
done(1 if changed else 0, changed, 1 if failed else 0)
