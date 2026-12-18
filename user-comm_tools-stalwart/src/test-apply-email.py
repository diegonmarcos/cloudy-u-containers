#!/usr/bin/env python3
# #2180: Email.maxMailboxes = 1000 (default 250 refused the ~200 sender-tag mailboxes with overQuota).
# apply-email.py runs against a fake registry (loopback only). Pins: build.json declares email.maxMailboxes = 1000;
# the first run writes exactly that key to the x:Email singleton and reloads settings; the second run is a no-op;
# undeclared fields are never written; an unknown field fails; the flake emits the data and helper and activate.sh runs it (Step F2b).
import json, os, re, subprocess, sys, tempfile, threading
from http.server import BaseHTTPRequestHandler, HTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
HELPER = os.path.join(HERE, "templates", "apply-email.py.tpl")
ACTIVATE = os.path.join(HERE, "templates", "activate.sh.tpl")
FLAKE = os.path.join(HERE, "flake.nix")
BUILD = json.load(open(os.path.join(HERE, "..", "build.json")))

LIVE = {"maxMailboxes": 250, "maxMessageSize": 52428800}

class Fake:
    def __init__(self):
        self.store = {"singleton": dict(LIVE)}
        self.calls = []
        self.auth = set()

def serve(fake):
    class H(BaseHTTPRequestHandler):
        def log_message(self, *a): pass
        def _send(self, obj):
            b = json.dumps(obj).encode()
            self.send_response(200); self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(b))); self.end_headers(); self.wfile.write(b)
        def do_GET(self):
            fake.auth.add(self.headers.get("Authorization", ""))
            self._send({"primaryAccounts": {"urn:stalwart:jmap": "admin1"}, "accounts": {"admin1": {}}})
        def do_POST(self):
            fake.auth.add(self.headers.get("Authorization", ""))
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            name, args, cid = body["methodCalls"][0]
            fake.calls.append((name, args))
            if name == "x:Action/set":
                return self._send({"methodResponses": [[name, {"created": {"a": {"id": "x"}}}, cid]]})
            assert name.startswith("x:Email/"), name
            if name.endswith("/get"):
                return self._send({"methodResponses": [[name, {"list": [dict(fake.store["singleton"], id="singleton")]}, cid]]})
            assert "destroy" not in args and "create" not in args, "helper must only update the singleton"
            res = {}
            for k, v in (args.get("update") or {}).items():
                fake.store[k].update(v); res.setdefault("updated", {})[k] = None
            self._send({"methodResponses": [[name, res, cid]]})
    srv = HTTPServer(("127.0.0.1", 0), H)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv

def run(helper, cfg, fake):
    srv = serve(fake)
    f = tempfile.NamedTemporaryFile("w", suffix=".json", delete=False); json.dump(cfg, f); f.close()
    env = dict(os.environ, ADMIN_EMAIL="admin@example.test", ADMIN_PW="pw-not-in-argv")
    p = subprocess.run([sys.executable, helper, f.name, f"http://127.0.0.1:{srv.server_port}"],
                       capture_output=True, text=True, timeout=30, env=env)
    srv.shutdown(); os.unlink(f.name)
    res = [l for l in p.stdout.splitlines() if l.startswith("[email] RESULT")]
    return p.returncode, (res[0] if res else ""), p.stdout + p.stderr

def suite(helper, quiet=False):
    fails = 0
    def check(cond, msg):
        nonlocal fails
        if not quiet: print(("ok   " if cond else "FAIL ") + msg)
        fails += 0 if cond else 1
    fake = Fake()
    rc, res, out = run(helper, BUILD.get("email", {}), fake)
    check(rc == 0, f"first run exits 0 ({out.strip()[-200:]})")
    check(res == "[email] RESULT changed=1 keys=maxMailboxes", f"first run reports the change: {res}")
    check(fake.store["singleton"]["maxMailboxes"] == 1000, "maxMailboxes is 1000 in the registry after the run")
    sets = [a for n, a in fake.calls if n == "x:Email/set"]
    check(len(sets) == 1 and sets[0].get("update") == {"singleton": {"maxMailboxes": 1000}}, f"only the declared key is written: {sets}")
    check(fake.store["singleton"]["maxMessageSize"] == LIVE["maxMessageSize"], "other fields left as they were")
    check(any(a.get("create", {}).get("a", {}).get("@type") == "ReloadSettings" for n, a in fake.calls if n == "x:Action/set"),
          "ReloadSettings dispatched after the change")
    check(all("pw-not-in-argv" not in c for c in out.splitlines()), "the password is never printed")
    fake.calls.clear()
    rc, res, out = run(helper, BUILD.get("email", {}), fake)
    check(rc == 0 and res == "[email] RESULT changed=0 keys=", f"second run is a no-op: {res}")
    check(not [n for n, _ in fake.calls if n != "x:Email/get"], f"second run writes nothing: {fake.calls}")
    rc, res, out = run(helper, {"maxMailbox": 5}, Fake())
    check(rc == 1, "an unknown x:Email field is refused (typo guard)")
    rc, res, out = run(helper, {}, Fake())
    check(rc == 0 and "changed=0" in res, "nothing declared -> skip, exit 0")
    return fails

fails = 0
def check(cond, msg):
    global fails
    print(("ok   " if cond else "FAIL ") + msg)
    fails += 0 if cond else 1

em = BUILD.get("email")
check(isinstance(em, dict) and em.get("maxMailboxes") == 1000, "build.json declares email.maxMailboxes = 1000")
fails += suite(HELPER)
flake = open(FLAKE).read()
check('emailJson = builtins.toJSON (buildJson.email or {});' in flake, "flake emits build.json#email")
check('{ name = "email.json"; text = emailJson; }' in flake, "flake renders configs/email.json")
check('{ name = "apply-email.py"; vars = {}; }' in flake, "flake renders configs/apply-email.py")
act = open(ACTIVATE).read()
check('EMAIL_FILE="$CONFIGS_DIR/email.json"' in act and 'APPLY_EMAIL_PY="$CONFIGS_DIR/apply-email.py"' in act, "activate.sh names the rendered files")
inv = [l for l in act.splitlines() if 'python3 "$APPLY_EMAIL_PY"' in l]
check(len(inv) == 1 and 'ADMIN_PW="$ADMIN_PW" python3 "$APPLY_EMAIL_PY" "$EMAIL_FILE" "$BASE" 2>&1)' in inv[0], "activate.sh runs the helper once, credentials via env")
check("email_failed=$EMAIL_FAILED" in act, "a failure is reported on the SUMMARY line")
src = open(HELPER).read()
mutants = {
    "writes nothing": src.replace('"update": {SINGLETON_ID: patch}', '"update": {}'),
    "always writes": src.replace("if cur.get(k) != v}", "}"),
    "accepts unknown fields": src.replace("unknown = sorted(set(declared) - KNOWN)", "unknown = []"),
}
for name, mb in mutants.items():
    if mb == src:
        check(False, f"mutant '{name}' did not apply"); continue
    with tempfile.NamedTemporaryFile("w", suffix=".py", delete=False) as m:
        m.write(mb)
    try:
        f = suite(m.name, quiet=True)
    except Exception:
        f = 1
    os.unlink(m.name)
    check(f > 0, f"mutant '{name}' killed")
print(f"── {'PASS' if fails == 0 else f'{fails} FAILED'} ──")
sys.exit(1 if fails else 0)
