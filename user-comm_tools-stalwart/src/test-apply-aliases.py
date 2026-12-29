#!/usr/bin/env python3
"""Declared aliases reach existing Stalwart accounts (postmaster@ was refused by both stores). Runs the account-reconcile
block of activate.sh.tpl against a fake registry: a missing alias is added beside the ones already there, a present one
causes no write. The mutant that drops the update must go red. Run: python3 src/test-apply-aliases.py"""
import json, os, re, subprocess, sys, tempfile, threading
from http.server import BaseHTTPRequestHandler, HTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
TPL = open(os.path.join(HERE, "templates", "activate.sh.tpl")).read()
BUILD = json.load(open(os.path.join(HERE, "..", "build.json")))
CODE = next(b for b in re.findall(r"<<'PYEOF'[^\n]*\n(?:[ \t]*\|\|[^\n]*\n)?(.*?)\nPYEOF", TPL, re.S) if '"x:Account/get"' in b)
ADMIN = BUILD["users"]["admin"]
assert "postmaster" in ADMIN.get("aliases", []), "postmaster is not a declared alias of the admin mailbox"


def run(code, live_aliases):
    writes = []

    class Fake(BaseHTTPRequestHandler):
        def log_message(self, *a):
            pass

        def send(self, obj):
            self.send_response(200)
            self.end_headers()
            self.wfile.write(json.dumps(obj).encode())

        def do_GET(self):
            self.send({"primaryAccounts": {"urn:stalwart:jmap": "a"}})

        def do_POST(self):
            method, args, _ = json.loads(self.rfile.read(int(self.headers["Content-Length"])))["methodCalls"][0]
            if method == "x:Account/get":
                return self.send({"methodResponses": [[method, {"list": [
                    {"id": "u1", "name": ADMIN["name"], "@type": "User", "domainId": "b",
                     "roles": {"@type": "Admin"}, "aliases": live_aliases}]}, "0"]]})
            writes.append((method, args))
            self.send({"methodResponses": [[method, {"updated": {"u1": None}}, "0"]]})

    srv = HTTPServer(("127.0.0.1", 0), Fake)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    with tempfile.TemporaryDirectory() as d:
        env = dict(os.environ, BASE=f"http://127.0.0.1:{srv.server_port}", ADMIN_EMAIL="a@example.org", ADMIN_PW="x",
                   BASE_DOMAIN="example.org", SECRETS_DIR=d, ACCOUNTS_FLAG=os.path.join(d, "failed"),
                   ACCOUNTS=f"{ADMIN['name']}|Admin|{ADMIN['pass_env']}|{','.join(ADMIN['aliases'])}", no_proxy="*")
        p = subprocess.run([sys.executable, "-c", code], env=env, capture_output=True, text=True, timeout=30)
        failed = os.path.exists(env["ACCOUNTS_FLAG"])
    srv.shutdown()
    assert p.returncode == 0 and not failed, p.stdout + p.stderr
    return [a["update"]["u1"]["aliases"] for m, a in writes if m == "x:Account/set"]


def check(code):
    other = {"0": {"name": "kept", "domainId": "b", "enabled": True}}
    added = run(code, other)
    if len(added) != 1 or sorted(v["name"] for v in added[0].values()) != sorted(["kept", *ADMIN["aliases"]]):
        return f"missing alias: wrote {added}"
    if run(code, added[0]):
        return "present alias: wrote again"
    return None


assert not (r := check(CODE)), r
mutant = CODE.replace("        if missing:\n", "        if False:\n")
assert mutant != CODE and check(mutant), "mutant survived: the alias is never written"
print("ok   aliases: a missing declared alias is added, existing ones kept, no rewrite when present; mutant red")
