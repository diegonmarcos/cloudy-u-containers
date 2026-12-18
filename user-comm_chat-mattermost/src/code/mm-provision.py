#!/usr/bin/env python3
"""
mm-provision: declarative provisioning of the Cloud Chat (Mattermost) sidebar, ticket #2163.
Runs beside ntfy-bridge.py in the mattermost-bots container (same env, same admin account). Everything it does is declared in
user-comm_chat-mattermost/build.json and read from the environment compose.nix sets; nothing here is a list of channels.

  1. ALERT CHANNELS. The channel list is the one Cloud C3 > Obsv > Alerts shows: GET <MM_ALERT_CHANNELS_URL> (c3-infra-api
     /alerts/channels?posts=0, generated from the fleet declarations by infra-api_cloudy-c3-api gen-alert-channels.ts). Each row
     becomes a public channel (an existing one is kept, an archived one restored, a missing one created) and lands in the sidebar
     category of its catalogue section: infra -> Infra, websites -> Websites, apps -> Apps (names: build.json#alert_groups).
     ntfy topics of the per-app / per-website channels are keyed and live only inside c3-infra-api; they are read here at run
     time, held in memory and never written to a channel, a log or a file. The topics ntfy-bridge.py already mirrors (TOPICS)
     stay with the bridge; every other catalogue topic is mirrored by this process (one stream, the same "ntfy Bridge" webhook).
  2. HIDDEN CHANNELS (build.json#hidden_channels). how=archive archives the channel (history kept); how=hide keeps the channel and
     writes the purpose marker `cloud-chat-hidden:1`, which the Cloud Chat app drops from the sidebar (Mattermost cannot archive
     town-square). A stale catch-all `cloud-chat-group` marker (the removed General group) is stripped from the purpose.
  3. RETIRED BOTS (build.json#agent_bots.retired): the bot account is disabled (never deleted), its DM is closed for the owner
     (history kept) and leaves the Agents category.
  4. AGENT BOTS (build.json#agent_bots.bots): one Mattermost bot per Telegram agent bot, a DM with the owner, one group channel
     per agent, both in the Agents category; the bot answers through the same backend the Telegram gateway uses
     (cloudy-ai-agents-api POST /v1/chat/completions, header x-agent-mode). Tokens are minted through the Mattermost API at start,
     kept in memory, previous ones of the same description revoked, never printed.
Idempotent: a second pass issues no write. Pure planning (plan_channels, plan_categories, ...) is covered by test-provision.py.
"""
import os, sys, json, re, time, logging, threading, hashlib
from collections import OrderedDict, deque

import requests

logging.basicConfig(level=logging.INFO, format="%(asctime)s [%(levelname)s] %(message)s", stream=sys.stdout)
log = logging.getLogger("mm-provision")

NTFY_MARKER = "Mirrored from ntfy topic:"          # the bridge's own marker of a channel it manages
ALERT_MARKER = "Alert channel"                      # purpose prefix of the channels this process creates (never the bridge's marker)
GROUP_MARKER = "cloud-chat-group:"
HIDDEN_MARKER = "cloud-chat-hidden:1"
PURPOSE_MAX_RUNES = 250
POST_MAX_RUNES = 15000
CHAT_ACCOUNTS = ["claude-opus-ai", "claude-sonnet-ai", "claude-haiku-ai"]   # the human-style accounts the bridge also provisions


# ── pure planning (no network, no environment) ─────────────────────────────────────────────────────────────────────────────

def sanitize_channel(text):
    """Same rule as ntfy-bridge.py sanitize_channel (an infra channel keeps its topic name)."""
    name = re.sub(r"[^a-z0-9_-]", "-", str(text).lower().strip())
    return re.sub(r"-+", "-", name).strip("-")[:64] or "ntfy-general"


def category_of(section, groups_cfg):
    """The sidebar category of a catalogue section. A section the declaration does not name is never dropped: it gets its own
    category named after the section (the guard test fails the build instead)."""
    return (groups_cfg.get("sections") or {}).get(section) or str(section).capitalize()


def plan_channels(rows, groups_cfg):
    """One planned channel per catalogue row, in catalogue order. Never drops a row; names are unique (a clash gets a short hash)."""
    out, taken = [], set()
    for r in rows:
        section = r.get("section") or "infra"
        rid = str(r.get("id") or "")
        if not rid:
            continue
        if section == "infra" and r.get("topic"):
            name, display = sanitize_channel(r["topic"]), r["topic"]
            purpose = f"{NTFY_MARKER} {r['topic']}"
        else:
            name = sanitize_channel(rid.replace(":", "-"))
            display = (r.get("label") or r.get("name") or rid)[:64]
            purpose = f"{ALERT_MARKER} ({r.get('kind') or section}): {r.get('name') or rid}. Posts only when its state changes."
        if name in taken:
            name = (name[:55] + "-" + hashlib.sha1(rid.encode()).hexdigest()[:8]).strip("-")
        taken.add(name)
        out.append({"id": rid, "section": section, "category": category_of(section, groups_cfg), "kind": r.get("kind") or "",
                    "name": name, "display": display, "purpose": purpose[:PURPOSE_MAX_RUNES], "topic": r.get("topic") or ""})
    return out


def disambiguate_display(plan):
    """Display names are what the sidebar shows: two channels of one category must not read the same."""
    seen = {}
    for p in plan:
        seen.setdefault((p["category"], p["display"].lower()), []).append(p)
    for group in seen.values():
        if len(group) > 1:
            for p in group:
                p["display"] = f"{p['display']} ({p['kind'] or p['id'].split(':')[0]})"[:64]
    return plan


def plan_categories(plan, groups_cfg):
    """{category display name: [channel names]} in the declared category order, every planned channel in exactly one."""
    order = [category_of(s, groups_cfg) for s in (groups_cfg.get("order") or [])]
    cats = OrderedDict((c, []) for c in order)
    for p in plan:
        cats.setdefault(p["category"], []).append(p["name"])
    return cats


def purpose_lines(purpose):
    return [l for l in (purpose or "").split("\n")]


def hidden_purpose(purpose, declared_group_slugs):
    """Purpose with the hidden marker as its last line, other text kept; a catch-all group marker of a group the declaration no
    longer has is removed (the General group, #2163). Same purpose in = same purpose out."""
    keep = []
    for l in purpose_lines(purpose):
        if l.strip() == HIDDEN_MARKER:
            continue
        if l.startswith(GROUP_MARKER):
            try:
                m = json.loads(l[len(GROUP_MARKER):])
            except ValueError:
                m = {}
            if m.get("ca") is True and m.get("g") not in declared_group_slugs:
                continue
        keep.append(l)
    text = "\n".join(keep).strip()
    return f"{text}\n{HIDDEN_MARKER}" if text else HIDDEN_MARKER


def unmarked_purpose(purpose, declared_group_slugs):
    """Purpose without the stale catch-all marker and without the hidden marker (an archived channel keeps its text only)."""
    keep = []
    for l in purpose_lines(purpose):
        if l.strip() == HIDDEN_MARKER:
            continue
        if l.startswith(GROUP_MARKER):
            try:
                m = json.loads(l[len(GROUP_MARKER):])
            except ValueError:
                m = {}
            if m.get("ca") is True and m.get("g") not in declared_group_slugs:
                continue
        keep.append(l)
    return "\n".join(keep).strip()


def desired_category_writes(categories, targets, order_hint):
    """categories: the server's category list of one user/team; targets: {display name: [channel ids]}.
    Returns (updates, creates, order_wish): the category bodies to PUT (targets that differ, and every other category that still
    holds one of their channels), the targets to POST, and the wanted category order. Pure."""
    by_name = {}
    for c in categories:      # a name held by several categories (a live sidebar had two "Infra"): the fullest one is the one kept
        cur = by_name.get(c.get("display_name"))
        if cur is None or len(c.get("channel_ids") or []) > len(cur.get("channel_ids") or []):
            by_name[c.get("display_name")] = c
    want_ids = {cid for ids in targets.values() for cid in ids}
    updates, creates = [], []
    for name, ids in targets.items():
        cur = by_name.get(name)
        if cur is None:
            creates.append({"display_name": name, "channel_ids": list(ids)})
        elif sorted(cur.get("channel_ids") or []) != sorted(ids) or cur.get("sorting") != "alpha":
            updates.append({**cur, "channel_ids": list(ids), "sorting": "alpha"})
    for c in categories:
        if c.get("display_name") in targets:
            continue
        held = [cid for cid in (c.get("channel_ids") or []) if cid in want_ids]
        if held:
            updates.append({**c, "channel_ids": [cid for cid in c["channel_ids"] if cid not in want_ids]})
    return updates, creates, order_hint


def redundant_categories(categories, targets, legacy_names):
    """Ids of the custom categories to delete once the targets are written. Pure. Mattermost moves the channels of a deleted
    category back to Channels, so nothing is lost: (1) a second category with the name of a target (the fullest one is kept, the
    first on a tie), (2) an empty legacy category, matched case-insensitively (the flat NTFY one, 'ntfy' on other accounts)."""
    legacy = {n.lower() for n in legacy_names}
    drop, seen = [], {}
    for c in categories:
        name = c.get("display_name")
        if c.get("type") != "custom":
            continue
        if name in targets:
            seen.setdefault(name, []).append(c)
        elif (name or "").lower() in legacy and not c.get("channel_ids"):
            drop.append(c["id"])
    for dups in seen.values():
        keep = max(dups, key=lambda c: len(c.get("channel_ids") or []))      # max() keeps the first of equals
        drop.extend(c["id"] for c in dups if c is not keep)
    return drop


def wanted_order(order, categories, targets, anchor_name):
    """Category id order with the target categories right after the anchor (the Agents category). Pure."""
    name_of = {c["id"]: c.get("display_name") for c in categories}
    tids = [c["id"] for c in categories if c.get("display_name") in targets]
    tids.sort(key=lambda i: list(targets).index(name_of[i]))
    base = [i for i in order if i not in tids]
    at = next((n + 1 for n, i in enumerate(base) if name_of.get(i) == anchor_name), min(1, len(base)))
    return base[:at] + tids + base[at:]


def ws_origin(site_url, dial_url):
    """The Origin header of the agent sockets. Mattermost refuses a socket whose Origin is not its SiteURL (live: 403 'URL Blocked
    because of CORS. Url: http://10.0.0.6:8065', the address this process dials), so the public SiteURL is sent; the dialled URL
    only when the server does not publish one. Pure."""
    return (site_url or "").rstrip("/") or dial_url


def chunk_text(text, size=POST_MAX_RUNES):
    text = text or ""
    return [text[i:i + size] for i in range(0, len(text), size)] or [""]


# ── Mattermost access ──────────────────────────────────────────────────────────────────────────────────────────────────────

class MM:
    """Thin Mattermost REST client with re-login on 401. `call` is replaceable (the tests pass a fake)."""
    def __init__(self, url, username, password, call=None):
        self.url, self.username, self.password = url.rstrip("/"), username, password
        self.token = ""
        self._call = call or self._http

    def _http(self, method, path, headers=None, timeout=30, **kw):
        return requests.request(method, f"{self.url}/api/v4{path}", headers=headers or {}, timeout=timeout, **kw)

    def login(self):
        r = self._http("POST", "/users/login", {}, json={"login_id": self.username, "password": self.password})
        r.raise_for_status()
        self.token = r.headers.get("Token", "")
        return self.token

    def api(self, method, path, timeout=30, **kw):
        h = {"Authorization": f"Bearer {self.token}"} if self.token else {}
        r = self._call(method, path, h, timeout=timeout, **kw)
        if r.status_code == 401 and self.password:
            self.login()
            r = self._call(method, path, {"Authorization": f"Bearer {self.token}"}, timeout=timeout, **kw)
        return r

    def pages(self, path, per_page=200):
        """Every item of a paged list endpoint (the old bridge read one page of 200 and 187 channels are not one page)."""
        out, page = [], 0
        sep = "&" if "?" in path else "?"
        while True:
            r = self.api("GET", f"{path}{sep}page={page}&per_page={per_page}")
            if not r.ok:
                log.warning("GET %s page %d: %s", path, page, r.status_code)
                break
            items = r.json() or []
            out.extend(items)
            if len(items) < per_page:
                break
            page += 1
        return out


# ── provisioning steps ─────────────────────────────────────────────────────────────────────────────────────────────────────

def fetch_catalogue(url, timeout=30, get=None):
    """The live catalogue rows, or None when the API does not answer (the caller then changes nothing)."""
    try:
        r = (get or requests.get)(url, timeout=timeout)
        r.raise_for_status()
        rows = r.json().get("rows")
        return rows if isinstance(rows, list) and rows else None
    except Exception as e:
        log.warning("alert catalogue read failed: %s", e)
        return None


class Provisioner:
    def __init__(self, mm, cfg):
        self.mm, self.cfg = mm, cfg
        self.team_id = ""
        self.owner_id = ""
        self.channels_by_name = {}      # name -> channel dict (active)
        self.topic_to_channel = {}      # ntfy topic -> channel name (the mirror this process owns)
        self.topic_version = 0
        self.lock = threading.Lock()

    # -- lookups ------------------------------------------------------------------------------------------------------
    def bootstrap(self):
        if not self.mm.token:
            self.mm.login()
        me = self.mm.api("GET", "/users/me")
        me.raise_for_status()
        self.owner_id = me.json()["id"]
        teams = self.mm.api("GET", "/teams")
        teams.raise_for_status()
        self.team_id = teams.json()[0]["id"]

    def user_id(self, username):
        r = self.mm.api("GET", f"/users/username/{username}")
        return r.json()["id"] if r.ok else None

    def accounts(self):
        ids = [self.owner_id]
        for u in CHAT_ACCOUNTS:
            uid = self.user_id(u)
            if uid:
                ids.append(uid)
        return ids

    def refresh_channels(self):
        self.channels_by_name = {c["name"]: c for c in self.mm.pages(f"/teams/{self.team_id}/channels")}

    # -- 1. alert channels --------------------------------------------------------------------------------------------
    def reconcile_channels(self, plan):
        """Exists / restored / created for every planned channel. Returns {name: id} of all of them, and the names it touched."""
        archived = None
        ids, touched = {}, []
        for p in plan:
            ch = self.channels_by_name.get(p["name"])
            if ch is None:
                if archived is None:
                    archived = {c["name"]: c for c in self.mm.pages(f"/teams/{self.team_id}/channels/deleted")}
                old = archived.get(p["name"])
                if old is not None:
                    r = self.mm.api("POST", f"/channels/{old['id']}/restore")
                    if r.ok:
                        ch = r.json()
                        touched.append(p["name"])
                        log.info("Restored archived alert channel: %s", p["name"])
                    else:
                        log.warning("Could not restore %s: %s", p["name"], r.text[:100])
                        continue
                else:
                    r = self.mm.api("POST", "/channels", json={"team_id": self.team_id, "name": p["name"], "display_name": p["display"],
                                                              "purpose": p["purpose"], "type": "O"})
                    if r.ok:
                        ch = r.json()
                        touched.append(p["name"])
                        log.info("Created alert channel: %s", p["name"])
                    else:
                        log.warning("Could not create %s: %s", p["name"], r.text[:100])
                        continue
                self.channels_by_name[p["name"]] = ch
            ids[p["name"]] = ch["id"]
        return ids, touched

    def add_members(self, channel_ids, accounts):
        for cid in channel_ids:
            for uid in accounts:
                self.mm.api("POST", f"/channels/{cid}/members", json={"user_id": uid})

    def sync_categories(self, user_id, targets, anchor):
        """Make the user's sidebar hold exactly `targets` {category: [channel ids]}; drop the legacy empty categories; order them."""
        base = f"/users/{user_id}/teams/{self.team_id}/channels/categories"
        r = self.mm.api("GET", base)
        if not r.ok:
            log.warning("categories of %s: %s", user_id, r.status_code)
            return 0
        body = r.json()
        cats = body.get("categories", [])
        updates, creates, _ = desired_category_writes(cats, targets, None)
        writes = 0
        if updates:
            rr = self.mm.api("PUT", base, json=updates)
            writes += 1
            if not rr.ok:
                log.warning("category update failed: %s %s", rr.status_code, rr.text[:100])
        for c in creates:
            rr = self.mm.api("POST", base, json={"user_id": user_id, "team_id": self.team_id, "type": "custom", "sorting": "alpha", **c})
            writes += 1
            if not rr.ok:
                log.warning("category create %s failed: %s", c["display_name"], rr.text[:100])
        if updates or creates:
            r = self.mm.api("GET", base)
            body = r.json() if r.ok else body
            cats = body.get("categories", cats)
        # duplicates of a target and the empty legacy categories (the flat NTFY one, any case) are removed; Mattermost moves the
        # channels of a deleted category back to Channels, and every channel was already written into its target above.
        legacy = self.cfg.get("alert_groups", {}).get("legacy_categories") or []
        for cid in redundant_categories(cats, targets, legacy):
            self.mm.api("DELETE", f"{base}/{cid}")
            writes += 1
            log.info("Removed the redundant category %s for %s", cid, user_id)
        r = self.mm.api("GET", base)
        if r.ok:
            body = r.json()
            cats, order = body.get("categories", []), body.get("order", [])
            want = wanted_order(order, cats, targets, anchor)
            if want != order:
                rr = self.mm.api("PUT", f"{base}/order", json=want)
                writes += 1
                if not rr.ok:
                    log.warning("category order failed: %s", rr.text[:100])
        return writes

    # -- 2. hidden channels -------------------------------------------------------------------------------------------
    def apply_hidden(self):
        declared = {g["slug"] for g in (self.cfg.get("chat_groups") or {}).get("groups", [])}
        writes = 0
        for h in self.cfg.get("hidden_channels") or []:
            r = self.mm.api("GET", f"/teams/{self.team_id}/channels/name/{h['name']}")
            if not r.ok:
                continue                                    # not there (or already archived): nothing to hide
            ch = r.json()
            if ch.get("delete_at"):
                continue
            how = h.get("how")
            if how == "hide":
                want = hidden_purpose(ch.get("purpose"), declared)
            else:
                want = unmarked_purpose(ch.get("purpose"), declared)
            if want != (ch.get("purpose") or ""):
                rr = self.mm.api("PUT", f"/channels/{ch['id']}/patch", json={"purpose": want})
                writes += 1
                log.info("Channel %s purpose %s", h["name"], "marked hidden" if how == "hide" else "cleaned" if rr.ok else "NOT patched: " + rr.text[:80])
            if how == "archive":
                rr = self.mm.api("DELETE", f"/channels/{ch['id']}")
                writes += 1
                log.info("Archived channel %s (history kept): %s", h["name"], "ok" if rr.ok else rr.text[:80])
        return writes

    # -- 3. retired bots ----------------------------------------------------------------------------------------------
    def retire_bots(self, agents_category_ids):
        """Disable (never delete) each retired bot, close its DM with the owner (history kept). Returns the retired DM channel ids."""
        retired_dm = []
        for username in (self.cfg.get("agent_bots") or {}).get("retired") or []:
            r = self.mm.api("GET", f"/users/username/{username}")
            if not r.ok:
                continue
            uid = r.json()["id"]
            b = self.mm.api("GET", f"/bots/{uid}")
            if b.ok and not b.json().get("delete_at"):
                rr = self.mm.api("POST", f"/bots/{uid}/disable")
                log.info("Retired bot %s disabled: %s", username, "ok" if rr.ok else rr.text[:80])
            dm = self.mm.api("POST", "/channels/direct", json=[self.owner_id, uid])
            if dm.ok:
                retired_dm.append(dm.json()["id"])
                pref = [{"user_id": self.owner_id, "category": "direct_channel_show", "name": uid, "value": "false"}]
                cur = self.mm.api("GET", f"/users/{self.owner_id}/preferences/direct_channel_show/name/{uid}")
                if not (cur.ok and cur.json().get("value") == "false"):
                    self.mm.api("PUT", f"/users/{self.owner_id}/preferences", json=pref)
        return retired_dm


# ── 4. agent bots ──────────────────────────────────────────────────────────────────────────────────────────────────────────

class AgentBots:
    def __init__(self, prov, cfg, ntfy_post):
        self.p, self.cfg = prov, cfg.get("agent_bots") or {}
        self.api_url = (self.cfg.get("api_url") or "").rstrip("/")
        self.bots = {}            # slug -> {"user_id", "token", "dm", "group"}
        self.history = {}         # channel id -> deque of messages
        self.busy = set()
        self.lock = threading.Lock()

    def ensure_bot(self, spec):
        mm = self.p.mm
        username = spec["username"]
        r = mm.api("GET", f"/users/username/{username}")
        if r.ok:
            uid = r.json()["id"]
            b = mm.api("GET", f"/bots/{uid}")
            if b.ok and b.json().get("delete_at"):
                mm.api("POST", f"/bots/{uid}/enable")
        else:
            r = mm.api("POST", "/bots", json={"username": username, "display_name": spec["display_name"], "description": spec.get("description", "")})
            if not r.ok:
                log.error("Could not create bot %s: %s", username, r.text[:120])
                return None
            uid = r.json()["user_id"]
            log.info("Created agent bot %s", username)
        mm.api("POST", f"/teams/{self.p.team_id}/members", json={"team_id": self.p.team_id, "user_id": uid})
        return uid

    def mint_token(self, uid, description):
        """A fresh runtime token (value kept in memory only); earlier tokens with the same description are revoked."""
        mm = self.p.mm
        old = mm.api("GET", f"/users/{uid}/tokens?page=0&per_page=200")
        r = mm.api("POST", f"/users/{uid}/tokens", json={"description": description})
        if not r.ok:
            log.error("Could not mint a token for %s: %s", uid, r.status_code)
            return None
        if old.ok:
            for t in old.json():
                if t.get("description") == description:
                    mm.api("POST", "/users/tokens/revoke", json={"token_id": t["id"]})
        return r.json()["token"]

    def ensure_group_channel(self, spec, uid):
        mm = self.p.mm
        name = spec["group_channel"]
        ch = self.p.channels_by_name.get(name)
        if ch is None:
            r = mm.api("POST", "/channels", json={"team_id": self.p.team_id, "name": name, "display_name": spec["group_display_name"],
                                                 "purpose": f"Group chat with the {spec['display_name']} agent (same agent as Telegram {spec['telegram_group']}).", "type": "O"})
            if not r.ok:
                log.warning("Could not create the group channel %s: %s", name, r.text[:100])
                return None
            ch = r.json()
            self.p.channels_by_name[name] = ch
        mm.api("POST", f"/channels/{ch['id']}/members", json={"user_id": uid})
        return ch["id"]

    def setup(self):
        """Create bots, DMs and group channels. Returns the channel ids that belong in the Agents category."""
        mm = self.p.mm
        agents_ids = []
        for spec in self.cfg.get("bots") or []:
            uid = self.ensure_bot(spec)
            if not uid:
                continue
            token = (self.bots.get(spec["slug"]) or {}).get("token") or self.mint_token(uid, f"cloud-agent {spec['slug']} runtime")
            dm = mm.api("POST", "/channels/direct", json=[self.p.owner_id, uid])
            dm_id = dm.json()["id"] if dm.ok else None
            group = self.ensure_group_channel(spec, uid)
            self.bots[spec["slug"]] = {"user_id": uid, "token": token, "dm": dm_id, "group": group, "spec": spec}
            agents_ids += [i for i in (dm_id, group) if i]
            if dm_id and token:
                first = mm.api("GET", f"/channels/{dm_id}/posts?per_page=1")
                if first.ok and not first.json().get("order"):
                    self.post(token, dm_id, f"Hi, I am {spec['display_name']}, the same agent as the Telegram bot {spec['telegram_bot']}. Write to me here.")
        return agents_ids

    # -- talking --------------------------------------------------------------------------------------------------------
    def post(self, token, channel_id, text, root_id=""):
        for part in chunk_text(text):
            body = {"channel_id": channel_id, "message": part}
            if root_id:
                body["root_id"] = root_id
            self.p.mm._call("POST", "/posts", {"Authorization": f"Bearer {token}"}, json=body)

    def ask(self, spec, channel_id, text, post=None):
        """One turn against the agents backend (the one the Telegram gateway forwards to); returns the reply text."""
        hist = self.history.setdefault(channel_id, deque(maxlen=20))
        messages = list(hist) + [{"role": "user", "content": text}]
        body = {"messages": messages}
        if spec.get("model"):
            body["model"] = spec["model"]
        r = (post or requests.post)(f"{self.api_url}/v1/chat/completions", headers={"content-type": "application/json", "x-agent-mode": spec["agent_mode"]},
                 json=body, timeout=int(self.cfg.get("turn_timeout_s") or 880))
        if r.status_code >= 400:
            return f"[agent backend error {r.status_code}] {r.text[:200]}"
        msg = ((r.json().get("choices") or [{}])[0].get("message")) or {}
        reply = msg.get("content") or "[agent backend: empty reply]"
        hist.append({"role": "user", "content": text})
        hist.append({"role": "assistant", "content": reply})
        return reply

    def handle_post(self, slug, post, channel_type):
        """The decision + the reply for one `posted` event. Returns the reply or None (not for this bot)."""
        b = self.bots.get(slug)
        if not b or post.get("user_id") != self.p.owner_id:
            return None
        cid = post.get("channel_id")
        if cid not in (b["dm"], b["group"]):
            return None
        text = (post.get("message") or "").strip()
        if not text:
            return None
        if text.lower() in ("/new", "/clear"):
            self.history.pop(cid, None)
            return "Started a new conversation."
        return self.ask(b["spec"], cid, text)

    def listen(self, slug):
        import websocket
        b = self.bots[slug]
        ws_url = self.p.mm.url.replace("http://", "ws://").replace("https://", "wss://") + "/api/v4/websocket"
        try:
            r = self.p.mm._call("GET", "/config/client?format=old", {})
            site = (r.json() or {}).get("SiteURL", "") if r.ok else ""
        except Exception:
            site = ""
        origin = ws_origin(site, self.p.mm.url)

        def on_message(ws, message):
            try:
                data = json.loads(message)
                if data.get("event") != "posted":
                    return
                post = json.loads(data["data"]["post"])
            except (ValueError, KeyError):
                return
            if post.get("user_id") == b["user_id"] or post.get("channel_id") not in (b["dm"], b["group"]):
                return

            def work():
                key = (slug, post["channel_id"])
                with self.lock:
                    if key in self.busy:
                        self.post(b["token"], post["channel_id"], "Still working on the previous message.")
                        return
                    self.busy.add(key)
                try:
                    self.p.mm._call("POST", f"/users/{b['user_id']}/typing", {"Authorization": f"Bearer {b['token']}"}, json={"channel_id": post["channel_id"]})
                    reply = self.handle_post(slug, post, data["data"].get("channel_type", ""))
                    if reply:
                        self.post(b["token"], post["channel_id"], reply)
                except Exception as e:
                    log.warning("agent %s turn failed: %s", slug, e)
                    self.post(b["token"], post["channel_id"], f"[agent error] {e}")
                finally:
                    with self.lock:
                        self.busy.discard(key)
            threading.Thread(target=work, daemon=True).start()

        def on_open(ws):
            ws.send(json.dumps({"seq": 1, "action": "authentication_challenge", "data": {"token": b["token"]}}))
            log.info("agent %s WebSocket connected", slug)

        while True:
            try:
                websocket.WebSocketApp(ws_url, on_message=on_message, on_open=on_open,
                                       on_error=lambda ws, e: log.warning("agent %s WebSocket error: %s", slug, e),
                                       on_close=lambda ws, c, m: log.warning("agent %s WebSocket closed", slug)).run_forever(ping_interval=30, ping_timeout=10, origin=origin)
            except Exception as e:
                log.warning("agent %s WebSocket failed: %s", slug, e)
            time.sleep(5)


# ── ntfy mirror of the topics this process owns ────────────────────────────────────────────────────────────────────────────

def format_message(msg):
    """Same text as ntfy-bridge.py format_message."""
    parts = []
    if msg.get("priority", 3) >= 4:
        parts.append("**ALERT**")
    if msg.get("title"):
        parts.append(f"**{msg['title']}**")
    if msg.get("message"):
        parts.append(msg["message"])
    if msg.get("tags"):
        parts.append(f"_Tags: {', '.join(msg['tags'])}_")
    return "\n".join(parts) or "(empty notification)"


def mirror_loop(prov, ntfy_url, webhook_url_fn):
    """Follow every topic in prov.topic_to_channel on one ntfy stream; reconnect when the set changes; replay from the last
    message time on a reconnect (ids already posted are skipped), so a topic-set change loses nothing."""
    seen, last_time = OrderedDict(), 0
    while True:
        with prov.lock:
            version, topics = prov.topic_version, dict(prov.topic_to_channel)
        hook = webhook_url_fn()
        if not topics or not hook:
            time.sleep(15)
            continue
        url = f"{ntfy_url}/{','.join(topics)}/json" + (f"?since={last_time}" if last_time else "")
        try:
            with requests.get(url, stream=True, timeout=(10, 90)) as resp:
                resp.raise_for_status()
                log.info("ntfy mirror connected: %d topics", len(topics))
                for line in resp.iter_lines(decode_unicode=True):
                    with prov.lock:
                        if prov.topic_version != version:
                            break
                    if not line:
                        continue
                    try:
                        msg = json.loads(line)
                    except ValueError:
                        continue
                    if msg.get("event") != "message" or msg.get("id") in seen:
                        continue
                    seen[msg["id"]] = 1
                    while len(seen) > 2000:
                        seen.popitem(last=False)
                    last_time = max(last_time, int(msg.get("time") or 0))
                    name = topics.get(msg.get("topic"))
                    if not name:
                        continue
                    try:
                        requests.post(hook, json={"channel": name, "text": format_message(msg), "username": "ntfy"}, timeout=10)
                    except Exception as e:
                        log.error("post to %s failed: %s", name, e)
        except requests.exceptions.RequestException as e:
            if "Read timed out" not in str(e):
                log.warning("ntfy mirror: %s", e)
            time.sleep(3)


# ── main ───────────────────────────────────────────────────────────────────────────────────────────────────────────────────

def load_cfg(env=os.environ):
    j = lambda k: json.loads(env.get(k) or "{}")
    return {"alert_groups": j("MM_ALERT_GROUPS"), "hidden_channels": json.loads(env.get("MM_HIDDEN_CHANNELS") or "[]"),
            "agent_bots": j("MM_AGENT_BOTS"), "chat_groups": j("MM_CHAT_GROUPS"), "sidebar": j("MM_SIDEBAR_CATEGORIES"),
            "alert_url": env.get("MM_ALERT_CHANNELS_URL", ""), "bridge_topics": [t for t in (env.get("TOPICS") or "").split(",") if t]}


def run_once(prov, cfg, rows, agents=None):
    """One reconciliation pass. Returns the number of write calls (0 on a settled system) for the idempotence test."""
    writes = 0
    groups_cfg = cfg["alert_groups"]
    prov.refresh_channels()
    writes += prov.apply_hidden()
    anchor = cfg["sidebar"].get("agents", "AGENTS")
    targets_by_user = {}
    if rows:
        plan = disambiguate_display(plan_channels(rows, groups_cfg))
        ids, touched = prov.reconcile_channels(plan)
        writes += len(touched)
        if touched:
            prov.add_members([ids[n] for n in touched], prov.accounts()[1:])
        cats = plan_categories(plan, groups_cfg)
        targets = OrderedDict((c, [ids[n] for n in names if n in ids]) for c, names in cats.items())
        bridge = set(cfg["bridge_topics"])
        with prov.lock:
            mine = {p["topic"]: p["name"] for p in plan if p["topic"] and p["topic"] not in bridge and p["name"] in ids}
            if mine != prov.topic_to_channel:
                prov.topic_to_channel = mine
                prov.topic_version += 1
        for uid in prov.accounts():
            writes += prov.sync_categories(uid, targets, anchor)
    retired_dm = prov.retire_bots(None)
    agent_ids = agents.setup() if agents else []
    cat = prov.mm.api("GET", f"/users/{prov.owner_id}/teams/{prov.team_id}/channels/categories")
    if cat.ok:
        cur = next((c for c in cat.json().get("categories", []) if c.get("display_name") == anchor), None)
        keep = [i for i in (cur or {}).get("channel_ids", []) if i not in retired_dm]
        want = keep + [i for i in agent_ids if i not in keep]
        if cur is not None and want != cur.get("channel_ids"):
            cur = {**cur, "channel_ids": want}
            prov.mm.api("PUT", f"/users/{prov.owner_id}/teams/{prov.team_id}/channels/categories/{cur['id']}", json=cur)
            writes += 1
        elif cur is None and agent_ids:
            prov.mm.api("POST", f"/users/{prov.owner_id}/teams/{prov.team_id}/channels/categories",
                        json={"user_id": prov.owner_id, "team_id": prov.team_id, "display_name": anchor, "type": "custom", "channel_ids": agent_ids})
            writes += 1
    return writes


def main():
    cfg = load_cfg()
    time.sleep(int(os.environ.get("MM_PROVISION_DELAY", "60")))         # let ntfy-bridge.py finish its own bootstrap first
    mm = MM(os.environ["MM_URL"], os.environ["MM_ADMIN_USERNAME"], os.environ["MM_ADMIN_PASSWORD"])
    prov = Provisioner(mm, cfg)
    while True:
        try:
            prov.bootstrap()
            break
        except Exception as e:
            log.warning("bootstrap: %s", e)
            time.sleep(15)
    agents = AgentBots(prov, cfg, None) if (cfg["agent_bots"].get("bots")) else None
    hook_cache = {}

    def webhook_url():
        if "u" not in hook_cache:
            r = mm.api("GET", "/hooks/incoming?per_page=200")
            for h in (r.json() if r.ok else []):
                if h.get("display_name") == "ntfy Bridge":
                    hook_cache["u"] = f"{mm.url}/hooks/{h['id']}"
        return hook_cache.get("u")

    threading.Thread(target=mirror_loop, args=(prov, os.environ["NTFY_URL"], webhook_url), daemon=True).start()
    started = set()
    interval = int(os.environ.get("MM_PROVISION_INTERVAL", "600"))
    while True:
        try:
            rows = fetch_catalogue(cfg["alert_url"]) if cfg["alert_url"] else None
            run_once(prov, cfg, rows, agents)
            if agents:
                for slug, b in agents.bots.items():
                    if slug not in started and b.get("token"):
                        started.add(slug)
                        threading.Thread(target=agents.listen, args=(slug,), daemon=True).start()
            log.info("provision pass done (catalogue %s)", "ok" if rows else "unavailable: nothing changed for alert channels")
        except Exception:
            log.exception("provision pass failed")
        time.sleep(interval)


if __name__ == "__main__":
    main()
