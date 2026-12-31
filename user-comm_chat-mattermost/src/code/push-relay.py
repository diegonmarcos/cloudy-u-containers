"""#2498 the Mattermost push proxy of the fleet (EmailSettings.PushNotificationServer). Stdlib only, no secrets.

Mattermost posts every push here. A device registered as "fleet_ntfy:<topic>" (Cloud Inbox) is published to that topic of the
fleet ntfy. Every other device (the Mattermost fork's FCM token) is forwarded unchanged to the upstream push server the
server used before, so its notifications keep working.
"""
import json, os, re, sys, urllib.error, urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

PLATFORM = "fleet_ntfy"
# The topic shape the app generates: this relay can publish to nothing else (never to an alert topic).
TOPIC = re.compile(r"up[A-Za-z0-9]{40}")
FIELDS = ("type", "message", "sender_name", "channel_name", "channel_id", "post_id", "root_id", "team_id", "badge")
MAX_TEXT = 1000
MAX_BODY = 64 * 1024
PATHS = ("/api/v1/send_push", "/api/v1/ack")


def http_post(url, body, timeout=15):
    req = urllib.request.Request(url, data=body, headers={"Content-Type": "application/json"}, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, r.read()
    except urllib.error.HTTPError as e:
        return e.code, e.read()


def reply(status, error=""):
    return 200, json.dumps({"status": status, "error": error} if error else {"status": status}).encode()


def relay(path, body, ntfy_url, upstream, post=http_post):
    """(HTTP status, response bytes) for one request of the Mattermost server."""
    try:
        push = json.loads(body)
        platform = push.get("platform", "")
    except (ValueError, AttributeError):
        return 400, b'{"status":"FAIL","error":"bad request"}'
    try:
        if platform != PLATFORM:
            return post(upstream.rstrip("/") + path, body)
        if path != "/api/v1/send_push":
            return reply("OK")
        topic = str(push.get("device_id", ""))
        if not TOPIC.fullmatch(topic):
            return reply("REMOVE")
        data = {k: push[k] for k in FIELDS if push.get(k) not in (None, "")}
        if "message" in data:
            data["message"] = str(data["message"])[:MAX_TEXT]
        status, _ = post(ntfy_url.rstrip("/") + "/", json.dumps({"topic": topic, "message": json.dumps(data)}).encode())
        return reply("OK") if status == 200 else reply("FAIL", "ntfy answered %d" % status)
    except OSError as e:
        return reply("FAIL", type(e).__name__)


class Handler(BaseHTTPRequestHandler):
    def do_POST(self):
        length = int(self.headers.get("Content-Length") or 0)
        if self.path not in PATHS or not 0 < length <= MAX_BODY:
            self.send_response(404 if self.path not in PATHS else 413)
            self.end_headers()
            return
        status, body = relay(self.path, self.rfile.read(length), os.environ["NTFY_URL"], os.environ["PUSH_UPSTREAM_URL"])
        if status != 200 or b'"FAIL"' in body:
            sys.stderr.write("push-relay: %s answered %d %s\n" % (self.path, status, body[:200]))
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, fmt, *args):
        pass


if __name__ == "__main__":
    ThreadingHTTPServer((os.environ["C3_BIND_IP"], int(os.environ["PUSH_PORT"])), Handler).serve_forever()
