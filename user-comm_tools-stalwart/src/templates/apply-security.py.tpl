#!/usr/bin/env python3
# #2027 Stalwart auto-ban settings, declared: build.json#security (emitted by
# the flake as configs/security.json) is applied to the x:Security registry
# singleton. Only the declared keys are compared and written; every other
# field of the singleton stays as it is.
#
# Why: every connection that reaches Stalwart through a docker published port
# arrives from the stalwart_default bridge gateway 172.16.100.1, so an
# auto-ban counts against the address ALL clients share. On 2026-12-02
# (10:07-10:38 UTC) nine invalid IMAP connections tripped the port-scan ban
# (scanBanRate 30/day, ban period null = forever) and blocked the gateway:
# web mail, SMTP and IMAP all went down. AllowedIp 172.16.100.0/24 (activate
# Step F) did not exempt the scan ban in v0.16.5. Declaring scanBanRate null
# turns that ban class off; it was set at runtime on 2026-12-02 and verified
# (40 TLS connections sending HTTP to :2993 produced no BlockedIp). This keeps
# a rebuilt or restored server in the same state.
#
# Schema: stalwartlabs/stalwart v0.16.5 crates/registry/src/schema/structs.rs
#   Security { abuseBanRate, abuseBanPeriod, authBanRate, authBanPeriod,
#              loiterBanRate, loiterBanPeriod, scanBanPaths, scanBanRate,
#              scanBanPeriod }  (Rate = {count, period ms}; Option -> null)
# Singleton id is literally "singleton" (see apply-mta-routes.py).
#
# argv: <security.json> <base-url>; credentials from env ADMIN_EMAIL/ADMIN_PW
# (never argv). Prints one "[security] RESULT changed=<0|1> keys=<k,..>" line;
# exit 0 on success (also when nothing is declared), 1 when it could not apply.
import sys, os, json, ssl, base64
from urllib import request as ur, error as ue

KNOWN = {"abuseBanRate", "abuseBanPeriod", "authBanRate", "authBanPeriod",
         "loiterBanRate", "loiterBanPeriod", "scanBanPaths", "scanBanRate",
         "scanBanPeriod"}
SINGLETON_ID = "singleton"

if len(sys.argv) < 3:
    print("usage: apply-security.py <security.json> <base-url>", file=sys.stderr)
    sys.exit(2)
cfg_path, base = sys.argv[1:3]
with open(cfg_path) as f:
    cfg = json.load(f)
declared = {k: v for k, v in (cfg or {}).items() if not k.startswith("_")}
unknown = sorted(set(declared) - KNOWN)
if unknown:
    print(f"  [security] FAIL unknown x:Security field(s) declared: {unknown}")
    print("[security] RESULT changed=0 keys=")
    sys.exit(1)
if not declared:
    print("  [security] nothing declared — skipping")
    print("[security] RESULT changed=0 keys=")
    sys.exit(0)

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
    print(f"  [security] FAIL session: {e}")
    print("[security] RESULT changed=0 keys=")
    sys.exit(1)
acct = s.get("primaryAccounts", {}).get("urn:stalwart:jmap") or next(iter(s.get("accounts", {})), None)

r = jmap([["x:Security/get", {"accountId": acct, "ids": [SINGLETON_ID]}, "0"]])
try:
    cur = (r["methodResponses"][0][1].get("list") or [{}])[0]
except Exception:
    print(f"  [security] FAIL x:Security/get: {str(r)[:200]}")
    print("[security] RESULT changed=0 keys=")
    sys.exit(1)

patch = {k: v for k, v in declared.items() if cur.get(k) != v}
if not patch:
    print(f"  [security] already as declared: {sorted(declared)}")
    print("[security] RESULT changed=0 keys=")
    sys.exit(0)

rr = jmap([["x:Security/set", {"accountId": acct, "update": {SINGLETON_ID: patch}}, "0"]])
u = (rr.get("methodResponses") or [[None, {}]])[0][1]
if not (u.get("updated") and SINGLETON_ID in u["updated"]):
    print(f"  [security] FAIL update: {u.get('notUpdated') or str(rr)[:200]}")
    print("[security] RESULT changed=0 keys=")
    sys.exit(1)
for k in sorted(patch):
    print(f"  [security] {k}: {json.dumps(cur.get(k))} -> {json.dumps(patch[k])}")
# The ban rates are read from the live settings snapshot; reload it.
rr = jmap([["x:Action/set", {"accountId": acct, "create": {"a": {"@type": "ReloadSettings"}}}, "0"]])
c = (rr.get("methodResponses") or [[None, {}]])[0][1]
print(f"  [security] ReloadSettings -> {'ok' if c.get('created') else str(rr)[:200]}")
print(f"[security] RESULT changed=1 keys={','.join(sorted(patch))}")
sys.exit(0)
