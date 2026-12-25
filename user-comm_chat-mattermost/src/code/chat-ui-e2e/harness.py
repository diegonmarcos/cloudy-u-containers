#!/usr/bin/env python3
"""#2339 e2e harness for a throwaway Mattermost of the pinned version. `serve`: the REAL vote / check list handlers of ntfy-bridge.py
behind HTTP, plus a stand-in for the relay that records what a vote forwards. `seed`: the declared channel tree (the shared fixture)
as mm-provision.py files it, unread posts, a poll and a check list. Test credentials only."""
import http.server, importlib.util, json, os, sys, time, types, urllib.parse

HERE = os.path.dirname(os.path.abspath(__file__))
CODE = os.path.join(HERE, "..")
MM = "http://localhost:8065"
HOOK = "http://localhost:8899"
PASSWORD = "Test-Passw0rd-1"
ANSWERS = os.path.join(HERE, "poll-answers.json")
os.environ.update({"NTFY_URL": "http://x", "TOPICS": "a", "MM_URL": MM, "MM_ADMIN_EMAIL": "admin@example.invalid",
                   "MM_ADMIN_USERNAME": "admin", "MM_ADMIN_PASSWORD": PASSWORD, "C3_PUBLISH_TOKEN": "e2e-token",
                   "C3BOT_RELAY_URL": HOOK, "C3_POLL_URL": HOOK + "/c3/poll/vote", "C3_SLASH_URL": HOOK + "/c3"})
for name in ("websocket", "PIL", "PIL.Image", "PIL.ImageDraw", "PIL.ImageFont"):
    sys.modules.setdefault(name, types.ModuleType(name))
for n in ("Image", "ImageDraw", "ImageFont"):
    setattr(sys.modules["PIL"], n, sys.modules["PIL." + n])


def load(name, file):
    spec = importlib.util.spec_from_file_location(name, os.path.join(CODE, file))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


bridge = load("bridge_py", "ntfy-bridge.py")
provision = load("provision_py", "mm-provision.py")


def call(method, path, token=None, body=None, ok=(200, 201)):
    r = bridge.requests.request(method, f"{MM}/api/v4{path}", json=body, timeout=30, headers={"Authorization": f"Bearer {token}"} if token else {})
    if r.status_code not in ok:
        raise SystemExit(f"{method} {path}: {r.status_code} {r.text[:300]}")
    return r


def login(user):
    r = call("POST", "/users/login", body={"login_id": user, "password": PASSWORD})
    return r.headers["Token"], r.json()["id"]


def serve():
    class Handler(http.server.BaseHTTPRequestHandler):
        def do_POST(self):
            raw = self.rfile.read(int(self.headers.get("Content-Length") or 0)).decode()
            if not bridge._admin_headers:
                token, _ = login("admin")
                bridge._admin_headers = bridge._c3_bot_headers = {"Authorization": f"Bearer {token}"}
            if self.path == "/cloudchat/poll_answer":
                with open(ANSWERS, "a") as f:
                    f.write(raw + "\n")
                status, out = 200, {}
            elif self.path == "/c3/poll/vote":
                status, out = bridge.handle_poll_vote(json.loads(raw))
            elif self.path == "/c3/checklist/tick":
                status, out = bridge.handle_checklist_tick(json.loads(raw))
            elif self.path == "/c3/checklist/submit":
                status, out = bridge.handle_checklist_submit(json.loads(raw))
            else:
                status, out = 200, bridge.handle_checklist_command(urllib.parse.parse_qs(raw))
            data = json.dumps(out).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

    http.server.ThreadingHTTPServer(("localhost", 8899), Handler).serve_forever()


def seed():
    call("POST", "/users", body={"email": "admin@example.invalid", "username": "admin", "password": PASSWORD}, ok=(201, 400))
    admin, admin_id = login("admin")
    loaded = [p["id"] for p in call("GET", "/plugins/webapp", admin).json()]
    if "cloud-chat-ui" not in loaded:
        raise SystemExit(f"the cloud-chat-ui plugin is not active: {loaded}")
    bob_id = call("POST", "/users", admin, {"email": "bob@example.invalid", "username": "bob", "password": PASSWORD}).json()["id"]
    team = call("POST", "/teams", admin, {"name": "main", "display_name": "Main", "type": "O"}).json()["id"]
    call("POST", f"/teams/{team}/members", admin, {"team_id": team, "user_id": bob_id})
    bob, _ = login("bob")
    with open(os.path.join(CODE, "arm64/cloud-chat-ui/webapp/test/tree_fixture.json")) as f:
        fixture = json.load(f)
    tree = fixture["tree"]
    slugs = [c["slug"] for c in fixture["cases"] if c.get("slug") and c.get("path")]
    slugs += ["c3-stores-2-build-gha", "c3-stores-1-src-commits", "c3-bot-2-questions", "c3-infra-host-oci-apps"]
    ids, by_node = {}, {}
    for slug in dict.fromkeys(slugs):
        ch = call("POST", "/channels", admin, {"team_id": team, "name": slug, "type": "O", "display_name": provision.tree_display(slug, tree) or slug,
                                               "purpose": f"Purpose of {slug}"}).json()
        ids[slug] = ch["id"]
        call("POST", f"/channels/{ch['id']}/members", admin, {"user_id": bob_id})
        hit = provision.tree_place(slug, tree)
        if hit:
            by_node.setdefault(hit[0][-1]["id"], []).append(ch["id"])
    for node, name in provision.tree_categories(tree).items():
        if node in by_node:
            call("POST", f"/users/{admin_id}/teams/{team}/channels/categories", admin,
                 {"user_id": admin_id, "team_id": team, "display_name": name, "type": "custom", "channel_ids": by_node[node]})
    feeds = {"v": 1, "feeds": {"c3-stores-2-build-gha": ["https://feeds.example.invalid/ci_gha.atom", "https://feeds.example.invalid/second.atom"]}}
    prefs = dict(provision.tree_preference_values(tree), **provision.tree_preference_values(feeds, name="channel_feeds"))
    prefs = [{"user_id": admin_id, "category": "cloud_chat", "name": k, "value": v} for k, v in prefs.items()]
    prefs += [{"user_id": admin_id, "category": c, "name": n, "value": v} for c, n, v in (
        ("tutorial_step", admin_id, "999"), ("onboarding_task_list", "onboarding_task_list_show", "false"),
        ("onboarding_task_list", "onboarding_task_list_open", "false"), ("recommended_next_steps", "hide", "true"),
        ("display_settings", "use_military_time", "true"))]
    call("PUT", f"/users/{admin_id}/preferences", admin, prefs)

    def post(channel, message, token=bob, **extra):
        return call("POST", "/posts", token, dict({"channel_id": ids[channel], "message": message}, **extra)).json()

    # #2082 a group of two topics, as Add a Group and New Topic file them
    for order, (topic, label) in enumerate((("general", "General"), ("alerts", "Alerts")), 1):
        marker = "cloud-chat-group:" + json.dumps({"v": 1, "g": "ops", "gn": "Ops", "t": topic, "l": label, "o": order, "i": "", "pin": order == 1, "gen": order == 1, "ca": False}, separators=(",", ":"))
        ch = call("POST", "/channels", admin, {"team_id": team, "name": f"ops--{topic}", "type": "O", "display_name": label, "purpose": marker}).json()
        ids[f"ops--{topic}"] = ch["id"]
        call("POST", f"/channels/{ch['id']}/members", admin, {"user_id": bob_id})
        call("POST", "/posts", bob, {"channel_id": ch["id"], "message": f"from the {topic} topic"})

    post("c3-stores-2-build-gha", "**ALERT**\n**Ship failed** run 1")
    post("c3-stores-2-build-gha", "**Ship failed** run 2 @admin")
    post("c3-stores-1-src-commits", "pushed: all ok")
    post("c3-infra-host-oci-apps", "disk warning 85%")
    poll = bridge.parse_poll({"question": "Deploy now?", "options": ["Approve", "Deny", "Later"]}, "e2e-poll")
    post("c3-bot-2-questions", bridge.poll_text(poll), admin, props=bridge.poll_props(poll))
    cl = {"v": 1, "cid": "e2e-list", "title": "Release", "created_by": "admin", "others_mark": True, "others_add": True,
          "tasks": [{"id": 1, "text": "build", "done_by": None, "done_at": None}, {"id": 2, "text": "ship", "done_by": None, "done_at": None}]}
    post("c3-bot-2-questions", bridge.check_text(cl), admin, props=bridge.check_props(cl))
    # the admin has read nothing since: the posts above from bob are unread
    time.sleep(1)


if __name__ == "__main__":
    {"serve": serve, "seed": seed}[sys.argv[1]]()
