#!/usr/bin/env python3
"""#2398 ntfy-bridge.py copies each legacy topic to its declared c3-* ntfy topic. No network.
  P  parity of message classes: every legacy topic of alert_routing.topic_channels has its c3 topic in the alert channel catalogue,
     an error of each class reaches it, and Cloud Chat routing of the legacy topic is what it was (nothing moved, nothing lost)
  E  error channels carry errors only: a success, a recovery, a digest or a success report is never copied; feeds are copied as they are
  U  a publish to an undeclared topic is refused
  M  planted mutants are caught
Run: python3 -I test-ntfy-fanout.py"""
import importlib.util, json, os, sys, types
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
CLASSES = {t: c for t, c in R["topic_channels"].items() if t != INFO and not c.startswith("c3-svc-")}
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
    check("E a digest is never copied", copy(INFO, err("x")) == [] and copy(INFO, dict(good("x"), tags=["white_check_mark", "from-ci_gha"])) == [])
    check("E a commit push reaches the commits feed", copy("dev_commits", {"title": "push", "message": "1 commit", "priority": 2}) == ["c3-stores-1-src-commits"])
    check("E a deploy success reaches the deploy results feed", copy("deploy_ship", good("Ship")) == ["c3-stores-3-deploy-ship"])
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

fails = run(load("br", "ntfy-bridge.py"))
for x in fails:
    print("FAIL " + x)
print(f"{'FAIL' if fails else 'ok  '} parity and rules: {len(CLASSES)} message classes, {len(C3)} c3 topics")
for name, old, new in (
    ("a success post into an error channel", 'and self.rules.classify(msg, self.routing, topic) != "post":', "and False:"),
    ("a publish to an undeclared topic", "if channel not in self.declared():", "if False:"),
    ("digests copied", 'or topic == eo.get("info_topic")', ""),
    ("a class dropped", "if n in declared]", "if n in declared and 'dns' not in n]"),
    ("no dedup", "now - self._seen.get(key, -window) < window", "False"),
):
    assert SRC.count(old) == 1, name
    caught = bool(run(load("mut", "ntfy-bridge.py", SRC.replace(old, new))))
    print(("ok   mutant caught: " if caught else "FAIL mutant survived: ") + name)
    caught or fails.append(name)
sys.exit(1 if fails else 0)
