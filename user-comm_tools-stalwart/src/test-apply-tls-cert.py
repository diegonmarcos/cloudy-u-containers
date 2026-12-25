#!/usr/bin/env python3
# #2379 the certificate step of a stalwart deploy loads the certificate without a restart: apply-tls-cert.py stores
# it and dispatches JMAP ReloadTlsCertificates (exit 3 when refused), and activate.sh restarts only on that exit 3.
# A fake JMAP answers in-process. Mutants (no reload call; activate restarting on success) must be caught.
import json, os, re, subprocess, sys, tempfile, threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
HELPER = open(os.path.join(HERE, "templates", "apply-tls-cert.py.tpl")).read()
ACTIVATE = open(os.path.join(HERE, "templates", "activate.sh.tpl")).read()


def run(helper, refuse=False):
    """Run the helper against a fake JMAP; return (exit code, Action types dispatched)."""
    actions = []

    class H(BaseHTTPRequestHandler):
        def log_message(self, *a):
            pass

        def send(self, obj):
            data = json.dumps(obj).encode()
            self.send_response(200)
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def do_GET(self):
            self.send({"primaryAccounts": {"urn:stalwart:jmap": "a"}})

        def do_POST(self):
            method, args, tag = json.loads(self.rfile.read(int(self.headers["Content-Length"])))["methodCalls"][0]
            if method == "x:Certificate/get":
                out = {"list": [{"id": "c1"}]}
            elif method == "x:Certificate/set":
                out = {"updated": {"c1": None}}
            else:
                kind = args["create"]["a"]["@type"]
                actions.append(kind)
                refused = refuse and kind == "ReloadTlsCertificates"
                out = {"notCreated": {"a": {"type": "forbidden"}}} if refused else {"created": {"a": {}}}
            self.send({"methodResponses": [[method, out, tag]]})

    server = ThreadingHTTPServer(("127.0.0.1", 0), H)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    with tempfile.TemporaryDirectory() as d:
        for name, text in (("h.py", helper), ("c.pem", "CERT"), ("k.pem", "KEY")):
            open(os.path.join(d, name), "w").write(text)
        r = subprocess.run([sys.executable, f"{d}/h.py", f"http://127.0.0.1:{server.server_port}", "u:p",
                            f"{d}/c.pem", f"{d}/k.pem"], capture_output=True, timeout=60)
    server.shutdown()
    server.server_close()
    return r.returncode, actions


def restarts_only_on_refusal(activate):
    step = activate[activate.index("# ── Step E:"):activate.index("# ── Step F:")]
    before = step[:step.index('if [ "$CERT_RC" = 3 ]; then')] if 'if [ "$CERT_RC" = 3 ]; then' in step else step
    return "docker restart" not in before and step.count("docker restart stalwart") == 1 and "|| CERT_RC=$?" in step


def helper_ok(helper):
    ok = run(helper)
    refused = run(helper, refuse=True)
    return ok[0] == 0 and "ReloadTlsCertificates" in ok[1] and refused[0] == 3


failures = []
if not helper_ok(HELPER):
    failures.append(f"helper: {run(HELPER)} / refused {run(HELPER, refuse=True)}")
if not restarts_only_on_refusal(ACTIVATE):
    failures.append("activate.sh restarts outside the refused-reload branch")
no_reload = HELPER.replace('"@type": "ReloadTlsCertificates"', '"@type": "ReloadSettings"')
assert no_reload != HELPER
if helper_ok(no_reload):
    failures.append("mutant survived: no ReloadTlsCertificates call")
always = ACTIVATE.replace('if [ "$CERT_RC" = 3 ]; then', 'if [ "$CERT_RC" != 9 ]; then')
assert always != ACTIVATE
if restarts_only_on_refusal(always):
    failures.append("mutant survived: restart on success")
for f in failures:
    print("FAIL " + f)
print("ok   certificate hot reload, restart only when refused; 2 mutants caught" if not failures else "")
sys.exit(1 if failures else 0)
