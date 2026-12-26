#!/usr/bin/env python3
"""
Mattermost bots: ntfy bridge + C3 infrastructure bot.
Bot 1: ntfy bridge — subscribes to ntfy topics, posts to channels via webhook.
Bot 2: C3 bot — a proper bot account you can DM + /c3 slash command.
"""
import os, sys, json, time, re, logging, threading, io, socket, base64, hashlib, hmac
from collections import OrderedDict
from http.server import HTTPServer as _HTTPServer, BaseHTTPRequestHandler
from socketserver import ThreadingMixIn
from urllib.parse import parse_qs, urlparse, quote
import requests
import websocket
from PIL import Image, ImageDraw, ImageFont

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(message)s",
    stream=sys.stdout,
)
log = logging.getLogger("ntfy-bridge")


class HTTPServer(ThreadingMixIn, _HTTPServer):
    """One thread per request, so a slow /c3/publish/file upload never blocks the /c3 slash command."""
    daemon_threads = True

NTFY_URL = os.environ["NTFY_URL"]
TOPICS = os.environ["TOPICS"]
MM_URL = os.environ["MM_URL"]
MM_ADMIN_EMAIL = os.environ["MM_ADMIN_EMAIL"]
MM_ADMIN_USERNAME = os.environ["MM_ADMIN_USERNAME"]
MM_ADMIN_PASSWORD = os.environ["MM_ADMIN_PASSWORD"]
C3_API_URL = os.environ.get("C3_API_URL", "http://c3-infra-mcp-api:8080")

# Sidebar category display names — data-driven from build.json#sidebar_categories,
# injected as MM_SIDEBAR_CATEGORIES (JSON) by compose.nix. Defaults match the
# established layout so the bridge still works if the env var is absent.
_CATS = json.loads(os.environ.get("MM_SIDEBAR_CATEGORIES") or "{}")
CAT_NTFY     = _CATS.get("ntfy", "NTFY")
CAT_AGENTS   = _CATS.get("agents", "AGENTS")
CAT_PROJECTS = _CATS.get("default_channels", "Projects")

# Cloud Chat Groups (#2082) — data-driven from build.json#chat_groups, injected as MM_CHAT_GROUPS (JSON) by compose.nix.
# Absent/empty = feature off (ensure_groups and /c3/publish are no-ops).
CHAT_GROUPS = json.loads(os.environ.get("MM_CHAT_GROUPS") or "{}")
GROUP_MARKER = "cloud-chat-group:"
PURPOSE_MAX_RUNES = 250  # Mattermost model.ChannelPurposeMaxRunes
# /c3/publish (#2082): bearer of the publishers (infra-mcp, c3bot-relay). Empty = endpoint answers 503.
C3_PUBLISH_TOKEN = os.environ.get("C3_PUBLISH_TOKEN", "")
PUBLISH_LRU_MAX = 2000
PUBLISH_MAX_TEXT_RUNES = 16000          # Mattermost post limit is 16383
PUBLISH_MAX_FILE_BYTES = 50 * 1024 * 1024


def fetch_oidc_token():
    """Fetch OIDC token via client_credentials grant."""
    client_id = os.environ.get("AUTHELIA_OIDC_CLIENT_ID", "")
    client_secret = os.environ.get("AUTHELIA_OIDC_CLIENT_SECRET", "")
    token_url = os.environ.get("AUTHELIA_TOKEN_URL", "")
    if not (client_id and client_secret and token_url):
        return ""
    try:
        r = requests.post(token_url, auth=(client_id, client_secret),
                          data={"grant_type": "client_credentials", "scope": "authelia.bearer.authz"},
                          timeout=10)
        r.raise_for_status()
        token = r.json().get("access_token", "")
        if token:
            log.info("OIDC token acquired via client_credentials (%d chars)", len(token))
        return token
    except Exception as e:
        log.warning("OIDC token fetch failed: %s", e)
        return ""


C3_API_TOKEN = fetch_oidc_token() or os.environ.get("C3_API_TOKEN", "")

# C3 slash-command HTTP server bind + URL config (env-driven; set by compose)
C3_BIND_IP = os.environ.get("C3_BIND_IP", "0.0.0.0")
C3_PORT = int(os.environ.get("C3_PORT", "8887"))
C3_ACTION_URL = os.environ.get("C3_ACTION_URL", f"http://mattermost-bots:{C3_PORT}/c3/action")
# #2087 polls: Mattermost calls this URL when a poll button is pressed; votes are forwarded to the c3bot-relay (mesh), which
# accepts the bridge's C3_PUBLISH_TOKEN on POST /cloudchat/poll_answer only. Empty relay URL = votes are recorded, not forwarded.
C3_POLL_URL = os.environ.get("C3_POLL_URL", f"http://mattermost-bots:{C3_PORT}/c3/poll/vote")
C3BOT_RELAY_URL = os.environ.get("C3BOT_RELAY_URL", "").strip().rstrip("/")
C3_SLASH_URL = os.environ.get("C3_SLASH_URL", f"http://mattermost-bots:{C3_PORT}/c3")
_c3_bot_headers = None  # set after c3-bot login, used by slash cmd gpu background


def mm_api(method, path, headers, timeout=30, **kwargs):
    return requests.request(method, f"{MM_URL}/api/v4{path}", headers=headers, timeout=timeout, **kwargs)


def more_channel_pages(headers, team_id, items):
    """#2163: the team channel list is paged at 200; with the per-app and per-website channels the team holds more than one page.
    `items` is page 0 (the request every caller already makes, unchanged); further pages are read only when that one was full."""
    page = 0
    while len(items) >= 200 * (page + 1):
        page += 1
        r = mm_api("GET", f"/teams/{team_id}/channels?per_page=200&page={page}", headers)
        if not r.ok:
            break
        items = items + r.json()
    return items


def wait_for_mattermost():
    log.info("Waiting for Mattermost at %s ...", MM_URL)
    for _ in range(120):
        try:
            r = requests.get(f"{MM_URL}/api/v4/system/ping", timeout=5)
            if r.ok:
                log.info("Mattermost is ready.")
                return
        except requests.ConnectionError:
            pass
        time.sleep(2)
    raise RuntimeError("Mattermost did not become ready in 240s")


def bootstrap_admin():
    """Create admin user (idempotent). Returns session token."""
    r = mm_api("POST", "/users/login", {}, json={
        "login_id": MM_ADMIN_USERNAME, "password": MM_ADMIN_PASSWORD,
    })
    if r.ok:
        log.info("Admin login OK (user exists)")
        return r.headers.get("Token", "")

    log.info("Admin login failed (%d), attempting user creation...", r.status_code)
    r = mm_api("POST", "/users", {}, json={
        "email": MM_ADMIN_EMAIL,
        "username": MM_ADMIN_USERNAME,
        "password": MM_ADMIN_PASSWORD,
    })
    err_text = r.text.lower()
    if not (r.ok or r.status_code == 201):
        if "already exists" in err_text or "no_open_server" in err_text or r.status_code == 403:
            log.warning("User creation blocked (%d): %s", r.status_code, r.text[:200])
        else:
            r.raise_for_status()
    log.info("Admin user created/exists: %s", MM_ADMIN_USERNAME)

    r = mm_api("POST", "/users/login", {}, json={
        "login_id": MM_ADMIN_USERNAME, "password": MM_ADMIN_PASSWORD,
    })
    r.raise_for_status()
    return r.headers["Token"]


def ensure_team(headers):
    """Ensure default team exists. Returns team_id."""
    r = mm_api("GET", "/teams", headers)
    if r.ok and r.json():
        return r.json()[0]["id"]
    r = mm_api("POST", "/teams", headers, json={
        "name": "main", "display_name": "Main", "type": "O",
    })
    r.raise_for_status()
    tid = r.json()["id"]
    log.info("Created team: main (%s)", tid)
    return tid


def sanitize_channel(topic):
    name = re.sub(r"[^a-z0-9_-]", "-", topic.lower().strip())
    return re.sub(r"-+", "-", name).strip("-")[:64] or "ntfy-general"


def layout_channels():
    """{topic: channel} the declared alert layout renames or merges (build.json#alert_routing.topic_channels, #2184 #2201)."""
    try:
        return (json.loads(os.environ.get("MM_ALERT_ROUTING") or "{}").get("topic_channels") or {})
    except ValueError:
        return {}


def layout_renames():
    """#2215 {new channel: (display, [former names])} of the declared in-place renames (alert_routing.moves[].renamed_from)."""
    try:
        moves = json.loads(os.environ.get("MM_ALERT_ROUTING") or "{}").get("moves") or []
    except ValueError:
        return {}
    return {m["to"]: (m.get("display") or m["to"], list(m.get("renamed_from") or [])) for m in moves if m.get("renamed_from")}


def topic_channel(topic):
    """The channel of a topic: its layout channel when the layout renamed or merged it, else its own name. sync_channels must use
    this, or the next restart would archive the renamed channel and recreate the legacy one."""
    return layout_channels().get(topic) or sanitize_channel(topic)


def sync_channels(headers, team_id):
    """Sync channels: create missing, delete removed. Returns (default_channel_id, ntfy_channel_ids)."""
    wanted = {topic_channel(t) for t in TOPICS.split(",")}
    ntfy_marker = "Mirrored from ntfy topic:"
    ntfy_channel_ids = []

    # Get existing channels
    r = mm_api("GET", f"/teams/{team_id}/channels?per_page=200", headers)
    r.raise_for_status()
    existing = {}
    default_channel_id = ""
    old_prefix = "ntfy: "
    for ch in more_channel_pages(headers, team_id, r.json()):
        is_ntfy = ntfy_marker in (ch.get("purpose") or "") or ch.get("display_name", "").startswith(old_prefix)
        if is_ntfy:
            existing[ch["name"]] = ch["id"]
            # Migrate old "ntfy: topic" display names to just "topic"
            dn = ch.get("display_name", "")
            if dn.startswith(old_prefix):
                new_dn = dn[len(old_prefix):]
                mm_api("PUT", f"/channels/{ch['id']}", headers, json={
                    "id": ch["id"], "display_name": new_dn,
                    "purpose": ch.get("purpose") or f"{ntfy_marker} {new_dn}",
                })
                log.info("Renamed channel display: %s -> %s", dn, new_dn)
        if ch["name"] == "town-square":
            default_channel_id = ch["id"]

    # #2215 a layout channel still under a former name is renamed IN PLACE (same id, history kept) instead of a new one being created:
    # the bridge starts before mm-provision, so creating the target here would split the history. A former name is never archived below.
    renames = layout_renames()
    every = {ch["name"]: ch for ch in more_channel_pages(headers, team_id, r.json())} if renames else {}
    protected = {old for _, olds in renames.values() for old in olds}

    # Create missing (several topics may merge into one layout channel: once)
    made = set()
    for topic in TOPICS.split(","):
        name = topic_channel(topic)
        if name in made:
            continue
        made.add(name)
        if name not in existing and name not in every and name in renames:
            display, olds = renames[name]
            src = next((every[o] for o in olds if o in every), None)
            if src is not None:
                rr = mm_api("PUT", f"/channels/{src['id']}/patch", headers, json={"name": name, "display_name": display[:64]})
                if rr.ok:
                    log.info("Renamed channel %s -> %s (in place, history kept; channel id %s -> %s, msgs %s -> %s)", src["name"], name, src.get("id"),
                             (rr.json() or {}).get("id"), src.get("total_msg_count"), (rr.json() or {}).get("total_msg_count"))
                    every[name] = rr.json()
                    existing.pop(src["name"], None)
                    ntfy_channel_ids.append(src["id"])
                    continue
                log.warning("Failed to rename %s -> %s: %s", src["name"], name, rr.text[:100])
        if name not in existing and name in every and name in renames:
            continue                                     # the renamed channel (no ntfy marker since the layout rename): never created twice
        if name not in existing:
            r = mm_api("POST", "/channels", headers, json={
                "team_id": team_id,
                "name": name,
                "display_name": topic,
                "purpose": f"{ntfy_marker} {topic}",
                "type": "O",
            })
            if r.ok:
                log.info("Created channel: %s", name)
                ntfy_channel_ids.append(r.json()["id"])
            elif r.status_code == 409:
                log.info("Channel exists: %s", name)
            else:
                log.warning("Failed to create %s: %s", name, r.text[:100])
        else:
            ntfy_channel_ids.append(existing[name])

    # Delete removed
    for name, ch_id in existing.items():
        if name not in wanted and name not in protected:
            r = mm_api("DELETE", f"/channels/{ch_id}", headers)
            if r.ok:
                log.info("Deleted channel: %s", name)
            else:
                log.warning("Failed to delete %s: %s", name, r.text[:100])

    log.info("Channel sync complete: %d wanted, %d existed", len(wanted), len(existing))
    return default_channel_id, ntfy_channel_ids


def sync_sidebar_category(headers, user_id, team_id, ntfy_channel_ids):
    """Group all ntfy channels under an 'ntfy' sidebar category, remove them from default 'Channels'."""
    r = mm_api("GET", f"/users/{user_id}/teams/{team_id}/channels/categories", headers)
    if not r.ok:
        log.warning("Failed to get sidebar categories: %s", r.text[:100])
        return

    categories = r.json().get("categories", [])
    ntfy_cat = None
    channels_cat = None
    ntfy_set = set(ntfy_channel_ids)

    for cat in categories:
        if cat.get("display_name") == CAT_NTFY:
            ntfy_cat = cat
        if cat.get("type") == "channels":
            channels_cat = cat

    sorted_ids = sorted(ntfy_channel_ids)

    # Remove ntfy channels from default "Channels" category (only while the category is created here, never over a sidebar that exists)
    if channels_cat and not ntfy_cat:
        cleaned = [cid for cid in channels_cat.get("channel_ids", []) if cid not in ntfy_set]
        if len(cleaned) != len(channels_cat.get("channel_ids", [])):
            mm_api("PUT", f"/users/{user_id}/teams/{team_id}/channels/categories/{channels_cat['id']}", headers, json={
                "id": channels_cat["id"],
                "user_id": user_id,
                "team_id": team_id,
                "display_name": channels_cat.get("display_name", "Channels"),
                "type": "channels",
                "channel_ids": cleaned,
            })
            log.info("Removed %d ntfy channels from default Channels category", len(channels_cat["channel_ids"]) - len(cleaned))

    if ntfy_cat:
        # #2163: the provisioner (mm-provision.py) owns the filing of channels in the sidebar, and a channel the owner moved stays
        # where the owner put it: an existing category is never rewritten here.
        log.info("ntfy sidebar category exists: left as is")
    else:
        # #2211 P3: the bridge never creates a sidebar category. It re-created the stale "Infra" (the name configured for ntfy) on every start, so
        # the one the provisioner deleted came back; the provisioner (mm-provision.py) files every channel in the C3 / Websites / Apps categories.
        log.info("ntfy sidebar category absent: not created (the provisioner owns the sidebar)")


def ensure_webhook(headers, default_channel_id):
    """Find or create incoming webhook. Returns webhook URL."""
    r = mm_api("GET", "/hooks/incoming?per_page=200", headers)
    if r.ok:
        for hook in r.json():
            if hook.get("display_name") == "ntfy Bridge":
                url = f"{MM_URL}/hooks/{hook['id']}"
                log.info("Found existing webhook: %s", hook["id"])
                return url

    r = mm_api("POST", "/hooks/incoming", headers, json={
        "channel_id": default_channel_id,
        "display_name": "ntfy Bridge",
        "description": "Bridges ntfy notifications to Mattermost channels",
    })
    r.raise_for_status()
    url = f"{MM_URL}/hooks/{r.json()['id']}"
    log.info("Created webhook: %s", r.json()["id"])
    return url


def format_message(msg):
    title = msg.get("title", "")
    body = msg.get("message", "")
    priority = msg.get("priority", 3)
    tags = msg.get("tags", [])
    parts = []
    if priority >= 4:
        parts.append("**ALERT**")
    if title:
        parts.append(f"**{title}**")
    if body:
        parts.append(body)
    if tags:
        parts.append(f"_Tags: {', '.join(tags)}_")
    return "\n".join(parts) or "(empty notification)"


_admin_headers = {}
_router = None
_provision = None
_fanout = None


def load_provision():
    """mm-provision.py beside this file (classify, route_channels, host_channel: the routing rules, never a second copy)."""
    global _provision
    if _provision is None:
        import importlib.util
        spec = importlib.util.spec_from_file_location("mm_provision", os.path.join(os.path.dirname(os.path.abspath(__file__)), "mm-provision.py"))
        _provision = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(_provision)
    return _provision


class NtfyFanout:
    """#2398 the one publisher of the declared c3-* ntfy topics (Cloud C3 > Obsv > Alerts reads them). Every publisher keeps posting
    to its legacy topic (untouched); each message that arrives there is copied to the c3 channel(s) alert_routing already files it
    under. Error channels carry errors only: a success, a recovery or a digest is never copied; alert_routing.ntfy_fanout.feeds
    names the topics that are a feed of their own (commits, deploy results), copied as they are."""

    def __init__(self, rules, routing, peers, send, clock=time.time):
        self.rules, self.routing, self.peers, self.send, self.clock = rules, routing, set(peers), send, clock
        self._seen = {}

    def declared(self):
        """Every c3 topic the routing declares (app and website channels keep their own keyed topics, so c3-svc-* is not one)."""
        names = set((self.routing.get("topic_channels") or {}).values()) | {self.routing.get("page_channel") or ""}
        names |= {self.rules.host_channel(p, self.routing) for p in self.peers}
        return {n for n in names if n.startswith("c3-") and not n.startswith("c3-svc-")}

    def targets(self, topic, msg):
        eo = self.routing.get("errors_only") or {}
        cfg = self.routing.get("ntfy_fanout") or {}
        if not cfg or topic.startswith("c3-") or self.rules.info_origin(topic, msg, self.routing)[1]:    # off / a copy of a copy / a report
            return []
        if topic not in (cfg.get("feeds") or []) and self.rules.classify(msg, self.routing, topic) != "post":
            return []
        declared = self.declared()
        return [n for n in self.rules.route_channels(topic, msg, self.routing, self.peers) if n in declared]

    def publish(self, channel, msg):
        """One message to one declared c3 topic; an undeclared name is refused."""
        if channel not in self.declared():
            raise ValueError(f"{channel} is not a declared c3 channel")
        body = {"topic": channel, "message": (msg.get("message") or "")[:3800]}
        body.update({k: msg[k] for k in ("title", "priority", "tags", "click") if msg.get(k)})
        self.send(body)

    def handle(self, topic, msg):
        """Copies the message; returns the channels it reached. The same open error title is copied once per errors_only.dedup_s
        (as in Cloud Chat); a recovery on the topic forgets it, so the next failure is copied again."""
        eo = self.routing.get("errors_only") or {}
        origin = self.rules.info_origin(topic, msg, self.routing)[0]
        if self.rules.classify(msg, self.routing, origin) == "resolve":
            mine = set(self.rules.route_channels(origin, msg, self.routing, self.peers))
            self._seen = {k: v for k, v in self._seen.items() if k[0] not in mine}
        every = topic in (eo.get("dedup_exempt_topics") or []) or topic in ((self.routing.get("ntfy_fanout") or {}).get("feeds") or [])
        window, now, did = int(eo.get("dedup_s", 0) or 0), self.clock(), []
        for name in self.targets(topic, msg):
            key = (name, (msg.get("title") or "").strip())
            if not every and window > 0 and key[1] and now - self._seen.get(key, -window) < window:
                continue
            try:
                self.publish(name, msg)
            except Exception as e:
                log.error("c3 copy to %s failed: %s", name, e)
                continue
            self._seen[key] = now
            did.append(name)
        return did


def ntfy_fanout():
    """The fan-out of the running bridge; None when no routing declares it."""
    global _fanout
    if _fanout is None:
        routing = json.loads(os.environ.get("MM_ALERT_ROUTING") or "{}")
        if not routing.get("ntfy_fanout"):
            return None
        peers = {p["id"] for p in json.loads(os.environ.get("MM_MESH_PEERS") or "[]")}
        send = lambda body: requests.post(NTFY_URL, json=body, timeout=10).raise_for_status()
        _fanout = NtfyFanout(load_provision(), routing, peers, send)
    return _fanout


def alert_router(webhook_url):
    """#2184 #2201 the declared routing (build.json#alert_routing via MM_ALERT_ROUTING): host channels, errors only, a recovery
    resolves the original error post. None when no routing is declared (the bridge then mirrors every message as before)."""
    global _router
    if _router is None and os.environ.get("MM_ALERT_ROUTING", "").strip() not in ("", "{}"):
        mod = load_provision()
        peers = {p["id"] for p in json.loads(os.environ.get("MM_MESH_PEERS") or "[]")}
        post = lambda channel, text, hook=None: requests.post(hook or webhook_url, json={"channel": channel, "text": text, "username": "ntfy"}, timeout=10)
        _router = mod.Router(json.loads(os.environ["MM_ALERT_ROUTING"]), lambda m, path, **kw: mm_api(m, path, _admin_headers, **kw),
                             post, lambda: _team_id, lambda: peers, mod.declared_fetcher(os.environ.get("MM_DECLARED_CONTAINERS_URL", "")))
    return _router


def subscribe_and_bridge(webhook_url):
    url = f"{NTFY_URL}/{TOPICS}/json"
    topic_list = TOPICS.split(",")
    log.info("Subscribing to %d topics: %s", len(topic_list), TOPICS[:120])

    with requests.get(url, stream=True, timeout=(10, None)) as resp:
        resp.raise_for_status()
        log.info("Connected to ntfy stream")
        for line in resp.iter_lines(decode_unicode=True):
            if not line:
                continue
            try:
                msg = json.loads(line)
            except json.JSONDecodeError:
                continue
            if msg.get("event") != "message":
                continue
            topic = msg.get("topic", "unknown")
            log.info("Received [%s]: %s", topic, msg.get("message", "")[:80])
            try:
                fanout = ntfy_fanout()
                if fanout is not None:
                    fanout.handle(topic, msg)
            except Exception as e:
                log.error("c3 copy of %s failed: %s", topic, e)
            try:
                router = alert_router(webhook_url)
                if router is not None:
                    router.handle(topic, msg)
                    continue
                requests.post(webhook_url, json={
                    "channel": sanitize_channel(topic),
                    "text": format_message(msg),
                    "username": "ntfy",
                }, timeout=10)
            except Exception as e:
                log.error("Failed to post to %s: %s", topic, e)


# ── C3 Command Bot ──────────────────────────────────────────

def c3_req(method, path, timeout=30):
    """Call C3 API. Returns parsed JSON or error dict."""
    try:
        headers = {}
        if C3_API_TOKEN:
            headers["Authorization"] = f"Bearer {C3_API_TOKEN}"
        r = requests.request(method, f"{C3_API_URL}{path}", headers=headers, timeout=timeout)
        r.raise_for_status()
        return r.json()
    except Exception as e:
        return {"error": str(e)}


def format_tier1(data):
    """Format tier1 health as markdown table."""
    items = data if isinstance(data, list) else data.get("results", [])
    if not items:
        return f"```\n{json.dumps(data, indent=2)}\n```"
    lines = ["| VM | Status |", "|:---|:---|"]
    for item in items:
        alias = item.get("alias", item.get("vm", "?"))
        up = ":white_check_mark: UP" if item.get("reachable") else ":x: DOWN"
        lines.append(f"| {alias} | {up} |")
    return "\n".join(lines)


def format_tier3(data):
    """Format tier3 health as markdown table."""
    items = data if isinstance(data, list) else data.get("results", [])
    if not items:
        return f"```\n{json.dumps(data, indent=2)}\n```"
    lines = ["| VM | Mem | Disk | Containers |", "|:---|:---|:---|:---|"]
    for item in items:
        alias = item.get("alias", item.get("vm", "?"))
        res = item.get("resources", {})
        if isinstance(res, dict):
            mem_used = res.get("memoryUsed", "?")
            mem_total = res.get("memoryTotal", "?")
            mem = f"{mem_used}/{mem_total}" if mem_used != "?" else "?"
            disk = res.get("diskPercent", "?")
        else:
            mem = "?"
            disk = "?"
        ct = item.get("containers", [])
        ct_count = str(len(ct)) if isinstance(ct, list) else "?"
        up = ":white_check_mark:" if item.get("reachable") else ":x:"
        lines.append(f"| {up} {alias} | {mem} | {disk} | {ct_count} |")
    return "\n".join(lines)


def handle_c3_command(text):
    """Parse and route /c3 commands. Returns markdown response."""
    parts = text.strip().split()
    cmd = parts[0].lower() if parts else "help"
    args = parts[1:]

    if cmd == "status":
        return format_tier1(c3_req("GET", "/health/tier1"))

    elif cmd == "vms":
        return format_tier3(c3_req("GET", "/health/tier3", timeout=120))

    elif cmd == "wake" and args:
        data = c3_req("POST", f"/vms/{args[0]}/start")
        if "error" in data:
            return f":x: {data['error']}"
        return f":rocket: Start requested for **{args[0]}**"

    elif cmd == "sleep" and args:
        data = c3_req("POST", f"/vms/{args[0]}/stop")
        if "error" in data:
            return f":x: {data['error']}"
        return f":zzz: Stop requested for **{args[0]}**"

    elif cmd == "reset" and args:
        data = c3_req("POST", f"/vms/{args[0]}/reset")
        if "error" in data:
            return f":x: {data['error']}"
        return f":arrows_counterclockwise: Reset requested for **{args[0]}**"

    elif cmd == "ps" and args:
        data = c3_req("GET", f"/health/deployed/{args[0]}")
        if isinstance(data, dict) and "error" in data:
            return f":x: {data['error']}"
        # API returns [{vm, alias, containers: [...]}] — unwrap
        containers = []
        if isinstance(data, list):
            for entry in data:
                if isinstance(entry, dict) and "containers" in entry:
                    containers = entry.get("containers", [])
                    break
                elif isinstance(entry, dict) and "name" in entry:
                    containers = data  # flat list fallback
                    break
        if containers:
            lines = ["| Container | Status |", "|:---|:---|"]
            for c in containers:
                name = c.get("name", "?")
                status = c.get("status", c.get("state", "?"))
                lines.append(f"| {name} | {status} |")
            return "\n".join(lines)
        return "No containers found"

    elif cmd == "start" and len(args) >= 2:
        data = c3_req("POST", f"/vms/{args[0]}/containers/{args[1]}/start")
        if "error" in data:
            return f":x: {data['error']}"
        return f":white_check_mark: Started **{args[1]}** on **{args[0]}**"

    elif cmd == "stop" and len(args) >= 2:
        data = c3_req("POST", f"/vms/{args[0]}/containers/{args[1]}/stop")
        if "error" in data:
            return f":x: {data['error']}"
        return f":octagonal_sign: Stopped **{args[1]}** on **{args[0]}**"

    elif cmd == "restart" and len(args) >= 2:
        data = c3_req("POST", f"/vms/{args[0]}/containers/{args[1]}/restart")
        if "error" in data:
            return f":x: {data['error']}"
        return f":arrows_counterclockwise: Restarted **{args[1]}** on **{args[0]}**"

    else:
        return (
            "**C3 Infrastructure Commands**\n"
            "_DM me directly or use `/c3` in any channel_\n\n"
            "| Command | Description |\n"
            "|:---|:---|\n"
            "| `status` | All VMs UP/DOWN |\n"
            "| `vms` | VMs with CPU/RAM/disk |\n"
            "| `wake <vm>` | Start a VM |\n"
            "| `sleep <vm>` | Stop a VM |\n"
            "| `reset <vm>` | Force reset a VM |\n"
            "| `ps <vm>` | List containers on VM |\n"
            "| `start <vm> <c>` | Start a container |\n"
            "| `stop <vm> <c>` | Stop a container |\n"
            "| `restart <vm> <c>` | Restart a container |\n"
            "| `help` | Show this message |"
        )


ACTION_URL = C3_ACTION_URL

def make_buttons(actions):
    """Build Mattermost interactive message buttons. actions = [(label, command), ...]"""
    return [{
        "name": cmd,
        "integration": {
            "url": ACTION_URL,
            "context": {"command": cmd},
        },
    } for label, cmd in actions]

def help_attachments():
    """Help message with quick-action buttons."""
    return [{
        "text": "_Quick actions:_",
        "actions": make_buttons([
            (":bar_chart: Status", "status"),
            (":desktop_computer: VMs", "vms"),
            (":rocket: GPU", "gpu"),
        ]),
    }]

def status_attachments(data):
    """After showing status, offer wake/sleep buttons per VM."""
    items = data if isinstance(data, list) else data.get("results", [])
    actions = []
    for item in items:
        alias = item.get("alias", item.get("vm", "?"))
        if item.get("reachable"):
            actions.append((f":zzz: {alias}", f"sleep {alias}"))
            actions.append((f":page_facing_up: {alias}", f"ps {alias}"))
        else:
            actions.append((f":rocket: {alias}", f"wake {alias}"))
    if actions:
        return [{"text": "_Actions:_", "actions": make_buttons(actions[:8])}]
    return []


# ── /c3/publish (#2082 C3) ────────────────────────────────

_publish_seen = OrderedDict()   # publish_id -> response (LRU of PUBLISH_LRU_MAX)
_publish_lock = threading.Lock()


def route_publish(chat_id, thread_id):
    """(group, topic) for a Telegram (chat_id, thread_id), or (None, None) when the chat is not declared. A thread
    that no topic maps to goes to the group's telegram.unknown_thread topic."""
    chat = "" if chat_id is None else str(chat_id)
    if thread_id is None or thread_id in ("", "null", 0, "0"):
        thread = None
    else:
        try:
            thread = int(thread_id)
        except (TypeError, ValueError):
            thread = -1
    for g in CHAT_GROUPS.get("groups") or []:
        tg = g.get("telegram")
        if not tg or tg.get("chat_id") != chat:
            continue
        for t in g["topics"]:
            if t.get("telegram_thread") == thread:
                return g, t
        for t in g["topics"]:
            if t.get("slug") == tg.get("unknown_thread"):
                return g, t
    return None, None


_dm_channel_ids = {}   # (bot, user) -> direct channel id


def route_dm(chat_id):
    """The declared dms[] entry for a Telegram private chat id, or None."""
    chat = "" if chat_id is None else str(chat_id)
    for d in CHAT_GROUPS.get("dms") or []:
        if d.get("telegram_chat_id") == chat:
            return d
    return None


def dm_channel_id(dm):
    """The Cloud Chat direct channel between the declared bot and the owner; created when missing (the direct-channel
    call is idempotent). The owner is dm.user, or the bridge's own admin account for "$MM_ADMIN_USERNAME"."""
    user = MM_ADMIN_USERNAME if dm["user"] == "$MM_ADMIN_USERNAME" else dm["user"]
    key = (dm["bot"], user)
    if key in _dm_channel_ids:
        return _dm_channel_ids[key]
    me = mm_api("GET", "/users/me", _c3_bot_headers)
    owner = mm_api("GET", f"/users/username/{user}", _c3_bot_headers)
    if not (me.ok and owner.ok) or me.json().get("username") != dm["bot"]:
        return None
    r = mm_api("POST", "/channels/direct", _c3_bot_headers, json=[me.json()["id"], owner.json()["id"]])
    if not r.ok:
        return None
    _dm_channel_ids[key] = r.json()["id"]
    return _dm_channel_ids[key]


def publish_channel_id(group, topic):
    name = topic_channel_name(group, topic)
    cid = _group_channel_ids.get(name)
    if cid:
        return cid
    if _team_id:
        r = mm_api("GET", f"/teams/{_team_id}/channels/name/{name}", _c3_bot_headers)
        if r.ok:
            cid = r.json()["id"]
            _group_channel_ids[name] = cid
            return cid
    return None


def publish_post(channel_id, publish_id, message, file_ids=None, props=None):
    body = {
        "channel_id": channel_id, "message": message,
        "props": dict({"c3_publish_id": publish_id}, **(props or {})),
        # Mattermost also dedupes a repeated pending_post_id for ~10 s (column is 26 chars max)
        "pending_post_id": hashlib.sha1(publish_id.encode()).hexdigest()[:26],
    }
    if file_ids:
        body["file_ids"] = file_ids
    return mm_api("POST", "/posts", _c3_bot_headers, json=body)


# ── polls (#2087): c3_poll props grammar v1, see build.json#_chat_groups_doc ──────────────────────────────────

POLL_MAX_QUESTION = 300
POLL_MAX_OPTION = 100
_poll_lock = threading.Lock()


def poll_sig(poll_id, option):
    """Authenticates a button press: only a post this bridge made carries a valid signature (the vote endpoint has no bearer)."""
    return hmac.new(C3_PUBLISH_TOKEN.encode(), f"{poll_id}:{option}".encode(), hashlib.sha256).hexdigest()[:32]


def poll_text(poll):
    """The post message: the plain-text rendering clients without poll support show."""
    lines = [f"Poll: {poll['question']}"]
    for i, opt in enumerate(poll["options"]):
        who = poll["votes"].get(str(i)) or []
        lines.append(f"{i + 1}. {opt}" + (f" — {len(who)} ({', '.join(who)})" if who else ""))
    if poll.get("closed"):
        lines.append("(closed)")
    return "\n".join(lines)


def poll_attachments(poll):
    """One interactive button per option; stock Mattermost clients vote with these."""
    if poll.get("closed"):
        return []
    return [{
        "fallback": poll["question"], "text": "Pick several" if poll["multiple"] else "Pick one",
        "actions": [{
            "id": f"opt{i}", "name": opt, "type": "button",
            "integration": {"url": C3_POLL_URL, "context": {"poll_id": poll["poll_id"], "option": i, "sig": poll_sig(poll["poll_id"], i)}},
        } for i, opt in enumerate(poll["options"])],
    }]


def poll_props(poll):
    return {"c3_poll": poll, "attachments": poll_attachments(poll)}


def parse_poll(payload, publish_id):
    """The c3_poll object for a /c3/publish/poll body, or None when the body is not a valid poll."""
    q, opts, multiple = payload.get("question"), payload.get("options"), payload.get("multiple", False)
    if not isinstance(q, str) or not q.strip() or len(q) > POLL_MAX_QUESTION:
        return None
    if not isinstance(opts, list) or not (2 <= len(opts) <= 10):
        return None
    if any(not isinstance(o, str) or not o.strip() or len(o) > POLL_MAX_OPTION for o in opts):
        return None
    if not isinstance(multiple, bool):
        return None
    poll_id, tg = payload.get("poll_id", publish_id), payload.get("telegram_poll_id")
    if not isinstance(poll_id, str) or not (0 < len(poll_id) <= 128) or not (tg is None or isinstance(tg, str)):
        return None
    chat = payload.get("chat_id")
    thread = payload.get("thread_id")
    return {"v": 1, "poll_id": poll_id, "telegram_poll_id": tg, "question": q, "options": opts, "multiple": multiple,
            "closed": False, "votes": {}, "chat_id": None if chat is None else str(chat),
            "thread_id": thread if isinstance(thread, int) and not isinstance(thread, bool) else None}


def apply_vote(poll, user, option):
    """Single choice: the vote moves to option (a second press on it retracts). Multiple: the press toggles option."""
    votes = {k: list(v) for k, v in (poll.get("votes") or {}).items()}
    key = str(option)
    had = user in votes.get(key, [])
    if not poll["multiple"]:
        for k in list(votes):
            votes[k] = [u for u in votes[k] if u != user]
    if had:
        votes[key] = [u for u in votes.get(key, []) if u != user]
    else:
        votes[key] = votes.get(key, []) + [user]
    votes = {k: v for k, v in votes.items() if v}
    return dict(poll, votes=votes)


def user_selection(poll, user):
    return sorted(i for i in range(len(poll["options"])) if user in (poll["votes"].get(str(i)) or []))


def forward_poll_answer(poll, user_id, user, option_ids):
    """POST the vote to the relay as cloudchat.poll_answer. Never raises; returns a short status for the log."""
    if not (C3BOT_RELAY_URL and C3_PUBLISH_TOKEN):
        return "relay not configured"
    body = {"poll_id": poll["poll_id"], "telegram_poll_id": poll.get("telegram_poll_id"), "option_ids": option_ids,
            "question": poll["question"], "options": poll["options"], "chat_id": poll.get("chat_id"), "thread_id": poll.get("thread_id"),
            "from": {"id": user_id, "username": user}}
    try:
        # #2103: never follow a redirect: a redirect means a wrong relay address, and the bearer must not travel on.
        r = requests.post(f"{C3BOT_RELAY_URL}/cloudchat/poll_answer", json=body, timeout=5,
                          headers={"Authorization": f"Bearer {C3_PUBLISH_TOKEN}"}, allow_redirects=False)
        return f"relay {r.status_code}"
    except Exception as e:
        return f"relay unreachable: {type(e).__name__}"


def handle_poll_vote(payload):
    """Mattermost interactive-message callback for a poll button. Returns (status, response dict)."""
    ctx = payload.get("context") or {}
    poll_id, option, sig = ctx.get("poll_id"), ctx.get("option"), ctx.get("sig")
    if not isinstance(poll_id, str) or not isinstance(option, int) or isinstance(option, bool) or not isinstance(sig, str) or not C3_PUBLISH_TOKEN:
        return 400, {"error": "bad vote"}
    if not hmac.compare_digest(sig.encode(), poll_sig(poll_id, option).encode()):
        return 401, {"error": "bad signature"}
    post_id, user, user_id = payload.get("post_id"), payload.get("user_name"), payload.get("user_id")
    if not isinstance(post_id, str) or not post_id or not isinstance(user, str) or not user:
        return 400, {"error": "bad vote"}
    with _poll_lock:
        if not _c3_bot_headers:
            return 503, {"error": "bridge not ready"}
        r = mm_api("GET", f"/posts/{post_id}", _c3_bot_headers)
        if not r.ok:
            return 502, {"error": f"post read failed: {r.status_code}"}
        props = r.json().get("props") or {}
        poll = props.get("c3_poll")
        if not isinstance(poll, dict) or poll.get("poll_id") != poll_id or not (0 <= option < len(poll.get("options", []))):
            return 404, {"error": "poll not found"}
        if poll.get("closed"):
            return 200, {"ephemeral_text": "This poll is closed."}
        poll = apply_vote(poll, user, option)
        new_props = dict(props, **poll_props(poll))
        text = poll_text(poll)
        r = mm_api("PUT", f"/posts/{post_id}/patch", _c3_bot_headers, json={"message": text, "props": new_props})
        if not r.ok:
            return 502, {"error": f"post update failed: {r.status_code}"}
        fwd = forward_poll_answer(poll, user_id, user, user_selection(poll, user))
    log.info("poll vote %s option %s by %s: %s", poll_id, option, user, fwd)
    return 200, {"update": {"message": text, "props": new_props}}


# ── check lists (#2243): c3_checklist props grammar v1, the Telegram check list ──────────────────────────────
# `/c3 checklist` opens a native dialog; the post carries props.c3_checklist = {v:1, cid, title, tasks:[{id, text,
# done_by: username|null, done_at: ms|null}], others_add, others_mark, created_by}. Cloud Chat draws it natively, stock
# clients get one button per task. Ticks and new tasks are applied here and stored in the post, so every client syncs.

CHECK_MAX_TITLE = 255
CHECK_MAX_TASKS = 30
CHECK_MAX_TASK = 100


def check_url(what):
    return f"{C3_SLASH_URL}/checklist/{what}"


def check_sig(*parts):
    """Authenticates a button press or a dialog: only this bridge can make one."""
    return hmac.new(C3_PUBLISH_TOKEN.encode(), ":".join(("checklist",) + parts).encode(), hashlib.sha256).hexdigest()[:32]


def check_text(cl):
    """The post message: the plain-text copy for clients without check list support."""
    lines = [f"Check list: {cl['title']}"]
    for t in cl["tasks"]:
        lines.append(f"\u2611 {t['text']} \u2014 {t['done_by']}" if t.get("done_by") else f"\u2610 {t['text']}")
    return "\n".join(lines)


def check_attachments(cl):
    """One button per task, plus one to add a task while there is room."""
    def action(aid, name, ctx):
        what = str(ctx.get("task", "add"))
        return {"id": aid, "name": name, "type": "button",
                "integration": {"url": check_url("tick"), "context": dict(ctx, cid=cl["cid"], sig=check_sig(cl["cid"], what))}}
    acts = [action(f"task{t['id']}", ("\u2611 " if t.get("done_by") else "\u2610 ") + t["text"], {"task": t["id"]}) for t in cl["tasks"]]
    if len(cl["tasks"]) < CHECK_MAX_TASKS:
        acts.append(action("addtask", "+ Add a task", {}))
    return [{"fallback": cl["title"], "text": f"{sum(1 for t in cl['tasks'] if t.get('done_by'))} of {len(cl['tasks'])} completed", "actions": acts}]


def check_props(cl):
    return {"c3_checklist": cl, "attachments": check_attachments(cl)}


def check_tasks(text):
    return [l.strip() for l in str(text or "").split("\n") if l.strip()]


def check_flag(value):
    return value is True or value == "true"


def open_dialog(trigger_id, callback_id, title, submit, state, elements):
    r = mm_api("POST", "/actions/dialogs/open", _admin_headers, json={
        "trigger_id": trigger_id, "url": check_url("submit"),
        "dialog": {"callback_id": callback_id, "title": title, "submit_label": submit, "state": state, "elements": elements}})
    if not r.ok:
        log.warning("check list dialog failed: %s", r.status_code)
    return r.ok


def handle_checklist_command(params):
    """`/c3 checklist [title]`: opens the New check list dialog in the channel it was typed in."""
    channel_id, user_id, trigger_id = (params.get(k, [""])[0] for k in ("channel_id", "user_id", "trigger_id"))
    target = ".".join(p for p in (channel_id, params.get("root_id", [""])[0]) if p)      # typed in a thread: posted in that thread
    title = params.get("text", [""])[0].strip()[len("checklist"):].strip()[:CHECK_MAX_TITLE]
    if not (C3_PUBLISH_TOKEN and _admin_headers and channel_id and user_id and trigger_id):
        return {"response_type": "ephemeral", "text": "Check lists are not available right now."}
    cid = hashlib.sha1(trigger_id.encode()).hexdigest()[:16]
    elements = [
        {"display_name": "Title", "name": "title", "type": "text", "max_length": CHECK_MAX_TITLE, "default": title},
        {"display_name": "Tasks", "name": "tasks", "type": "textarea", "max_length": 3000,
         "help_text": f"One task per line, up to {CHECK_MAX_TASKS}."},
        {"display_name": "Others can mark tasks as done", "name": "others_mark", "type": "bool", "default": "true", "optional": True},
        {"display_name": "Others can add tasks", "name": "others_add", "type": "bool", "default": "true", "optional": True},
    ]
    state = f"{target}:{cid}:{check_sig('new', target, cid, user_id)}"
    if not open_dialog(trigger_id, "c3_checklist_new", "New check list", "Create", state, elements):
        return {"response_type": "ephemeral", "text": "Could not open the check list form."}
    return {}


def handle_checklist_submit(payload):
    """The dialog callback: creates a check list, or adds tasks to one. Returns (status, response dict)."""
    state, user_id = str(payload.get("state") or "").split(":"), payload.get("user_id")
    callback, sub = payload.get("callback_id"), payload.get("submission") or {}
    if len(state) != 3 or not isinstance(user_id, str) or not C3_PUBLISH_TOKEN or not _admin_headers:
        return 400, {"error": "bad request"}
    target, cid, sig = state
    kind = "new" if callback == "c3_checklist_new" else "add"
    if not hmac.compare_digest(sig.encode(), check_sig(kind, target, cid, user_id).encode()):
        return 401, {"error": "bad signature"}
    r = mm_api("GET", f"/users/{user_id}", _admin_headers)
    if not r.ok:
        return 502, {"error": f"user read failed: {r.status_code}"}
    user = r.json()["username"]
    tasks = check_tasks(sub.get("tasks"))
    if not tasks:
        return 200, {"errors": {"tasks": "Write at least one task."}}
    if any(len(t) > CHECK_MAX_TASK for t in tasks):
        return 200, {"errors": {"tasks": f"A task has at most {CHECK_MAX_TASK} characters."}}
    with _poll_lock:
        if kind == "new":
            title = str(sub.get("title") or "").strip()
            if not title or len(title) > CHECK_MAX_TITLE:
                return 200, {"errors": {"title": "A title is required."}}
            if len(tasks) > CHECK_MAX_TASKS:
                return 200, {"errors": {"tasks": f"A check list has at most {CHECK_MAX_TASKS} tasks."}}
            cl = {"v": 1, "cid": cid, "title": title, "created_by": user,
                  "others_mark": check_flag(sub.get("others_mark")), "others_add": check_flag(sub.get("others_add")),
                  "tasks": [{"id": i + 1, "text": t, "done_by": None, "done_at": None} for i, t in enumerate(tasks)]}
            channel_id, _, root_id = target.partition(".")
            r = mm_api("POST", "/posts", _admin_headers, json={"channel_id": channel_id, "root_id": root_id, "message": check_text(cl),
                                                               "props": check_props(cl), "pending_post_id": cid})
            return (200, {}) if r.ok else (502, {"error": f"post failed: {r.status_code}"})
        r = mm_api("GET", f"/posts/{target}", _admin_headers)
        if not r.ok:
            return 502, {"error": f"post read failed: {r.status_code}"}
        props = r.json().get("props") or {}
        cl = props.get("c3_checklist")
        if not isinstance(cl, dict) or cl.get("cid") != cid:
            return 404, {"error": "check list not found"}
        if user != cl["created_by"] and not cl["others_add"]:
            return 200, {"error": "Only the author can add tasks to this check list."}
        if len(cl["tasks"]) + len(tasks) > CHECK_MAX_TASKS:
            return 200, {"errors": {"tasks": f"A check list has at most {CHECK_MAX_TASKS} tasks."}}
        last = max(t["id"] for t in cl["tasks"])
        cl = dict(cl, tasks=cl["tasks"] + [{"id": last + i + 1, "text": t, "done_by": None, "done_at": None} for i, t in enumerate(tasks)])
        r = mm_api("PUT", f"/posts/{target}/patch", _admin_headers, json={"message": check_text(cl), "props": dict(props, **check_props(cl))})
        return (200, {}) if r.ok else (502, {"error": f"post update failed: {r.status_code}"})


def handle_checklist_tick(payload):
    """A press on a task button (toggle) or on "Add a task" (opens the dialog). Returns (status, response dict)."""
    ctx = payload.get("context") or {}
    cid, task, sig = ctx.get("cid"), ctx.get("task"), ctx.get("sig")
    add = task is None
    if not isinstance(cid, str) or not isinstance(sig, str) or not (add or (isinstance(task, int) and not isinstance(task, bool))) or not C3_PUBLISH_TOKEN:
        return 400, {"error": "bad press"}
    if not hmac.compare_digest(sig.encode(), check_sig(cid, "add" if add else str(task)).encode()):
        return 401, {"error": "bad signature"}
    post_id, user, user_id = payload.get("post_id"), payload.get("user_name"), payload.get("user_id")
    if not isinstance(post_id, str) or not post_id or not isinstance(user, str) or not user or not isinstance(user_id, str):
        return 400, {"error": "bad press"}
    with _poll_lock:
        if not _admin_headers:
            return 503, {"error": "bridge not ready"}
        r = mm_api("GET", f"/posts/{post_id}", _admin_headers)
        if not r.ok:
            return 502, {"error": f"post read failed: {r.status_code}"}
        props = r.json().get("props") or {}
        cl = props.get("c3_checklist")
        if not isinstance(cl, dict) or cl.get("cid") != cid or not (add or any(t["id"] == task for t in cl["tasks"])):
            return 404, {"error": "check list not found"}
        if add:
            if user != cl["created_by"] and not cl["others_add"]:
                return 200, {"ephemeral_text": "Only the author can add tasks to this check list."}
            elements = [{"display_name": "Tasks", "name": "tasks", "type": "textarea", "max_length": 3000, "help_text": "One task per line."}]
            state = f"{post_id}:{cid}:{check_sig('add', post_id, cid, user_id)}"
            if not open_dialog(payload.get("trigger_id"), "c3_checklist_add", "Add a task", "Add", state, elements):
                return 200, {"ephemeral_text": "Could not open the form."}
            return 200, {}
        if user != cl["created_by"] and not cl["others_mark"]:
            return 200, {"ephemeral_text": "Only the author can mark tasks on this check list."}
        cl = dict(cl, tasks=[t if t["id"] != task else
                             dict(t, done_by=None, done_at=None) if t.get("done_by") else dict(t, done_by=user, done_at=int(time.time() * 1000))
                             for t in cl["tasks"]])
        new_props = dict(props, **check_props(cl))
        text = check_text(cl)
        r = mm_api("PUT", f"/posts/{post_id}/patch", _admin_headers, json={"message": text, "props": new_props})
        if not r.ok:
            return 502, {"error": f"post update failed: {r.status_code}"}
    return 200, {"update": {"message": text, "props": new_props}}


def handle_publish(path, headers, body):
    """Returns (status, response dict). path is /c3/publish (JSON body) or /c3/publish/file?... (raw body)."""
    if not C3_PUBLISH_TOKEN:
        return 503, {"error": "publish disabled"}
    got = headers.get("Authorization", "")
    if not hmac.compare_digest(got.encode(), f"Bearer {C3_PUBLISH_TOKEN}".encode()):
        return 401, {"error": "unauthorized"}
    is_file = path.startswith("/c3/publish/file")
    is_poll = path.startswith("/c3/publish/poll")
    poll = None
    if is_file:
        q = {k: v[0] for k, v in parse_qs(urlparse(path).query, keep_blank_values=True).items()}
        publish_id, chat_id, thread_id = q.get("publish_id", ""), q.get("chat_id", ""), q.get("thread_id")
        filename = os.path.basename(q.get("filename", "").replace("\\", "/")) or "file"
        try:
            caption = base64.b64decode(headers.get("X-C3-Caption-B64", ""), validate=True).decode("utf-8")
        except Exception:
            return 400, {"error": "bad caption"}
        if not body:
            return 400, {"error": "empty file"}
    else:
        try:
            payload = json.loads(body.decode("utf-8"))
            publish_id, chat_id, thread_id = payload["publish_id"], payload["chat_id"], payload.get("thread_id")
            caption = "" if is_poll else payload["text"]
        except Exception:
            return 400, {"error": "bad request"}
        if not is_poll and (not isinstance(caption, str) or not caption.strip()):
            return 400, {"error": "text required"}
    if not isinstance(publish_id, str) or not (0 < len(publish_id) <= 128) or chat_id in (None, ""):
        return 400, {"error": "publish_id and chat_id required"}
    if is_poll:
        poll = parse_poll(payload, publish_id)
        if poll is None:
            return 400, {"error": "bad poll"}
        caption = poll_text(poll)
    dm = route_dm(chat_id)
    group, topic = (None, None) if dm else route_publish(chat_id, thread_id)
    if group is None and dm is None:
        return 200, {"mirrored": False, "reason": "chat not declared"}
    if len(caption) > PUBLISH_MAX_TEXT_RUNES:
        caption = caption[:PUBLISH_MAX_TEXT_RUNES - 1] + "…"
    with _publish_lock:
        if publish_id in _publish_seen:
            _publish_seen.move_to_end(publish_id)
            return 200, dict(_publish_seen[publish_id], duplicate=True)
        if not _c3_bot_headers:
            return 503, {"error": "bridge not ready"}
        channel_id = dm_channel_id(dm) if dm else publish_channel_id(group, topic)
        if not channel_id:
            return 502, {"error": "dm channel missing" if dm else "topic channel missing"}
        file_ids = None
        if is_file:
            r = mm_api("POST", f"/files?channel_id={channel_id}&filename={quote(filename)}",
                       dict(_c3_bot_headers, **{"Content-Type": "application/octet-stream"}), timeout=60, data=body)
            if not r.ok:
                return 502, {"error": f"upload failed: {r.status_code}"}
            file_ids = [f["id"] for f in r.json().get("file_infos", [])]
            if not file_ids:
                return 502, {"error": "upload returned no file"}
        r = publish_post(channel_id, publish_id, caption, file_ids, poll_props(poll) if poll else None)
        if not r.ok:
            return 502, {"error": f"post failed: {r.status_code}"}
        if dm:
            resp = {"mirrored": True, "post_id": r.json()["id"], "dm": dm["bot"]}
        else:
            resp = {"mirrored": True, "post_id": r.json()["id"], "group": group["slug"], "topic": topic.get("slug") or topic.get("channel")}
        if poll:
            resp["poll_id"] = poll["poll_id"]
        _publish_seen[publish_id] = resp
        while len(_publish_seen) > PUBLISH_LRU_MAX:
            _publish_seen.popitem(last=False)
        return 200, resp


class C3CommandHandler(BaseHTTPRequestHandler):
    """HTTP handler for slash commands and interactive button callbacks."""
    def do_POST(self):
        length = int(self.headers.get("Content-Length", 0))
        if urlparse(self.path).path == "/c3/poll/vote":   # #2087: a poll button press (interactive message callback, mesh)
            try:
                status, resp = handle_poll_vote(json.loads(self.rfile.read(length).decode("utf-8")))
            except (ValueError, AttributeError):
                status, resp = 400, {"error": "bad request"}
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps(resp).encode())
            return
        if urlparse(self.path).path in ("/c3/publish", "/c3/publish/file", "/c3/publish/poll"):
            if length > PUBLISH_MAX_FILE_BYTES:
                status, resp = 413, {"error": "too large"}
            else:
                status, resp = handle_publish(self.path, self.headers, self.rfile.read(length))
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps(resp).encode())
            return
        checklist = {"/c3/checklist/submit": handle_checklist_submit, "/c3/checklist/tick": handle_checklist_tick}.get(urlparse(self.path).path)
        if checklist:   # #2243: the check list dialog and task buttons (interactive callbacks, mesh, signed)
            try:
                status, resp = checklist(json.loads(self.rfile.read(length).decode("utf-8")))
            except (ValueError, AttributeError, KeyError, TypeError):
                status, resp = 400, {"error": "bad request"}
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps(resp).encode())
            return
        body = self.rfile.read(length).decode()

        # Check if this is an interactive action callback (JSON) or slash command (form-encoded)
        if self.path == "/c3/action":
            try:
                payload = json.loads(body)
                text = payload.get("context", {}).get("command", "help")
            except json.JSONDecodeError:
                text = "help"
        else:
            params = parse_qs(body)
            text = params.get("text", ["help"])[0]

        # Extract channel_id for background tasks (slash commands include it)
        if self.path == "/c3/action":
            slash_channel_id = None
        else:
            slash_channel_id = params.get("channel_id", [None])[0]

        log.info("C3 command: %s", text)
        if self.path != "/c3/action" and text.split()[:1] == ["checklist"]:   # #2243 opens the form, posts nothing
            resp = handle_checklist_command(params)
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps(resp).encode())
            return
        try:
            response = handle_c3_command(text)
            attachments = []
            cmd = text.strip().split()[0].lower() if text.strip() else "help"
            if cmd in ("help", ""):
                attachments = help_attachments()
            elif cmd == "status":
                raw = c3_req("GET", "/health/tier1")
                attachments = status_attachments(raw)
        except Exception as e:
            log.exception("C3 command error")
            response = f":x: Error: {e}"
            attachments = []

        resp = {"response_type": "in_channel", "text": response}
        if attachments:
            resp["attachments"] = attachments

        if self.path == "/c3/action":
            resp = {"update": {"message": response, "props": {"attachments": attachments}}}

        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(json.dumps(resp).encode())

    def log_message(self, fmt, *a):
        pass


def register_slash_command(headers, team_id):
    """Register or update /c3 slash command."""
    cmd_data = {
        "team_id": team_id,
        "trigger": "c3",
        "method": "P",
        "url": C3_SLASH_URL,
        "display_name": "C3 Infrastructure",
        "description": "Control VMs and containers",
        "auto_complete": True,
        "auto_complete_hint": "[status|vms|wake|sleep|reset|ps|start|stop|restart|gpu|model|models|checklist|help]",
    }
    r = mm_api("GET", f"/commands?team_id={team_id}", headers)
    if r.ok:
        for cmd in r.json():
            if cmd.get("trigger") == "c3":
                cmd_data["id"] = cmd["id"]
                r2 = mm_api("PUT", f"/commands/{cmd['id']}", headers, json=cmd_data)
                if r2.ok:
                    log.info("Updated slash command /c3: %s", cmd["id"])
                else:
                    log.warning("Failed to update /c3: %s", r2.text[:200])
                return
    r = mm_api("POST", "/commands", headers, json=cmd_data)
    if r.ok or r.status_code == 201:
        log.info("Registered slash command /c3")
    else:
        log.warning("Failed to register /c3: %s", r.text[:200])


# ── C3 Bot Account ───────────────────────────────────────────

def create_bot(admin_headers, team_id):
    """Create or find c3-bot account, add to team. Returns (bot_user_id, bot_token) or (None, None)."""
    bot_user_id = None
    r = mm_api("GET", "/bots?include_deleted=false&per_page=200", admin_headers)
    if r.ok:
        for bot in r.json():
            if bot.get("username") == "c3-bot":
                bot_user_id = bot["user_id"]
                log.info("Found existing c3-bot: %s", bot_user_id)
                break

    if not bot_user_id:
        r = mm_api("POST", "/bots", admin_headers, json={
            "username": "c3-bot",
            "display_name": "C3",
            "description": "Infrastructure control bot. DM me: status, vms, gpu, help",
        })
        if r.ok or r.status_code == 201:
            bot_user_id = r.json()["user_id"]
            log.info("Created c3-bot: %s", bot_user_id)
        else:
            log.error("Failed to create c3-bot: %s", r.text[:200])
            return None, None

    # Add bot to team
    mm_api("POST", f"/teams/{team_id}/members", admin_headers, json={
        "team_id": team_id, "user_id": bot_user_id,
    })
    log.info("Added c3-bot to team %s", team_id)

    # Create a fresh access token
    r = mm_api("POST", f"/users/{bot_user_id}/tokens", admin_headers, json={
        "description": "c3-bot runtime",
    })
    if not r.ok:
        log.error("Failed to create bot token: %s", r.text[:200])
        return bot_user_id, None
    bot_token = r.json()["token"]
    log.info("Created c3-bot access token")
    return bot_user_id, bot_token


def add_bot_to_channels(headers, bot_user_id, channel_ids):
    """Add bot user to all specified channels."""
    for ch_id in channel_ids:
        r = mm_api("POST", f"/channels/{ch_id}/members", headers, json={"user_id": bot_user_id})
        if r.ok or r.status_code == 201:
            pass
        elif "already" in r.text.lower():
            pass
        else:
            log.warning("Failed to add bot to channel %s: %s", ch_id, r.text[:100])
    log.info("Bot %s added to %d channels", bot_user_id[:8], len(channel_ids))


def ws_listener(bot_user_id, bot_token):
    """WebSocket listener — responds to DMs and @mentions."""
    ws_url = MM_URL.replace("http://", "ws://").replace("https://", "wss://") + "/api/v4/websocket"
    bot_headers = {"Authorization": f"Bearer {bot_token}"}

    def on_message(ws, message):
        try:
            data = json.loads(message)
        except json.JSONDecodeError:
            return
        if data.get("event") != "posted":
            return
        post_data = data.get("data", {})
        channel_type = post_data.get("channel_type", "")
        try:
            post = json.loads(post_data["post"])
        except (KeyError, json.JSONDecodeError):
            return
        if post.get("user_id") == bot_user_id:
            return
        text = post.get("message", "").strip()
        if not text:
            return

        # Determine if DM or @mention in channel/group DM
        is_dm = channel_type == "D"
        if not is_dm:
            # In channels and group DMs, require explicit @c3-bot in text
            if "@c3-bot" not in text.lower():
                return
            text = re.sub(r"@c3-bot\s*", "", text).strip()
            if not text:
                text = "help"

        channel_id = post["channel_id"]
        root_id = post.get("id", "") if not is_dm else ""
        log.info("C3 bot %s: %s", "DM" if is_dm else "mention", text[:80])
        try:
            response = handle_c3_command(text)
            props = {}
            cmd = text.strip().split()[0].lower() if text.strip() else "help"
            if cmd in ("help", ""):
                props["attachments"] = help_attachments()
            elif cmd == "status":
                raw = c3_req("GET", "/health/tier1")
                props["attachments"] = status_attachments(raw)
        except Exception as e:
            log.exception("C3 bot error")
            response = f":x: Error: {e}"
            props = {}

        post_body = {
            "channel_id": channel_id,
            "message": response,
        }
        if props:
            post_body["props"] = props
        if root_id:
            post_body["root_id"] = root_id
        mm_api("POST", "/posts", bot_headers, json=post_body)

    def on_open(ws):
        ws.send(json.dumps({
            "seq": 1,
            "action": "authentication_challenge",
            "data": {"token": bot_token},
        }))
        log.info("C3 bot WebSocket connected")

    def on_error(ws, error):
        log.warning("C3 bot WebSocket error: %s", error)

    def on_close(ws, code, msg):
        log.warning("C3 bot WebSocket closed: %s %s", code, msg)

    while True:
        try:
            ws = websocket.WebSocketApp(
                ws_url,
                on_message=on_message,
                on_open=on_open,
                on_error=on_error,
                on_close=on_close,
            )
            ws.run_forever(ping_interval=30, ping_timeout=10, origin="https://chat.diegonmarcos.com")
        except Exception as e:
            log.warning("C3 bot WebSocket failed: %s — retrying in 5s", e)
        time.sleep(5)


def setup_c3_sidebar(admin_headers, user_id, team_id, bot_user_id):
    """Create DM channel with bot and put it in the C3 sidebar category."""
    # Create DM channel between admin and bot
    r = mm_api("POST", "/channels/direct", admin_headers, json=[user_id, bot_user_id])
    if not r.ok:
        log.warning("Failed to create DM with c3-bot: %s", r.text[:100])
        return
    dm_channel_id = r.json()["id"]
    log.info("DM channel with c3-bot: %s", dm_channel_id)

    # Find or create C3 sidebar category
    r = mm_api("GET", f"/users/{user_id}/teams/{team_id}/channels/categories", admin_headers)
    if not r.ok:
        return
    categories = r.json().get("categories", [])
    c3_cat = None
    dm_cat = None
    for cat in categories:
        if cat.get("display_name") == CAT_AGENTS:
            c3_cat = cat
        if cat.get("type") == "direct_messages":
            dm_cat = cat

    # Remove bot DM from Direct Messages category
    if dm_cat and dm_channel_id in dm_cat.get("channel_ids", []):
        cleaned = [cid for cid in dm_cat["channel_ids"] if cid != dm_channel_id]
        mm_api("PUT", f"/users/{user_id}/teams/{team_id}/channels/categories/{dm_cat['id']}", admin_headers, json={
            "id": dm_cat["id"],
            "user_id": user_id,
            "team_id": team_id,
            "display_name": dm_cat.get("display_name", "Direct Messages"),
            "type": "direct_messages",
            "channel_ids": cleaned,
        })
        log.info("Removed c3-bot DM from Direct Messages category")

    if c3_cat:
        if dm_channel_id not in c3_cat.get("channel_ids", []):
            ids = c3_cat["channel_ids"] + [dm_channel_id]
            mm_api("PUT", f"/users/{user_id}/teams/{team_id}/channels/categories/{c3_cat['id']}", admin_headers, json={
                "id": c3_cat["id"],
                "user_id": user_id,
                "team_id": team_id,
                "display_name": CAT_AGENTS,
                "type": "custom",
                "channel_ids": ids,
            })
            log.info("Added c3-bot DM to C3 sidebar category")
        else:
            log.info("c3-bot DM already in C3 sidebar category")
    else:
        r = mm_api("POST", f"/users/{user_id}/teams/{team_id}/channels/categories", admin_headers, json={
            "user_id": user_id,
            "team_id": team_id,
            "display_name": CAT_AGENTS,
            "type": "custom",
            "channel_ids": [dm_channel_id],
        })
        if r.ok:
            log.info("Created C3 sidebar category with bot DM")
        else:
            log.warning("Failed to create C3 category: %s", r.text[:100])

    # Send welcome message if DM is empty
    r = mm_api("GET", f"/channels/{dm_channel_id}/posts?per_page=1", admin_headers)
    if r.ok and not r.json().get("order"):
        bot_headers = {"Authorization": f"Bearer {admin_headers['Authorization'].split()[-1]}"}
        mm_api("POST", "/posts", {"Authorization": admin_headers["Authorization"]}, json={
            "channel_id": dm_channel_id,
            "message": handle_c3_command("help"),
            "props": {"from_webhook": "true", "override_username": "c3-bot"},
        })


# ── Claude User Accounts ──────────────────────────────────

CLAUDE_USERS = [
    {"username": "claude-opus-ai", "display_name": "Claude Opus", "email": "claude-opus@diegonmarcos.com"},
    {"username": "claude-sonnet-ai", "display_name": "Claude Sonnet", "email": "claude-sonnet@diegonmarcos.com"},
    {"username": "claude-haiku-ai", "display_name": "Claude Haiku", "email": "claude-haiku@diegonmarcos.com"},
]

def create_claude_users(admin_headers, team_id, all_channel_ids, ntfy_channel_ids=None):
    """Create Claude AI user accounts (regular users) and add to team + channels + sidebar categories."""
    password = os.environ.get("MM_CLAUDE_PASSWORD")
    if not password:
        log.warning("MM_CLAUDE_PASSWORD not set — skipping Claude user creation")
        return
    for info in CLAUDE_USERS:
        r = mm_api("GET", f"/users/username/{info['username']}", admin_headers)
        if r.ok:
            uid = r.json()["id"]
            log.info("Claude user exists: %s (%s)", info["username"], uid)
        else:
            name_parts = info["display_name"].split()
            r = mm_api("POST", "/users", admin_headers, json={
                "email": info["email"],
                "username": info["username"],
                "password": password,
                "first_name": name_parts[0],
                "last_name": name_parts[1] if len(name_parts) > 1 else "",
            })
            if r.ok or r.status_code == 201:
                uid = r.json()["id"]
                log.info("Created Claude user: %s (%s)", info["username"], uid)
            else:
                log.warning("Failed to create %s: %s", info["username"], r.text[:100])
                continue
        # Add to team
        mm_api("POST", f"/teams/{team_id}/members", admin_headers, json={
            "team_id": team_id, "user_id": uid,
        })
        # Add to all channels
        for ch_id in all_channel_ids:
            mm_api("POST", f"/channels/{ch_id}/members", admin_headers, json={"user_id": uid})
        log.info("Added %s to team + %d channels", info["username"], len(all_channel_ids))
        # Set up ntfy sidebar category for this Claude user
        if ntfy_channel_ids:
            sync_sidebar_category(admin_headers, uid, team_id, ntfy_channel_ids)


# 208b341 removed this alongside the Ollama names it sat next to, but the HAI
# bot block below still reads it, so main() died with NameError at startup and
# took the whole ntfy bridge (mattermost-bots) down with it.
HAI_AI_USERNAME = "hai-1.5bq4-ai"


def create_hai_ai(admin_headers, team_id):
    """Create or find HAI AI bot account (no WS listener — rig-agentic-hai handles its own).
    Returns (bot_user_id, bot_token) or (None, None)."""
    bot_user_id = None
    r = mm_api("GET", "/bots?include_deleted=false&per_page=200", admin_headers)
    if r.ok:
        for entry in r.json():
            if entry.get("username") == HAI_AI_USERNAME:
                bot_user_id = entry["user_id"]
                log.info("Found existing %s: %s", HAI_AI_USERNAME, bot_user_id)
                break
    if not bot_user_id:
        r = mm_api("POST", "/bots", admin_headers, json={
            "username": HAI_AI_USERNAME,
            "display_name": "HAI Agent (Qwen 1.5B)",
            "description": "Lightweight infra agent with strict guardrails. DM me or @mention. Always on (CPU, oci-apps).",
        })
        if r.ok or r.status_code == 201:
            bot_user_id = r.json()["user_id"]
            log.info("Created %s: %s", HAI_AI_USERNAME, bot_user_id)
        else:
            log.error("Failed to create %s: %s", HAI_AI_USERNAME, r.text[:200])
            return None, None
    mm_api("POST", f"/teams/{team_id}/members", admin_headers, json={
        "team_id": team_id, "user_id": bot_user_id,
    })
    r = mm_api("POST", f"/users/{bot_user_id}/tokens", admin_headers, json={
        "description": f"{HAI_AI_USERNAME} runtime",
    })
    if not r.ok:
        log.error("Failed to create %s token: %s", HAI_AI_USERNAME, r.text[:200])
        return bot_user_id, None
    bot_token = r.json()["token"]
    log.info("Created %s access token (value not logged)", HAI_AI_USERNAME)
    return bot_user_id, bot_token


# ── Profile Icons ──────────────────────────────────────────

def make_brain_svg(letter, color):
    """Generate a colored circle SVG with a letter overlay."""
    return f"""<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128">
  <circle cx="64" cy="64" r="60" fill="{color}"/>
  <text x="64" y="82" text-anchor="middle" font-size="64" font-family="Arial,sans-serif" font-weight="bold" fill="white">{letter}</text>
</svg>"""

def make_gear_svg(color):
    """Generate a colored circle SVG with a gear icon for bot."""
    return f"""<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128">
  <circle cx="64" cy="64" r="60" fill="{color}"/>
  <path d="M64 40a24 24 0 100 48 24 24 0 000-48zm0 38a14 14 0 110-28 14 14 0 010 28z" fill="white"/>
  <rect x="59" y="24" width="10" height="14" rx="2" fill="white"/>
  <rect x="59" y="90" width="10" height="14" rx="2" fill="white"/>
  <rect x="24" y="59" width="14" height="10" rx="2" fill="white"/>
  <rect x="90" y="59" width="14" height="10" rx="2" fill="white"/>
  <rect x="33" y="33" width="10" height="14" rx="2" fill="white" transform="rotate(45 38 40)"/>
  <rect x="85" y="81" width="10" height="14" rx="2" fill="white" transform="rotate(45 90 88)"/>
  <rect x="33" y="81" width="10" height="14" rx="2" fill="white" transform="rotate(-45 38 88)"/>
  <rect x="85" y="33" width="10" height="14" rx="2" fill="white" transform="rotate(-45 90 40)"/>
</svg>"""

def make_colored_png(letter, color, size=128):
    """Generate a simple colored PNG with a letter, using Pillow."""
    img = Image.new("RGB", (size, size), color)
    draw = ImageDraw.Draw(img)
    try:
        font = ImageFont.load_default(size=80)
    except TypeError:
        font = ImageFont.load_default()
    bbox = draw.textbbox((0, 0), letter, font=font)
    x = (size - (bbox[2] - bbox[0])) // 2
    y = (size - (bbox[3] - bbox[1])) // 2
    draw.text((x, y), letter, fill="white", font=font)
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()

def set_account_icons(admin_headers, account_ids):
    """Set profile icons for all bot/AI accounts at bootstrap (PNG via /users/{id}/image)."""
    icons = {
        "c3-bot": ("#00B8D9", "C3"),
        HAI_AI_USERNAME: ("#00BCD4", "H"),
        "claude-opus-ai": ("#FF6B35", "O"),
        "claude-sonnet-ai": ("#7B61FF", "S"),
        "claude-haiku-ai": ("#00C853", "H"),
    }
    for username, (color, letter) in icons.items():
        uid = account_ids.get(username)
        if not uid:
            continue
        png_data = make_colored_png(letter, color)
        r = mm_api("POST", f"/users/{uid}/image", admin_headers,
                   files={"image": ("icon.png", png_data, "image/png")})
        if r.ok:
            log.info("Set icon for %s", username)
        else:
            log.warning("Failed to set icon for %s: %s", username, r.text[:100])


def ensure_agents_llm_config(headers):
    """Wire LLM backends into the mattermost-ai Agents plugin via config API.
    Idempotent — skips PUT if the stored backends already match. Runs before
    the ntfy bridge loop so every bots-container restart re-verifies the config."""
    backends_json = os.environ.get("MM_AGENTS_LLM_BACKENDS")
    if not backends_json:
        return
    backends = json.loads(backends_json)
    r = mm_api("GET", "/config", headers)
    if not r.ok:
        log.warning("ensure_agents_llm_config: cannot GET config: %s", r.text[:100])
        return
    cfg = r.json()
    cur = (cfg.get("PluginSettings") or {}).get("Plugins", {}).get("mattermost-ai", {}).get("llmBackends", [])
    if cur == backends:
        log.info("Agents plugin LLM backends already up-to-date")
        return
    cfg.setdefault("PluginSettings", {}).setdefault("Plugins", {}).setdefault("mattermost-ai", {})["llmBackends"] = backends
    try:
        r = mm_api("PUT", "/config", headers, timeout=120, json=cfg)
    except requests.Timeout:
        # #2457 12.x answers this save only after it has restarted the plugins, which can outlast the wait: the bridge goes on
        log.warning("Agents plugin LLM backends: no answer to the config save, checked again at the next start")
        return
    if r.ok:
        log.info("Agents plugin LLM backends configured (%d backend(s))", len(backends))
    else:
        log.warning("Agents plugin LLM backends config failed: %s", r.text[:200])


# ── Cloud Chat Groups (#2082) ─────────────────────────────

_team_id = None            # set in main(), used by /c3/publish to resolve a channel by name
_group_channel_ids = {}    # channel name -> id, filled by ensure_groups


def topic_channel_name(group, topic):
    """A topic is a public channel: its declared channel (#2215: c3-bot-<n>-<topic>, the C3-BOT folder of the chat_tree), else
    <group>--<topic>; a catch_all group lists existing channels by name."""
    return topic["channel"] if group.get("catch_all") or topic.get("channel") else f"{group['slug']}--{topic['slug']}"


def rename_legacy_topic(headers, existing, name, topic):
    """#2215 a topic channel still under a former name (topic.legacy_channels) is renamed IN PLACE to its declared name: same channel id,
    posts, members, pins and filing kept. Only when the declared name does not exist yet (an existing target is never overwritten; the
    former channel is then left alone and reported). Returns the channel or None."""
    for old in topic.get("legacy_channels") or []:
        ch = existing.get(old)
        if ch is None:
            continue
        r = mm_api("PUT", f"/channels/{ch['id']}/patch", headers, json={"name": name, "display_name": topic.get("display") or topic["label"]})
        if r.ok:
            before = ch
            ch = r.json()
            existing.pop(old, None)
            existing[name] = ch
            log.info("Renamed group channel %s -> %s (in place, history kept; channel id %s -> %s, msgs %s -> %s)", old, name,
                     before.get("id"), ch.get("id"), before.get("total_msg_count"), ch.get("total_msg_count"))
            return ch
        log.warning("Failed to rename group channel %s -> %s: %s", old, name, r.text[:100])
        return None
    return None


def group_marker(group, topic):
    """The ONE marker line appended to the channel purpose (key order is part of the contract)."""
    return GROUP_MARKER + json.dumps({
        "v": 1, "g": group["slug"], "gn": group["name"], "t": topic.get("slug") or topic["channel"],
        "l": topic["label"], "o": topic["order"], "i": topic.get("icon") or "",
        "pin": bool(topic.get("pinned")), "gen": bool(topic.get("general")), "ca": bool(group.get("catch_all")),
    }, ensure_ascii=False, separators=(",", ":"))


def purpose_with_marker(purpose, marker, default=""):
    """Existing purpose text kept (the declared one-line purpose when there is none), any previous marker line
    replaced, the new marker appended as the last line."""
    text = "\n".join(l for l in (purpose or "").split("\n") if not l.startswith(GROUP_MARKER)).strip() or default
    return f"{text}\n{marker}" if text else marker


def sync_group_category(headers, user_id, team_id, name, channel_ids):
    """Per-user custom sidebar category `name` holding exactly channel_ids (in order); takes them out of the
    default Channels category first. Idempotent: no write when already in place."""
    r = mm_api("GET", f"/users/{user_id}/teams/{team_id}/channels/categories", headers)
    if not r.ok:
        log.warning("Failed to get sidebar categories for %s: %s", user_id, r.text[:100])
        return
    cats = r.json().get("categories", [])
    cat = next((c for c in cats if c.get("display_name") == name), None)
    channels_cat = next((c for c in cats if c.get("type") == "channels"), None)
    wanted = set(channel_ids)
    if channels_cat:
        cleaned = [cid for cid in channels_cat.get("channel_ids", []) if cid not in wanted]
        if len(cleaned) != len(channels_cat.get("channel_ids", [])):
            mm_api("PUT", f"/users/{user_id}/teams/{team_id}/channels/categories/{channels_cat['id']}", headers, json={
                "id": channels_cat["id"], "user_id": user_id, "team_id": team_id,
                "display_name": channels_cat.get("display_name", "Channels"), "type": "channels", "channel_ids": cleaned,
            })
    body = {"user_id": user_id, "team_id": team_id, "display_name": name, "type": "custom", "channel_ids": list(channel_ids)}
    if cat:
        if cat.get("channel_ids", []) == list(channel_ids):
            return
        body["id"] = cat["id"]
        r = mm_api("PUT", f"/users/{user_id}/teams/{team_id}/channels/categories/{cat['id']}", headers, json=body)
    else:
        r = mm_api("POST", f"/users/{user_id}/teams/{team_id}/channels/categories", headers, json=body)
    if r.ok:
        log.info("Group sidebar category %r synced for %s (%d channels)", name, user_id, len(channel_ids))
    else:
        log.warning("Failed to sync group category %r: %s", name, r.text[:100])


def ensure_groups(headers, user_id, team_id):
    """Cloud Chat Groups bootstrap (#2082). For every topic of every group: the channel exists (public, named
    <group>--<topic>), its purpose ends with the marker line, bots and the human accounts are members, and each
    account's sidebar has a custom category named after the group. A catch_all group only marks existing channels.
    Idempotent: a second run issues no write."""
    groups = CHAT_GROUPS.get("groups") or []
    if not groups:
        log.info("No chat_groups declared — skipping ensure_groups")
        return
    r = mm_api("GET", f"/teams/{team_id}/channels?per_page=200", headers)
    if not r.ok:
        log.warning("ensure_groups: cannot list channels: %s", r.text[:100])
        return
    existing = {ch["name"]: ch for ch in more_channel_pages(headers, team_id, r.json())}
    accounts = [user_id]
    for info in CLAUDE_USERS:
        r = mm_api("GET", f"/users/username/{info['username']}", headers)
        if r.ok:
            accounts.append(r.json()["id"])
    for group in groups:
        catch_all = bool(group.get("catch_all"))
        bot_ids = []
        for bot in ([] if catch_all else group.get("bots", [])):
            r = mm_api("GET", f"/users/username/{bot}", headers)
            if r.ok:
                bot_ids.append(r.json()["id"])
            else:
                log.warning("Group %s: bot %s not found", group["slug"], bot)
        ids = []
        for topic in sorted(group.get("topics", []), key=lambda t: t["order"]):
            name = topic_channel_name(group, topic)
            marker = group_marker(group, topic)
            ch = existing.get(name)
            if ch is None and not catch_all:
                ch = rename_legacy_topic(headers, existing, name, topic)
            elif ch is not None and not catch_all and any(o in existing for o in topic.get("legacy_channels") or []):
                log.warning("Group %s: %s exists, its former channel %s is left alone (never overwritten)", group["slug"], name,
                            ", ".join(o for o in topic.get("legacy_channels") or [] if o in existing))
            if ch is None and catch_all:
                log.warning("Group %s: channel %s does not exist — not created (catch_all only marks)", group["slug"], name)
                continue
            if ch is None:
                r = mm_api("POST", "/channels", headers, json={
                    "team_id": team_id, "name": name, "display_name": topic.get("display") or topic["label"], "purpose": purpose_with_marker("", marker, topic.get("purpose", "")), "type": "O",
                })
                if not r.ok:
                    log.warning("Failed to create group channel %s: %s", name, r.text[:100])
                    continue
                ch = r.json()
                log.info("Created group channel: %s", name)
            else:
                if topic.get("display") and not catch_all and ch.get("display_name") != topic["display"]:
                    r = mm_api("PUT", f"/channels/{ch['id']}/patch", headers, json={"display_name": topic["display"]})
                    if r.ok:
                        ch = dict(ch, display_name=topic["display"])
                        log.info("Group channel %s display -> %s", name, topic["display"])
                    else:
                        log.warning("Failed to set the display name of %s: %s", name, r.text[:100])
                want = purpose_with_marker(ch.get("purpose"), marker, topic.get("purpose", ""))
                if len(want) > PURPOSE_MAX_RUNES:
                    log.warning("Group channel %s: purpose + marker is %d runes (> %d) — left unmarked", name, len(want), PURPOSE_MAX_RUNES)
                elif want != (ch.get("purpose") or ""):
                    r = mm_api("PUT", f"/channels/{ch['id']}/patch", headers, json={"purpose": want})
                    if r.ok:
                        log.info("Marked group channel: %s", name)
                    else:
                        log.warning("Failed to mark %s: %s", name, r.text[:100])
            _group_channel_ids[name] = ch["id"]
            ids.append(ch["id"])
            if catch_all:
                continue
            r = mm_api("GET", f"/channels/{ch['id']}/members?per_page=200", headers)
            members = {m["user_id"] for m in r.json()} if r.ok else set()
            for uid in bot_ids + accounts:
                if uid not in members:
                    r = mm_api("POST", f"/channels/{ch['id']}/members", headers, json={"user_id": uid})
                    if not r.ok:
                        log.warning("Failed to add %s to %s: %s", uid, name, r.text[:100])
        if not catch_all and ids:
            for uid in accounts:
                sync_group_category(headers, uid, team_id, group["name"], ids)
    log.info("Chat groups ensured (%d groups)", len(groups))


def reconcile_categories(headers, user_id, team_id):
    """Migrate existing sidebar category names to the configured set, in place
    (by id, so channel membership/history is preserved): ntfy→NTFY, C3→AGENTS,
    and the default 'Channels' category → Projects. Idempotent — a no-op once
    names already match. Runs before the create-if-missing steps so they look
    up (and extend) the renamed categories instead of spawning duplicates."""
    r = mm_api("GET", f"/users/{user_id}/teams/{team_id}/channels/categories", headers)
    if not r.ok:
        log.warning("reconcile_categories: cannot list categories: %s", r.text[:100])
        return
    renames = {"C3": CAT_AGENTS}        # #2211 P3: no "ntfy" -> Infra rename: it kept the stale Infra category alive
    for cat in r.json().get("categories", []):
        cur = cat.get("display_name")
        target = renames.get(cur)
        if target is None and cat.get("type") == "channels":
            target = CAT_PROJECTS
        if not target or target == cur:
            continue
        body = dict(cat)
        body["display_name"] = target
        rr = mm_api("PUT", f"/users/{user_id}/teams/{team_id}/channels/categories/{cat['id']}", headers, json=body)
        if rr.ok:
            log.info("Reconciled sidebar category %r -> %r", cur, target)
        else:
            log.warning("Failed to rename category %r -> %r: %s", cur, target, rr.text[:100])


def main():
    wait_for_mattermost()
    admin_token = bootstrap_admin()
    headers = {"Authorization": f"Bearer {admin_token}"}

    # Get admin user_id for sidebar category
    r = mm_api("GET", "/users/me", headers)
    r.raise_for_status()
    user_id = r.json()["id"]

    team_id = ensure_team(headers)
    # Rename any pre-existing categories to the configured set before the
    # create-if-missing steps below look them up (ntfy→NTFY, C3→AGENTS, Channels→Projects).
    reconcile_categories(headers, user_id, team_id)
    # Wire claude-superset-api as the Agents plugin LLM backend (idempotent).
    ensure_agents_llm_config(headers)
    default_ch, ntfy_channel_ids = sync_channels(headers, team_id)
    webhook_url = ensure_webhook(headers, default_ch)

    # Group ntfy channels under sidebar category
    sync_sidebar_category(headers, user_id, team_id, ntfy_channel_ids)

    # Register /c3 slash command and start HTTP server
    register_slash_command(headers, team_id)
    server = HTTPServer((C3_BIND_IP, C3_PORT), C3CommandHandler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    log.info("C3 command server listening on %s:%d", C3_BIND_IP, C3_PORT)

    # Get ALL channels (public + private) for bot membership
    r = mm_api("GET", f"/teams/{team_id}/channels?per_page=200", headers)
    all_channel_ids = [ch["id"] for ch in more_channel_pages(headers, team_id, r.json())] if r.ok else []

    # Also add bot to group DMs the admin is in
    r = mm_api("GET", f"/users/{user_id}/channels", headers)
    if r.ok:
        for ch in r.json():
            if ch.get("type") == "G" and ch["id"] not in all_channel_ids:
                all_channel_ids.append(ch["id"])

    # Create Claude user accounts (with ntfy sidebar categories)
    create_claude_users(headers, team_id, all_channel_ids, ntfy_channel_ids)

    # Create c3-bot account and start WebSocket DM listener
    bot_user_id, bot_token = create_bot(headers, team_id)
    if bot_user_id and bot_token:
        global _c3_bot_headers
        _c3_bot_headers = {"Authorization": f"Bearer {bot_token}"}
        add_bot_to_channels(headers, bot_user_id, all_channel_ids)
        threading.Thread(target=ws_listener, args=(bot_user_id, bot_token), daemon=True).start()
        setup_c3_sidebar(headers, user_id, team_id, bot_user_id)
        log.info("C3 bot ready — DM @c3-bot or use /c3")
    else:
        log.warning("C3 bot creation failed — slash command still works")

    # Cloud Chat Groups (#2082): topic channels, markers, members, sidebar categories (no-op without MM_CHAT_GROUPS).
    global _team_id
    _team_id = team_id
    ensure_groups(headers, user_id, team_id)

    # Create HAI AI bot account (no WS listener — rig-agentic-hai handles its own)
    hai_user_id, hai_token = create_hai_ai(headers, team_id)
    if hai_user_id:
        add_bot_to_channels(headers, hai_user_id, all_channel_ids)
        log.info("%s ready (its token is never logged)", HAI_AI_USERNAME)
    else:
        log.warning("%s creation failed", HAI_AI_USERNAME)

    # Set profile icons for bots and AI accounts
    account_ids = {}
    if bot_user_id:
        account_ids["c3-bot"] = bot_user_id
    if hai_user_id:
        account_ids[HAI_AI_USERNAME] = hai_user_id
    for info in CLAUDE_USERS:
        r = mm_api("GET", f"/users/username/{info['username']}", headers)
        if r.ok:
            account_ids[info["username"]] = r.json()["id"]
    set_account_icons(headers, account_ids)

    global _admin_headers
    _admin_headers = headers
    log.info("Bootstrap complete. Starting ntfy bridge loop.")

    backoff = 1
    while True:
        try:
            subscribe_and_bridge(webhook_url)
        except requests.exceptions.ConnectionError as e:
            log.warning("Connection lost: %s -- retrying in %ds", e, backoff)
        except requests.exceptions.HTTPError as e:
            log.error("HTTP error: %s -- retrying in %ds", e, backoff)
        except Exception as e:
            log.exception("Unexpected error: %s -- retrying in %ds", e, backoff)
        time.sleep(backoff)
        backoff = min(backoff * 2, 300)


if __name__ == "__main__":
    main()
