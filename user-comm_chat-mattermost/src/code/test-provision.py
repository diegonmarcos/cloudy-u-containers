"""#2163 mm-provision.py against a stateful fake Mattermost: alert channels (create, restore archived, three categories, legacy NTFY
removed), hidden channels (General group out: town-square marked, off-topic archived), the retired bot, the agent bots (bot, DM, group
channel, Agents category, the reply through the Telegram backend), and idempotence (a settled system gets zero writes).
Self-contained: requests and websocket are stubbed, nothing is installed, no network. Run: python3 -I test-provision.py"""
import importlib.util, json, os, re, sys, types, unittest

sys.dont_write_bytecode = True
HERE = os.path.dirname(os.path.abspath(__file__))
sys.modules.setdefault("requests", types.ModuleType("requests"))
spec = importlib.util.spec_from_file_location("provision", os.path.join(HERE, "mm-provision.py"))
P = importlib.util.module_from_spec(spec)
spec.loader.exec_module(P)

CHAT = json.load(open(os.path.join(HERE, "..", "..", "build.json")))
CFG = {"alert_groups": CHAT["alert_groups"], "hidden_channels": CHAT["hidden_channels"], "agent_bots": CHAT["agent_bots"],
       "chat_groups": CHAT["chat_groups"], "sidebar": CHAT["sidebar_categories"], "alert_url": "", "bridge_topics": ["deploy_dagu", "health_targets"]}
ROWS = [
    {"id": "infra:deploy_dagu", "section": "infra", "kind": "infra", "name": "deploy_dagu", "label": "Dagu", "topic": "deploy_dagu"},
    {"id": "infra:health_targets", "section": "infra", "kind": "infra", "name": "health_targets", "label": "Targets", "topic": "health_targets"},
    {"id": "infra:dev_commits", "section": "infra", "kind": "infra", "name": "dev_commits", "label": "Commits", "topic": "dev_commits"},
    {"id": "site:example-com", "section": "websites", "kind": "website", "name": "example-com", "label": "example.com", "topic": "al-web-example-com-0123456789abcdef0123"},
    {"id": "svc:alerts-api", "section": "websites", "kind": "web-service", "name": "alerts-api", "label": "alerts-api", "topic": "al-svc-alerts-api-aaaaaaaaaaaaaaaaaaaa"},
    {"id": "app:cloud-chat", "section": "apps", "kind": "app", "name": "cloud-chat", "label": "cloud-chat", "topic": "al-app-cloud-chat-bbbbbbbbbbbbbbbbbbbb"},
]
OWNER = "u-owner"


class R:
    def __init__(self, code, body=None, headers=None):
        self.status_code, self.ok, self._b, self.headers, self.text = code, code < 400, body, headers or {}, json.dumps(body)[:200] if body is not None else ""
    def json(self): return self._b
    def raise_for_status(self):
        if not self.ok: raise RuntimeError(self.status_code)


class FakeMM:
    def __init__(self):
        self.n = 0
        self.users = {"diego": OWNER, "claude-haiku-ai": "u-haiku", "ollama-14bq8-ai": "u-ollama", "c3-bot": "u-c3"}
        self.bots = {"u-ollama": {"delete_at": 0}, "u-c3": {"delete_at": 0}}
        self.channels = {}
        self.by_name = {}
        self.cats = {OWNER: [], "u-haiku": []}
        self.order = {OWNER: [], "u-haiku": []}
        self.prefs = {}
        self.cprefs = {}
        self.tokens = {}
        self.posts = []
        self.calls = []
        self.members = {}
        self.add_channel("town-square", "Town Square", "x\ncloud-chat-group:" + json.dumps({"v": 1, "g": "general", "gn": "General", "t": "town-square", "l": "Town Square", "o": 1, "i": "", "pin": True, "gen": True, "ca": True}))
        self.add_channel("off-topic", "Off-Topic", "Non-work banter")
        for t in ("deploy_dagu", "health_targets"):
            self.add_channel(t, t, "Mirrored from ntfy topic: " + t)
        self.add_channel("dev_commits", "dev_commits", "Mirrored from ntfy topic: dev_commits", deleted=True)     # archived by hand earlier
        self.members[self.by_name["off-topic"]["id"]] = {OWNER, "u-haiku"}
        for uid in (OWNER, "u-haiku"):
            self.cats[uid] = [self.cat(uid, "Favorites", "favorites", []), self.cat(uid, "AGENTS", "custom", []),
                              self.cat(uid, "NTFY", "custom", [self.by_name["deploy_dagu"]["id"], self.by_name["health_targets"]["id"]]),
                              self.cat(uid, "Channels", "channels", [self.by_name["town-square"]["id"], self.by_name["off-topic"]["id"]]),
                              self.cat(uid, "Direct Messages", "direct_messages", [])]
            self.order[uid] = [c["id"] for c in self.cats[uid]]

    def nid(self, p): self.n += 1; return f"{p}{self.n}"
    def cat(self, uid, name, typ, ids): return {"id": self.nid("cat"), "user_id": uid, "team_id": "t1", "display_name": name, "type": typ, "channel_ids": list(ids), "sorting": "alpha" if typ == "custom" else ""}
    def add_channel(self, name, display, purpose, deleted=False, typ="O"):
        c = {"id": self.nid("ch"), "name": name, "display_name": display, "purpose": purpose, "delete_at": 1 if deleted else 0, "type": typ}
        self.channels[c["id"]] = c
        self.by_name[name] = c
        return c

    def writes(self): return [c for c in self.calls if c[0] != "GET"]

    def __call__(self, method, path, headers, timeout=30, **kw):
        self.calls.append((method, path))
        j = kw.get("json")
        path_only = path.split("?")[0]
        m = lambda rx: re.fullmatch(rx, path_only)
        if method == "GET" and path_only == "/users/me": return R(200, {"id": OWNER})
        if method == "GET" and path_only == "/teams": return R(200, [{"id": "t1"}])
        if method == "GET" and (x := m(r"/users/username/(.+)")): return R(200, {"id": self.users[x.group(1)]}) if x.group(1) in self.users else R(404)
        if method == "GET" and path_only == "/teams/t1/channels":
            return R(200, [c for c in self.channels.values() if not c["delete_at"] and c["type"] == "O"] if "page=0" in path else [])
        if method == "GET" and path_only == "/teams/t1/channels/deleted":
            return R(200, [c for c in self.channels.values() if c["delete_at"]] if "page=0" in path else [])
        if method == "GET" and (x := m(r"/teams/t1/channels/name/(.+)")):
            c = self.by_name.get(x.group(1)); return R(200, c) if c else R(404)
        if method == "POST" and (x := m(r"/channels/(.+)/restore")): self.channels[x.group(1)]["delete_at"] = 0; return R(200, self.channels[x.group(1)])
        if method == "POST" and path_only == "/channels":
            if j["name"] in self.by_name: return R(400)
            return R(201, self.add_channel(j["name"], j["display_name"], j["purpose"]))
        if method == "POST" and (x := m(r"/channels/(.+)/members")): self.members.setdefault(x.group(1), set()).add(j["user_id"]); return R(201, {})
        if method == "PUT" and (x := m(r"/channels/(.+)/patch")):
            c = self.channels[x.group(1)]
            if "name" in j and j["name"] != c["name"]:
                if j["name"] in self.by_name and not self.by_name[j["name"]]["delete_at"]: return R(400, {"id": "store.sql_channel.save_channel.exists.app_error"})
                self.by_name.pop(c["name"], None); self.by_name[j["name"]] = c
            c.update(j); return R(200, c)
        if method == "GET" and (x := m(r"/channels/(.+)/members/(.+)")): return R(200, {}) if x.group(2) in self.members.get(x.group(1), set()) else R(404)
        if method == "DELETE" and (x := m(r"/channels/(.+)/members/(.+)")): self.members.get(x.group(1), set()).discard(x.group(2)); return R(200, {})
        if method == "DELETE" and (x := m(r"/channels/(.+)")): self.channels[x.group(1)]["delete_at"] = 5; return R(200, {})
        if method == "GET" and (x := m(r"/bots/(.+)")): return R(200, self.bots[x.group(1)]) if x.group(1) in self.bots else R(404)
        if method == "POST" and (x := m(r"/bots/(.+)/disable")): self.bots[x.group(1)]["delete_at"] = 9; return R(200, {})
        if method == "POST" and (x := m(r"/bots/(.+)/enable")): self.bots[x.group(1)]["delete_at"] = 0; return R(200, {})
        if method == "POST" and path_only == "/bots":
            uid = self.nid("ub"); self.users[j["username"]] = uid; self.bots[uid] = {"delete_at": 0}; return R(201, {"user_id": uid})
        if method == "POST" and (x := m(r"/teams/t1/members")): return R(201, {})
        if method == "POST" and path_only == "/channels/direct":
            name = "__".join(sorted(j)); c = self.by_name.get(name)
            if c is None:                                    # a new DM lands in the owner's Direct Messages category, like the server does
                c = self.add_channel(name, name, "", typ="D")
                for cat in self.cats[OWNER]:
                    if cat["type"] == "direct_messages": cat["channel_ids"].append(c["id"])
            return R(201, c)
        if method == "GET" and (x := m(r"/users/(.+)/preferences/direct_channel_show/name/(.+)")):
            v = self.prefs.get(x.group(2)); return R(200, {"value": v}) if v else R(404)
        if method == "PUT" and (x := m(r"/users/(.+)/preferences")):
            for p in j:
                assert len(p["value"]) <= 2000, "Mattermost refuses a preference value over 2000 runes"
                self.prefs[p["name"]] = p["value"]; self.cprefs[(x.group(1), p["category"], p["name"])] = p["value"]
            return R(200, {})
        if method == "POST" and (x := m(r"/users/(.+)/preferences/delete")):
            for p in j: self.cprefs.pop((x.group(1), p["category"], p["name"]), None)
            return R(200, {})
        if method == "GET" and (x := m(r"/users/([^/]+)/preferences")):
            have = [{"user_id": u, "category": c, "name": n, "value": v} for (u, c, n), v in self.cprefs.items() if u == x.group(1)]
            return R(200, have or None)          # the server answers null, not [], for a user with no preference
        if method == "GET" and (x := m(r"/users/(.+)/preferences/([a-z_]+)")):
            return R(200, [{"user_id": x.group(1), "category": x.group(2), "name": n, "value": v} for (u, c, n), v in self.cprefs.items() if u == x.group(1) and c == x.group(2)])
        if method == "GET" and (x := m(r"/users/(.+)/tokens")): return R(200, [{"id": t, "description": d} for t, d in self.tokens.items()])
        if method == "POST" and (x := m(r"/users/(.+)/tokens")): t = self.nid("tok"); self.tokens[t] = j["description"]; return R(200, {"token": "secret-" + t, "id": t})
        if method == "POST" and path_only == "/users/tokens/revoke": self.tokens.pop(j["token_id"], None); return R(200, {})
        if method == "GET" and (x := m(r"/channels/(.+)/posts")):
            found = {p.get("id", str(i)): p for i, p in enumerate(self.posts) if p["channel_id"] == x.group(1)}
            return R(200, {"order": list(found), "posts": found})
        if method == "GET" and (x := m(r"/posts/(.+)/thread")):
            found = {p["id"]: p for p in self.posts if x.group(1) in (p.get("id"), p.get("root_id"))}
            return R(200, {"order": list(found), "posts": found})
        if method == "POST" and path_only == "/posts": self.posts.append(j); return R(201, {})
        if method == "GET" and path_only == "/users": return R(200, [{"id": u, "username": n, "is_bot": u in self.bots} for n, u in self.users.items()] if "page=0" in path else [])
        if method == "GET" and (x := m(r"/users/(.+)/teams/t1/channels")): return R(200, [c for c in self.channels.values() if not c["delete_at"]])   # what the user can still see (no archived channel)
        if method == "GET" and (x := m(r"/users/(.+)/teams/t1/channels/categories")):
            uid = x.group(1); return R(200, {"order": self.order[uid], "categories": self.cats[uid]})
        if method == "PUT" and (x := m(r"/users/(.+)/teams/t1/channels/categories")):
            for c in j:
                for i, cur in enumerate(self.cats[x.group(1)]):
                    if cur["id"] == c["id"]: self.cats[x.group(1)][i] = c
            return R(200, j)
        if method == "PUT" and (x := m(r"/users/(.+)/teams/t1/channels/categories/order")): self.order[x.group(1)] = j; return R(200, j)
        if method == "PUT" and (x := m(r"/users/(.+)/teams/t1/channels/categories/(.+)")):
            for i, cur in enumerate(self.cats[x.group(1)]):
                if cur["id"] == x.group(2): self.cats[x.group(1)][i] = j
            return R(200, j)
        if method == "POST" and (x := m(r"/users/(.+)/teams/t1/channels/categories")):
            c = self.cat(x.group(1), j["display_name"], j.get("type", "custom"), j["channel_ids"]); self.cats[x.group(1)].append(c); self.order[x.group(1)].append(c["id"]); return R(201, c)
        if method == "DELETE" and (x := m(r"/users/(.+)/teams/t1/channels/categories/(.+)")):
            self.cats[x.group(1)] = [c for c in self.cats[x.group(1)] if c["id"] != x.group(2)]
            self.order[x.group(1)] = [i for i in self.order[x.group(1)] if i != x.group(2)]; return R(200, {})
        if method == "POST" and (x := m(r"/users/(.+)/typing")): return R(200, {})
        raise AssertionError(f"unexpected {method} {path}")


def build():
    fake = FakeMM()
    mm = P.MM("http://mm", "diego", "pw", call=fake)
    mm.token = "t"
    prov = P.Provisioner(mm, CFG)
    prov.bootstrap()
    agents = P.AgentBots(prov, CFG, None)
    return fake, prov, agents


class Provision(unittest.TestCase):
    def test_first_pass_and_idempotence(self):
        fake, prov, agents = build()
        w1 = P.run_once(prov, CFG, ROWS, agents)
        self.assertGreater(w1, 5)
        for uid in (OWNER, "u-haiku"):
            names = [c["display_name"] for c in fake.cats[uid]]
            for g in ("Infra", "Websites", "Apps"):
                self.assertEqual(names.count(g), 1, f"{g} exists once")
            ids = {c["display_name"]: [fake.channels[i]["name"] for i in c["channel_ids"]] for c in fake.cats[uid]}
            # deploy_dagu / health_targets sit in a category the user already has (the old NTFY seeding): the rule leaves them
            self.assertEqual(sorted(ids["NTFY"]), ["deploy_dagu", "health_targets"])
            self.assertEqual(ids["Infra"], ["dev_commits"], "the unfiled channel is filed")
            self.assertEqual(sorted(ids["Websites"]), ["site-example-com", "svc-alerts-api"])
            self.assertEqual(ids["Apps"], ["app-cloud-chat"])
            self.assertEqual(ids["Channels"], ["town-square"] if uid == OWNER else ["town-square", "off-topic"],
                             "the owner left the archived off-topic; other users and undeclared channels stay where they are")
        self.assertEqual([c["display_name"] for c in fake.cats[OWNER]][:5], ["Favorites", "AGENTS", "NTFY", "Channels", "Direct Messages"], "existing order untouched")
        self.assertEqual(fake.by_name["dev_commits"]["delete_at"], 0, "an archived declared channel is restored, not recreated")
        self.assertEqual(len([c for c in fake.channels.values() if c["name"] == "dev_commits"]), 1)
        self.assertIn("Alert channel (website)", fake.by_name["site-example-com"]["purpose"])
        self.assertNotIn("al-web-example-com-0123456789abcdef0123", json.dumps(fake.channels), "a keyed topic never lands in a channel")
        w2 = P.run_once(prov, CFG, ROWS, agents)
        self.assertEqual(w2, 0, f"a settled system gets zero writes, got {[c for c in fake.writes()][-w2:]}")

    def cat_of(self, fake, uid, name):
        return next(c["display_name"] for c in fake.cats[uid] if fake.by_name[name]["id"] in c["channel_ids"])

    def test_a_new_channel_is_filed(self):
        fake, prov, agents = build()
        P.run_once(prov, CFG, ROWS, agents)
        more = ROWS + [{"id": "app:cloud-new", "section": "apps", "kind": "app", "name": "cloud-new", "label": "cloud-new", "topic": "al-app-cloud-new-cccccccccccccccccccc"}]
        P.run_once(prov, CFG, more, agents)
        self.assertEqual(self.cat_of(fake, OWNER, "app-cloud-new"), "Apps")

    def test_a_manual_move_survives_two_runs(self):
        fake, prov, agents = build()
        P.run_once(prov, CFG, ROWS, agents)
        mine = fake.cat(OWNER, "Mine", "custom", [])
        fake.cats[OWNER].append(mine); fake.order[OWNER].append(mine["id"])
        cid = fake.by_name["app-cloud-chat"]["id"]
        for c in fake.cats[OWNER]:
            c["channel_ids"] = [i for i in c["channel_ids"] if i != cid]
        mine["channel_ids"].append(cid)
        order = list(fake.order[OWNER]); sorting = {c["id"]: c["sorting"] for c in fake.cats[OWNER]}
        for _ in range(2):
            self.assertEqual(P.run_once(prov, CFG, ROWS, agents), 0)
            self.assertEqual(self.cat_of(fake, OWNER, "app-cloud-chat"), "Mine", "the owner's move stays")
        self.assertEqual(fake.order[OWNER], order, "category order untouched")
        self.assertEqual({c["id"]: c["sorting"] for c in fake.cats[OWNER]}, sorting)

    def test_a_section_change_follows_only_an_untouched_channel(self):
        fake, prov, agents = build()
        P.run_once(prov, CFG, ROWS, agents)
        mine = fake.cat(OWNER, "Mine", "custom", [])
        fake.cats[OWNER].append(mine); fake.order[OWNER].append(mine["id"])
        moved = fake.by_name["svc-alerts-api"]["id"]          # the owner files this one by hand
        for c in fake.cats[OWNER]:
            c["channel_ids"] = [i for i in c["channel_ids"] if i != moved]
        mine["channel_ids"].append(moved)
        changed = [dict(r, section="apps") if r["id"] in ("svc:alerts-api", "site:example-com") else r for r in ROWS]
        P.run_once(prov, CFG, changed, agents)
        self.assertEqual(self.cat_of(fake, OWNER, "site-example-com"), "Apps", "an untouched channel follows its new section")
        self.assertEqual(self.cat_of(fake, OWNER, "svc-alerts-api"), "Mine", "a channel the owner moved does not")
        self.assertEqual(P.run_once(prov, CFG, changed, agents), 0)

    def test_the_reset_previews_before_it_applies(self):
        fake, prov, agents = build()
        P.run_once(prov, CFG, ROWS, agents)
        ntfy = next(c for c in fake.cats[OWNER] if c["display_name"] == "NTFY")
        self.assertEqual(len(ntfy["channel_ids"]), 2)
        cfg = dict(CFG, sidebar_reset={"mode": "apply", "id": "r1"})
        before = json.dumps(fake.cats[OWNER], sort_keys=True)
        catw = lambda: [c for c in fake.writes() if "categories" in c[1]]
        n = len(catw())
        P.run_once(prov, cfg, ROWS, agents)                   # apply asked, never previewed: it previews
        self.assertEqual(json.dumps(fake.cats[OWNER], sort_keys=True), before, "the preview writes nothing")
        self.assertEqual(len(catw()), n, "no category write during the preview")
        self.assertEqual(sorted(v[1] for v in prov.state["preview"][OWNER].values()), ["Infra", "Infra"], "it lists the moves")
        P.run_once(prov, cfg, ROWS, agents)                   # second run: applies
        self.assertEqual(self.cat_of(fake, OWNER, "deploy_dagu"), "Infra")
        self.assertEqual(self.cat_of(fake, OWNER, "health_targets"), "Infra")
        self.assertEqual(fake.by_name["deploy_dagu"]["delete_at"], 0, "nothing archived or lost")
        P.run_once(prov, cfg, ROWS, agents)                   # the emptied NTFY category is removed here
        self.assertNotIn("NTFY", [c["display_name"] for c in fake.cats[OWNER]])
        w = len(catw())
        P.run_once(prov, cfg, ROWS, agents); P.run_once(prov, cfg, ROWS, agents)
        self.assertEqual(len(catw()), w, "one apply per reset id")

    def test_topics_owned_by_the_mirror_exclude_the_bridge_topics(self):
        fake, prov, agents = build()
        P.run_once(prov, CFG, ROWS, None)
        self.assertEqual(sorted(prov.topic_to_channel.values()), ["app-cloud-chat", "dev_commits", "site-example-com", "svc-alerts-api"])
        self.assertNotIn("deploy_dagu", prov.topic_to_channel, "the bridge keeps its own topics, nothing is posted twice")

    def test_no_catalogue_changes_no_channel_or_category(self):
        fake, prov, agents = build()
        before = json.dumps([fake.cats, fake.order], sort_keys=True)
        P.run_once(prov, CFG, None, None)
        self.assertEqual(before.count("Infra"), 0)
        self.assertEqual(json.dumps([fake.cats, fake.order], sort_keys=True).count("Websites"), 0, "an unreachable catalogue never archives or reshuffles")

    def test_general_group_hidden(self):
        fake, prov, agents = build()
        P.run_once(prov, CFG, ROWS, None)
        ts = fake.by_name["town-square"]
        self.assertEqual(ts["delete_at"], 0, "town-square is never archived")
        self.assertTrue(ts["purpose"].endswith("cloud-chat-hidden:1"))
        self.assertNotIn("cloud-chat-group:", ts["purpose"], "the stale catch-all General marker is stripped")
        self.assertTrue(ts["purpose"].startswith("x"), "the purpose text is kept")
        off = fake.by_name["off-topic"]
        self.assertNotEqual(off["delete_at"], 0, "off-topic is archived (history stays)")

    def test_retired_bot_disabled_never_deleted_and_dm_closed(self):
        fake, prov, agents = build()
        P.run_once(prov, CFG, ROWS, agents)
        self.assertNotEqual(fake.bots["u-ollama"]["delete_at"], 0)
        self.assertIn("u-ollama", fake.users.values(), "the account is kept")
        self.assertEqual(fake.prefs.get("u-ollama"), "false", "the DM is closed (history kept)")
        self.assertEqual(fake.bots["u-c3"]["delete_at"], 0, "c3-bot stays")

    def sidebar_writes(self, fake):
        return [c for c in fake.writes() if c[0] in ("PUT", "DELETE")]

    def owner_cat(self, fake, typ):
        return next(c for c in fake.cats[OWNER] if c["type"] == typ)

    def test_retired_dm_leaves_the_direct_messages_list(self):
        fake, prov, agents = build()
        P.run_once(prov, CFG, ROWS, agents)
        dm = fake.by_name["u-ollama__u-owner"]["id"] if "u-ollama__u-owner" in fake.by_name else fake.by_name["u-owner__u-ollama"]["id"]
        self.assertEqual(fake.prefs.get("u-ollama"), "false")
        self.assertIn(dm, self.owner_cat(fake, "direct_messages")["channel_ids"], "Mattermost always lists a DM in its category: the preference hides it")
        self.assertIn("u-ollama", fake.users.values(), "the bot account is kept")
        fake.calls.clear()
        P.run_once(prov, CFG, ROWS, agents)
        self.assertEqual(self.sidebar_writes(fake), [], "idempotent: no category, membership or preference write")

    def test_owner_leaves_the_archived_channel_and_it_stays_archived(self):
        fake, prov, agents = build()
        off = fake.by_name["off-topic"]["id"]
        P.run_once(prov, CFG, ROWS, agents)
        self.assertNotIn(OWNER, fake.members[off], "the owner left off-topic")
        self.assertIn("u-haiku", fake.members[off], "other members are untouched")
        self.assertNotEqual(fake.by_name["off-topic"]["delete_at"], 0, "still archived, never deleted")
        self.assertNotIn(off, self.owner_cat(fake, "channels")["channel_ids"])
        self.assertIn(fake.by_name["town-square"]["id"], self.owner_cat(fake, "channels")["channel_ids"], "town-square stays (hidden by the marker)")
        # already archived before the provisioner ever ran (the live case): the owner still leaves it
        fake2, prov2, agents2 = build()
        fake2.channels[fake2.by_name["off-topic"]["id"]]["delete_at"] = 7
        P.run_once(prov2, CFG, ROWS, agents2)
        self.assertNotIn(OWNER, fake2.members[fake2.by_name["off-topic"]["id"]])
        fake2.calls.clear()
        P.run_once(prov2, CFG, ROWS, agents2)
        self.assertEqual(self.sidebar_writes(fake2), [], "idempotent")

    def test_agents_in_the_agents_category(self):
        fake, prov, agents = build()
        P.run_once(prov, CFG, ROWS, agents)
        self.assertEqual(sorted(agents.bots), ["claude", "goose", "hermes"])
        cat = next(c for c in fake.cats[OWNER] if c["display_name"] == "AGENTS")
        names = sorted(fake.channels[i]["name"] for i in cat["channel_ids"])
        self.assertEqual(sum(1 for n in names if "__" in n), 3, "one DM per agent")
        self.assertEqual([n for n in names if n.startswith("agent-")], ["agent-claude-group", "agent-goose-group", "agent-hermes-group"])
        self.assertEqual(len(fake.tokens), 3, "one runtime token per bot, previous ones revoked")
        w = P.run_once(prov, CFG, ROWS, agents)
        self.assertEqual(len(fake.tokens), 3, "a second pass mints nothing")
        self.assertEqual(w, 0)
        self.assertNotIn("secret-", json.dumps(fake.posts), "no token is ever posted")

    def test_agent_turn_goes_to_the_telegram_backend(self):
        fake, prov, agents = build()
        P.run_once(prov, CFG, ROWS, agents)
        seen = {}

        def fake_post(url, headers=None, json=None, timeout=0):
            seen.update(url=url, headers=headers, body=json, timeout=timeout)
            return types.SimpleNamespace(status_code=200, text="", json=lambda: {"choices": [{"message": {"content": "pong"}}]})
        b = agents.bots["claude"]
        post = {"user_id": OWNER, "channel_id": b["dm"], "message": "ping"}
        agents.ask = (lambda orig: (lambda spec, cid, text: orig(spec, cid, text, post=fake_post)))(agents.ask)
        self.assertEqual(agents.handle_post("claude", post, "D"), "pong")
        self.assertEqual(seen["url"], "http://cloudy-ai-agents-api.mesh.diegonmarcos.com:3217/v1/chat/completions")
        self.assertEqual(seen["headers"]["x-agent-mode"], "claude")
        self.assertEqual(seen["body"]["model"], "claude-opus-5")
        self.assertEqual(seen["body"]["messages"][-1], {"role": "user", "content": "ping"})
        # not the owner, not its channel, empty text, /new
        self.assertIsNone(agents.handle_post("claude", {**post, "user_id": "someone"}, "D"))
        self.assertIsNone(agents.handle_post("claude", {**post, "channel_id": "elsewhere"}, "D"))
        self.assertIsNone(agents.handle_post("claude", {**post, "message": "  "}, "D"))
        self.assertEqual(agents.handle_post("claude", {**post, "message": "/new"}, "D"), "Started a new conversation.")
        self.assertNotIn(b["dm"], agents.history)


    def test_agent_sessions_survive_a_restart_and_each_thread_is_its_own(self):
        fake, prov, agents = build()
        P.run_once(prov, CFG, ROWS, agents)
        b = agents.bots["claude"]
        cid, bot, sent = b["group"], b["user_id"], []

        def say(pid, user, message, root="", **extra):
            fake.posts.append({"id": pid, "channel_id": cid, "user_id": user, "message": message, "root_id": root, "create_at": len(fake.posts) + 1, **extra})
            return fake.posts[-1]

        def fake_post(url, headers=None, json=None, timeout=0):
            sent.append(json["messages"])
            return types.SimpleNamespace(status_code=200, text="", json=lambda: {"choices": [{"message": {"content": "ok"}}]})
        agents.ask = (lambda orig: (lambda spec, session, text: orig(spec, session, text, post=fake_post)))(agents.ask)
        say("p1", OWNER, "old")
        say("p2", OWNER, "/new")
        say("p3", bot, "Started a new conversation.")
        say("p4", OWNER, "one")
        say("p5", bot, "part a")
        say("p6", bot, "part b")
        say("p7", OWNER, "broken")
        say("p8", bot, "[agent backend error 500] x")
        say("p9", "u-someone", "not the owner")
        say("p10", OWNER, "joined", type="system_join_channel")
        say("t1", OWNER, "topic question")
        say("t2", bot, "topic answer", root="t1")
        in_thread = say("t3", OWNER, "topic again", root="t1")
        top = say("p11", OWNER, "two")
        say("p12", OWNER, "later than the message being answered")
        agents.handle_post("claude", top, "O")
        self.assertEqual([(m["role"], m["content"]) for m in sent[-1]],
                         [("user", "one"), ("assistant", "part a\npart b"), ("user", "two")], "no /new'd, failed, foreign or thread posts")
        agents.handle_post("claude", in_thread, "O")
        self.assertEqual([m["content"] for m in sent[-1]], ["topic question", "topic answer", "topic again"])
        agents.handle_post("claude", {**top, "id": "p13", "message": "three"}, "O")
        self.assertEqual([m["content"] for m in sent[-1]], ["one", "part a\npart b", "two", "ok", "three"], "memory wins once loaded")

    def test_live_shaped_sidebar_is_cleaned_and_nothing_is_hidden(self):
        """The live sidebars (2026-12-18): a second, empty 'Infra', 40 empty lowercase 'ntfy' categories (one added per bridge start),
        a custom 'C3 Bot' category and a 'ntfy' holding a channel the declaration does not know. Only the empty duplicates and the
        empty legacy categories go; every channel stays where it is."""
        fake, prov, agents = build()
        keep = fake.add_channel("c3-bot--summary", "Summary", "x")["id"]
        odd = fake.add_channel("not-declared", "Not declared", "x")["id"]
        for uid in (OWNER, "u-haiku"):
            fake.cats[uid].insert(2, fake.cat(uid, "Infra", "custom", []))
            for _ in range(40):
                fake.cats[uid].insert(3, fake.cat(uid, "ntfy", "custom", []))
            fake.cats[uid].insert(3, fake.cat(uid, "C3 Bot", "custom", [keep]))
            fake.cats[uid].insert(3, fake.cat(uid, "ntfy", "custom", [odd]))
            fake.order[uid] = [c["id"] for c in fake.cats[uid]]
        P.run_once(prov, CFG, ROWS, agents)
        for uid in (OWNER, "u-haiku"):
            names = [c["display_name"] for c in fake.cats[uid]]
            for g in ("Infra", "Websites", "Apps"):
                self.assertEqual(names.count(g), 1, f"{uid}: exactly one {g}")
            self.assertEqual([c for c in fake.cats[uid] if c["display_name"].lower() == "ntfy" and not c["channel_ids"]], [])
            by = {c["display_name"]: c["channel_ids"] for c in fake.cats[uid] if c["channel_ids"]}
            self.assertEqual(by["C3 Bot"], [keep])
            self.assertIn(odd, by["ntfy"], "a channel the declaration does not know stays in its category")
        self.assertEqual(P.run_once(prov, CFG, ROWS, agents), 0)

    def test_stale_hosts_alerts_infra_categories_go_for_every_user_and_never_come_back(self):
        """#2211 P3: the owner's sidebar still showed empty ALERTS and INFRA (HOSTS was gone). Mattermost categories are per user: every
        user who has an EMPTY one loses it, one that holds a channel is never deleted, a second pass writes nothing and nothing recreates them."""
        fake, prov, agents = build()
        held = fake.add_channel("filed-by-hand", "Filed by hand", "x")["id"]
        for uid in (OWNER, "u-haiku"):
            for nm in ("ALERTS", "Hosts", "Infra"):
                fake.cats[uid].insert(2, fake.cat(uid, nm, "custom", []))
            fake.order[uid] = [c["id"] for c in fake.cats[uid]]
        fake.cats["u-haiku"][2]["channel_ids"].append(held)           # haiku filed a channel under its INFRA: that one is never deleted
        rows = [r for r in ROWS if r.get("section") != "infra"]       # the live catalogue: every infra topic has moved into a c3_* channel
        P.run_once(prov, CFG, rows, agents)
        P.run_once(prov, CFG, rows, agents)
        for nm in ("ALERTS", "Hosts", "Infra"):
            self.assertNotIn(nm.lower(), [c["display_name"].lower() for c in fake.cats[OWNER]], f"owner: {nm} is gone")
        self.assertIn("infra", [c["display_name"].lower() for c in fake.cats["u-haiku"]], "a category holding a channel is never deleted")
        self.assertNotIn("alerts", [c["display_name"].lower() for c in fake.cats["u-haiku"]])
        w = len([c for c in fake.writes() if "categories" in c[1]])
        P.run_once(prov, CFG, rows, agents)
        self.assertEqual(len([c for c in fake.writes() if "categories" in c[1]]), w, "a re-run writes nothing")
        declared = {x.lower() for x in CHAT["alert_groups"]["legacy_categories"]}
        self.assertTrue({"hosts", "alerts", "infra"} <= declared, "declared stale")
        cats = P.plan_categories(P.plan_channels(rows, CHAT["alert_groups"], CHAT["alert_routing"]), CHAT["alert_groups"])
        want = {c.lower() for c, chans in cats.items() if chans}
        self.assertFalse({"hosts", "alerts", "infra"} & want, "the provisioner declares no channel in them, so it never recreates them")

    def test_agent_websocket_origin_is_the_site_url(self):
        """Live: the agent sockets were refused (403 'URL Blocked because of CORS. Url: http://10.0.0.6:8065'): the Origin header
        must be the Mattermost SiteURL, not the in-mesh address the process dials."""
        fake, prov, agents = build()
        self.assertEqual(P.ws_origin("https://cloud-chat.example.org", "http://10.0.0.6:8065"), "https://cloud-chat.example.org")
        self.assertEqual(P.ws_origin("", "http://10.0.0.6:8065"), "http://10.0.0.6:8065")

    def test_bridge_never_creates_or_renames_into_a_sidebar_category(self):
        """#2211 P3 (root cause of the stale INFRA): ntfy-bridge.py re-created the category named for ntfy ("Infra") on every start and renamed
        a lowercase 'ntfy' into it, so the category the provisioner deleted came back. The bridge now never POSTs a category and has no ntfy rename."""
        src = open(os.path.join(HERE, "ntfy-bridge.py")).read()
        body = src[src.index("def sync_sidebar_category"):src.index("def ensure_webhook")]
        self.assertNotIn('channels/categories", headers, json', body, "no category is created by the bridge")
        self.assertNotIn('"display_name": CAT_NTFY', body)
        rec = src[src.index("def reconcile_categories"):src.index("def main")]
        self.assertNotIn('"ntfy": CAT_NTFY', rec, "no ntfy -> Infra rename")

    def test_stale_categories_holding_only_archived_channel_ids_are_deleted(self):
        """#2211 P3 live shape: the owner's ALERTS and INFRA held 8 and 23 ids of channels that were archived into the C3 channels (the
        categories API lists the ids, the channels are gone), so 'empty' was never true and they stayed. A legacy category none of whose ids is a
        live channel of the user goes; one holding a live channel stays; the ids are never touched in any other category."""
        fake, prov, agents = build()
        live = fake.add_channel("filed-by-hand", "Filed by hand", "x")["id"]
        dead = [fake.add_channel("gone%d" % i, "gone", "x", deleted=True)["id"] for i in range(3)]
        for uid in (OWNER, "u-haiku"):
            fake.cats[uid].insert(2, fake.cat(uid, "ALERTS", "custom", dead[:2]))
            fake.cats[uid].insert(2, fake.cat(uid, "Infra", "custom", dead))
            fake.cats[uid].insert(2, fake.cat(uid, "Hosts", "custom", []))
            fake.order[uid] = [c["id"] for c in fake.cats[uid]]
        fake.users["someone-else"] = "u-else"; fake.cats["u-else"] = [fake.cat("u-else", "Channels", "channels", []), fake.cat("u-else", "Infra", "custom", dead), fake.cat("u-else", "Alerts", "custom", [live])]
        fake.order["u-else"] = [c["id"] for c in fake.cats["u-else"]]
        fake.cats["u-haiku"][[c["display_name"] for c in fake.cats["u-haiku"]].index("Infra")]["channel_ids"].append(live)
        rows = [r for r in ROWS if r.get("section") != "infra"]
        P.run_once(prov, CFG, rows, agents)
        names = lambda u: [c["display_name"].lower() for c in fake.cats[u]]
        for nm in ("alerts", "infra", "hosts"):
            self.assertNotIn(nm, names(OWNER), f"owner: stale {nm} deleted although it listed archived ids")
        self.assertEqual(names("u-else"), ["channels", "alerts"], "any other active user loses the stale one too, and keeps the one holding a live channel")
        self.assertIn("infra", names("u-haiku"), "a category with a live channel stays")
        self.assertNotIn("alerts", names("u-haiku"))
        w = len([c for c in fake.writes() if "categories" in c[1]])
        P.run_once(prov, CFG, rows, agents)
        self.assertEqual(len([c for c in fake.writes() if "categories" in c[1]]), w, "a second pass writes nothing")
        self.assertEqual(P.redundant_categories([{"id": "a", "display_name": "ALERTS", "type": "custom", "channel_ids": ["x"]}], set(), ["alerts"], None), [], "live set unknown: a category with ids stays")
        self.assertEqual(P.redundant_categories([{"id": "a", "display_name": "ALERTS", "type": "custom", "channel_ids": ["x"]}], set(), ["alerts"], set()), ["a"])


class Pure(unittest.TestCase):
    def test_plan_never_drops_and_names_are_unique(self):
        rows = [{"id": "app:a b", "section": "apps", "kind": "app", "name": "a b", "label": "A"}, {"id": "app:a-b", "section": "apps", "kind": "app", "name": "a-b", "label": "B"},
                {"id": "x:z", "section": "brandnew", "kind": "x", "name": "z", "label": "Z"}]
        plan = P.plan_channels(rows, CHAT["alert_groups"])
        self.assertEqual(len(plan), 3)
        self.assertEqual(len({p["name"] for p in plan}), 3)
        self.assertEqual(plan[2]["category"], "Brandnew", "an undeclared section is never dropped")

    def test_display_names_never_read_the_same(self):
        rows = [{"id": "svc:a", "section": "websites", "kind": "web-service", "name": "a", "label": "same"}, {"id": "site:a", "section": "websites", "kind": "website", "name": "a", "label": "same"}]
        plan = P.disambiguate_display(P.plan_channels(rows, CHAT["alert_groups"]))
        self.assertEqual(len({p["display"] for p in plan}), 2)

    def test_hidden_purpose_is_stable_and_keeps_text(self):
        once = P.hidden_purpose("hello", set())
        self.assertEqual(once, "hello\ncloud-chat-hidden:1")
        self.assertEqual(P.hidden_purpose(once, set()), once)
        self.assertEqual(P.hidden_purpose("", set()), "cloud-chat-hidden:1")
        user_group = 'cloud-chat-group:{"v":1,"g":"mine","gn":"M","t":"a","l":"A","o":1,"i":"","pin":false,"gen":false,"ca":false}'
        self.assertIn(user_group, P.hidden_purpose(user_group, {"mine"}), "a group the app made is never stripped")

    def test_chunking(self):
        self.assertEqual(P.chunk_text(""), [""])
        self.assertEqual("".join(P.chunk_text("x" * 40000)), "x" * 40000)
        self.assertTrue(all(len(c) <= P.POST_MAX_RUNES for c in P.chunk_text("y" * 40000)))

    def test_format_message_matches_the_bridge(self):
        self.assertEqual(P.format_message({"title": "T", "message": "M", "priority": 4, "tags": ["a"]}), "**ALERT**\n**T**\nM\n_Tags: a_")
        self.assertEqual(P.format_message({}), "(empty notification)")


# ── #2215 the channel tree: the flat Mattermost projection, the tree preference, and the in-place rename plan ─────────────────────────
def load_tree():
    """The declared chat_tree: container.chat_tree of the derived build-mattermost.json (what compose.nix gives mm-provision), else the
    source declaration in a cloudy-t-infra checkout beside this repo. Neither = FAIL (a tree test that skips proves nothing)."""
    try:
        t = json.load(open(os.path.join(HERE, "..", "build-mattermost.json"))).get("chat_tree")
        if t and t.get("nodes"):
            return t
    except (OSError, ValueError):
        pass
    src = os.path.join(HERE, "..", "..", "..", "..", "cloudy-t-infra", "1_cloud-configs", "src", "inputs", "notify-policy.json")
    t = dict(json.load(open(src))["chat_tree"])
    t.pop("_comment", None)
    return t


TREE = load_tree()
FROZEN = json.load(open(os.path.join(HERE, "fixtures", "routing-before-2215.json")))
TPEERS = [{"id": i, "class": "vm", "status": "active"} for i in ("oci-apps", "oci-mail", "gcp-proxy")]
CFG_T = dict(CFG, routing=CHAT["alert_routing"], chat_tree=TREE, peers=TPEERS, bridge_topics=[])
TROWS = ROWS + [{"id": "app:cloud-superapp", "section": "apps", "kind": "app", "name": "cloud-superapp", "label": "cloud-superapp", "topic": "al-app-cloud-superapp-dddddddddddddddddddd"}]


def tree_fake(extra_users=("u-alice",)):
    fake = FakeMM()
    for uid in extra_users:                        # another active human user: the projection is per user, every human gets it
        fake.users[uid.replace("u-", "")] = uid
        fake.cats[uid] = [fake.cat(uid, "Favorites", "favorites", []), fake.cat(uid, "Mine", "custom", []), fake.cat(uid, "Channels", "channels", []),
                          fake.cat(uid, "Direct Messages", "direct_messages", [])]
        fake.order[uid] = [c["id"] for c in fake.cats[uid]]
    mm = P.MM("http://mm", "diego", "pw", call=fake)
    mm.token = "t"
    prov = P.Provisioner(mm, CFG_T)
    prov.bootstrap()
    return fake, prov, P.AgentBots(prov, CFG_T, None)


class Tree(unittest.TestCase):
    def setUp(self):
        P.apply_layout.audited = False

    def cats_of(self, fake, uid):
        return {c["display_name"]: sorted(fake.channels[i]["name"] for i in c["channel_ids"]) for c in fake.cats[uid]}

    def test_pure_tree_rules(self):
        t = TREE
        self.assertEqual(P.tree_category("c3-obsv-alerts-critical", t), "C3-OBSV / ALERTS")
        self.assertEqual(P.tree_category("c3-infra-host-oci-apps", t), "C3-INFRA / HOSTS")
        self.assertEqual(P.tree_category("c3-svc-web-grist", t), "C3-SERVICES / SVC-WEBSITES")
        self.assertEqual(P.tree_category("agent-claude-group", t), "AGENTS", "a top-level folder is its own category")
        self.assertEqual(P.tree_category("c3-bot-1-approvals", t), "C3-BOT")
        self.assertEqual(P.tree_category("c3-stores-1-src-commits", t), "C3-STORES")
        self.assertEqual(P.tree_category("c3_obsv_health", t), "UNFILED", "an old underscore name is in no folder")
        self.assertEqual(P.tree_display("c3-network-dns", t), "C3-Network: DNS")
        self.assertEqual(P.tree_display("c3-stores-1-src-commits", t), "C3-Stores: 1-Src-commits")
        self.assertEqual(P.tree_display("c3-bot-3-summary", t), "C3-Bot: 3-Summary")
        self.assertEqual(P.tree_display("c3-svc-web-mail", t, "mail.diegonmarcos.com"), "Svc-Web: mail.diegonmarcos.com")
        self.assertEqual(P.tree_display("c3-obsv-check-alerts-rules", t), "C3-Obsv: Check-alerts-rules", "the longest prefix wins (check-, not c3-obsv-)")
        names = list(P.tree_categories(t).values())
        self.assertEqual(names[:4], ["AGENTS", "C3-BOT", "C3-INFRA / HOSTS", "C3-INFRA / VPS"], "depth first, declared order")
        self.assertEqual(len(names), len(set(names)))
        # every move target of the declared routing is in a folder and its declared display equals the tree's
        for mv in P.layout_moves(CHAT["alert_routing"], TPEERS):
            self.assertNotEqual(P.tree_category(mv["to"], t), "UNFILED", mv["to"])
            self.assertEqual(P.tree_display(mv["to"], t), mv["display"], mv["to"])

    def test_seven_levels_and_order(self):
        deep = {"separator": " / ", "nodes": [{"id": "l1", "label": "L1", "children": [{"id": "l2", "label": "L2", "children": [{"id": "l3", "label": "L3", "children": [
            {"id": "l4", "label": "L4", "children": [{"id": "l5", "label": "L5", "children": [{"id": "l6", "label": "L6", "children": [
                {"id": "l7", "label": "L7", "members": [{"prefix": "d-1-2-3-4-5-6-"}]}]}], "members": [{"prefix": "d-1-2-3-4-"}]}]}]}]}]}]}
        self.assertEqual(P.tree_category("d-1-2-3-4-5-6-x", deep), "L2 / L3 / L4 / L5 / L6 / L7", "seven levels, no depth constant")
        self.assertEqual(P.tree_category("d-1-2-3-4-x", deep), "L2 / L3 / L4 / L5")
        long = {"separator": " / ", "projection": {"category_max_len": 10}, "nodes": [{"id": "a", "label": "AAAA", "children": [{"id": "b", "label": "BBBB", "children": [{"id": "c", "label": "CCCC", "members": [{"prefix": "x-"}]}]}]}]}
        self.assertEqual(P.tree_category("x-y", long), "CCCC", "over the length limit the leading segments are dropped")
        cats = [{"id": i, "display_name": n} for i, n in [("f", "Favorites"), ("s", "C3-STORES"), ("m", "Mine"), ("a", "AGENTS"), ("h", "C3-INFRA / HOSTS")]]
        self.assertEqual(P.plan_category_order(["f", "s", "m", "a", "h"], cats, ["AGENTS", "C3-INFRA / HOSTS", "C3-STORES"]), ["f", "a", "h", "s", "m"],
                         "the tree categories together in tree order where the first stands; the owner's own categories keep their places")
        self.assertIsNone(P.plan_category_order(["f", "a", "h", "s", "m"], cats, ["AGENTS", "C3-INFRA / HOSTS", "C3-STORES"]))

    def test_channel_feeds(self):
        rows = [{"id": "infra:dev_commits", "topic": "dev_commits", "rss": "https://r/c/dev_commits.atom"},
                {"id": "infra:ci", "topic": "ci", "rss": "https://r/c/ci.atom"}, {"id": "app:x", "rss": "https://r/c/x.atom"}]
        plan = [{"name": "commits", "id": "infra:dev_commits", "topics": ["dev_commits", "ci"]}, {"name": "c3-svc-app-x", "id": "app:x", "topics": []},
                {"name": "quiet", "id": "layout:quiet", "topics": []}]
        self.assertEqual(P.channel_feeds(rows, plan, {"commits": "https://github.com/u.atom"}),
                         {"commits": ["https://github.com/u.atom", "https://r/c/dev_commits.atom", "https://r/c/ci.atom"], "c3-svc-app-x": ["https://r/c/x.atom"]})
        self.assertEqual(P.channel_topics(plan), {"commits": ["dev_commits", "ci"]})
        v = P.tree_preference_values({"v": 1, "feeds": {f"c{i}": ["u" * 50] for i in range(100)}}, name=P.PREF_FEEDS)
        self.assertGreater(json.loads(v["channel_feeds"])["parts"], 1)
        self.assertEqual(sorted(v)[0:2], ["channel_feeds", "channel_feeds.1"])

    def test_preference_split(self):
        v = P.tree_preference_values(TREE)
        text = json.dumps(TREE, ensure_ascii=False, separators=(",", ":"))
        if len(v) == 1:
            self.assertEqual(json.loads(v["channel_tree"]), TREE)
        else:
            head = json.loads(v["channel_tree"])
            self.assertEqual("".join(v[f"channel_tree.{i}"] for i in range(1, head["parts"] + 1)), text)
        small = P.tree_preference_values({"nodes": []}, limit=2000)
        self.assertEqual(list(small), ["channel_tree"])
        big = P.tree_preference_values(TREE, limit=300)
        head = json.loads(big["channel_tree"])
        self.assertGreater(head["parts"], 1)
        self.assertTrue(all(len(x) <= 300 for x in big.values()))
        self.assertEqual(json.loads("".join(big[f"channel_tree.{i}"] for i in range(1, head["parts"] + 1))), TREE)

    def test_projection_for_every_human_user_in_tree_order(self):
        fake, prov, agents = tree_fake()
        P.run_once(prov, CFG_T, TROWS, agents)
        self.assertEqual(sorted(self.cats_of(fake, OWNER)["NTFY"]), ["c3-obsv-alerts-critical", "c3-stores-3-deploy-dagu"],
                         "a channel in a category of the user stays there (renamed in place, same id) until the previewed reset")
        cfg = dict(CFG_T, sidebar_reset={"mode": "apply", "id": "t-2215"})
        P.run_once(prov, cfg, TROWS, agents)                  # preview: logs the moves of every human user, writes nothing
        self.assertIn("u-alice", prov.state["preview"])
        self.assertEqual(sorted(self.cats_of(fake, OWNER)["NTFY"]), ["c3-obsv-alerts-critical", "c3-stores-3-deploy-dagu"], "the preview moves nothing")
        P.run_once(prov, cfg, TROWS, agents)                  # apply: the full re-file to the tree, once per id
        want_tree = list(P.tree_categories(TREE).values())
        for uid in (OWNER, "u-haiku", "u-alice"):
            by = self.cats_of(fake, uid)
            self.assertEqual(by["C3-SERVICES / SVC-APPS"], ["c3-svc-app-cloud-chat", "c3-svc-app-cloud-superapp"], uid)
            self.assertEqual(by["C3-SERVICES / SVC-WEBSITES"], ["c3-svc-web-alerts-api", "c3-svc-web-example-com"], uid)
            self.assertEqual(by["C3-INFRA / HOSTS"], ["c3-infra-host-gcp-gpu-embed", "c3-infra-host-gcp-proxy", "c3-infra-host-oci-apps", "c3-infra-host-oci-mail", "c3-infra-host-vast-ollama"], uid)   # #2243 the two hosts outside the mesh
            self.assertIn("c3-obsv-alerts-critical", by["C3-OBSV / ALERTS"], uid)
            self.assertIn("c3-stores-3-deploy-dagu", by["C3-STORES"], uid)
            names = {c["id"]: c["display_name"] for c in fake.cats[uid]}
            tree_seq = [names[i] for i in fake.order[uid] if names[i] in want_tree]
            self.assertEqual(tree_seq, [n for n in want_tree if n in tree_seq], f"{uid}: the tree categories follow the tree order")
            idx = [fake.order[uid].index(i) for i in fake.order[uid] if names[i] in want_tree]
            self.assertEqual(idx, list(range(idx[0], idx[0] + len(idx))), f"{uid}: the tree categories stand together")
            pv = {n: v for (u, c, n), v in fake.cprefs.items() if u == uid and c == "cloud_chat"}
            head = json.loads(pv["channel_tree"])
            text = "".join(pv[f"channel_tree.{i}"] for i in range(1, head["parts"] + 1)) if "parts" in head else pv["channel_tree"]
            self.assertEqual(json.loads(text), TREE, f"{uid}: the cloud_chat/channel_tree preference carries the declared tree")
        self.assertIn("Mine", [c["display_name"] for c in fake.cats["u-alice"]], "a category the user made is never touched")
        self.assertEqual(fake.by_name["c3-svc-app-cloud-chat"]["display_name"], "Svc-App: cloud-chat")
        self.assertEqual(fake.by_name["c3-svc-web-example-com"]["display_name"], "Svc-Web: example.com")
        self.assertEqual(fake.by_name["c3-infra-host-oci-apps"]["display_name"], "C3-Infra: Host-oci-apps")
        P.run_once(prov, cfg, TROWS, agents)                  # the emptied NTFY goes
        self.assertNotIn("NTFY", [c["display_name"] for c in fake.cats[OWNER]])
        w2 = P.run_once(prov, cfg, TROWS, agents)
        self.assertEqual(w2, 0, f"a settled tree gets zero writes, got {fake.writes()[-w2:] if w2 else []}")

    def test_old_flat_categories_go_once_empty(self):
        fake, prov, agents = tree_fake(())
        old = fake.cat(OWNER, "C3 Obsv", "custom", [])
        fake.cats[OWNER].append(old); fake.order[OWNER].append(old["id"])
        held = fake.add_channel("my-notes", "My notes", "")
        keep = fake.cat(OWNER, "Apps", "custom", [held["id"]])
        fake.cats[OWNER].append(keep); fake.order[OWNER].append(keep["id"])
        P.run_once(prov, CFG_T, TROWS, agents)
        names = [c["display_name"] for c in fake.cats[OWNER]]
        self.assertNotIn("C3 Obsv", names, "the empty flat category the tree replaced is removed")
        self.assertIn("Apps", names, "a replaced category that still holds a channel is never removed")
        self.assertIn(held["id"], next(c for c in fake.cats[OWNER] if c["display_name"] == "Apps")["channel_ids"])

    def today(self):
        """A fake server holding TODAY's channel names (the frozen routing): every layout channel, a host channel per peer, the app, the web
        channels and the agent groups, all under their pre-#2215 names."""
        fake, prov, agents = tree_fake(())
        R0 = FROZEN["alert_routing"]
        old = [m["to"] for m in R0["moves"]] + [x["name"] for x in R0["extra_channels"]] + [f"c3_infra_{p['id']}" for p in TPEERS]
        old += ["web-example-com", "web-alerts-api", "app-cloud-chat"] + [b["group_channel"] for b in FROZEN["agent_bots"]["bots"]]
        for n in dict.fromkeys(old):
            fake.add_channel(n, n, "kept purpose of " + n)
        return fake, prov, agents, list(dict.fromkeys(old))

    def test_rename_plan_is_patches_only_ids_kept(self):
        fake, prov, agents, old = self.today()
        before = {fake.by_name[n]["id"]: n for n in old}
        calls0 = len(fake.calls)
        P.run_once(prov, CFG_T, TROWS, agents)
        calls = fake.calls[calls0:]
        names0 = set(n for n in fake.by_name)
        created = {ex["name"] for ex in CHAT["alert_routing"]["extra_channels"] if ex.get("created") == "2243"}
        self.assertEqual(len(created), 25, "#2243 the owner's full tree adds 25 channels with no former channel")
        self.assertEqual(len([c for c in calls if c == ("POST", "/channels")]), len(created - set(old)), "no renamed channel is created anew: the only creations are the declared new channels")
        self.assertTrue(created <= names0, "every declared new channel exists after one pass (created at creation in its folder)")
        self.assertFalse(created & set(old), "a created channel is never a former name")
        self.assertFalse([c for c in calls if c[0] == "DELETE" and c[1].split("?")[0] in {f"/channels/{i}" for i in before}], "no renamed channel is archived")
        ren = {**{o: n for o, n in [(m["renamed_from"][0], m["to"]) for m in CHAT["alert_routing"]["moves"] if m.get("renamed_from")]},
               **{f"c3_infra_{p['id']}": f"c3-infra-host-{p['id']}" for p in TPEERS},
               "web-example-com": "c3-svc-web-example-com", "web-alerts-api": "c3-svc-web-alerts-api", "app-cloud-chat": "c3-svc-app-cloud-chat"}
        self.assertEqual(sorted(set(before.values()) - set(ren)), [], "every channel of today has a rename")
        for cid, name in before.items():
            self.assertEqual(fake.channels[cid]["name"], ren[name], f"{name} keeps its id {cid} under its new name")
            self.assertEqual(fake.channels[cid]["delete_at"], 0)
            self.assertTrue(fake.channels[cid]["purpose"].startswith("kept purpose of") or fake.channels[cid]["purpose"].startswith(("Posted only", "The ops", "WireGuard")),
                            f"{name}: the purpose is kept unless one is declared")
        self.assertEqual(fake.by_name["c3-obsv-alerts-critical"]["display_name"], "C3-Obsv: Alerts-critical")
        self.assertEqual(fake.by_name["c3-network-dns"]["display_name"], "C3-Network: DNS")
        self.assertEqual(fake.by_name["agent-claude-group"]["display_name"], "Agent: claude-group")   # #2243 "<Section>: <Name>"
        led = prov.state["renames"]
        self.assertEqual({k: v["id"] for k, v in led.items() if k in {ren[n] for n in before.values()}}, {ren[n]: cid for cid, n in before.items() if ren[n] in led}, "the ledger records the kept id of every rename")
        ok, bad = P.verify_renames(prov)
        self.assertEqual(bad, [], "the live check: every renamed channel has its id and no post lost")
        self.assertGreaterEqual(len(ok), len(before) - 3, "every rename of the layout, the hosts and the agents is in the ledger")
        P.apply_layout.audited = False
        self.assertEqual(P.run_once(prov, CFG_T, TROWS, agents), 0, "the renames are applied once")
        fake.by_name["c3-network-dns"]["id"] = "ch-other"                    # a mutation: a channel recreated instead of renamed
        self.assertIn("c3-network-dns", P.verify_renames(prov)[1], "a channel that lost its id turns the live check red")

    def test_assignment_rule_and_live_guard(self):
        """#2243 every channel belongs to a group and a project: the tree assigns both, the live guard reports any channel without them."""
        t = TREE
        self.assertEqual(P.tree_assignment("c3-infra-host-oci-apps", t), ("c3", "HOSTS"))
        self.assertEqual(P.tree_assignment("c3-infra-vps-oci", t), ("c3", "VPS"), "a created channel is filed at creation")
        self.assertEqual(P.tree_assignment("c3-bot-1-approvals", t), ("c3-bot", "C3-BOT"))
        self.assertEqual(P.tree_assignment("agent-claude-group", t), ("agents", "AGENTS"))
        self.assertEqual(P.tree_assignment("town-square", t), (t["assignment"]["outside_project"], t["assignment"]["outside_group"]))
        self.assertIsNone(P.tree_assignment("c3_obsv_health", t), "a channel under a former name is unassigned until its rename ran")
        live = {"c3-network-caddy": {"type": "O"}, "c3-stores-1-src-commits": {"type": "O"}, "zz-hand-made": {"type": "O"}, "old-p": {"type": "P"},
                "gone": {"type": "O", "delete_at": 5}, "u1__u2": {"type": "D"}, "all": {"type": "O"}}
        self.assertEqual(P.guard_assignment(live, t), ["old-p", "zz-hand-made"], "open and private channels only; archived, DMs and outside ones pass")
        t2 = json.loads(json.dumps(t)); t2["nodes"][2].pop("project")
        self.assertIn("c3-network-caddy", P.guard_assignment(live, t2), "mutation: a top-level node without its project fails its channels")
        self.assertEqual(P.guard_assignment(live, {}), [], "no tree declared: the guard has nothing to check")

    def test_catalogue_channel_is_the_row_name(self):
        """#2243 a website row is planned under the catalogue's channel (its address) with the address as display; the former web-<name> is renamed."""
        rows = [{"id": "site:maddy", "section": "websites", "kind": "website", "name": "maddy", "label": "mail.diegonmarcos.com", "address": "mail.diegonmarcos.com",
                 "channel": "c3-svc-web-mail-diegonmarcos-com"}]
        plan = P.plan_channels(rows, CHAT["alert_groups"], dict(CHAT["alert_routing"], chat_tree=TREE))
        self.assertEqual([(p["name"], p["display"]) for p in plan if p["id"] == "site:maddy"], [("c3-svc-web-mail-diegonmarcos-com", "Svc-Web: mail.diegonmarcos.com")])
        fake, prov, _ = tree_fake()
        old = fake.add_channel("web-maddy", "mail.diegonmarcos.com", "")
        prov.refresh_channels()
        self.assertEqual(P.rename_families(prov, rows, dict(CHAT["alert_routing"], chat_tree=TREE)), 1)
        self.assertEqual(fake.by_name["c3-svc-web-mail-diegonmarcos-com"]["id"], old["id"], "renamed in place, same id, history kept")
        self.assertNotIn("web-maddy", prov.channels_by_name)
        # a channel already renamed to its family name before the catalogue named websites by address is renamed again, same id
        fam = fake.add_channel("c3-svc-web-grist", "Svc-Web: sheets.diegonmarcos.com", "")
        prov.refresh_channels()
        grist = [{"id": "site:grist", "section": "websites", "kind": "website", "name": "grist", "label": "sheets.diegonmarcos.com", "address": "sheets.diegonmarcos.com",
                  "channel": "c3-svc-web-sheets-diegonmarcos-com"}]
        self.assertEqual(P.rename_families(prov, grist, dict(CHAT["alert_routing"], chat_tree=TREE)), 1)
        self.assertEqual(fake.by_name["c3-svc-web-sheets-diegonmarcos-com"]["id"], fam["id"], "the family-named channel moves to the address name in place")

    def test_existing_target_is_never_overwritten(self):
        fake, prov, agents, old = self.today()
        tgt = fake.add_channel("c3-obsv-alerts-critical", "x", "already there")
        src = fake.by_name["c3_obsv_health"]
        P.run_once(prov, CFG_T, TROWS, agents)
        self.assertEqual(src["name"], "c3_obsv_health", "the former channel is left alone")
        self.assertEqual(src["delete_at"], 0, "never archived")
        self.assertEqual(fake.by_name["c3-obsv-alerts-critical"]["id"], tgt["id"], "the existing target is kept, never overwritten")


class Theme(unittest.TestCase):
    """#2457 saved stock light themes become dark once; a chosen theme stays."""
    DECL = CHAT["theme_migration"]
    LIGHT = json.dumps({"type": "Denim", "sidebarBg": "#1e325c", "centerChannelBg": "#FFFFFF", "linkColor": "#1c58d9"})
    KEPT = {"u-custom": json.dumps({"type": "custom", "sidebarBg": "#1e325c", "centerChannelBg": "#ffffff"}),
            "u-preset": json.dumps({"type": "Quartz", "sidebarBg": "#f4f4f6", "centerChannelBg": "#ffffff"}),
            "u-edited": json.dumps({"type": "Denim", "sidebarBg": "#000000", "centerChannelBg": "#ffffff"})}

    def check(self, decl):
        fake, prov, _ = build()
        for uid, value in dict(self.KEPT, **{OWNER: self.LIGHT, "u-team": self.LIGHT}).items():
            fake.users[uid] = uid
            fake.cprefs[(uid, "theme", "t1" if uid == "u-team" else "")] = value
        state = {}
        P.migrate_theme(prov, decl, state)
        for uid, name in ((OWNER, ""), ("u-team", "t1")):
            self.assertEqual(json.loads(fake.cprefs[(uid, "theme", name)]), decl["to"], "a light default becomes dark")
        for uid, value in self.KEPT.items():
            self.assertEqual(fake.cprefs[(uid, "theme", "")], value, "a chosen theme is kept")
        fake.cprefs[(OWNER, "theme", "")] = self.LIGHT           # the user picks light again afterwards
        self.assertEqual(P.migrate_theme(prov, decl, state), 0)
        self.assertEqual(fake.cprefs[(OWNER, "theme", "")], self.LIGHT, "it does not run twice")

    def test_migration(self):
        self.check(self.DECL)

    def test_mutants_are_caught(self):
        mutants = {"every theme is light": ("stock_light", lambda v, s: True), "nothing is light": ("stock_light", lambda v, s: False)}
        real = P.migrate_theme
        mutants["no marker"] = ("migrate_theme", lambda prov, decl, state, path="": real(prov, decl, {}, path))
        for label, (name, mutant) in mutants.items():
            keep = getattr(P, name)
            setattr(P, name, mutant)
            try:
                with self.assertRaises(AssertionError, msg=label):
                    self.check(self.DECL)
            finally:
                setattr(P, name, keep)

    def test_recorded_only_after_a_clean_pass_and_run_by_the_pass(self):
        fake, prov, agents = build()
        fake.cprefs[(OWNER, "theme", "")] = self.LIGHT
        api, state = prov.mm.api, {}
        prov.mm.api = lambda m, path, **kw: R(500) if m == "PUT" else api(m, path, **kw)
        P.migrate_theme(prov, self.DECL, state)
        self.assertNotIn("theme_migration", state, "a failed write is retried")
        prov.mm.api = api
        P.run_once(prov, dict(CFG, theme_migration=self.DECL), ROWS, agents)
        self.assertEqual(json.loads(fake.cprefs[(OWNER, "theme", "")])["type"], "Onyx")
        self.assertEqual(prov.state["theme_migration"], self.DECL["id"])

    def test_dark_theme_is_the_plugin_onyx(self):
        ts = open(os.path.join(HERE, "arm64/cloud-chat-ui/webapp/src/lib/theme.ts")).read()
        self.assertEqual(self.DECL["to"], dict(re.findall(r"(\w+): '([^']*)'", re.search(r"ONYX = \{(.*)\};", ts).group(1))))


if __name__ == "__main__":
    unittest.main(verbosity=1)
