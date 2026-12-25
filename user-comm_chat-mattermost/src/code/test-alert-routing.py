#!/usr/bin/env python3
"""#2184 #2201 the alert routing of Cloud Chat: host channels, errors only, resolve in place, the declared layout. No network.
  H  one host-<peer> channel per declared mesh peer, every class (vm, hub, device), category Hosts, names host-<id>
  R  messages of the split topics go to the channel of the peer they are about (title [host], OS hostname alias, body lines)
  E  errors only: an all-green run posts NOTHING; an error posts; a page-level error also reaches alerts-page
  X  a recovery makes NO new post: it threads under and marks the original error post [RESOLVED]; with no open error it is dropped
  L  the layout: topics merge into one channel in the Alerts category, a legacy channel is renamed or archived with a pointer
     header (history kept), a second pass writes nothing; every legacy topic of notify-policy's alert_layout keeps a channel
  P  #2215 route parity of the channel-tree renames against the frozen routing (fixtures/routing-before-2215.json): every former channel
     has one new slug, every topic and message of the corpus resolves to rename() of what it did, errors-only unchanged, mutations red
Run: python3 -I test-alert-routing.py   (needs the repo checkout: reads ../../build.json)"""
import copy, importlib.util, json, os, sys, types
sys.modules.setdefault("requests", types.ModuleType("requests"))
HERE = os.path.dirname(os.path.abspath(__file__))
spec = importlib.util.spec_from_file_location("mmp", os.path.join(HERE, "mm-provision.py"))
mmp = importlib.util.module_from_spec(spec); spec.loader.exec_module(mmp)
B = json.load(open(os.path.join(HERE, "..", "..", "build.json")))
G = B["alert_groups"]
def _tree():
    """#2215 the declared chat_tree (container.chat_tree of the derived build-mattermost.json, else the cloudy-t-infra source beside this repo)."""
    try:
        t = json.load(open(os.path.join(HERE, "..", "build-mattermost.json"))).get("chat_tree")
        if t and t.get("nodes"):
            return t
    except (OSError, ValueError):
        pass
    t = dict(json.load(open(os.path.join(HERE, "..", "..", "..", "..", "cloudy-t-infra", "1_cloud-configs", "src", "inputs", "notify-policy.json")))["chat_tree"])
    t.pop("_comment", None)
    return t
TREE = _tree()
R = dict(B["alert_routing"], chat_tree=TREE)     # the planners read the folder and the display name from the tree, as run_once gives them
PEERS = [{"id": i, "class": c, "status": "active"} for i, c in [("oci-mail", "vm"), ("oci-analytics", "hub"), ("oci-apps", "vm"), ("surface-pro8", "device"), ("termux", "device"), ("samsung-a37", "device")]]
IDS = {p["id"] for p in PEERS}
fails = []
def check(name, cond):
    print(("ok   " if cond else "FAIL ") + name)
    if not cond: fails.append(name)

# H
plan = [p for p in mmp.plan_channels(mmp.plan_hosts(PEERS, R, G), G, R) if p["kind"] == "host"]
check("H one channel per declared peer, all classes", [p["name"] for p in plan] == ["c3-infra-host-" + p["id"] for p in PEERS])
check("H every host channel is filed under its tree folder C3-INFRA / HOSTS", all(p["category"] == "C3-INFRA / HOSTS" for p in plan))
check("H the Hosts category is declared and ordered", G["sections"]["hosts"] == "C3 Infra" and "hosts" in G["order"])

# R
m = lambda title, body="", pri=4, tags=(): {"title": title, "message": body, "priority": pri, "tags": list(tags)}
rc = lambda topic, msg: mmp.route_channels(topic, msg, R, IDS)
check("R tier1 message of web-server goes to host-oci-mail", rc("health_resources", m("[web-server] Tier-1 restart: x", pri=4)) == ["c3-infra-host-oci-mail"])
check("R journal line of arm-server-1 goes to host-oci-apps", rc("logs_journal", m("[arm-server-1] disk-watchdog (err)", pri=3)) == ["c3-infra-host-oci-apps"])
check("R a mesh post naming two peers reaches both", rc("health_mesh", m("Mesh Health FAILED", "Unreachable peers:\n  - termux (10.0.0.9) port 22 UNREACHABLE\n  - surface-pro8 (10.0.0.5) port 22 UNREACHABLE", 5)) == ["c3-infra-host-termux", "c3-infra-host-surface-pro8", "c3-network-mesh"])
check("R a host-less message keeps the layout channel", rc("health_resources", m("Memory pressure", pri=3)) == ["c3-obsv-alerts-critical"])
check("R an untitled error naming a peer in the body lands in that peer channel", rc("health_resources", m("Disk usage high", "oci-apps root volume at 95%", 4)) == ["c3-infra-host-oci-apps"])
check("R an OS hostname alias in the body resolves to its peer", rc("logs_journal", m("unit failed", "arm-server-1: disk-watchdog.service failed", 3)) == ["c3-infra-host-oci-apps"])
check("R the producer's host field routes an untitled error", rc("health_resources", dict(m("Disk full", "root volume at 97%", 4), host="termux")) == ["c3-infra-host-termux"])
check("R a peer name inside a longer word does not match", rc("health_resources", m("Memory pressure", "foo-oci-apps-bar and surface-pro88", 3)) == ["c3-obsv-alerts-critical"])
check("R the title [host] wins over a body mention", rc("health_resources", m("[termux] Disk high", "same as oci-apps", 4)) == ["c3-infra-host-termux"])
# #2211 P4b host channels carry only host-level issues; P4a display names; P3 stale categories
check("P4b a nix / home-manager switch failure lands in the host channel", rc("health_resources", m("[oci-apps] home-manager switch FAILED", "activation script exited 1")) == ["c3-infra-host-oci-apps"])
check("P4b a container deployment error lands in the host channel", rc("health_resources", m("[oci-mail] Deploy FAILED", "compose up refused the stack")) == ["c3-infra-host-oci-mail"])
check("P4b an outdated / missing container (drift) item lands in the host channel", rc("health_containers", m("[oci-apps] Container drift", "3 outdated containers: caddy, db")) == ["c3-infra-host-oci-apps"] and rc("health_containers", m("[termux] missing container x", "")) == ["c3-infra-host-termux"])
check("P4b OS issues land in the host channel (disk, memory, kernel, systemd unit, tier1)", all(rc(t, m(ti, b)) == ["c3-infra-host-oci-apps"] or rc(t, m(ti, b))[0] == "c3-infra-host-oci-apps" for t, ti, b in [("health_resources", "[oci-apps] Disk 94%", ""), ("health_resources", "[oci-apps] Memory pressure", ""), ("logs_journal", "[arm-server-1] unit failed", ""), ("health_resources", "[oci-apps] kernel oom-killer", "")]))
check("P4b a SERVICE error never lands in a host channel (container unhealthy, endpoint down, app crash)", all(not any(c.startswith("c3-infra-host-") for c in rc(t, m(ti, b))) and rc(t, m(ti, b)) == ["c3-obsv-alerts-critical"] for t, ti, b in [("health_containers", "[oci-apps] Container webmail unhealthy", "healthcheck failing"), ("health_resources", "[oci-apps] Service Endpoint DOWN", "https://ide.example/ HTTP 502"), ("health_resources", "[oci-mail] stalwart crash loop", "panic in handler")]))
check("P4b the host-level declaration of the router equals the one the t-infra policy declares (always_topics + match present)", R["hosts"]["host_level"]["always_topics"] == ["logs_journal", "health_mesh"] and len(R["hosts"]["host_level"]["match"]) >= 5)
check("P4a the host channel display name is 'C3-Infra: Host-<peer>'", mmp.host_display("oci-apps", R) == "C3-Infra: Host-oci-apps" and [p["display"] for p in plan][:1] == ["C3-Infra: Host-oci-mail"])
check("P4a the layout rename also patches that display name", all(m_["display"] == "C3-Infra: Host-" + m_["to"][len("c3-infra-host-"):] for m_ in mmp.layout_moves(R, PEERS) if m_["to"].startswith("c3-infra-host-")))
lc = {c.lower() for c in B["alert_groups"]["legacy_categories"]}
check("P3 the stale HOSTS, ALERTS and INFRA categories are declared legacy", {"hosts", "alerts", "infra"} <= lc)
cats = [{"id": "h", "display_name": "Hosts", "type": "custom", "channel_ids": []}, {"id": "a", "display_name": "ALERTS", "type": "custom", "channel_ids": []},
        {"id": "i", "display_name": "Infra", "type": "custom", "channel_ids": ["c1"]}, {"id": "n", "display_name": "C3 Infra", "type": "custom", "channel_ids": ["c2"]}]
check("P3 empty stale categories are deleted; one that still holds a channel is never deleted", sorted(mmp.redundant_categories(cats, {"C3 Infra"}, B["alert_groups"]["legacy_categories"])) == ["a", "h"])
check("R a non-split topic is not split by host", rc("ops_backups", m("[oci-apps] Vault DB backup FAILED", pri=4)) == ["c3-obsv-engines-backups"])

# E
ok_msgs = [m("Daily DB Backup OK (13 dumps)", pri=3), m("Mail Health OK (67/79 passed)", "PASS=67 WARN=9 CRIT=0", 3), m("Daily Ops Summary", "Disk: 49%", 3),
           m("Health: 0 down, 157 up", pri=3), m("Evidence Vault 2026-12-18", pri=3), m("Gitea Mirror Sync OK", pri=1), m("anything", pri=2, tags=["white_check_mark"])]
check("E every all-good message is dropped (an all-green run posts nothing)", all(mmp.classify(x, R) != "post" for x in ok_msgs))
check("E the mail/backup success events never post when clean (mail.health_ok, backup.daily_ok, mail.autorepair_ok)", mmp.classify(m("Mail Health OK (67/79 passed)", "PASS=67 WARN=9 CRIT=0", 3), R) == "drop" and mmp.classify(m("Daily DB Backup OK (13 dumps)", "Bucket: x", 3), R) == "drop" and mmp.classify(m("Mail auto-repaired - 1 recovered, 2 deferred to next run", "re-injected", 3), R) == "resolve")
check("E a failed backup posts", mmp.classify(m("[oci-apps] Vault DB backup FAILED", pri=4), R) == "post")
check("E a report with something open posts", mmp.classify(m("Daily Ops Summary", "oci-apps: Disk: 94%", 3), R) == "post")
check("E a down probe report posts", mmp.classify(m("Health: 7 down, 150 up", "DOWN (7)", 4), R) == "post")
check("E CIRCUIT OPEN also reaches the paging stream c3-obsv-alerts-critical", rc("health_resources", m("[web-server] Tier-1 CIRCUIT OPEN: x", pri=5)) == ["c3-infra-host-oci-mail", "c3-obsv-alerts-critical"])
check("E a restart attempt does not reach the paging stream", "c3-obsv-alerts-critical" not in rc("health_resources", m("[web-server] Tier-1 restart: x", pri=4)))

# X
class API:
    def __init__(self, posts): self.posts, self.calls = posts, []
    def __call__(self, method, path, **kw):
        self.calls.append((method, path, kw))
        class Resp:
            def __init__(s, js): s.js, s.ok, s.text = js, True, ""
            def json(s): return s.js
        if path.startswith("/teams/") and "/channels/name/" in path: return Resp({"id": "c-" + path.rsplit("/", 1)[1]})
        if path.endswith("/posts?per_page=60"):
            return Resp({"order": [p["id"] for p in self.posts], "posts": {p["id"]: p for p in self.posts}})
        return Resp({})
def router(posts):
    api, hooks = API(posts), []
    return mmp.Router(R, api, lambda ch, text, hook=None: hooks.append((ch, text)), lambda: "t", lambda: IDS), api, hooks
err = {"id": "p1", "message": "**ALERT**\n**[arm-server-1] disk-watchdog (err)**\nFailed to start", "root_id": ""}
r, api, hooks = router([err])
did = r.handle("logs_journal", m("[arm-server-1] disk-watchdog resolved", "disk-watchdog.service is inactive", 3))
writes = [c for c in api.calls if c[0] in ("POST", "PUT")]
check("X a recovery makes no new channel post", hooks == [])
check("X it threads under the original and marks it [RESOLVED]", any(c[0] == "POST" and c[2]["json"].get("root_id") == "p1" for c in writes) and any(c[0] == "PUT" and c[1] == "/posts/p1/patch" and c[2]["json"]["message"].startswith("[RESOLVED]") for c in writes) and did == [("resolve", "c3-infra-host-oci-apps")])
r, api, hooks = router([])
r.handle("logs_journal", m("[arm-server-1] disk-watchdog resolved", "", 3))
check("X a recovery with no open error posts and writes nothing", hooks == [] and not [c for c in api.calls if c[0] in ("POST", "PUT")])
r, api, hooks = router([])
r.handle("health_resources", m("[web-server] Tier-1 CIRCUIT OPEN: stalwart", "x", 5))
check("X an error is posted to the host channel and to the paging stream", hooks and [h[0] for h in hooks] == ["c3-infra-host-oci-mail", "c3-obsv-alerts-critical"])
r, api, hooks = router([])
for x in ok_msgs: r.handle("ops_reports", x)
check("X an all-green run through the router posts nothing and writes nothing", hooks == [] and not [c for c in api.calls if c[0] in ("POST", "PUT")])

# A #2201 live alert audit (24 h): nothing but a real error or its resolve-in-place reaches a channel
cl = lambda topic, msg: mmp.classify(msg, R, topic)
check("A a push / PR / release activity feed post is dropped (not an error)", all(cl(tp, m(ti, "Repo: x", 3)) == "drop" for tp, ti in [("dev_pull-requests", "[PR] opened"), ("dev_releases", "[RELEASE] v1"), ("ci_repos-commits", "x")]))
# #2243 the commits feed: dev_commits is exempt from errors-only, whatever the title, priority or repetition
def commits_bad(rt):
    pushes = [m("[PUSH] diegonmarcos pushed r", "Repo: x", 3), m("[PUSH] OK: all recovered", "Repo: x", 2), m("[BRANCH] x", "sshd[1]: Connection closed by y", 1)]
    bad = [p["title"] for p in pushes if mmp.classify(p, rt, "dev_commits") != "post"]
    hooks = []
    earlier = {"id": "p9", "message": "**[PUSH] diegonmarcos pushed r**\nRepo: x", "root_id": "", "create_at": __import__("time").time() * 1000 - 60e3}
    rr = mmp.Router(rt, API([earlier]), lambda ch, text, hook=None: hooks.append(ch), lambda: "t", lambda: IDS)
    rr.handle("dev_commits", pushes[0])
    if hooks != ["c3-stores-1-src-commits"]: bad.append(f"a second push of one repo reached {hooks}")
    return bad
check("C dev_commits is never classified as info: every push posts to c3-stores-1-src-commits, also the second of one repo", commits_bad(R) == [])
_nx = copy.deepcopy(R); _nx["errors_only"]["exempt_topics"] = []; _nx["errors_only"]["info_topics"].append("dev_commits")
check("C red on mutant: dev_commits treated as an info feed again", commits_bad(_nx) != [])
# a success or recovery published to the info topic with from-<topic> is handled as that topic
r, api, hooks = router([err])
did = r.handle("info_digest", dict(m("[arm-server-1] disk-watchdog resolved", "disk-watchdog.service is inactive", 2), tags=["white_check_mark", "from-logs_journal"]))
check("I a recovery from the info topic still resolves the original error post and posts nothing new", did == [("resolve", "c3-infra-host-oci-apps")] and hooks == [])
r, api, hooks = router([])
for tg in ("from-ci_gha", "from-health_targets", "from-ci_repos-commits"):
    r.handle("info_digest", dict(m("w", "Status: completed (success)", 2), tags=["white_check_mark", tg]))
r.handle("info_digest", m("Weekly Capacity Review", "Disk: 40%", 2))
check("I successes on the info topic post nothing to any channel", hooks == [])
check("I the info topic is declared as a layout topic and as the router's info_topic", R["errors_only"]["info_topic"] == "alert_resolve" and R["errors_only"]["legacy_info_topics"] == ["info_digest"] and "alert_resolve" not in R["topic_channels"])
check("A a priority-4 event on a feed topic still posts (an actual failure is never hidden)", cl("dev_commits", m("[PUSH] webhook failing", "x", 4)) == "post")
check("A a tier-1 restart ATTEMPT is dropped; the CIRCUIT OPEN after the third attempt is the error", cl("health_resources", m("[web-server] Tier-1 restart: x", "Attempt 1/3 - x was not running.", 4)) == "drop" and cl("health_resources", m("[web-server] Tier-1 CIRCUIT OPEN: x", "failed to stay up", 5)) == "post")
check("A sshd connection-reset journal noise is dropped, a failed unit is not", cl("logs_journal", m("[services-server] unknown (err)", "Dec 19 13:15:00 sshd[70985]: error: send_error: write: Connection reset by peer", 3)) == "drop" and cl("logs_journal", m("[arm-server-1] disk-watchdog (err)", "systemd[1]: Failed to start disk-watchdog.service", 3)) == "post")
dup = {"id": "p1", "message": "**ALERT**\n**[Dagu FAIL] dev_gha-status**\nexit 1", "root_id": "", "create_at": __import__("time").time() * 1000 - 3600e3}
r, api, hooks = router([dup])
r.handle("ci_dagu", m("[Dagu FAIL] dev_gha-status", "exit 1", 4))
check("A the same error title already open within dedup_s is not posted again", hooks == [] and R["errors_only"]["dedup_s"] == 21600)
old = dict(dup, create_at=__import__("time").time() * 1000 - 7 * 3600e3)
r, api, hooks = router([old])
r.handle("ci_dagu", m("[Dagu FAIL] dev_gha-status", "exit 1", 4))
check("A after the window it posts once more as a reminder", len(hooks) == 1)
r, api, hooks = router([dict(dup, message="[RESOLVED] " + dup["message"])])
r.handle("ci_dagu", m("[Dagu FAIL] dev_gha-status", "exit 1", 4))
check("A a resolved earlier post does not suppress a new failure", len(hooks) == 1)
r, api, hooks = router([dup])
r.handle("ci_dagu", m("[Dagu FAIL] health_disk-guard", "exit 1", 4))
check("A a different title in the same channel posts", len(hooks) == 1)

# F #2201 families: app-<name>, web-<name> (site, svc and pages alike), c3_*; an existing site-/svc-/pages- channel is renamed in place
fr = [{"id": "site:example-com", "section": "websites", "kind": "website", "name": "example-com", "label": "example.com"}, {"id": "svc:alerts-api", "section": "websites", "kind": "web-service", "name": "alerts-api", "label": "alerts-api"},
      {"id": "pages:cloud-spec", "section": "websites", "kind": "pages", "name": "cloud-spec", "label": "spec"}, {"id": "app:cloud-chat", "section": "apps", "kind": "app", "name": "cloud-chat", "label": "cloud-chat"}]
fp = [p for p in mmp.plan_channels(fr, G, R) if p["kind"] != "layout"]
check("F #2215 site-, svc- and pages- rows plan as c3-svc-web-<name>; apps as c3-svc-app-<name>", [p["name"] for p in fp] == ["c3-svc-web-example-com", "c3-svc-web-alerts-api", "c3-svc-web-cloud-spec", "c3-svc-app-cloud-chat"])
check("F the web family is in SVC-WEBSITES, the apps in SVC-APPS, the catalogue ids are untouched", all(p["category"] == "C3-SERVICES / SVC-WEBSITES" for p in fp[:3]) and fp[3]["category"] == "C3-SERVICES / SVC-APPS" and [p["id"] for p in fp[:3]] == ["site:example-com", "svc:alerts-api", "pages:cloud-spec"])
check("F the tree display names: Svc-Web: <label> (the domain), Svc-App: <name>", [p["display"] for p in fp] == ["Svc-Web: example.com", "Svc-Web: alerts-api", "Svc-Web: spec", "Svc-App: cloud-chat"])
fr2 = fr + [{"id": "svc:example-com", "section": "websites", "kind": "web-service", "name": "example-com", "label": "x"}]
fn = [p["name"] for p in mmp.plan_channels(fr2, G, R) if p["kind"] != "layout"]
check("F a site and a service of one name never share a channel (the second gets a hash)", len(set(fn)) == len(fn) and fn[0] == "c3-svc-web-example-com" and fn[4].startswith("c3-svc-web-example-com-"))
class FP:
    def __init__(s, names): s.channels_by_name = {n: {"id": "id-" + n, "name": n} for n in names}; s.calls = []; s.mm = s
    def api(s, method, path, **kw):
        s.calls.append((method, path, kw))
        class Rs:
            ok, text = True, ""
            def json(z): return {"id": path.split("/")[2], "name": kw["json"]["name"]}
        return Rs()
fprov = FP(["site-example-com", "svc-alerts-api", "app-cloud-chat", "pages-cloud-spec", "web-cloud-spec"])
n = mmp.rename_families(fprov, fr, R)
ren = {c[1]: c[2]["json"]["name"] for c in fprov.calls}
check("F an existing site-/svc-/app-/web- channel is renamed in place, newest family first (same channel id, history kept)", n == 4 and ren == {"/channels/id-site-example-com/patch": "c3-svc-web-example-com", "/channels/id-svc-alerts-api/patch": "c3-svc-web-alerts-api", "/channels/id-app-cloud-chat/patch": "c3-svc-app-cloud-chat", "/channels/id-web-cloud-spec/patch": "c3-svc-web-cloud-spec"} and "pages-cloud-spec" in fprov.channels_by_name)
fprov2 = FP(["web-example-com", "c3-svc-web-example-com"])
check("F an existing target is never overwritten: the former channel stays for the operator", mmp.rename_families(fprov2, fr[:1], R) == 0 and not fprov2.calls and "web-example-com" in fprov2.channels_by_name)
fprov.calls.clear()
check("F a second pass writes nothing", mmp.rename_families(fprov, fr, R) == 0 and not fprov.calls)
LIVE = json.load(open(os.path.join(HERE, "..", "..", "..", "infra-api_cloudy-c3-api", "src", "code", "api", "alert-channels.json")))["channels"]
webrows = [r for r in LIVE if r["kind"] in ("website", "web-service", "pages")]
webplan = [p for p in mmp.plan_channels(LIVE, G, R) if p["id"] in {r["id"] for r in webrows}]
check("F #2201 #2215 route parity over the live catalogue: every site/svc/pages row keeps exactly one channel, all c3-svc-web-<name>, none lost or doubled", len(webplan) == len(webrows) and len({p["name"] for p in webplan}) == len(webrows) and all(p["name"].startswith("c3-svc-web-") for p in webplan))
appplan = [p for p in mmp.plan_channels(LIVE, G, R) if p["kind"] == "app"]
check("F #2215 every app row keeps exactly one channel c3-svc-app-<name> (%d)" % len(appplan), len(appplan) == sum(r["kind"] == "app" for r in LIVE) and len({p["name"] for p in appplan}) == len(appplan) and all(p["name"].startswith("c3-svc-app-") for p in appplan))
if any("channel" in r for r in LIVE):
    planned = {p["id"]: p["name"] for p in mmp.plan_channels(LIVE, G, R)}
    check("F #2215 the catalogue's channel of every app and web row is the channel the provisioner plans", all(planned.get(r["id"]) == r["channel"] for r in LIVE if r["kind"] in ("app", "website", "web-service", "pages")))
    check("F #2215 the catalogue's tree path of every app and web row is the folder the provisioner files it in", all(" / ".join(r["path"][1:] if len(r["path"]) > 1 else r["path"]) == mmp.tree_category(r["channel"], TREE) for r in LIVE if r["kind"] in ("app", "website", "web-service", "pages")))
else:
    check("F #2215 the catalogue carries the channel and tree path of every row (regenerate api/alert-channels.json)", False)

# T #2201 defense in depth: a tier1 event for a service the host does not declare is one config warning in the host channel, never a page
DECL = {"hosts": {"oci-apps": ["stalwart", "stalwart-sorter", "caddy"], "oci-mail": ["maddy", "caddy-l4"], "oci-analytics": ["umami"]}, "all": ["gha-agent"]}
def trouter(posts, decl=DECL):
    api, hooks = API(posts), []
    return mmp.Router(R, api, lambda ch, text, hook=None: hooks.append((ch, text)), lambda: "t", lambda: IDS, (lambda: decl)), api, hooks
FALSE_PAGE = m("[web-server] Tier-1 CIRCUIT OPEN: stalwart / stalwart-sorter", "x", 5)
r, api, hooks = trouter([])
did = r.handle("health_resources", FALSE_PAGE, channel="c3-obsv-alerts-critical")
check("T the false page (stalwart on web-server = oci-mail, declared on oci-apps) does not reach c3-obsv-alerts-critical", all(h[0] != "c3-obsv-alerts-critical" for h in hooks))
check("T it becomes ONE config warning in c3-infra-host-oci-mail naming the declaring host", [h[0] for h in hooks] == ["c3-infra-host-oci-mail"] and "Tier-1 config" in hooks[0][1] and "declared on oci-apps" in hooks[0][1] and did == [("config-warning", "c3-infra-host-oci-mail")])
for _ in range(3):
    r.handle("health_resources", FALSE_PAGE, channel="c3-obsv-alerts-critical")
check("T the same warning is never repeated (every six-minute page of the watchdog stays one warning)", len(hooks) == 1)
r2, api2, hooks2 = trouter([{"id": "p9", "message": hooks[0][1], "root_id": ""}])
r2.handle("health_resources", FALSE_PAGE, channel="c3-obsv-alerts-critical")
check("T a restart does not repeat the warning already in the channel", hooks2 == [])
r, api, hooks = trouter([])
r.handle("health_resources", m("[oci-apps] Tier-1 CIRCUIT OPEN: stalwart / stalwart-sorter", "x", 5), channel="c3-obsv-alerts-critical")
check("T a real tier1 failure of containers declared on their host still pages (host channel + paging stream path)", [h[0] for h in hooks] == ["c3-obsv-alerts-critical"] and "config" not in hooks[0][1].lower())
r, api, hooks = trouter([])
r.handle("health_resources", m("[web-server] Tier-1 CIRCUIT OPEN: maddy", "x", 5), channel="c3-obsv-alerts-critical")
check("T a declared container of the alias host (web-server = oci-mail) still pages", [h[0] for h in hooks] == ["c3-obsv-alerts-critical"])
r, api, hooks = trouter([])
r.handle("health_resources", m("[web-server] Tier-1 CIRCUIT OPEN: maddy / stalwart", "x", 5), channel="c3-obsv-alerts-critical")
check("T a mixed list pages only for the declared container and warns for the other", [h[0] for h in hooks] == ["c3-infra-host-oci-mail", "c3-obsv-alerts-critical"] and "maddy" in hooks[1][1] and "stalwart" not in hooks[1][1].replace("declared there", ""))
r, api, hooks = trouter([])
r.handle("health_resources", m("[web-server] Tier-1 restart: stalwart Attempt 1/3", "x", 4), channel="c3-obsv-alerts-critical")
r.handle("health_resources", m("[web-server] Tier-1 resolved: stalwart is running again", "x", 3), channel="c3-obsv-alerts-critical")
check("T the restart attempt (dropped) and the resolved of an undeclared container post nothing at all", hooks == [])
r, api, hooks = trouter([])
r.handle("health_resources", m("[web-server] Tier-1 CIRCUIT OPEN: gha-agent", "x", 5), channel="c3-obsv-alerts-critical")
check("T a container declared on every host (all) still pages", [h[0] for h in hooks] == ["c3-obsv-alerts-critical"])
r, api, hooks = trouter([], None)
r.handle("health_resources", FALSE_PAGE, channel="c3-obsv-alerts-critical")
check("T declarations unreadable: fail open, the event pages as before", [h[0] for h in hooks] == ["c3-obsv-alerts-critical"])
r, api, hooks = trouter([])
r.handle("health_resources", m("[oci-apps] Memory pressure", "x", 4), channel="c3-obsv-alerts-critical")
check("T a non-tier1 event is untouched by the rule", [h[0] for h in hooks] == ["c3-obsv-alerts-critical"])
check("T the router is wired to the declarations in the provisioner and the bridge (url declared, env in compose)", "declared_fetcher(cfg.get(\"declared_url\"))" in open(os.path.join(HERE, "mm-provision.py")).read() and "mod.declared_fetcher(" in open(os.path.join(HERE, "ntfy-bridge.py")).read() and "MM_DECLARED_CONTAINERS_URL" in open(os.path.join(HERE, "..", "compose.nix")).read() and B["declared_containers_url"].endswith("/alerts/declared-containers"))
_t = [0.0]; _calls = []
class _R:
    def raise_for_status(s): pass
    def json(s): return DECL
_f = mmp.declared_fetcher("http://x/d", ttl=300, get=lambda u, timeout=0: (_calls.append(u), _R())[1], clock=lambda: _t[0])
_f(); _f(); _t[0] = 400; _f()
check("T the declarations are cached for the TTL and re-read after it", len(_calls) == 2)

# L
rows = [{"id": f"infra:{t}", "section": "infra", "kind": "infra", "name": t, "label": t, "topic": t} for t in R["topic_channels"]] + [{"id": "infra:zz_unmapped", "section": "infra", "kind": "infra", "name": "zz_unmapped", "label": "zz_unmapped", "topic": "zz_unmapped"}, {"id": "app:cloud-superapp", "section": "apps", "kind": "app", "name": "cloud-superapp", "label": "cloud-superapp"}]
pl = mmp.plan_channels(rows, G, R)
names = [p["name"] for p in pl]
check("L merged topics share one channel (no duplicate name)", len(names) == len(set(names)))
cats = {p["name"]: p["category"] for p in pl}
check("L every layout channel is filed in its tree folder", all(cats[n] == mmp.layout_category(n, R) != "UNFILED" for n in set(R["topic_channels"].values())) and cats["c3-obsv-engines-backups"] == "C3-OBSV / ENGINES" and cats["c3-network-mesh"] == "C3-NETWORK" and cats["c3-stores-2-build-gha"] == "C3-STORES" and cats["c3-obsv-alerts-critical"] == "C3-OBSV / ALERTS")
check("L cloud-sa-notifications joins the app channel app-cloud-superapp (one channel, both topics)", [p for p in pl if p["name"] == "c3-svc-app-cloud-superapp"][0]["topics"] == ["cloud-sa-notifications"] and "cloud-sa-notifications" in R["topic_channels"])
check("L a topic the layout does not name keeps its own channel, shown under UNFILED (never hidden)", [p for p in pl if p["name"] == "zz_unmapped"][0]["category"] == "UNFILED")
check("L every layout topic is mirrored into its channel", all(t in [x for p in pl for x in p["topics"]] for t in R["topic_channels"]))
check("L the channel without a feed yet is created by the layout (vpn); the duplicates deploy-containers and engines digest are merged away", "c3-network-vpn" in names and not ({"c3_stores_deploy-containers", "c3_obsv_engines_digest"} & set(names)))
froms_all = {o for m_ in R["moves"] for o in m_.get("from") or []}
check("L #2201 audit: the merged duplicates are archived into their target with a pointer, so no route is lost", {"c3_stores_deploy-containers", "c3_obsv_engines_digest"} <= froms_all and [m_["to"] for m_ in R["moves"] if "c3_stores_deploy-containers" in m_["from"]] == ["c3-stores-3-deploy-ship"] and [m_["to"] for m_ in R["moves"] if "c3_obsv_engines_digest" in m_["from"]] == ["c3-obsv-engines-ops-reports"])
pol = os.path.join(HERE, "../../../../cloudy-t-infra/1_cloud-configs/src/inputs/notify-policy.json")
if os.path.exists(pol):
    L = json.load(open(pol))["alert_layout"]["channels"]
    want = {tp: n.replace("c3-svc-app-<name>", "c3-svc-app-cloud-superapp") for n, c in L.items() for tp in c["legacy_topics"] if tp != "all"}
    check("L parity: Cloud Chat topic_channels equals the notify-policy alert_layout topic mapping", R["topic_channels"] == want)
else:
    print("skip L parity with notify-policy.json (cloudy-t-infra not beside this repo)")

class Prov:
    team_id = "t1"
    def __init__(self, chans):
        disp = {m["to"]: (m.get("display") or m["to"])[:64] for m in mmp.layout_moves(R, PEERS)}
        self.channels_by_name, self.writes = {n: {"id": "id-" + n, "name": n, "display_name": disp.get(n, n)} for n in chans}, []
    def refresh_channels(self): pass
    class mm:
        calls = []
        @staticmethod
        def api(method, path, **kw):
            Prov.mm.calls.append((method, path, kw))
            class Resp:
                ok, text = True, ""
                def json(s): return {"id": "x", "name": kw.get("json", {}).get("name", "")}
            return Resp()
pv = Prov(["health_targets", "health-probes", "alerts-page", "health_endpoints", "host-oci-mail", "cloud-sa-notifications", "c3-svc-app-cloud-superapp"])
w1 = mmp.apply_layout(pv, R, PEERS)
puts = [c for c in Prov.mm.calls if c[0] == "PUT"]
check("L the first existing source is renamed into the target (history kept), the others are archived with a pointer header", w1 >= 5 and any(c[2]["json"].get("name") == "c3-obsv-alerts-critical" for c in puts) and any("Moved to ~c3-obsv-alerts-critical" in str(c[2]) for c in puts) and sum(1 for c in Prov.mm.calls if c[0] == "DELETE") >= 3)
check("L a legacy host-<peer> channel is renamed to c3-infra-host-<peer> (history kept)", any(c[2]["json"].get("name") == "c3-infra-host-oci-mail" for c in puts))
check("L cloud-sa-notifications is archived into app-cloud-superapp with a pointer header", any("Moved to ~c3-svc-app-cloud-superapp" in str(c[2]) for c in puts))
mmp.apply_layout.audited = False; Prov.mm.calls.clear(); pv2 = Prov(["c3-obsv-alerts-critical", "c3-infra-host-oci-mail", "c3-svc-app-cloud-superapp"])
check("L a second pass over the settled layout writes nothing", mmp.apply_layout(pv2, R, PEERS) == 0 and not [c for c in Prov.mm.calls if c[0] != "GET"])
check("L the audit looks every legacy name up with include_deleted so an archived channel is proven, not assumed", any("include_deleted=true" in c[1] for c in Prov.mm.calls))
Prev = Prov(["c3-stores-2-build-gha"]); Prev.channels_by_name["c3-stores-2-build-gha"]["display_name"] = "ci_gha"; Prov.mm.calls.clear()
check("L a renamed channel that kept its old display name is patched to the declared one", mmp.apply_layout(Prev, R, PEERS) == 1 and any(c[0] == "PUT" and c[2]["json"].get("display_name") == "C3-Stores: 2-Build-gha" for c in Prov.mm.calls))

# archived legacy channels point to their FINAL c3_* channel (header repaired: restore, patch, archive again)
mv_all = mmp.layout_moves(R, PEERS)
tos = {m_["to"] for m_ in mv_all}; froms = [o for m_ in mv_all for o in m_.get("from") or []]
check("L every legacy name has exactly one declared pointer", len(froms) == len(set(froms)))
renamed_all = [o for m_ in mv_all for o in m_.get("renamed_from") or []]
check("L no pointer targets an intermediate name: every target is in a tree folder and is never itself a former name", all(mmp.tree_place(t_, TREE) for t_ in tos) and not (tos & set(froms)) and not (tos & set(renamed_all)))
check("L #2215 every former name is renamed into exactly one target", len(renamed_all) == len(set(renamed_all)) and not (set(renamed_all) & set(froms)))
check("L the pointer header text names the final channel", all(mmp.pointer_header(m_["to"]).startswith("Moved to ~" + m_["to"] + ":") for m_ in mv_all))
class Prov3(Prov):
    pass
Prov.mm.calls.clear(); mmp.apply_layout.audited = False
class Resp3:
    ok, text = True, ""
    def __init__(s, js): s.js = js
    def json(s): return s.js
def api3(method, path, **kw):
    Prov.mm.calls.append((method, path, kw))
    if method == "GET" and "include_deleted" in path: return Resp3({"id": "arch-" + path.split("/name/")[1].split("?")[0], "delete_at": 5, "header": "Moved to ~health-probes: stale", "total_msg_count": 3})
    return Resp3({"id": "x", "name": ""})
pv3 = Prov(["c3-obsv-alerts-critical", "c3-infra-host-oci-mail", "c3-svc-app-cloud-superapp"]); pv3.mm = types.SimpleNamespace(api=api3)
mmp.apply_layout(pv3, R, PEERS)
seq = [c[0] + " " + c[1].split("/")[-1] for c in Prov.mm.calls if "arch-alerts-page" in c[1]]
check("L a stale pointer is repaired: restore, patch the header to the final target, archive again", seq[:3] == ["POST restore", "PUT patch", "DELETE arch-alerts-page"], ) if seq else check("L a stale pointer is repaired", False)
check("L the repaired header names c3-obsv-alerts-critical", any(c[0] == "PUT" and "arch-alerts-page" in c[1] and c[2]["json"].get("header", "").startswith("Moved to ~c3-obsv-alerts-critical") for c in Prov.mm.calls))

# the bridge's own channel sync must follow the layout (else a restart archives the renamed channel and recreates the legacy one)
bsrc = open(os.path.join(HERE, "ntfy-bridge.py")).read()
check("L the bridge channel sync names channels through the layout (wanted and create-missing)", "wanted = {topic_channel(t)" in bsrc and "name = topic_channel(topic)" in bsrc and "def topic_channel" in bsrc)

# N #2201 channel titles: every display name is "C3 <Group>: <Name>" with no extra words; the explanation lives in the purpose
import re as _re
disp = [(m_["to"], m_["display"]) for m_ in mmp.layout_moves(R, PEERS) if m_["to"].startswith("c3-") and not m_["to"].startswith("c3-svc-")]
check("N every C3 channel display name is 'C3-<Group>: <Name>' (no parentheses, no explanation)", disp and all(_re.fullmatch(r"C3-(Infra|Network|Stores|Obsv): [A-Za-z0-9][A-Za-z0-9 _.-]*", d) for _, d in disp))
check("N the paging channel reads exactly 'C3-Obsv: Alerts-critical'", dict(disp)["c3-obsv-alerts-critical"] == "C3-Obsv: Alerts-critical")
check("N the layout names the group of each channel in its title (infra, network, stores, obsv)", all(d.startswith("C3-" + {"c3-infra": "Infra", "c3-network": "Network", "c3-stores": "Stores", "c3-obsv": "Obsv"}["-".join(n.split("-")[:2])] + ": ") for n, d in disp))
check("N every declared display name is the tree's display of the channel", all(mmp.tree_display(n, TREE) == d for n, d in disp))
check("N the words that left the title are declared as the channel purpose", all(m_.get("purpose") for m_ in R["moves"] if m_["to"] in ("c3-obsv-alerts-critical", "c3-obsv-engines-ops-reports")))
pn = Prov(["c3-obsv-alerts-critical", "c3-network-vpn"]); pn.channels_by_name["c3-obsv-alerts-critical"].update(display_name="C3 Obsv: health (only when something is down)", purpose="old")
pn.channels_by_name["c3-network-vpn"]["display_name"] = "C3 Network: vpn"; Prov.mm.calls.clear(); mmp.apply_layout.audited = False
mmp.enforce_display(pn, R, PEERS)
pu = {c[1]: c[2]["json"] for c in Prov.mm.calls if c[0] == "PUT"}
check("N an existing channel with the old title is patched to the declared title and purpose (declared channels included)", pu.get("/channels/id-c3-obsv-alerts-critical/patch", {}).get("display_name") == "C3-Obsv: Alerts-critical" and "only when" in pu["/channels/id-c3-obsv-alerts-critical/patch"].get("purpose", "") and pu.get("/channels/id-c3-network-vpn/patch", {}).get("display_name") == "C3-Network: VPN")
Prov.mm.calls.clear(); mmp.enforce_display(pn, R, PEERS)
check("N a second pass patches nothing", not [c for c in Prov.mm.calls if c[0] == "PUT"])

# M the mirror splits the catalogue's keyed topics into streams a server accepts (one 7 KB URL answered 400 on every pass)
tp = ["al-app-x%03d-%s" % (i, "a" * 20) for i in range(160)]
gr = mmp.chunk_topics(tp, 3800)
check("M 160 keyed topics split into several streams, none over the URL budget, none lost or doubled", len(gr) > 1 and all(len(",".join(g)) <= 3800 for g in gr) and [t for g in gr for t in g] == tp)

check("M a refused stream backs off (doubling to 5 min, at least 1 min on a 429) instead of retrying every 3 s", mmp.backoff_secs(3, "400") == 6 and mmp.backoff_secs(200, "x") == 300 and mmp.backoff_secs(3, "429 Too Many Requests") >= 60)

# P #2215 route parity of the in-place renames against the FROZEN routing (fixtures/routing-before-2215.json): no route lost
import copy
F0 = json.load(open(os.path.join(HERE, "fixtures", "routing-before-2215.json")))
FR = F0["alert_routing"]
def renames_of(r):
    """{former channel: new slug} the routing declares: moves[].renamed_from, the host legacy prefixes per peer."""
    out = {o: m_["to"] for m_ in r.get("moves") or [] for o in m_.get("renamed_from") or []}
    for p_ in PEERS:
        for pre in (r.get("hosts") or {}).get("rename_only_prefixes") or []:
            out[mmp.sanitize_channel(pre + p_["id"])] = mmp.host_channel(p_["id"], r)
    return out
CORPUS = [(t, m("[%s] %s FAILED" % (pp, t), "x", 4)) for t in FR["topic_channels"] for pp in ("oci-apps", "nobody")] + [
    ("health_resources", m("[web-server] Tier-1 restart: x", pri=4)), ("logs_journal", m("[arm-server-1] disk-watchdog (err)", pri=3)),
    ("health_mesh", m("Mesh Health FAILED", "Unreachable peers:\n  - termux (10.0.0.9) port 22 UNREACHABLE\n  - surface-pro8 (10.0.0.5) port 22 UNREACHABLE", 5)),
    ("health_resources", m("Memory pressure", pri=3)), ("health_resources", m("Disk usage high", "oci-apps root volume at 95%", 4)),
    ("logs_journal", m("unit failed", "arm-server-1: disk-watchdog.service failed", 3)), ("health_resources", dict(m("Disk full", "root volume at 97%", 4), host="termux")),
    ("health_resources", m("[web-server] Tier-1 CIRCUIT OPEN: x", pri=5)), ("health_containers", m("[oci-apps] Container webmail unhealthy", "healthcheck failing")),
    ("health_resources", m("[oci-apps] Service Endpoint DOWN", "https://ide.example/ HTTP 502")), ("ops_backups", m("[oci-apps] Vault DB backup FAILED", pri=4)),
    ("health_containers", m("[oci-apps] Container drift", "3 outdated containers: caddy, db")), ("zz_unmapped", m("x FAILED", "", 4))] + [(t, x) for t in ("ops_reports", "dev_commits") for x in ok_msgs]
def route_parity(old_r, new_r):
    """Every failure of plan section 6 points 1, 3 and 5 for a frozen and a live routing (empty list = parity)."""
    errs, rn = [], renames_of(new_r)
    olds = sorted(set(old_r["topic_channels"].values()) | {m_["to"] for m_ in old_r["moves"]} | {x["name"] for x in old_r["extra_channels"]} | {old_r["page_channel"]}
                  | {mmp.sanitize_channel(old_r["hosts"]["prefix"] + p_["id"]) for p_ in PEERS})
    errs += ["1 no rename for " + o for o in olds if o not in rn]
    tgt = {}
    for o, n_ in rn.items():
        if tgt.setdefault(n_, o) != o:
            errs.append(f"1 {o} and {tgt[n_]} share {n_}")
    rename = lambda c: rn.get(c, c)
    for t, msg in CORPUS:                                   # 3: the same messages resolve to rename() of what they resolved to
        a = [rename(c) for c in mmp.route_channels(t, msg, old_r, IDS)]
        b = mmp.route_channels(t, msg, new_r, IDS)
        if a != b:
            errs.append(f"3 {t} {msg['title'][:30]}: {b} != rename({a})")
        if mmp.classify(msg, old_r, t) != mmp.classify(msg, new_r, t):
            errs.append(f"5 {t} {msg['title'][:30]}: errors-only class changed")
    for k in ("errors_only", "tier1_declared", "page_title", "apply_layout"):
        if old_r.get(k) != new_r.get(k):
            errs.append(f"5 {k} changed")
    for k in ("split_topics", "also_base_topics", "aliases", "host_level"):
        if old_r["hosts"].get(k) != new_r["hosts"].get(k):
            errs.append(f"5 hosts.{k} changed")
    if set(old_r["topic_channels"]) != set(new_r["topic_channels"]):
        errs.append("3 the set of routed topics changed")
    for o_mv in old_r["moves"]:                             # every former merge keeps its sources on the renamed target
        n_mv = [x for x in new_r["moves"] if x["to"] == rename(o_mv["to"])]
        if not n_mv or not set(o_mv["from"]) <= set(n_mv[0].get("from") or []):
            errs.append(f"3 the merges into {o_mv['to']} are not kept on {rename(o_mv['to'])}")
    return errs
def declared_since_freeze(r):
    """The routing changes declared after the freeze, applied to it so parity still covers everything else: the info topic for
    successes and recoveries (mirrored into the engines reports channel) and the commits feed exempt from errors-only (#2243)."""
    r = copy.deepcopy(r)
    r["topic_channels"]["info_digest"] = r["topic_channels"]["ops_reports"]  # the frozen name of that channel
    for k in ("info_topic", "_doc_info_topic", "legacy_info_topics"):      # #2398 the control topic; info_digest carries errors only
        r["errors_only"][k] = B["alert_routing"]["errors_only"][k]
    r["errors_only"]["exempt_topics"] = ["dev_commits"]
    r["errors_only"]["info_topics"].remove("dev_commits")
    r["errors_only"]["_doc_exempt"] = B["alert_routing"]["errors_only"]["_doc_exempt"]
    r["errors_only"]["dedup_exempt_topics"] = ["ci_gha"]      # #2323 every failed run posts
    r["errors_only"]["_doc_dedup_exempt"] = B["alert_routing"]["errors_only"]["_doc_dedup_exempt"]
    return r
FR = declared_since_freeze(FR)
perr = route_parity(FR, B["alert_routing"])
check("P 1/3/5 route parity against the frozen routing (total, one-to-one, every topic and message of the corpus, errors-only): " + "; ".join(perr[:5]), not perr)
check("P the corpus covers every frozen topic, the host split, aliases, the page path and the errors-only cases (%d messages)" % len(CORPUS), len(CORPUS) >= 2 * len(FR["topic_channels"]) + 20)
check("P the frozen routing is the pre-rename one", FR["page_channel"] == "c3_obsv_health" and FR["hosts"]["prefix"] == "c3_infra_")
fc = F0["chat_groups"]["groups"][0]["topics"]; nc = B["chat_groups"]["groups"][0]["topics"]
check("P C3-BOT: every former topic channel <group>--<topic> is the legacy channel of exactly one topic, telegram threads and purposes unchanged",
      sorted(f"c3-bot--{t['slug']}" for t in fc) == sorted(o for t in nc for o in t["legacy_channels"]) and {t["slug"]: (t["telegram_thread"], t["purpose"], t["icon"]) for t in fc} == {t["slug"]: (t["telegram_thread"], t["purpose"], t["icon"]) for t in nc})
check("P AGENTS: every former agent group channel is renamed in place to agent-<slug>-group",
      {b_["group_channel"]: b_["slug"] for b_ in F0["agent_bots"]["bots"]} == {o: m_["to"][len("agent-"):-len("-group")] for m_ in B["alert_routing"]["moves"] for o in m_.get("renamed_from") or [] if o.startswith("agent-")}
      and all(b_["group_channel"] == f"agent-{b_['slug']}-group" for b_ in B["agent_bots"]["bots"]))
mp = os.path.join(HERE, "../../../../cloudy-t-infra/1_cloud-configs/src/inputs/chat-rename-2215.json")
if os.path.exists(mp):
    MP = json.load(open(mp)); rn = renames_of(B["alert_routing"])
    check("P the declared renames equal cloudy-t-infra chat-rename-2215.json (channels, agents)", all(rn.get(o) == n_ for o, n_ in {**MP["channels"], **MP["agents"]}.items()))
    check("P the C3-BOT channels equal chat-rename-2215.json groups", {o: t["channel"] for t in nc for o in t["legacy_channels"]} == MP["groups"])
else:
    print("skip P parity with chat-rename-2215.json (cloudy-t-infra not beside this repo)")
# 8 mutations: each must turn the parity red
def mut(f):
    r2 = copy.deepcopy(B["alert_routing"]); f(r2); return route_parity(FR, r2)
MUTS = {
    "a rename row dropped": lambda r2: next(x for x in r2["moves"] if x["to"] == "c3-stores-2-build-ghcr").__setitem__("renamed_from", []),
    "two former channels pointed at one slug": lambda r2: next(x for x in r2["moves"] if x["to"] == "c3-stores-2-build-ghcr").__setitem__("to", "c3-stores-2-build-gha"),
    "a topic routed to another channel": lambda r2: r2["topic_channels"].__setitem__("health_dns", "c3-network-edge"),
    "the page channel not renamed": lambda r2: r2.__setitem__("page_channel", "c3-obsv-alerts-warn"),
    "an errors-only rule changed": lambda r2: r2["errors_only"]["informational_title"].pop(),
    "the host split changed": lambda r2: r2["hosts"]["split_topics"].remove("logs_journal"),
    "a former merge source lost": lambda r2: next(x for x in r2["moves"] if x["to"] == "c3-obsv-alerts-critical")["from"].remove("alerts-page"),
}
for n_, f in MUTS.items():
    check("P 8 mutation is caught: " + n_, len(mut(f)) > 0)
# while the rename has not run yet, a message still reaches the channel under its former name
class LegacyAPI(API):
    def __call__(self, method, path, **kw):
        if path.startswith("/teams/") and "/channels/name/" in path and not path.rsplit("/", 1)[1].startswith("c3_"):
            self.calls.append((method, path, kw))
            class Miss:
                ok, text = False, ""
                def json(s): return {}
            return Miss()
        return super().__call__(method, path, **kw)
lapi, lhooks = LegacyAPI([]), []
lr = mmp.Router(R, lapi, lambda ch, text, hook=None: lhooks.append((ch, text)), lambda: "t", lambda: IDS)
lr.handle("health_resources", m("[web-server] Tier-1 CIRCUIT OPEN: x", pri=5))
check("P before the in-place rename runs, the router posts to the former channels (c3_infra_oci-mail, c3_obsv_health): no message lost", [h[0] for h in lhooks] == ["c3_infra_oci-mail", "c3_obsv_health"])
check("P a missing channel is looked up again after a minute (a renamed channel is found under its new name)", "_miss" in open(os.path.join(HERE, "mm-provision.py")).read() and lr._miss)

# G #2323 c3-stores-2-build-gha names the ci_gha feed as its source, is what ci_gha routes to, and receives every failed run
GHA, FEED = "c3-stores-2-build-gha", "https://rss.diegonmarcos.com/feed/c/ci_gha.atom"
def gha_bad(cfg):
    rt = dict(cfg["alert_routing"], chat_tree=TREE)
    bad = []
    if (cfg.get("channel_sources") or {}).get(GHA) != FEED:
        bad.append("the channel does not name the ci_gha source")
    if (mmp.channel_feeds([], [{"name": GHA, "topics": ["ci_gha"]}], cfg.get("channel_sources")).get(GHA) or [None])[0] != FEED:
        bad.append("RSS URL 1 of the channel is not the ci_gha feed")
    if mmp.route_channels("ci_gha", m("[r] wf", "x", 4, ["x"]), rt, IDS) != [GHA]:
        bad.append("ci_gha does not route to the channel")
    title = "[cloudy-u-android] WebApps sync"
    post = lambda i: {"id": i, "root_id": "", "create_at": __import__("time").time() * 1000 - 60e3, "message": "**ALERT**\n**%s**\nrun %s" % (title, i)}
    hooks = []
    mmp.Router(rt, API([post("r1")]), lambda ch, text, hook=None: hooks.append(ch), lambda: "t", lambda: IDS).handle("ci_gha", m(title, "run r2", 4, ["x"]))
    if hooks != [GHA]:
        bad.append("a second failed run of one workflow does not post")
    api = API([post("r2"), post("r1")])
    mmp.Router(rt, api, lambda *a: None, lambda: "t", lambda: IDS).handle("info_digest", m(title, "Status: completed (success)", 2, ["white_check_mark", "from-ci_gha"]))
    if sorted(c[1] for c in api.calls if c[0] == "PUT") != ["/posts/r1/patch", "/posts/r2/patch"]:
        bad.append("a success does not resolve every open failed run")
    return bad
def mutated(f):
    c = copy.deepcopy(B); f(c); return gha_bad(c)
check("G " + GHA + " declares the ci_gha source and receives every failed run: " + "; ".join(gha_bad(B)), gha_bad(B) == [])
check("G red on mutant: the source is not declared", "the channel does not name the ci_gha source" in mutated(lambda c: c["channel_sources"].pop(GHA)))
check("G red on mutant: ci_gha routed elsewhere", "ci_gha does not route to the channel" in mutated(lambda c: c["alert_routing"]["topic_channels"].update(ci_gha="c3-stores-4-run-dagu")))
check("G red on mutant: repeat failures de-duplicated by title again", "a second failed run of one workflow does not post" in mutated(lambda c: c["alert_routing"]["errors_only"].pop("dedup_exempt_topics")))

# S #2398 (was #2348) what a publisher sends to the control topic, or tags from-<topic> on the legacy info topic, is a report: it is
# never a post in any channel, even when its body carries words like FAILED; the same words on the alert topic itself still alert
def sent(topic, msg, router_mod=mmp):
    hooks = []
    router_mod.Router(dict(R, chat_tree=TREE), API([]), lambda ch, text, hook=None: hooks.append(ch), lambda: "t", lambda: IDS).handle(topic, msg)
    return hooks
CASES = [("Daily Connection Report", "Failed password for root: 40", "sec_connections"), ("Auth log analysis", "FAILED: 12 logins", "sec_audit")]
for title, body, src in CASES:
    for bus in ("alert_resolve", "info_digest"):
        got = sent(bus, m(title, body, 3, ["from-" + src]))
        check("S the %s report on %s posts nowhere: %s" % (title, bus, got), got == [])
    real = sent(src, m(title, body, 3, []))
    check("S the same published to %s itself still alerts: %s" % (src, real), real == [R["topic_channels"][src]])
check("S an untagged message of the control topic posts nowhere", sent("alert_resolve", m("Git Sync FAILED", "x", 5)) == [])
check("S an error published to info_digest itself is still an error of that channel", sent("info_digest", m("Git Sync FAILED", "x", 5)) == [R["topic_channels"]["info_digest"]])
import types
src_text = open(os.path.join(HERE, "mm-provision.py")).read()
broken = src_text.replace(' or (report and action != "resolve")', "")
assert broken != src_text
mutant = types.ModuleType("mm_mutant"); mutant.__file__ = os.path.join(HERE, "mm-provision.py")
exec(compile(broken, "mm_mutant", "exec"), mutant.__dict__)
check("S red on mutant: without the report rule a report posts", sent("alert_resolve", m(CASES[0][0], CASES[0][1], 3, ["from-sec_connections"]), mutant) == [R["topic_channels"]["sec_connections"]])

print("FAILED" if fails else "PASS", len(fails)); sys.exit(1 if fails else 0)
