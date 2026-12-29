#!/usr/bin/env python3
"""#2398 ntfy-bridge.py copies each legacy topic to its declared c3-* ntfy topic. No network.
  P  parity of message classes: every legacy topic of alert_routing.topic_channels has its c3 topic in the alert channel catalogue,
     an error of each class reaches it, and Cloud Chat routing of the legacy topic is what it was (nothing moved, nothing lost)
  E  error channels carry errors only: a success, a recovery, a digest or a success report is never copied; feeds are copied as they are
  U  a publish to an undeclared topic is refused
  M  planted mutants are caught
Run: python3 -I test-ntfy-fanout.py"""
import importlib.util, json, os, re, sys, types
for name in ("requests", "websocket", "PIL", "PIL.Image", "PIL.ImageDraw", "PIL.ImageFont"):
    sys.modules[name] = types.ModuleType(name)
for name in ("Image", "ImageDraw", "ImageFont"):
    setattr(sys.modules["PIL"], name, sys.modules["PIL." + name])
for k in ("NTFY_URL", "TOPICS", "MM_URL", "MM_ADMIN_EMAIL", "MM_ADMIN_USERNAME", "MM_ADMIN_PASSWORD"):
    os.environ.setdefault(k, "x")
HERE = os.path.dirname(os.path.abspath(__file__))
def load(name, file, src=None):
    spec = importlib.util.spec_from_file_location(name, os.path.join(HERE, file))
    m = importlib.util.module_from_spec(spec)
    if src is None:
        spec.loader.exec_module(m)
    else:
        exec(compile(src, file, "exec"), m.__dict__)
    return m
SRC = open(os.path.join(HERE, "ntfy-bridge.py")).read()
MMP = load("mmp", "mm-provision.py")
B = json.load(open(os.path.join(HERE, "..", "..", "build.json")))
R = B["alert_routing"]
CAT = json.load(open(os.path.join(HERE, "..", "..", "..", "infra-api_cloudy-c3-api", "src", "code", "api", "alert-channels.json")))
C3 = {c["topic"] for c in CAT["channels"] if c["kind"] == "c3-channel" and c.get("topic")}
PEERS = [c["name"][len("c3-infra-host-"):] for c in CAT["channels"] if c["name"].startswith("c3-infra-host-")]
INFO = R["errors_only"]["info_topic"]
FEEDS = R["ntfy_fanout"]["feeds"]
# the message classes: each legacy topic but the digest topic (never an error) and the SuperApp's own app channel (not a c3 topic)
CLASSES = {t: c for t, c in R["topic_channels"].items() if not c.startswith("c3-svc-")}
err = lambda t: {"title": f"{t} check FAILED", "message": "unit x.service FAILED", "priority": 4, "tags": ["x"]}
good = lambda t: {"title": f"{t} all OK", "message": "fine", "priority": 2, "tags": ["white_check_mark"]}

def run(mod):
    """The names of the checks that fail against the fan-out of module `mod`."""
    bad, sent, clock = [], [], [1000.0]
    f = mod.NtfyFanout(MMP, R, PEERS, sent.append, lambda: clock[0])
    def copy(topic, msg):
        sent.clear(); f._seen.clear(); f.handle(topic, msg); return [b["topic"] for b in sent]
    def check(name, cond):
        if not cond: bad.append(name)
    check("P every declared c3 topic of the routing is a catalogue channel", f.declared() <= C3)
    check("P every class has its c3 topic in the catalogue", set(CLASSES.values()) <= C3)
    for t, ch in CLASSES.items():
        check(f"P an error on {t} reaches {ch}", ch in copy(t, err(t)))
        check(f"P Cloud Chat routing of {t} is unchanged", MMP.route_channels(t, err(t), R, set(PEERS))[-1] == ch)
    for t, ch in CLASSES.items():
        if t not in FEEDS:
            check(f"E a success on {t} is not copied", copy(t, good(t)) == [])
            check(f"E a recovery on {t} is not copied", copy(t, {"title": "x recovered", "message": "", "priority": 3}) == [])
    check("E a commit push reaches the commits feed", copy("dev_commits", {"title": "push", "message": "1 commit", "priority": 2}) == ["c3-stores-1-src-commits"])
    check("E only the commits feed is copied when it is not an error", FEEDS == ["dev_commits"] and copy("deploy_ship", good("Ship")) == [])
    check("E a report of the control topic is never copied", copy("alert_resolve", dict(err("x"), tags=["from-sec_audit"])) == [] and copy("alert_resolve", err("x")) == [] and copy("info_digest", dict(err("x"), tags=["from-sec_audit"])) == [])
    check("E a copy of a copy is refused", copy("c3-network-dns", err("x")) == [])
    check("E a host message reaches its host channel", copy("health_resources", {"title": f"[{PEERS[0]}] Disk full", "message": "disk 99%", "priority": 4}) == [f"c3-infra-host-{PEERS[0]}"])
    try:
        sent.clear(); f.publish("c3-not-declared", err("x")); check("U an undeclared topic is refused", False)
    except ValueError:
        check("U an undeclared topic is refused", not sent)
    f._seen.clear(); sent.clear()
    f.handle("ci_dagu", err("d")); f.handle("ci_dagu", err("d"))
    check("E the same open error is copied once", len(sent) == 1)
    f.handle("ci_dagu", {"title": "d check FAILED recovered", "message": "", "priority": 3}); f.handle("ci_dagu", err("d"))
    check("E after a recovery the next failure is copied again", len(sent) == 2)
    sent.clear(); f.handle("ci_dagu", dict(err("z"), click="https://x.test/r"))
    check("P title, priority, tags and click travel with the copy", sent and sent[0]["title"] == "z check FAILED" and sent[0]["priority"] == 4 and sent[0]["tags"] == ["x"] and sent[0]["click"] == "https://x.test/r")
    return bad

# ── #2398 message-class parity: each class either still posts (an error) or posts nowhere and stays readable at its source ──────────
ERRORS = [("ci_gha", "workflow failed", "x", 4), ("ci_dagu", "[Dagu FAIL] dag", "exit 1", 4), ("deploy_ship", "[repo] Ship", "Deploy result: failure", 4),
          ("deploy_containers", "[oci-apps] pull-up FAILED", "exit=1", 4), ("ops_backups", "Offsite DB backup FAILED", "x", 5), ("ops_reports", "Cron/Timer Failures", "x", 4),
          ("infra_mail-health", "Mail Health FAILED", "x", 5), ("sec_tls", "TLS Certificate Expiring", "x", 4), ("health_containers", "Container Health Issues", "DOWN", 4),
          ("health_mesh", "Mesh Health FAILED", "x", 5), ("health_report_cloud-sec-data-report", "repo scan finding", "1 unresolved", 3), ("info_digest", "Git Sync FAILED", "x", 4)]
QUIET = [("run success / skipped / cancelled", "ci_gha", "GitHub Actions run history"), ("Ship / deploy success", "deploy_ship", "GitHub Actions run history"),
         ("Dagu recovery or all-good run", "health_dns", "Dagu run history"), ("health report ready / OK", "health_report_cloud-mail-health-full", "report pages"),
         ("daily summary, digest, capacity, auth report", "ops_reports", "Dagu run history"), ("probe / host recovery", "health_resources", "the board (GET /alerts/channels, /alerts/open)"),
         ("pull request, release, issue, star, fork", "dev_releases", "GitHub"), ("sub-threshold journal warning, unit lint", "logs_journal", "journalctl on the host")]
for t, title, body, prio in ERRORS:
    msg = {"title": title, "message": body, "priority": prio, "tags": []}
    f = load("br", "ntfy-bridge.py").NtfyFanout(MMP, R, PEERS, lambda b: None)
    ch = f.handle(t, msg)
    print(("ok   " if ch else "FAIL ") + f"parity error {t}: still posts to {ch}")
    ch or sys.exit(1)
for name, t, source in QUIET:
    msg = {"title": name, "message": "fine", "priority": 2, "tags": ["white_check_mark", "from-" + t]}
    f = load("br", "ntfy-bridge.py").NtfyFanout(MMP, R, PEERS, lambda b: None)
    hooks = []
    MMP.Router(dict(R, chat_tree={}), lambda *a, **k: types.SimpleNamespace(ok=True, json=lambda: {"id": "c"}), lambda ch, text, hook=None: hooks.append(ch),
               lambda: "t", lambda: set(PEERS)).handle("alert_resolve", msg)
    ok = f.handle("alert_resolve", msg) == [] and hooks == [] and source
    print(("ok   " if ok else "FAIL ") + f"parity quiet {name}: posts nowhere, readable in {source}")
    ok or sys.exit(1)

# #1886 a held Ship: dev_gha-status publishes it to the control topic with its own tags; no channel and no c3 topic gets it
held = {"title": "[cloudy-t-infra] Ship: held", "message": "Held auth-plane services, not deployed (#1886): infra-sec_caddy", "priority": 2,
        "tags": ["lock", "from-deploy_ship"]}
def held_reach(topic, msg):
    """every channel and c3 topic a post on `topic` ends up in"""
    sent, hooks = [], []
    load("br", "ntfy-bridge.py").NtfyFanout(MMP, R, PEERS, lambda b: sent.append(b["topic"])).handle(topic, msg)
    MMP.Router(dict(R, chat_tree={}), lambda *a, **k: types.SimpleNamespace(ok=True, json=lambda: {"id": "c"}), lambda ch, text, hook=None: hooks.append(ch),
               lambda: "t", lambda: set(PEERS)).handle(topic, msg)
    return sent + hooks
got = held_reach("alert_resolve", held)
print(("FAIL " if got else "ok   ") + f"a held Ship post reaches no channel {got}")
got and sys.exit(1)
# mutant: the held post published to the deploy topic at error priority does reach one
planted = held_reach("deploy_ship", dict(held, priority=4))
print(f"ok   mutant caught: a held post on deploy_ship reaches {planted}" if planted else "FAIL mutant survived: a held post on deploy_ship")
planted or sys.exit(1)
def noisy(texts):
    """Publisher posts of priority 1-2 addressed to anything but the control topic (the commits feed excepted)."""
    out = []
    for name, src in texts.items():
        for m in re.finditer(r'\$NTFY_URL/([A-Za-z0-9_-]+)"((?:[^\n]*\\\n)*[^\n]*)', src):
            if m.group(1) != "alert_resolve" and re.search(r"Priority: [12]\b", m.group(0)):
                out.append(f"{name}: {m.group(1)}")
    return out
DAGS = os.path.join(HERE, "..", "..", "..", "infra-obs_dagu", "src", "dags")
TEXTS = {n: open(os.path.join(DAGS, n)).read() for n in sorted(os.listdir(DAGS)) if n.endswith(".yaml")}
left = noisy(TEXTS)
print(("FAIL " if left else "ok   ") + f"publishers: no priority 1-2 post to a channel in {len(TEXTS)} DAGs {left}")
left and sys.exit(1)
planted = noisy(dict(TEXTS, planted='curl -X POST "$NTFY_URL/ops_reports" \\\n -H "Priority: 2" -d x'))
print("ok   mutant caught: a success published to a channel" if planted else "FAIL mutant survived: a success published to a channel")
planted or sys.exit(1)

fails = run(load("br", "ntfy-bridge.py"))
for x in fails:
    print("FAIL " + x)
print(f"{'FAIL' if fails else 'ok  '} parity and rules: {len(CLASSES)} message classes, {len(C3)} c3 topics")
for name, old, new in (
    ("a success post into an error channel", 'and self.rules.classify(msg, self.routing, topic) != "post":', "and False:"),
    ("a publish to an undeclared topic", "if channel not in self.declared():", "if False:"),
    ("reports copied", "or self.rules.info_origin(topic, msg, self.routing)[1]", ""),
    ("a class dropped", "if n in declared]", "if n in declared and 'dns' not in n]"),
    ("no dedup", "now - self._seen.get(key, -window) < window", "False"),
):
    assert SRC.count(old) == 1, name
    caught = bool(run(load("mut", "ntfy-bridge.py", SRC.replace(old, new))))
    print(("ok   mutant caught: " if caught else "FAIL mutant survived: ") + name)
    caught or fails.append(name)
sys.exit(1 if fails else 0)
