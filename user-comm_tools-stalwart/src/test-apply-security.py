#!/usr/bin/env python3
# #2027: Stalwart's port-scan auto-ban is ON again (owner approval 2026-12-16), declared in source with a finite ban period.
# apply-security.py runs against a fake Stalwart JMAP registry (loopback only).
# Pins: build.json declares scanBanRate {count 30, period 1 day} (the pre-2026-12-02 value); the first run writes exactly the
# declared key to the x:Security singleton and reloads settings; the second run
# is a no-op; undeclared fields are never written; an unknown field fails;
# credentials never travel in argv; the flake emits the data + helper and
# activate.sh runs it as Step F2. Mutants of the helper must be caught.
import json, os, re, subprocess, sys, tempfile, threading
from http.server import BaseHTTPRequestHandler, HTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
HELPER = os.path.join(HERE, "templates", "apply-security.py.tpl")
ACTIVATE = os.path.join(HERE, "templates", "activate.sh.tpl")
FLAKE = os.path.join(HERE, "flake.nix")
BUILD = json.load(open(os.path.join(HERE, "..", "build.json")))

# Live values before the 2026-12-16 re-enable: the scan ban was off (null) since the 2026-12-02 runtime change.
LIVE = {"scanBanRate": None, "abuseBanRate": {"count": 35, "period": 86400000},
        "authBanRate": {"count": 100, "period": 86400000}, "loiterBanRate": {"count": 150, "period": 86400000},
        "scanBanPeriod": None, "abuseBanPeriod": None, "authBanPeriod": None, "loiterBanPeriod": None,
        "scanBanPaths": {}}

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
            assert name.startswith("x:Security/"), name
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
    res = [l for l in p.stdout.splitlines() if l.startswith("[security] RESULT")]
    return p.returncode, (res[0] if res else ""), p.stdout + p.stderr

def suite(helper, quiet=False):
    fails = 0
    def check(cond, msg):
        nonlocal fails
        if not quiet: print(("ok   " if cond else "FAIL ") + msg)
        fails += 0 if cond else 1
    declared = {k: v for k, v in BUILD.get("security", {}).items() if not k.startswith("_")}
    fake = Fake()
    rc, res, out = run(helper, BUILD.get("security", {}), fake)
    check(rc == 0, f"first run exits 0 ({out.strip()[-200:]})")
    want = {k: v for k, v in declared.items() if LIVE.get(k) != v}
    check(res == "[security] RESULT changed=1 keys=" + ",".join(sorted(want)), f"first run reports the change: {res}")
    check(fake.store["singleton"]["scanBanRate"] == {"count": 30, "period": 86400000}, "scanBanRate is 30 per day in the registry after the run")
    for k in PERIODS:
        check(fake.store["singleton"][k] == declared[k], f"{k} is {declared[k]} ms in the registry after the run")
    sets = [a for n, a in fake.calls if n == "x:Security/set"]
    check(len(sets) == 1 and sets[0].get("update") == {"singleton": want},
          f"exactly the declared keys are written to the singleton: {sets}")
    for k in ("abuseBanRate", "authBanRate", "loiterBanRate", "scanBanPaths"):
        check(fake.store["singleton"][k] == LIVE[k], f"{k} left as it was")
    reloads = [a for n, a in fake.calls if n == "x:Action/set"]
    check(any(r.get("create", {}).get("a", {}).get("@type") == "ReloadSettings" for r in reloads),
          "ReloadSettings dispatched after the change")
    check(all("pw-not-in-argv" not in c for c in out.splitlines()), "the password is never printed")
    fake.calls.clear()
    rc, res, out = run(helper, BUILD.get("security", {}), fake)
    check(rc == 0 and res == "[security] RESULT changed=0 keys=", f"second run is a no-op: {res}")
    check(not [n for n, _ in fake.calls if n != "x:Security/get"], f"second run writes nothing: {fake.calls}")
    rc, res, out = run(helper, {"scanBanRat": None}, Fake())
    check(rc == 1, "an unknown x:Security field is refused (typo guard)")
    rc, res, out = run(helper, {}, Fake())
    check(rc == 0 and "changed=0" in res, "nothing declared -> skip, exit 0")
    return fails

fails = 0
def check(cond, msg):
    global fails
    print(("ok   " if cond else "FAIL ") + msg)
    fails += 0 if cond else 1

PERIODS = ("scanBanPeriod", "authBanPeriod", "abuseBanPeriod", "loiterBanPeriod")

print("── #2027 Stalwart auto-ban settings ──")
sec = BUILD.get("security")
check(isinstance(sec, dict) and sec.get("scanBanRate") == {"count": 30, "period": 86400000},
      "build.json declares security.scanBanRate = 30 per day (scan ban on)")
# 2026-12-09: no ban class may be permanent; a ban on the shared gateway must lift itself.
check(isinstance(sec, dict) and all(isinstance(sec.get(k), int) and 60000 <= sec[k] <= 86400000 for k in PERIODS),
      "build.json declares a finite ban period (1 min .. 1 day, ms) for every ban class")
check("proxyTrustedNetworks" not in json.dumps(BUILD.get("security", {})),
      "no proxyTrustedNetworks without a PROXY-protocol sender in front")
check("172.16.100.0/24" in BUILD.get("allowed_ips", []) and "10.0.0.0/24" in BUILD.get("allowed_ips", []),
      "allowed_ips still covers the bridge and the mesh")

fails += suite(HELPER)

flake = open(FLAKE).read()
check('securityJson = builtins.toJSON (buildJson.security or {});' in flake, "flake emits build.json#security")
check('{ name = "security.json"; text = securityJson; }' in flake, "flake renders configs/security.json")
check('{ name = "apply-security.py"; vars = {}; }' in flake, "flake renders configs/apply-security.py")
act = open(ACTIVATE).read()
check('SECURITY_FILE="$CONFIGS_DIR/security.json"' in act and 'APPLY_SECURITY_PY="$CONFIGS_DIR/apply-security.py"' in act,
      "activate.sh names the rendered files")
inv = [l for l in act.splitlines() if 'python3 "$APPLY_SECURITY_PY"' in l]
check(len(inv) == 1, "activate.sh runs the helper once")
check(bool(inv) and re.search(r'python3 "\$APPLY_SECURITY_PY" "\$SECURITY_FILE" "\$BASE" 2>&1\)', inv[0]) is not None
      and 'ADMIN_PW="$ADMIN_PW" python3' in inv[0], "credentials go through env, argv is <file> <base> only")
fi_, f2, g = act.find("# ── Step F: allowed-ip"), act.find("# ── Step F2: declared auto-ban"), act.find("# ── Step G:")
check(0 <= fi_ < f2 < g, "Step F2 runs after the allowed-ip step and before Step G")
check("security_failed=$SECURITY_FAILED" in act, "a failure is reported on the SUMMARY line")

# Step F: a newly created AllowedIp is only enforced after ReloadSettings (Stalwart docs, Auto-ban).
def step_f_reloads_settings(text):
    a, b = text.find("# ── Step F: allowed-ip"), text.find("# ── Step F2: declared auto-ban")
    blk = text[a:b] if 0 <= a < b else ""
    m = re.search(r"if allowed_created:\n\s+rr=jmap\(\[\[\"x:Action/set\",\{[^\n]*\"@type\":\"ReloadSettings\"", blk)
    return ("allowed_created=allowed_created or ok" in blk and "allowed_created=False" in blk and m is not None)
check(step_f_reloads_settings(act), "Step F reloads settings after creating an AllowedIp")
for mname, mbody in {
    "no settings reload": act.replace('"@type":"ReloadSettings"}}},"0"]])\n    print(f"  [allowed-ip]', '"@type":"ReloadBlockedIps"}}},"0"]])\n    print(f"  [allowed-ip]'),
    "creation not tracked": act.replace("allowed_created=allowed_created or ok", "allowed_created=False"),
}.items():
    check(mbody != act and not step_f_reloads_settings(mbody), f"Step F mutant '{mname}' killed")

# Mutants of the helper: each must make the suite fail.
src = open(HELPER).read()
mutants = {
    "writes nothing": src.replace('"update": {SINGLETON_ID: patch}', '"update": {}'),
    "no reload": src.replace('"@type": "ReloadSettings"', '"@type": "InvalidateCaches"'),
    "writes every live field": src.replace("patch = {k: v for k, v in declared.items() if cur.get(k) != v}",
                                          "patch = dict(cur, **declared); patch.pop('id', None)"),
    "always writes": src.replace("if cur.get(k) != v}", "}"),
    "accepts unknown fields": src.replace("unknown = sorted(set(declared) - KNOWN)", "unknown = []"),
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
