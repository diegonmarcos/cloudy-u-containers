#!/usr/bin/env python3
# #2027: the hub's layer4 imap./smtps. routes speak PROXY v2 to dedicated
# Stalwart listeners, so Stalwart sees real client addresses.
# apply-listeners.py runs against a fake Stalwart JMAP registry (loopback only).
# Pins: build.json declares the two listeners with the bridge + meshes trusted;
# each listener is published on its own host port and the l4 routes that send
# PROXY point at those ports, never at the standard 2993/2465 (direct clients
# without a header would be dropped there); the first run creates exactly the
# declared listeners and asks for a restart; the second run is a no-op; a drifted
# listener is updated; the standard listeners are never touched; credentials
# never travel in argv; the flake emits the data + helper and activate.sh runs
# it as Step F3 with a restart on change. Mutants of the helper must be caught.
import json, os, re, subprocess, sys, tempfile, threading
from http.server import BaseHTTPRequestHandler, HTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
HELPER = os.path.join(HERE, "templates", "apply-listeners.py.tpl")
ACTIVATE = os.path.join(HERE, "templates", "activate.sh.tpl")
FLAKE = os.path.join(HERE, "flake.nix")
BUILD = json.load(open(os.path.join(HERE, "..", "build.json")))

STANDARD = {"l1": {"id": "l1", "name": "imaps", "bind": {"[::]:993": True}, "protocol": "imap",
                   "overrideProxyTrustedNetworks": {}, "useTls": True, "tlsImplicit": True},
            "l2": {"id": "l2", "name": "submissions", "bind": {"[::]:465": True}, "protocol": "smtp",
                   "overrideProxyTrustedNetworks": {}, "useTls": True, "tlsImplicit": True}}

class Fake:
    def __init__(self):
        self.store = json.loads(json.dumps(STANDARD))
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
            assert name.startswith("x:NetworkListener/"), name
            if name.endswith("/get"):
                return self._send({"methodResponses": [[name, {"list": list(fake.store.values())}, cid]]})
            assert "destroy" not in args, "helper must never destroy a listener"
            res = {}
            for k, v in (args.get("create") or {}).items():
                fake.n += 1; i = f"l{fake.n}"; fake.store[i] = dict(v, id=i)
                res.setdefault("created", {})[k] = {"id": i}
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
    res = [l for l in p.stdout.splitlines() if l.startswith("[listeners] RESULT")]
    return p.returncode, (res[0] if res else ""), p.stdout + p.stderr

DECL = BUILD.get("proxy_listeners", [])
NAMES = sorted(d["name"] for d in DECL)

def by_name(fake, n):
    return next((o for o in fake.store.values() if o.get("name") == n), None)

def suite(helper, quiet=False):
    fails = 0
    def check(cond, msg):
        nonlocal fails
        if not quiet: print(("ok   " if cond else "FAIL ") + msg)
        fails += 0 if cond else 1
    fake = Fake()
    rc, res, out = run(helper, DECL, fake)
    check(rc == 0, f"first run exits 0 ({out.strip()[-200:]})")
    check(res == "[listeners] RESULT restart=1 changed=" + ",".join(NAMES), f"first run asks for a restart: {res}")
    for d in DECL:
        o = by_name(fake, d["name"]) or {}
        check(o.get("bind") == {d["bind"]: True} and o.get("protocol") == d["protocol"],
              f"{d['name']} created with bind {d['bind']} and protocol {d['protocol']}")
        check(o.get("overrideProxyTrustedNetworks") == {c: True for c in d["proxy_trusted"]},
              f"{d['name']} trusts exactly the declared PROXY senders")
        check(o.get("useTls") is True and o.get("tlsImplicit") is True, f"{d['name']} is implicit TLS")
    check(fake.store["l1"] == STANDARD["l1"] and fake.store["l2"] == STANDARD["l2"],
          "the standard listeners are untouched")
    check(all("pw-not-in-argv" not in c for c in out.splitlines()), "the password is never printed")
    fake.calls.clear()
    rc, res, out = run(helper, DECL, fake)
    check(rc == 0 and res == "[listeners] RESULT restart=0 changed=", f"second run is a no-op: {res}")
    check(not [n for n, _ in fake.calls if n != "x:NetworkListener/get"], f"second run writes nothing: {fake.calls}")
    if DECL:
        o = by_name(fake, DECL[0]["name"]); o["overrideProxyTrustedNetworks"] = {}
        rc, res, out = run(helper, DECL, fake)
        check(rc == 0 and res == f"[listeners] RESULT restart=1 changed={DECL[0]['name']}",
              f"a drifted listener is updated and restarts: {res}")
        check(by_name(fake, DECL[0]["name"])["overrideProxyTrustedNetworks"] == {c: True for c in DECL[0]["proxy_trusted"]},
              "the drifted trusted list is restored")
        check(len([o for o in fake.store.values() if o.get("name") == DECL[0]["name"]]) == 1,
              "an existing listener is updated in place, never duplicated")
    rc, res, out = run(helper, [{"name": "x", "protocol": "imap", "bind": "[::]:1"}], Fake())
    check(rc == 1, "a listener without proxy_trusted is refused")
    rc, res, out = run(helper, [{"name": "x", "protocol": "imaps", "bind": "[::]:1", "proxy_trusted": ["10.0.0.0/24"]}], Fake())
    check(rc == 1, "an unknown protocol is refused")
    rc, res, out = run(helper, [], Fake())
    check(rc == 0 and res == "[listeners] RESULT restart=0 changed=", "nothing declared -> skip, exit 0")
    return fails

fails = 0
def check(cond, msg):
    global fails
    print(("ok   " if cond else "FAIL ") + msg)
    fails += 0 if cond else 1

print("── #2027 Stalwart PROXY-protocol listeners ──")
check(NAMES == ["imaps-proxy", "submissions-proxy"], f"build.json declares the two proxy listeners: {NAMES}")
ports = BUILD["containers"]["app"]["extra_ports"]
for d in DECL:
    cport = int(d["bind"].rsplit(":", 1)[1])
    check(cport not in (25, 465, 993, 443, 8080, 4190), f"{d['name']} binds its own container port ({cport})")
    pub = [p for p in ports if p.get("container_port") == cport]
    check(len(pub) == 1, f"{d['name']} is published exactly once")
    for c in ("172.16.100.0/24", "10.0.0.0/24", "10.1.0.0/24"):
        check(c in d["proxy_trusted"], f"{d['name']} trusts {c} as a PROXY sender")
proxy_hosts = {p["port"] for p in ports if p.get("container_port") in {int(d["bind"].rsplit(':', 1)[1]) for d in DECL}}
for r in BUILD["proxy"]["primary"].get("l4_ports", []):
    up = int(str(r.get("upstream", ":0")).rsplit(":", 1)[1])
    if r.get("proxy_protocol"):
        check(up in proxy_hosts, f"l4 {r.get('sni')} sends PROXY only to a proxy listener port ({up})")
    else:
        check(up not in proxy_hosts, f"l4 {r.get('sni') or r.get('port')} without PROXY never targets a proxy listener port ({up})")
std = {p["port"] for p in ports if p.get("service") in ("imap_ssl", "smtp_ssl")}
check(std == {2993, 2465}, "the standard 2993/2465 stay published for direct clients")

fails += suite(HELPER)

flake = open(FLAKE).read()
check('proxyListenersJson = builtins.toJSON (buildJson.proxy_listeners or []);' in flake, "flake emits build.json#proxy_listeners")
check('{ name = "proxy-listeners.json"; text = proxyListenersJson; }' in flake, "flake renders configs/proxy-listeners.json")
check('{ name = "apply-listeners.py"; vars = {}; }' in flake, "flake renders configs/apply-listeners.py")
act = open(ACTIVATE).read()
check('LISTENERS_FILE="$CONFIGS_DIR/proxy-listeners.json"' in act and 'APPLY_LISTENERS_PY="$CONFIGS_DIR/apply-listeners.py"' in act,
      "activate.sh names the rendered files")
inv = [l for l in act.splitlines() if 'python3 "$APPLY_LISTENERS_PY"' in l]
check(len(inv) == 1 and re.search(r'python3 "\$APPLY_LISTENERS_PY" "\$LISTENERS_FILE" "\$BASE" 2>&1\)', inv[0]) is not None
      and 'ADMIN_PW="$ADMIN_PW" python3' in inv[0], "activate.sh runs the helper once, credentials through env")
f2, f3, g = act.find("# ── Step F2:"), act.find("# ── Step F3:"), act.find("# ── Step G:")
check(0 <= f2 < f3 < g, "Step F3 runs after F2 and before Step G")
blk = act[f3:g]
check("grep -q 'RESULT restart=1'" in blk and "docker restart stalwart" in blk and "/jmap/session" in blk,
      "Step F3 restarts stalwart on change and waits for the admin API")
check("listeners_failed=$LISTENERS_FAILED" in act, "a failure is reported on the SUMMARY line")

src = open(HELPER).read()
mutants = {
    "no trusted networks": src.replace('"overrideProxyTrustedNetworks": {c: True for c in trusted}', '"overrideProxyTrustedNetworks": {}'),
    "never restarts": src.replace("done(1 if changed else 0, changed, 1 if failed else 0)", "done(0, changed, 1 if failed else 0)"),
    "always creates": src.replace("cur = live.get(name)", "cur = None"),
    "ignores drift": src.replace("if cur.get(k) != obj[k]}", "if False}"),
    "accepts no trusted list": src.replace("or not trusted:", ":"),
    "plain TCP": src.replace('"tlsImplicit": bool(d.get("tls", True))', '"tlsImplicit": False'),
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
