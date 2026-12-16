#!/usr/bin/env python3
# #2027 declared session tracer: build.json#tracers.session (emitted by the flake
# as configs/tracers.json) is reconciled into ONE extra Stdout x:Tracer next to
# the untouched info tracer (activate.sh Step H). Why: at tracer level info,
# neither IMAP sessions nor failed logins are logged, so the real remote
# address of a client (PROXY protocol, Step F3) could not be proven and a
# scan-ban could not be attributed. The session tracer logs only the declared
# event keys (eventsPolicy include), at the declared level.
# The tracer is identified as "the Stdout tracer whose eventsPolicy is include";
# the info tracer (eventsPolicy exclude) is never read for change nor written.
# Tracers are built at start-up: a created/changed tracer needs one restart.
#
# Nothing declared (tracers {}) = no session tracer: a leftover include-policy tracer is destroyed (restart=1).
# argv: <tracers.json> <base-url>; credentials from env ADMIN_EMAIL/ADMIN_PW
# (never argv). Prints "[tracers] RESULT restart=<0|1>"; exit 0 on success (also
# when nothing is declared), 1 when it could not apply.
import sys, os, json, ssl, base64
from urllib import request as ur, error as ue

LEVELS = {"error", "warn", "info", "debug", "trace"}

def done(restart, rc):
    print(f"[tracers] RESULT restart={restart}")
    sys.exit(rc)

if len(sys.argv) < 3:
    print("usage: apply-tracers.py <tracers.json> <base-url>", file=sys.stderr)
    sys.exit(2)
cfg_path, base = sys.argv[1:3]
with open(cfg_path) as f:
    cfg = json.load(f) or {}
decl = cfg.get("session")
events = (decl or {}).get("events") or []
want = None
if decl:
    if decl.get("level") not in LEVELS or decl.get("eventsPolicy") != "include" or not events:
        print(f"  [tracers] FAIL invalid declaration (level, eventsPolicy=include and events are required): {decl}")
        done(0, 1)
    want = {"@type": "Stdout", "level": decl["level"], "ansi": False, "multiline": False, "enable": True,
            "lossy": False, "events": {e: True for e in events}, "eventsPolicy": "include"}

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
    print(f"  [tracers] FAIL session: {e}")
    done(0, 1)
acct = s.get("primaryAccounts", {}).get("urn:stalwart:jmap") or next(iter(s.get("accounts", {})), None)
r = jmap([["x:Tracer/get", {"accountId": acct, "ids": None}, "0"]])
try:
    objs = r["methodResponses"][0][1]["list"]
except Exception:
    print(f"  [tracers] FAIL x:Tracer/get: {str(r)[:200]}")
    done(0, 1)

mine = [o for o in objs if o.get("@type") == "Stdout" and o.get("eventsPolicy") == "include"]
if not decl:
    # nothing declared: a leftover include-policy session tracer (inert, #2027 repro) is destroyed; the info tracer is never touched
    if not mine:
        print("  [tracers] none declared and none present")
        done(0, 0)
    rr = jmap([["x:Tracer/set", {"accountId": acct, "destroy": [o["id"] for o in mine]}, "0"]])
    res = (rr.get("methodResponses") or [[None, {}]])[0][1]
    gone = res.get("destroyed") or []
    if sorted(gone) != sorted(o["id"] for o in mine):
        print(f"  [tracers] FAIL destroy leftover session tracer: {str(res.get('notDestroyed') or rr)[:200]}")
        done(0, 1)
    print(f"  [tracers] removed {len(gone)} undeclared session tracer(s)")
    done(1, 0)
if not mine:
    rr = jmap([["x:Tracer/set", {"accountId": acct, "create": {"s": want}}, "0"]])
    res = (rr.get("methodResponses") or [[None, {}]])[0][1]
    if not (res.get("created") or {}).get("s"):
        print(f"  [tracers] FAIL create session tracer: {str(res.get('notCreated') or rr)[:200]}")
        done(0, 1)
    print("  [tracers] session tracer created")
    done(1, 0)
cur = mine[0]
patch = {k: want[k] for k in ("level", "enable", "events", "eventsPolicy") if cur.get(k) != want[k]}
if not patch:
    print(f"  [tracers] session tracer already as declared ({cur['id']})")
    done(0, 0)
rr = jmap([["x:Tracer/set", {"accountId": acct, "update": {cur["id"]: patch}}, "0"]])
res = (rr.get("methodResponses") or [[None, {}]])[0][1]
if cur["id"] not in (res.get("updated") or {}):
    print(f"  [tracers] FAIL update session tracer: {str(res.get('notUpdated') or rr)[:200]}")
    done(0, 1)
print(f"  [tracers] session tracer {sorted(patch)} updated")
done(1, 0)
