#!/usr/bin/env python3
"""#2119 the rss-gateway serves the RSS view of every per-app / per-site alert channel: /feed/c/<topic>.atom for a
topic that is in no config (its unguessable name is keyed inside cloudy-c3-api) but matches the declared
alert_channels.topic_pattern, which flake.nix bakes into profiles-config.json. Pure: no network, no server.
Run: python3 src/code/test_rss_gateway_alert_topics.py   (exit 0 = PASS)"""
import importlib.util, json, re, sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("rss_gateway", HERE / "rss-gateway.py")
gw = importlib.util.module_from_spec(spec)
spec.loader.exec_module(gw)

build = json.loads((HERE.parent.parent / "build.json").read_text())
pat = build["alert_channels"]["topic_pattern"]
cfg = {"alert_topic_pattern": pat}
n = 0
def ok(cond, name):
    global n
    if not cond:
        print(f"FAIL - {name}"); sys.exit(1)
    n += 1; print(f"ok - {name}")

ok(gw.is_alert_topic("al-app-cloud-c3-6036780dbc0256d73aed", cfg), "an app alert topic is served")
ok(gw.is_alert_topic("al-web-grist-0123456789abcdef0123", cfg), "a website alert topic is served")
ok(gw.is_alert_topic("al-svc-c3-execd-0123456789abcdef0123", cfg), "a web-service alert topic is served")
ok(not gw.is_alert_topic("al-app-cloud-c3", cfg), "a topic without its 20-hex key part is refused")
ok(not gw.is_alert_topic("al-app-cloud-c3-6036780dbc0256d73aed/../x", cfg), "a path trick is refused")
ok(not gw.is_alert_topic("health_resources_x", cfg), "an undeclared ordinary name is refused")
ok(not gw.is_alert_topic("al-app-cloud-c3-6036780dbc0256d73aed", {}), "no declared pattern = nothing extra served (fail closed)")
flake = (HERE.parent / "flake.nix").read_text()
ok("alert_topic_pattern = (buildJson.alert_channels or {}).topic_pattern" in flake, "flake.nix bakes the declared pattern into profiles-config.json")
src = (HERE / "rss-gateway.py").read_text()
ok("and not is_alert_topic(channel, cfg)" in src, "the /feed/c/ handler consults the pattern")
ok(any(t["name"] == build["alert_channels"]["health_report_topic"] for t in build["topics"]), "the Health report topic is a declared topic")
# mutant: a pattern that drops the key part must let the short name through -> the test above would catch it
mut = {"alert_topic_pattern": pat.replace("-[0-9a-f]{20}", "")}
ok(gw.is_alert_topic("al-app-cloud-c3", mut), "mutant (key part dropped from the pattern) is caught by case 4")
print(f"PASS {n} checks")
