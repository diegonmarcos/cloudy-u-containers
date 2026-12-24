"""#2087 poll helpers of ntfy-bridge.py: signature, validation, vote rules, the vote handler against a fake Mattermost and relay.
Self-contained: requests, websocket and PIL are stubbed, nothing is installed and no network is touched. Run: python3 -I test-poll.py"""
import importlib.util, json, os, sys, types, unittest

sys.dont_write_bytecode = True
HERE = os.path.dirname(os.path.abspath(__file__))
TOKEN = "publish-token-not-secret"
os.environ.update({"NTFY_URL": "http://x", "TOPICS": "a", "MM_URL": "http://mm", "MM_ADMIN_EMAIL": "a@b", "MM_ADMIN_USERNAME": "admin",
                   "MM_ADMIN_PASSWORD": "pw", "C3_PUBLISH_TOKEN": TOKEN, "C3BOT_RELAY_URL": "http://relay.invalid/", "C3_POLL_URL": "http://bots/c3/poll/vote"})
for name in ("requests", "websocket", "PIL", "PIL.Image", "PIL.ImageDraw", "PIL.ImageFont"):
    sys.modules.setdefault(name, types.ModuleType(name))
for n in ("Image", "ImageDraw", "ImageFont"):
    setattr(sys.modules["PIL"], n, sys.modules["PIL." + n])
spec = importlib.util.spec_from_file_location("bridge_py", os.path.join(HERE, "ntfy-bridge.py"))
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)


class R:
    def __init__(self, code, body=None): self.status_code, self.ok, self._b = code, code < 400, body or {}
    def json(self): return self._b


class FakeMM:
    def __init__(self): self.posts = {}; self.calls = []
    def __call__(self, method, path, headers, timeout=30, **kw):
        self.calls.append((method, path))
        pid = path.split("/")[2] if path.startswith("/posts/") else None
        if method == "GET": return R(200, self.posts[pid]) if pid in self.posts else R(404)
        if method == "PUT": self.posts[pid].update(kw["json"]); return R(200, self.posts[pid])
        raise AssertionError(method + path)


def base(**kw):
    p = {"question": "[c3:abc123] Deploy?", "options": ["Approve", "Deny", "Later"]}
    p.update(kw)
    return p


class PollTests(unittest.TestCase):
    def setUp(self):
        self.mm, self.sent = FakeMM(), []
        m.mm_api = self.mm
        m._c3_bot_headers = {"Authorization": "Bearer tok-bot"}
        m.requests.post = lambda url, json=None, headers=None, timeout=0, allow_redirects=True: (self.sent.append((url, headers, json)), self.redir.append(allow_redirects), R(200))[2]
        self.redir = []
        poll = m.parse_poll(base(telegram_poll_id="tg1", chat_id="-100", thread_id=27), "q1")
        self.mm.posts["post1"] = {"id": "post1", "props": dict({"c3_publish_id": "q1"}, **m.poll_props(poll))}

    def vote(self, option, user="diego", sig=None, pid="q1"):
        return m.handle_poll_vote({"post_id": "post1", "user_name": user, "user_id": "u-" + user,
                                   "context": {"poll_id": pid, "option": option, "sig": sig or m.poll_sig(pid, option)}})

    def test_grammar_v1(self):
        p = m.parse_poll(base(multiple=True), "q9")
        self.assertEqual(sorted(p), sorted(["v", "poll_id", "telegram_poll_id", "question", "options", "multiple", "closed", "votes", "chat_id", "thread_id"]))
        self.assertEqual((p["v"], p["poll_id"], p["closed"], p["votes"], p["multiple"]), (1, "q9", False, {}, True))
        acts = m.poll_attachments(p)[0]["actions"]
        self.assertEqual([a["name"] for a in acts], p["options"])
        self.assertEqual({a["type"] for a in acts}, {"button"})   # #2243 the server rejects an action without a type
        self.assertEqual([a["integration"]["context"]["option"] for a in acts], [0, 1, 2])
        self.assertEqual(acts[0]["integration"]["url"], "http://bots/c3/poll/vote")
        self.assertTrue(m.poll_text(p).startswith("Poll: [c3:abc123] Deploy?\n1. Approve\n2. Deny"))

    def test_validation(self):
        for bad in (base(options=["one"]), base(options=list("abcdefghijk")), base(options=["a", "x" * 101]), base(question="q" * 301),
                    base(question=" "), base(multiple="yes"), base(options=["a", 5]), base(telegram_poll_id=3)):
            self.assertIsNone(m.parse_poll(bad, "q"), bad)
        self.assertIsNotNone(m.parse_poll(base(question="q" * 300, options=["x" * 100, "b"]), "q"))

    def test_single_choice_moves_and_retracts(self):
        self.assertEqual(self.vote(0)[1]["update"]["props"]["c3_poll"]["votes"], {"0": ["diego"]})
        self.assertEqual(self.vote(2)[1]["update"]["props"]["c3_poll"]["votes"], {"2": ["diego"]})
        self.assertEqual(self.vote(2)[1]["update"]["props"]["c3_poll"]["votes"], {})
        self.assertEqual([s[2]["option_ids"] for s in self.sent], [[0], [2], []])

    def test_multiple_toggles(self):
        self.mm.posts["post1"]["props"]["c3_poll"]["multiple"] = True
        self.vote(0); self.vote(1)
        self.assertEqual(self.sent[-1][2]["option_ids"], [0, 1])
        self.vote(0)
        self.assertEqual(self.sent[-1][2]["option_ids"], [1])

    def test_vote_is_forwarded_with_publish_token_and_patches_post(self):
        status, resp = self.vote(1, "anna")
        self.assertEqual(status, 200)
        url, headers, body = self.sent[0]
        self.assertEqual((url, headers["Authorization"]), ("http://relay.invalid/cloudchat/poll_answer", "Bearer " + TOKEN))
        self.assertEqual((body["poll_id"], body["telegram_poll_id"], body["option_ids"], body["from"]["username"], body["chat_id"], body["thread_id"]),
                         ("q1", "tg1", [1], "anna", "-100", 27))
        self.assertIn("2. Deny — 1 (anna)", self.mm.posts["post1"]["message"])
        self.assertEqual(self.mm.posts["post1"]["props"]["c3_poll"]["votes"], {"1": ["anna"]})
        self.assertEqual(self.mm.posts["post1"]["props"]["c3_publish_id"], "q1")
        self.assertEqual(self.redir, [False], "#2103: the vote POST never follows a redirect (the bearer stays on the relay)")

    def test_compose_relay_address_is_the_owned_mesh_record_with_its_port(self):
        # #2103 as P1a: the same relay base c3-public-api declares (build.json c3bot_feed.relay_url), never the port-less hub name
        src = open(os.path.join(HERE, "..", "compose.nix")).read()
        line = [l for l in src.splitlines() if l.strip().startswith("C3BOT_RELAY_URL")]
        self.assertEqual(len(line), 1)
        url = line[0].split('"')[1]
        canon = json.load(open(os.path.join(HERE, "..", "..", "..", "infra-api_c3-public-api", "build.json")))["c3bot_feed"]["relay_url"]
        self.assertTrue(url.startswith(canon + "/"), url)
        host_port = url.split("//", 1)[1].split("/", 1)[0]
        self.assertRegex(host_port, r"^[a-z0-9-]+\.mesh\.diegonmarcos\.com:\d+$")

    def test_compose_every_button_calls_the_address_the_bridge_binds(self):
        # #2243: network_mode host has no name "mattermost-bots": Mattermost could not call the bridge and no vote was recorded
        src = open(os.path.join(HERE, "..", "compose.nix")).read()
        self.assertRegex(src, r"C3_BIND_IP\s+= selfWgIp;")
        self.assertIn('MM_SERVICESETTINGS_ALLOWEDUNTRUSTEDINTERNALCONNECTIONS = "localhost,${selfWgIp}";', src)
        for name in ("C3_ACTION_URL", "C3_SLASH_URL", "C3_POLL_URL"):
            line = [l for l in src.splitlines() if l.strip().startswith(name + " ")]
            self.assertEqual(len(line), 1)
            self.assertIn('"http://${selfWgIp}:${toString c3Port}/c3', line[0])

    def test_bad_signature_and_unknown_poll_record_nothing(self):
        self.assertEqual(self.vote(0, sig="0" * 32)[0], 401)
        self.assertEqual(self.vote(7)[0], 404)
        self.assertEqual(self.vote(0, pid="other")[0], 404)
        self.assertEqual(self.sent, [])
        self.assertEqual(self.mm.posts["post1"]["props"]["c3_poll"]["votes"], {})

    def test_a_dead_relay_never_fails_the_vote(self):
        def boom(*a, **k): raise OSError("down")
        m.requests.post = boom
        status, resp = self.vote(0)
        self.assertEqual(status, 200)
        self.assertEqual(resp["update"]["props"]["c3_poll"]["votes"], {"0": ["diego"]})


class CheckListTests(unittest.TestCase):
    """#2243 the Telegram check list: dialog -> post -> tick -> add, stored in the post."""

    def setUp(self):
        self.mm, self.dialogs = FakeMM(), []
        def api(method, path, headers, timeout=30, **kw):
            if path == "/actions/dialogs/open":
                self.dialogs.append(kw["json"]); return R(200)
            if path.startswith("/users/"):
                return R(200, {"username": path.split("/")[2][2:]})
            if method == "POST" and path == "/posts":
                self.mm.posts["cl1"] = dict(kw["json"], id="cl1"); return R(201, {"id": "cl1"})
            return self.mm(method, path, headers, timeout, **kw)
        m.mm_api = api
        m._admin_headers = {"Authorization": "Bearer tok-admin"}

    def create(self, **sub):
        resp = m.handle_checklist_command({"channel_id": ["ch1"], "user_id": ["u-ann"], "trigger_id": ["t1"], "text": ["checklist Release"]})
        self.assertEqual(resp, {})
        d = self.dialogs[-1]["dialog"]
        self.assertEqual(d["elements"][0]["default"], "Release")
        submission = dict({"title": "Release", "tasks": "build\n\n ship ", "others_mark": True, "others_add": False}, **sub)
        return m.handle_checklist_submit({"callback_id": d["callback_id"], "state": d["state"], "user_id": "u-ann", "submission": submission})

    def press(self, action, user):
        ctx = [a for a in self.mm.posts["cl1"]["props"]["attachments"][0]["actions"] if a["id"] == action][0]["integration"]["context"]
        return m.handle_checklist_tick({"post_id": "cl1", "user_name": user, "user_id": "u-" + user, "trigger_id": "t2", "context": ctx})

    def tasks(self):
        return self.mm.posts["cl1"]["props"]["c3_checklist"]["tasks"]

    def test_create_tick_untick(self):
        self.assertEqual(self.create(), (200, {}))
        self.assertEqual([(t["id"], t["text"], t["done_by"]) for t in self.tasks()], [(1, "build", None), (2, "ship", None)])
        self.assertEqual(self.press("task2", "bob")[0], 200)
        self.assertEqual((self.tasks()[1]["done_by"], self.tasks()[0]["done_by"]), ("bob", None))
        self.assertIn("\u2611 ship \u2014 bob", self.mm.posts["cl1"]["message"])
        self.press("task2", "ann")
        self.assertIsNone(self.tasks()[1]["done_by"])

    def test_a_list_made_in_a_thread_is_posted_in_it(self):
        m.handle_checklist_command({"channel_id": ["ch1"], "root_id": ["root9"], "user_id": ["u-ann"], "trigger_id": ["t9"], "text": ["checklist"]})
        d = self.dialogs[-1]["dialog"]
        m.handle_checklist_submit({"callback_id": d["callback_id"], "state": d["state"], "user_id": "u-ann", "submission": {"title": "T", "tasks": "a"}})
        self.assertEqual((self.mm.posts["cl1"]["channel_id"], self.mm.posts["cl1"]["root_id"]), ("ch1", "root9"))

    def test_permissions_and_adding(self):
        self.create(others_mark=False)
        self.assertIn("ephemeral_text", self.press("task1", "bob")[1])
        self.assertIn("ephemeral_text", self.press("addtask", "bob")[1])
        self.assertEqual(self.press("addtask", "ann"), (200, {}))
        d = self.dialogs[-1]["dialog"]
        payload = {"callback_id": d["callback_id"], "state": d["state"], "user_id": "u-ann", "submission": {"tasks": "announce"}}
        self.assertEqual(m.handle_checklist_submit(payload), (200, {}))
        self.assertEqual([(t["id"], t["text"]) for t in self.tasks()][-1], (3, "announce"))
        self.assertEqual(m.handle_checklist_submit(dict(payload, user_id="u-bob"))[0], 401)

    def test_validation_and_forgery(self):
        self.assertIn("title", self.create(title=" ")[1]["errors"])
        self.assertIn("tasks", self.create(tasks=" ")[1]["errors"])
        self.assertIn("tasks", self.create(tasks="\n".join(["a"] * 31))[1]["errors"])
        self.assertNotIn("cl1", self.mm.posts)
        self.create()
        self.assertEqual(m.handle_checklist_tick({"post_id": "cl1", "user_name": "x", "user_id": "u", "context": {"cid": "no", "task": 1, "sig": "0" * 32}})[0], 401)


if __name__ == "__main__":
    unittest.main()
