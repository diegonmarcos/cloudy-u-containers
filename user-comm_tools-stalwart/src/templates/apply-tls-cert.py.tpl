#!/usr/bin/env python3
# Apply TLS certificate to Stalwart v0.16+ via JMAP x:Certificate/set.
# Usage: apply-tls-cert.py <base-url> <user:pass> <fullchain.pem> <privkey.pem>
# Idempotent: existing cert (any) is updated; if none, one is created.
#
# Wire format sourced from crates/registry/src/schema/structs.rs::Certificate:
#   certificate: PublicText::Text  → {"@type": "Text", "value": PEM}
#   privateKey:  SecretText::Text  → {"@type": "Text", "secret": PEM}
import sys, json, ssl, base64
from urllib import request as ur, error as ue

if len(sys.argv) < 5:
    print("usage: apply-tls-cert.py <base-url> <user:pass> <fullchain.pem> <privkey.pem>",
          file=sys.stderr)
    sys.exit(2)

base, auth, cert_path, key_path = sys.argv[1:5]

try:
    with open(cert_path) as f: fullchain = f.read().strip()
    with open(key_path)  as f: privkey   = f.read().strip()
except FileNotFoundError as e:
    print(f"  [tls] cert file not found: {e} — skipping")
    sys.exit(0)

if not fullchain or not privkey:
    print("  [tls] empty cert/key — skipping")
    sys.exit(0)

ctx = ssl.create_default_context()
ctx.check_hostname = False
ctx.verify_mode    = ssl.CERT_NONE

AUTH_HEADER = "Basic " + base64.b64encode(auth.encode()).decode()

def jmap(calls):
    body = json.dumps({
        "using": ["urn:ietf:params:jmap:core", "urn:stalwart:jmap"],
        "methodCalls": calls,
    }).encode()
    req = ur.Request(base + "/jmap/", data=body, method="POST",
        headers={"Content-Type": "application/json", "Authorization": AUTH_HEADER})
    try:
        return json.loads(ur.urlopen(req, context=ctx, timeout=15).read())
    except ue.HTTPError as e:
        return {"error": e.code, "body": e.read().decode(errors="replace")[:400]}

def discover_account():
    req = ur.Request(base + "/jmap/session", method="GET",
        headers={"Authorization": AUTH_HEADER})
    try:
        s = json.loads(ur.urlopen(req, context=ctx, timeout=10).read())
    except ue.HTTPError as e:
        print(f"  [tls] /jmap/session: HTTP {e.code}")
        return None
    pa = s.get("primaryAccounts", {})
    return (pa.get("urn:stalwart:jmap")
            or pa.get("urn:ietf:params:jmap:mail")
            or next(iter(s.get("accounts", {})), None))

acct = discover_account()
if not acct:
    print("  [tls] could not discover accountId")
    sys.exit(1)

# Discover existing Certificate objects.
r = jmap([["x:Certificate/get", {"accountId": acct, "ids": None}, "0"]])
mr       = r.get("methodResponses") or []
existing = (mr[0][1].get("list") if mr else []) or []

payload = {
    "certificate": {"@type": "Text", "value": fullchain},
    "privateKey":  {"@type": "Text", "secret": privkey},
}

if existing:
    cert_id = existing[0].get("id")
    rr = jmap([["x:Certificate/set",
        {"accountId": acct, "update": {cert_id: payload}}, "0"]])
    u = (rr.get("methodResponses") or [[None, {}]])[0][1]
    if u.get("updated"):
        print(f"  [tls] certificate updated (id={cert_id})")
    else:
        print(f"  [tls] FAIL update cert: {u.get('notUpdated') or rr}")
        sys.exit(1)
else:
    rr = jmap([["x:Certificate/set",
        {"accountId": acct, "create": {"default": payload}}, "0"]])
    c = (rr.get("methodResponses") or [[None, {}]])[0][1]
    if c.get("created"):
        print("  [tls] certificate created")
    else:
        print(f"  [tls] FAIL create cert: {c.get('notCreated') or rr}")
        sys.exit(1)

# Propagate to live workers (same pattern as apply-mta-routes.py).
# #2379 ReloadTlsCertificates is what makes stalwart serve the stored certificate without a restart (the call the
# Dagu certificate sync of #2331 uses). Refused: exit 3, and activate.sh falls back to a restart.
rr = jmap([["x:Action/set", {"accountId": acct, "create": {"a": {"@type": "ReloadTlsCertificates"}}}, "0"]])
c = (rr.get("methodResponses") or [[None, {}]])[0][1]
if not c.get("created"):
    print(f"  [tls] FAIL ReloadTlsCertificates: {c.get('notCreated') or rr}")
    sys.exit(3)
print("  [tls] ReloadTlsCertificates: dispatched")
for variant in ("ReloadSettings", "InvalidateCaches"):
    rr = jmap([["x:Action/set",
        {"accountId": acct, "create": {"a": {"@type": variant}}}, "0"]])
    c = (rr.get("methodResponses") or [[None, {}]])[0][1]
    if c.get("created"):
        print(f"  [tls] {variant}: dispatched")
    else:
        print(f"  [tls] WARN {variant}: {c.get('notCreated') or rr}")
