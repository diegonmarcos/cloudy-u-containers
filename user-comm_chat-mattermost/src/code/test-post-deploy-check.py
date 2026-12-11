#!/usr/bin/env python3
"""#2082 C7: test of post-deploy-check-chat-publish.py against a fake bridge + fake Mattermost (stdlib only). Every planted
defect in the fake (the failure modes the check exists for) must turn the check red."""
import json, os, subprocess, sys, threading, uuid
from http.server import BaseHTTPRequestHandler, HTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPT = os.path.join(HERE, "post-deploy-check-chat-publish.py")
TOKEN = "t-" + uuid.uuid4().hex
CHAT = json.load(open(os.path.join(HERE, "..", "..", "build.json")))["chat_groups"]["groups"][0]["telegram"]["chat_id"]


class Fake:
    def __init__(self, mode):
        self.mode, self.posts, self.seen = mode, {}, {}
        fake = self

        class H(BaseHTTPRequestHandler):
            def log_message(self, *a): pass

            def send(self, code, obj):
                b = json.dumps(obj).encode()
                self.send_response(code); self.send_header("Content-Type", "application/json"); self.end_headers(); self.wfile.write(b)

            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers.get("Content-Length", 0))) or b"{}")
                if fake.mode != "open" and self.headers.get("Authorization") != f"Bearer {TOKEN}":
                    return self.send(401, {"error": "unauthorized"})
                if body["chat_id"] == "6431508617":
                    pid = "post-dm-" + uuid.uuid4().hex[:6]
                    if fake.mode != "nodm":
                        fake.posts[pid] = {"id": pid, "channel_id": "dm-1", "message": body["text"], "props": {"c3_publish_id": body["publish_id"]}}
                    return self.send(200, {"mirrored": True, "post_id": pid, "dm": "c3-bot"})
                if body["chat_id"] != CHAT:
                    return self.send(200, {"mirrored": False, "reason": "chat not declared"})
                pid = body["publish_id"]
                if pid in fake.seen and fake.mode != "nodedupe":
                    return self.send(200, dict(fake.seen[pid], duplicate=True))
                resp = {"mirrored": True, "post_id": "post-" + uuid.uuid4().hex[:8]}
                if fake.mode == "lost":
                    return self.send(200, resp)  # claims success, posts nothing
                msg = body["text"] if fake.mode != "mangled" else body["text"][:-3]
                fake.posts[resp["post_id"]] = {"id": resp["post_id"], "channel_id": "chan-1", "message": msg, "props": {"c3_publish_id": pid}}
                fake.seen[pid] = resp
                self.send(200, resp)

            def do_GET(self):
                if self.headers.get("Authorization") != "Bearer mm-token":
                    return self.send(401, {})
                if self.path.startswith("/api/v4/posts/"):
                    p = fake.posts.get(self.path.rsplit("/", 1)[1])
                    return self.send(200 if p else 404, p or {})
                if "/channels/name/" in self.path:
                    return self.send(200, {"id": "chan-1"})
                if self.path.startswith("/api/v4/channels/chan-1/posts"):
                    return self.send(200, {"order": list(fake.posts), "posts": fake.posts})
                self.send(404, {})

            def do_DELETE(self):
                fake.posts.pop(self.path.rsplit("/", 1)[1], None)
                self.send(200, {"status": "OK"})

        self.srv = HTTPServer(("127.0.0.1", 0), H)
        self.url = f"http://127.0.0.1:{self.srv.server_port}"
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()


def run(mode):
    f = Fake(mode)
    env = {"PATH": os.environ["PATH"], "C3_CHAT_PUBLISH_URL": f.url, "C3_PUBLISH_TOKEN": TOKEN, "MM_URL": f.url, "MM_TOKEN": "mm-token"}
    p = subprocess.run([sys.executable, "-I", SCRIPT, "--keep"], env=env, capture_output=True, text=True, timeout=60)
    f.srv.shutdown()
    return p


fail = 0
def expect(name, cond, extra=""):
    global fail
    print(("PASS " if cond else "FAIL ") + name + (f"\n{extra}" if not cond else ""))
    fail += 0 if cond else 1

ok = run("ok")
expect("a correct bridge passes every check", ok.returncode == 0, ok.stdout + ok.stderr)
expect("the output never contains the publish token", TOKEN not in ok.stdout + ok.stderr and "mm-token" not in ok.stdout + ok.stderr)
nc = subprocess.run([sys.executable, "-I", SCRIPT], env={"PATH": os.environ["PATH"]}, capture_output=True, text=True)
expect("without configuration it exits 2", nc.returncode == 2)
for mode, what in [("open", "a bridge that accepts any token"), ("lost", "a bridge that claims mirrored but posts nothing"),
                   ("mangled", "a bridge that alters the message"), ("nodedupe", "a bridge without dedupe"), ("nodm", "a bridge that claims the owner DM but posts nothing")]:
    r = run(mode)
    expect(f"planted defect is caught: {what}", r.returncode == 1, r.stdout + r.stderr)
print("ok" if not fail else f"{fail} failed")
sys.exit(1 if fail else 0)
