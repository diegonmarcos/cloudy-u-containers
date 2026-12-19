"""#2163 guard: ONE channel list for Cloud Chat and Cloud C3 > Obsv > Alerts, and its parity with the Cloud Chat sidebar.
Run: python3 -I test-alert-groups.py   (stdlib only; reads the repo files next to this service, no network, nothing installed)

The single source is the generated catalogue infra-api_cloudy-c3-api/src/code/api/alert-channels.json (gen-alert-channels.ts, from
the fleet declarations; served live as GET /alerts/channels, which Cloud C3 reads and mm-provision.py reads too). This test fails when
  A  a catalogue section has no Cloud Chat category, or a category has no section
  B  a catalogue channel lands in no group, in two groups, or two channels share a Mattermost channel name
  C  an existing ntfy channel (every topic of infra-obs_ntfy/build.json but the universal firehose) is not in the Infra group
  D  a compose.nix (live bridge or Go shadow) takes its topics from anywhere but the catalogue
  E  the General group / Town Square / Off-Topic are still declared as a group, or the hidden channels are not declared
  F  the agents are not the ones Telegram declares (bots.json goose + claude, hermes), or point at another backend, port or model
and proves each rule red with a planted defect."""
import copy, importlib.util, json, os, re, sys, types

sys.dont_write_bytecode = True
HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, "..", "..", ".."))          # the repo root (cloudy-u-containers)
SVC = os.path.join(ROOT, "user-comm_chat-mattermost")
sys.modules.setdefault("requests", types.ModuleType("requests"))
spec = importlib.util.spec_from_file_location("provision", os.path.join(HERE, "mm-provision.py"))
prov = importlib.util.module_from_spec(spec)
spec.loader.exec_module(prov)

MM_NAME_RE = re.compile(r"^[a-z0-9]+([a-z\-_0-9]+|(__)?)[a-z0-9]+$")


def load(*p):
    with open(os.path.join(ROOT, *p), encoding="utf-8") as f:
        return json.load(f)


def text(*p):
    with open(os.path.join(ROOT, *p), encoding="utf-8") as f:
        return f.read()


def check_groups(cat, chat):
    """A, B, C against a catalogue and the chat build.json."""
    errs = []
    cfg = chat["alert_groups"]
    # #2201 the c3 layout rows of the catalogue are destinations, not channels of their own (catalogue_only_sections)
    sections = {c["section"] for c in cat["channels"]} - set(cfg.get("catalogue_only_sections") or [])
    for s in sorted(sections - set(cfg["sections"])):
        errs.append(f"A section {s} of the catalogue has no Cloud Chat category (alert_groups.sections)")
    # #2201 a declared section (hosts: the mesh peers) comes from the declaration, not from the catalogue
    for s in sorted(set(cfg["sections"]) - sections - set(cfg.get("declared_sections") or [])):
        errs.append(f"A alert_groups.sections names {s}, which the catalogue does not have")
    if sorted(cfg["order"]) != sorted(cfg["sections"]):
        errs.append("A alert_groups.order must list every section exactly once")
    plan = prov.disambiguate_display(prov.plan_channels(cat["channels"], cfg))
    # a c3 layout row (kind c3-channel) is a destination the layout/hosts paths create, never a channel of its own (#2201)
    planned_rows = [c for c in cat["channels"] if c.get("kind") != "c3-channel"]
    if len(plan) != len(planned_rows):
        errs.append(f"B {len(planned_rows)} catalogue channels, {len(plan)} planned: a channel was dropped")
    cats = prov.plan_categories(plan, cfg)
    placed = [n for names in cats.values() for n in names]
    if len(placed) != len(set(placed)) or len(placed) != len(plan):
        errs.append("B a channel is in no group or in two groups")
    names = [p["name"] for p in plan]
    if len(names) != len(set(names)):
        errs.append("B two channels share a Mattermost channel name")
    for n in names:
        if not MM_NAME_RE.match(n) or len(n) > 64:
            errs.append(f"B {n} is not a valid Mattermost channel name")
    counts = {}
    for p in plan:
        counts[p["section"]] = counts.get(p["section"], 0) + 1
    for s, n in (cat.get("counts") or {}).items():
        if s in (cfg.get("catalogue_only_sections") or []):
            continue
        if s in cfg["sections"] and counts.get(s, 0) != n:
            errs.append(f"B section {s}: catalogue counts {n}, planned {counts.get(s, 0)}")
    disp = {}
    for p in plan:
        disp.setdefault((p["category"], p["display"].lower()), []).append(p["id"])
    for k, v in disp.items():
        if len(v) > 1:
            errs.append(f"B {k[0]}: the display name {k[1]} reads the same for {v}")
    infra = {p["topic"] for p in plan if p["category"] == cfg["sections"].get("infra")}
    return errs, plan, infra


def check_existing_ntfy(infra_topics, ntfy):
    errs = []
    for t in ntfy["topics"]:
        if t.get("category") == "universal":
            continue                              # `all` is the firehose of every topic: not a channel Cloud C3 Alerts lists
        if t["name"] not in infra_topics:
            errs.append(f"C the ntfy topic {t['name']} is in no Cloud Chat group (it is not an Infra channel of the catalogue)")
    return errs


def check_compose(nix_live, nix_go):
    errs = []
    for who, s in (("chat-mattermost", nix_live), ("chat-mattermost-go", nix_go)):
        if "infra-api_cloudy-c3-api/src/code/api/alert-channels.json" not in s:
            errs.append(f"D {who} compose.nix does not read the alert catalogue")
        if re.search(r"ntfy_topics|ntfyB\.topics|ntfy\.topics", re.sub(r"#.*", "", s)):
            errs.append(f"D {who} compose.nix still takes topics from a second list")
    return errs


def check_hidden(chat):
    errs = []
    groups = chat["chat_groups"]["groups"]
    if any(g["slug"] == "general" or g.get("catch_all") for g in groups):
        errs.append("E the General group is still declared in chat_groups")
    for g in groups:
        for t in g["topics"]:
            if t.get("channel") in ("town-square", "off-topic"):
                errs.append(f"E {t['channel']} is still a topic of {g['slug']}")
    hid = {h["name"]: h["how"] for h in chat.get("hidden_channels", [])}
    if hid.get("town-square") != "hide":
        errs.append("E town-square (cannot be archived) must be declared how=hide")
    if hid.get("off-topic") != "archive":
        errs.append("E off-topic must be declared how=archive")
    return errs


def check_agents(chat, agents_build, bots_json, hermes_cfg):
    errs = []
    ab = chat["agent_bots"]
    slugs = [b["slug"] for b in ab["bots"]]
    telegram = {b["default_agent"] for b in bots_json["telegram"]} | ({"hermes"} if "Cloud_agent_hermes" in hermes_cfg else set())
    if set(slugs) != telegram:
        errs.append(f"F agent bots {sorted(slugs)} != the agents Telegram declares {sorted(telegram)}")
    if len(set(slugs)) != len(slugs):
        errs.append("F duplicate agent slug")
    port = agents_build["ports"]["app"]
    m = re.match(r"^http://([a-z0-9.-]+):(\d+)$", ab["api_url"])
    if not m or int(m.group(2)) != port or m.group(1) != agents_build["dns"]:
        errs.append(f"F agent_bots.api_url must be http://{agents_build['dns']}:{port} (the backend the Telegram gateway uses)")
    for b in ab["bots"]:
        if not re.match(r"^[a-z0-9][a-z0-9._-]{2,21}$", b["username"]):
            errs.append(f"F {b['username']} is not a valid Mattermost bot username")
        if not MM_NAME_RE.match(b["group_channel"]):
            errs.append(f"F {b['group_channel']} is not a valid channel name")
        if b["telegram_bot"] != f"Cloud_agent_{b['slug']}" or b["telegram_group"] != f"___Cloud_agent_{b['slug']}":
            errs.append(f"F {b['slug']}: telegram_bot / telegram_group do not follow Cloud_agent_<slug> / ___Cloud_agent_<slug>")
        if b["agent_mode"] != b["slug"]:
            errs.append(f"F {b['slug']}: agent_mode must be the Telegram default_agent")
        if b["slug"] == "claude" and b.get("model") != agents_build["runtime"]["claude_model"]:
            errs.append("F the claude agent model is not the gateway's runtime.claude_model")
    if len({b["group_channel"] for b in ab["bots"]}) != len(ab["bots"]):
        errs.append("F two agents share a group channel")
    if set(ab["retired"]) & {b["username"] for b in ab["bots"]}:
        errs.append("F a retired bot is also an agent")
    if "ollama-14bq8-ai" not in ab["retired"]:
        errs.append("F ollama-14bq8-ai must stay in agent_bots.retired")
    for keep in ("claude-haiku-ai", "hai-1.5bq4-ai", "c3-bot"):
        if keep in ab["retired"]:
            errs.append(f"F {keep} must not be retired (it stays in the sidebar)")
    return errs


cat = load("infra-api_cloudy-c3-api", "src", "code", "api", "alert-channels.json")
chat = load("user-comm_chat-mattermost", "build.json")
ntfy = load("infra-obs_ntfy", "build.json")
agents_build = load("user-ai_cloudy-ai-agents-api", "build.json")
bots_json = load("user-ai_cloudy-ai-agents-api", "src", "code", "bots.json")
hermes_cfg = text("user-ai_hermes-agent", "src", "configs", "config.yaml")
nix_live = text("user-comm_chat-mattermost", "src", "compose.nix")
nix_go = text("user-comm_chat-mattermost-go", "src", "compose.nix")

fail = 0


def check(name, ok, extra=""):
    global fail
    print(("PASS " if ok else "FAIL ") + name + (" " + extra if extra and not ok else ""))
    fail += 0 if ok else 1


g_errs, plan, infra_topics = check_groups(cat, chat)
check("every catalogue channel is in exactly one of Infra / Websites / Apps, names valid and unique", not g_errs, "; ".join(g_errs))
c_errs = check_existing_ntfy(infra_topics, ntfy)
check("every existing ntfy channel (all topics but the firehose) is an Infra channel", not c_errs, "; ".join(c_errs))
d_errs = check_compose(nix_live, nix_go)
check("both bridges take their topics from the catalogue only", not d_errs, "; ".join(d_errs))
e_errs = check_hidden(chat)
check("the General group is gone and town-square / off-topic are declared hidden", not e_errs, "; ".join(e_errs))
f_errs = check_agents(chat, agents_build, bots_json, hermes_cfg)
check("the agents are the ones Telegram declares, on the same backend", not f_errs, "; ".join(f_errs))
cat_sections = [s for s in chat["alert_groups"]["sections"] if s not in (chat["alert_groups"].get("declared_sections") or [])]
sec = {s: sum(1 for p in plan if p["section"] == s) for s in cat_sections}
check("the three groups carry the catalogue counts", sec == {s: cat["counts"][s] for s in cat_sections}, str(sec))
check("the existing 8 live ntfy channels stay Infra channels", all(t in infra_topics for t in (
    "deploy_dagu", "health_report_cloud-health-full-2", "health_report_cloud-health-full-daily", "health_report_cloud-mail-health-full",
    "health_report_cloud-sec-data-report", "health_report_cloud-sec-network-report", "health_targets", "logs_journal")))


def planted(name, errs):
    check(f"planted defect is caught: {name}", bool(errs))


c1 = copy.deepcopy(cat); c1["channels"].append({"id": "x:y", "section": "newsection", "kind": "x", "name": "y", "label": "y"})
planted("a catalogue section without a category", check_groups(c1, chat)[0])
ch2 = copy.deepcopy(chat); ch2["alert_groups"]["sections"].pop("apps"); ch2["alert_groups"]["order"].remove("apps")
planted("the Apps category is dropped", check_groups(cat, ch2)[0])
c3 = copy.deepcopy(cat); c3["channels"].append(copy.deepcopy(c3["channels"][0]))
planted("a duplicated channel id (two channels, one name)", check_groups(c3, chat)[0])
c4 = copy.deepcopy(cat); c4["counts"]["apps"] += 1
planted("the catalogue counts drift from the groups", check_groups(c4, chat)[0])
n5 = copy.deepcopy(ntfy); n5["topics"].append({"name": "brand_new_topic", "category": "dev"})
planted("an ntfy topic that is not an Infra channel", check_existing_ntfy(infra_topics, n5))
planted("a bridge compose.nix with its own topic list", check_compose(nix_live, nix_go + "\n  topics = container.ntfy_topics;\n"))
planted("a bridge compose.nix that ignores the catalogue", check_compose(nix_live.replace("alert-channels.json", "x.json"), nix_go))
ch6 = copy.deepcopy(chat); ch6["chat_groups"]["groups"].append({"slug": "general", "name": "General", "catch_all": True, "topics": [{"channel": "town-square"}]})
planted("the General group comes back", check_hidden(ch6))
ch7 = copy.deepcopy(chat); ch7["hidden_channels"] = [h for h in ch7["hidden_channels"] if h["name"] != "town-square"]
planted("town-square is not declared hidden", check_hidden(ch7))
ch8 = copy.deepcopy(chat); ch8["agent_bots"]["bots"] = ch8["agent_bots"]["bots"][:2]
planted("an agent of Telegram is missing", check_agents(ch8, agents_build, bots_json, hermes_cfg))
ch9 = copy.deepcopy(chat); ch9["agent_bots"]["api_url"] = "http://cloudy-ai-agents-api.mesh.diegonmarcos.com:9999"
planted("the agents backend port drifts", check_agents(ch9, agents_build, bots_json, hermes_cfg))
ch10 = copy.deepcopy(chat); ch10["agent_bots"]["retired"].remove("ollama-14bq8-ai")
planted("ollama-14bq8-ai is not retired", check_agents(ch10, agents_build, bots_json, hermes_cfg))
ch11 = copy.deepcopy(chat); ch11["agent_bots"]["retired"].append("c3-bot")
planted("c3-bot is retired", check_agents(ch11, agents_build, bots_json, hermes_cfg))
print("ok" if not fail else f"{fail} failed")
sys.exit(1 if fail else 0)
