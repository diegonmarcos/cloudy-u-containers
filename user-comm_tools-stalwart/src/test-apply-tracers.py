#!/usr/bin/env python3
# #2027: declared session tracer. apply-tracers.py runs against a fake Stalwart
# JMAP registry (loopback only). Pins: build.json declares one session tracer
# (debug, eventsPolicy include, the three event keys); the first run creates
# exactly one extra Stdout tracer and asks for a restart; the info tracer is
# never touched; the second run is a no-op; a drifted tracer is updated in
# place; invalid declarations are refused; credentials never in argv or output;
# the flake emits data + helper; activate.sh runs it as Step H2 after Step H
# with a restart on change. Mutants of the helper must be caught.
import json, os, re, subprocess, sys, tempfile, threading
from http.server import BaseHTTPRequestHandler, HTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
HELPER = os.path.join(HERE, "templates", "apply-tracers.py.tpl")
ACTIVATE = os.path.join(HERE, "templates", "activate.sh.tpl")
FLAKE = os.path.join(HERE, "flake.nix")
BUILD = json.load(open(os.path.join(HERE, "..", "build.json")))
# the helper is tested with its own declaration; build.json declares NO session tracer since 2026-12-16 (inert, #2027 repro)
DECL = {"session": {"level": "debug", "eventsPolicy": "include", "events": ["imap.connection-start", "smtp.connection-start", "auth.failed"]}}

INFO = {"id": "t1", "@type": "Stdout", "level": "info", "ansi": False, "multiline": False, "enable": True,
        "lossy": False, "events": {}, "eventsPolicy": "exclude"}

class Fake:
    def __init__(self):
        self.store = {"t1": json.loads(json.dumps(INFO))}
        self.calls = []
        self.n = 10

def serve(fake):
    class H(BaseHTTPRequestHandler):
        def log_message(self, *a): pass
        def _send(self, obj):
            b = json.dumps(obj).encode()
            self.send_response(200); self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(b))); self.end_headers(); self.wfile.write(b)
        def do_GET(self):
            self._send({"primaryAccounts": {"urn:stalwart:jmap": "admin1"}, "accounts": {"admin1": {}}})
        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            name, args, cid = body["methodCalls"][0]
            fake.calls.append((name, args))
            assert name.startswith("x:Tracer/"), name
            if name.endswith("/get"):
                return self._send({"methodResponses": [[name, {"list": list(fake.store.values())}, cid]]})
            res = {}
            for k in (args.get("destroy") or []):
                assert k != "t1", "the info tracer must never be destroyed"
                fake.store.pop(k, None); res.setdefault("destroyed", []).append(k)
            for k, v in (args.get("create") or {}).items():
                fake.n += 1; i = f"t{fake.n}"; fake.store[i] = dict(v, id=i)
                res.setdefault("created", {})[k] = {"id": i}
            for k, v in (args.get("update") or {}).items():
                assert k != "t1", "the info tracer must never be updated"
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
    res = [l for l in p.stdout.splitlines() if l.startswith("[tracers] RESULT")]
    return p.returncode, (res[0] if res else ""), p.stdout + p.stderr

def extra(fake):
    return [o for o in fake.store.values() if o["id"] != "t1"]

def suite(helper, quiet=False):
    fails = 0
    def check(cond, msg):
        nonlocal fails
        if not quiet: print(("ok   " if cond else "FAIL ") + msg)
        fails += 0 if cond else 1
    s = DECL["session"]
    fake = Fake()
    rc, res, out = run(helper, DECL, fake)
    check(rc == 0 and res == "[tracers] RESULT restart=1", f"first run creates and asks for a restart: {res} {out.strip()[-120:]}")
    e = extra(fake)
    check(len(e) == 1, "exactly one extra tracer")
    o = e[0] if e else {}
    check(o.get("@type") == "Stdout" and o.get("level") == s["level"] and o.get("enable") is True, "Stdout at the declared level, enabled")
    check(o.get("eventsPolicy") == "include" and o.get("events") == {k: True for k in s["events"]}, "includes exactly the declared events")
    check(fake.store["t1"] == INFO, "the info tracer is untouched")
    check("pw-not-in-argv" not in out, "the password is never printed")
    fake.calls.clear()
    rc, res, out = run(helper, DECL, fake)
    check(rc == 0 and res == "[tracers] RESULT restart=0", f"second run is a no-op: {res}")
    check(not [n for n, _ in fake.calls if n != "x:Tracer/get"], "second run writes nothing")
    o = extra(fake)[0]; o["level"] = "info"; o["events"] = {"imap.connection-start": True}
    rc, res, out = run(helper, DECL, fake)
    check(rc == 0 and res == "[tracers] RESULT restart=1", f"a drifted tracer is updated and restarts: {res}")
    o = extra(fake)[0]
    check(o["level"] == s["level"] and o["events"] == {k: True for k in s["events"]} and len(extra(fake)) == 1,
          "drift restored in place, never duplicated")
    o["enable"] = False
    rc, res, out = run(helper, DECL, fake)
    check(extra(fake)[0]["enable"] is True and res == "[tracers] RESULT restart=1", "a disabled tracer is re-enabled")
    for bad in ({"session": {"level": "debug", "eventsPolicy": "include", "events": []}},
                {"session": {"level": "loud", "eventsPolicy": "include", "events": ["auth.failed"]}},
                {"session": {"level": "debug", "eventsPolicy": "exclude", "events": ["auth.failed"]}}):
        f2 = Fake()
        rc, res, out = run(helper, bad, f2)
        check(rc == 1 and not extra(f2), f"invalid declaration refused: {bad['session']['level']}/{bad['session']['eventsPolicy']}")
    rc, res, out = run(helper, {}, Fake())
    check(rc == 0 and res == "[tracers] RESULT restart=0", "nothing declared, nothing present -> no-op, exit 0")
    f3 = Fake(); run(helper, DECL, f3)
    rc, res, out = run(helper, {}, f3)
    check(rc == 0 and res == "[tracers] RESULT restart=1" and not extra(f3), f"nothing declared removes the leftover session tracer: {res}")
    check(f3.store.get("t1") == INFO, "the info tracer survives the removal")
    rc, res, out = run(helper, {}, f3)
    check(rc == 0 and res == "[tracers] RESULT restart=0", "the removal is idempotent")
    return fails

fails = 0
def check(cond, msg):
    global fails
    print(("ok   " if cond else "FAIL ") + msg)
    fails += 0 if cond else 1

print("── #2027 Stalwart declared session tracer ──")
check(BUILD.get("tracers") == {}, "build.json declares no session tracer (the second Stdout tracer is inert, owner-approved removal)")
check("inert" in BUILD.get("_doc_tracers", ""), "the reason is recorded in _doc_tracers")

fails += suite(HELPER)

flake = open(FLAKE).read()
check('tracersJson = builtins.toJSON (buildJson.tracers or {});' in flake, "flake emits build.json#tracers")
check('{ name = "tracers.json"; text = tracersJson; }' in flake and '{ name = "apply-tracers.py"; vars = {}; }' in flake, "flake renders data + helper")
act = open(ACTIVATE).read()
inv = [l for l in act.splitlines() if 'python3 "$APPLY_TRACERS_PY"' in l]
check(len(inv) == 1 and 'ADMIN_PW="$ADMIN_PW" python3' in inv[0] and '"$TRACERS_FILE" "$BASE"' in inv[0], "activate.sh runs the helper once, credentials through env")
h, h2, i = act.find("# ── Step H:"), act.find("# ── Step H2:"), act.find("# ── Step I:")
check(0 <= h < h2 < i, "Step H2 runs after Step H and before Step I")
blk = act[h2:i]
check("grep -q 'RESULT restart=1'" in blk and "docker restart stalwart" in blk, "Step H2 restarts stalwart on change")
check("tracers_failed=$TRACERS_FAILED" in act, "a failure is reported on the SUMMARY line")
check(set(BUILD["tests"]).issuperset({"session-tracer"}), "the tester is registered in build.json")

src = open(HELPER).read()
mutants = {
    "never restarts": src.replace("done(1, 0)", "done(0, 0)"),
    "does not remove when undeclared": src.replace("if not decl:\n    # nothing declared", "if False:\n    # nothing declared"),
    "always creates": src.replace("if not mine:", "if True:"),
    "ignores drift": src.replace("if cur.get(k) != want[k]}", "if False}"),
    "excludes events": src.replace('"eventsPolicy": "include"}', '"eventsPolicy": "exclude"}'),
    "wrong level": src.replace('"level": decl["level"]', '"level": "info"'),
    "accepts no events": src.replace(" or not events:", ":"),
    "touches info tracer": src.replace('o.get("eventsPolicy") == "include"]', 'True]'),
}
for name, body in mutants.items():
    if body == src:
        check(False, f"mutant '{name}' did not apply"); continue
    with tempfile.NamedTemporaryFile("w", suffix=".py", delete=False) as m:
        m.write(body)
    try:
        f = suite(m.name, quiet=True)
    except Exception:
        f = 1
    os.unlink(m.name)
    check(f > 0, f"mutant '{name}' killed")

print(f"── {'PASS' if fails == 0 else f'{fails} FAILED'} ──")
sys.exit(1 if fails else 0)
