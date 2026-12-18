#!/usr/bin/env python3
# #2180 Stalwart per-server mailbox limit, declared: build.json#email (emitted by the
# flake as configs/email.json) is applied to the x:Email registry singleton. Only the
# declared keys are compared and written; every other field stays as it is.
#
# Why: the sorter files one mailbox per sender (a___ SENDER > category > sender tag),
# about 200 tags on top of the ~60 declared folders, and Stalwart refuses a create past
# Email.maxMailboxes (default 250) with overQuota "too many mailboxes".
# Schema (stalwart docs, object Email, capability urn:stalwart:jmap): maxMailboxes,
# UnsignedInt, default 250, min 1. Needs the sysEmailUpdate permission (admin).
# Per-account override: Account.quotas.maxMailboxes (not used).
#
# argv: <email.json> <base-url>; credentials from env ADMIN_EMAIL/ADMIN_PW (never argv).
# Prints one "[email] RESULT changed=<0|1> keys=<k,..>" line; exit 0 on success.
import sys, os, json, ssl, base64
from urllib import request as ur, error as ue

KNOWN = {"maxMailboxes"}
SINGLETON_ID = "singleton"

if len(sys.argv) < 3:
    print("usage: apply-email.py <email.json> <base-url>", file=sys.stderr)
    sys.exit(2)
cfg_path, base = sys.argv[1:3]
with open(cfg_path) as f:
    cfg = json.load(f)
declared = {k: v for k, v in (cfg or {}).items() if not k.startswith("_")}
unknown = sorted(set(declared) - KNOWN)
if unknown:
    print(f"  [email] FAIL unknown x:Email field(s) declared: {unknown}")
    print("[email] RESULT changed=0 keys=")
    sys.exit(1)
if not declared:
    print("  [email] nothing declared — skipping")
    print("[email] RESULT changed=0 keys=")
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
    print(f"  [email] FAIL session: {e}")
    print("[email] RESULT changed=0 keys=")
    sys.exit(1)
acct = s.get("primaryAccounts", {}).get("urn:stalwart:jmap") or next(iter(s.get("accounts", {})), None)

r = jmap([["x:Email/get", {"accountId": acct, "ids": [SINGLETON_ID]}, "0"]])
try:
    cur = (r["methodResponses"][0][1].get("list") or [{}])[0]
except Exception:
    print(f"  [email] FAIL x:Email/get: {str(r)[:200]}")
    print("[email] RESULT changed=0 keys=")
    sys.exit(1)

patch = {k: v for k, v in declared.items() if cur.get(k) != v}
if not patch:
    print(f"  [email] already as declared: {sorted(declared)}")
    print("[email] RESULT changed=0 keys=")
    sys.exit(0)

rr = jmap([["x:Email/set", {"accountId": acct, "update": {SINGLETON_ID: patch}}, "0"]])
u = (rr.get("methodResponses") or [[None, {}]])[0][1]
if not (u.get("updated") and SINGLETON_ID in u["updated"]):
    print(f"  [email] FAIL update: {u.get('notUpdated') or str(rr)[:200]}")
    print("[email] RESULT changed=0 keys=")
    sys.exit(1)
for k in sorted(patch):
    print(f"  [email] {k}: {json.dumps(cur.get(k))} -> {json.dumps(patch[k])}")
# The ban rates are read from the live settings snapshot; reload it.
rr = jmap([["x:Action/set", {"accountId": acct, "create": {"a": {"@type": "ReloadSettings"}}}, "0"]])
c = (rr.get("methodResponses") or [[None, {}]])[0][1]
print(f"  [email] ReloadSettings -> {'ok' if c.get('created') else str(rr)[:200]}")
print(f"[email] RESULT changed=1 keys={','.join(sorted(patch))}")
sys.exit(0)
