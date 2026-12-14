#!/usr/bin/env python3
"""Tester (#2098 P5): the memory lifecycle DAG follows the schema and actually fails when the sweep fails.
- schedule and AM_API_URL equal _shared/memory.schema.json (lifecycle.schedule, api.mesh_url): one declaration;
- the bearer travels as curl config on stdin (-K -), never in argv;
- the step RUNS against a stub am-api: 200 -> exit 0 with the summary; 500 -> exit 1; no token -> exit 1;
  and the stub sees the bearer in the Authorization header and a POST to /sweep.
Run: python3 src/dags/test_ops_memory-lifecycle.py   (exit 0 = pass)"""
import http.server, json, os, subprocess, sys, threading
import yaml

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, "..", "..", ".."))
schema = json.load(open(os.path.join(ROOT, "_shared", "memory.schema.json")))
dag = yaml.safe_load(open(os.path.join(HERE, "ops_memory-lifecycle.yaml")))
env = {k: v for e in dag["env"] for k, v in e.items()}
cmd = dag["steps"][0]["command"]
fails = []
def check(name, cond, detail=""):
    print(("PASS " if cond else "FAIL ") + name + ("" if cond else " - " + detail))
    if not cond: fails.append(name)

check("schedule is the schema's lifecycle.schedule", dag["schedule"] == schema["lifecycle"]["schedule"], dag["schedule"])
check("AM_API_URL is the schema's api.mesh_url", env.get("AM_API_URL") == schema["api"]["mesh_url"], env.get("AM_API_URL"))
check("the DAG name matches the schema's lifecycle.dagu_job", os.path.basename("ops_memory-lifecycle.yaml")[:-5] == schema["lifecycle"]["dagu_job"])
check("the bearer goes through curl config on stdin, never argv", "-K -" in cmd and "Bearer $AM_LIFECYCLE_TOKEN" not in cmd.replace('printf \'header = "Authorization: Bearer %s"', ""))

seen = []
class H(http.server.BaseHTTPRequestHandler):
    status = 200
    def log_message(self, *a): pass
    def do_POST(self):
        n = int(self.headers.get("content-length") or 0); self.rfile.read(n)
        seen.append((self.path, self.headers.get("authorization")))
        body = json.dumps({"actions": [{"id": "a", "to": "stale"}, {"id": "b", "to": "disputed"}], "duplicates": [], "applied": 2, "commit": {"sha": "abcdef1234567890"}}).encode() if H.status == 200 else b'{"error":"boom"}'
        self.send_response(H.status); self.send_header("content-type", "application/json"); self.end_headers(); self.wfile.write(body)
srv = http.server.HTTPServer(("127.0.0.1", 0), H)
threading.Thread(target=srv.serve_forever, daemon=True).start()
base = "http://127.0.0.1:%d" % srv.server_port
def run(token, status):
    H.status = status
    e = dict(os.environ, AM_API_URL=base, NTFY_URL="http://127.0.0.1:9")
    e.pop("AM_LIFECYCLE_TOKEN", None)
    if token: e["AM_LIFECYCLE_TOKEN"] = token
    return subprocess.run(["bash", "-c", cmd], env=e, capture_output=True, text=True, timeout=60)
r = run("tok-123", 200)
check("200 -> exit 0", r.returncode == 0, r.stdout + r.stderr)
check("the summary counts the actions", "applied=2 disputed=1 stale=1" in r.stdout and "commit=abcdef123456" in r.stdout, r.stdout)
check("POST /sweep with the bearer header", seen and seen[-1] == ("/sweep", "Bearer tok-123"), str(seen[-1:]))
r = run("tok-123", 500)
check("500 -> exit 1 (a failed sweep is a failed run)", r.returncode == 1, r.stdout)
n = len(seen); r = run("", 200)
check("no token -> exit 1 and no call", r.returncode == 1 and len(seen) == n, r.stdout)
srv.shutdown()
print("FAILED" if fails else "PASS")
sys.exit(1 if fails else 0)
