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


def layout_category(name, routing):
    """The sidebar category of a layout channel from its name prefix (c3_infra_ -> C3 Infra ...); the layout default otherwise. Pure."""
    for prefix, cat in ((routing or {}).get("category_by_prefix") or {}).items():
        if name.startswith(prefix):
            return cat
    return (routing or {}).get("layout_category", "C3 Obsv")


def row_channel_name(rid, routing=None, legacy=False):
    """The channel name of a catalogue row id ('site:x', 'svc:x', 'pages:x', 'app:x'). The owner's families are app-<name>, web-<name>, c3_*: the
    declared alert_routing.name_family maps a row kind to its family (site, svc and pages are all web-), so the web family is one prefix.
    legacy=True gives the name before the mapping (what an existing channel is still called). Pure."""
    kind, _, rest = str(rid).partition(":")
    fam = (routing or {}).get("name_family") or {}
    if not legacy and kind in fam and rest:
        return sanitize_channel(f"{fam[kind]}-{rest}")
    return sanitize_channel(str(rid).replace(":", "-"))


def rename_families(prov, rows, routing):
    """Existing channels still under their pre-family name (site-x, svc-x, pages-x) are renamed in place to web-x: history, members and
    sidebar filing kept (a rename keeps the channel id). A target that already exists is never overwritten: the old one stays for the
    operator and is logged. Returns the number of write calls."""
    fam = (routing or {}).get("name_family") or {}
    if not fam:
        return 0
    writes = 0
    for r in rows or []:
        rid = str(r.get("id") or "")
        if rid.partition(":")[0] not in fam or r.get("kind") == "c3-channel":
            continue
        old, new = row_channel_name(rid, routing, legacy=True), row_channel_name(rid, routing)
        src = prov.channels_by_name.get(old)
        if old == new or src is None:
            continue
        if new in prov.channels_by_name:
            log.warning("Family rename: %s -> %s skipped, the target exists", old, new)
            continue
        rr = prov.mm.api("PUT", f"/channels/{src['id']}/patch", json={"name": new})
        if rr.ok:
            writes += 1
            prov.channels_by_name[new] = rr.json() if hasattr(rr, "json") else src
            prov.channels_by_name.pop(old, None)
            log.info("Family rename: %s -> %s (history kept)", old, new)
        else:
            log.warning("Family rename %s -> %s failed: %s", old, new, rr.text[:100])
    return writes


def plan_channels(rows, groups_cfg, routing=None):
    """One planned channel per catalogue row, in catalogue order. Never drops a row; names are unique (a clash gets a short hash).
    With the declared layout (routing), an infra topic that the layout renames or merges takes its layout channel (several topics
    may share one, or join an app channel: the plan keeps one entry and lists every topic) in the category of the channel's prefix
    (C3 Infra / C3 Network / C3 Stores / C3 Obsv); a host row is the channel of its peer. Pure."""
    out, taken, by_name, later = [], set(), {}, []
    layout = (routing or {}).get("topic_channels") or {}
    for r in rows:
        section = r.get("section") or "infra"
        rid = str(r.get("id") or "")
        if not rid or r.get("kind") == "c3-channel":    # a c3 layout row of the catalogue is a destination the layout/hosts paths create, not a channel of its own
            continue
        if section == "infra" and r.get("topic") in layout:
            later.append(r)
            continue
        if section == "infra" and r.get("topic"):
            name, display = sanitize_channel(r["topic"]), r["topic"]
            purpose = f"{NTFY_MARKER} {r['topic']}"
        elif r.get("peer"):
            name = host_channel(r["peer"], routing or {})
            display = host_display(r["peer"], routing or {})
            purpose = f"Alert channel (host): {r['peer']}. Errors only: resources, journal, containers, tier1, disk, peer up/down."
        else:
            name = row_channel_name(rid, routing)
            display = (r.get("label") or r.get("name") or rid)[:64]
            purpose = f"{ALERT_MARKER} ({r.get('kind') or section}): {r.get('name') or rid}. Posts only when its state changes."
        if name in taken:
            name = (name[:55] + "-" + hashlib.sha1(rid.encode()).hexdigest()[:8]).strip("-")
        taken.add(name)
        category = layout_category(name, routing) if r.get("peer") else category_of(section, groups_cfg)
        entry = {"id": rid, "section": section, "category": category, "kind": r.get("kind") or "",
                 "name": name, "display": display, "purpose": purpose[:PURPOSE_MAX_RUNES], "topic": r.get("topic") or "",
                 "topics": [r["topic"]] if r.get("topic") else []}
        by_name[name] = entry
        out.append(entry)
    for r in later:                                   # the layout's merges, after every other row (a target may be an app channel)
        name, topic = layout[r["topic"]], r["topic"]
        if name in by_name:
            by_name[name]["topics"].append(topic)
            continue
        taken.add(name)
        entry = {"id": str(r["id"]), "section": "infra", "category": layout_category(name, routing), "kind": r.get("kind") or "",
                 "name": name, "display": name, "purpose": f"Alert channel (layout): {name}. Errors only."[:PURPOSE_MAX_RUNES],
                 "topic": topic, "topics": [topic]}
        by_name[name] = entry
        out.append(entry)
    for ex in (routing or {}).get("extra_channels") or []:
        if ex["name"] not in taken:
            taken.add(ex["name"])
            out.append({"id": f"layout:{ex['name']}", "section": "infra", "category": layout_category(ex["name"], routing), "kind": "layout",
                        "name": ex["name"], "display": ex.get("display") or ex["name"], "purpose": (ex.get("purpose") or "")[:PURPOSE_MAX_RUNES],
                        "topic": "", "topics": []})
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


def redundant_categories(categories, targets, legacy_names, live_ids=None):
    """Ids of the EMPTY custom categories to delete (nothing is in them, so no channel moves and nothing the owner filed is touched):
    a second category carrying the name of a target (the fullest one is kept) and the empty legacy categories, matched
    case-insensitively (the flat NTFY one, the 'ntfy' pile the bridge once added). live_ids: the ids of the channels the user can still
    see; a category whose ids are all gone (archived or merged channels: the stale ALERTS / INFRA of the owner held 8 and 23 such ids) is
    empty for this purpose. None = unknown: only a category with no id at all is empty. Pure."""
    def empty(c):
        ids = c.get("channel_ids") or []
        return not ids if live_ids is None else not any(i in live_ids for i in ids)
    legacy = {n.lower() for n in legacy_names}
    drop, seen = [], {}
    for c in categories:
        name = c.get("display_name")
        if c.get("type") != "custom":
            continue
        if name in targets:
            seen.setdefault(name, []).append(c)
        elif (name or "").lower() in legacy and empty(c):
            drop.append(c["id"])
    for dups in seen.values():
        keep = max(dups, key=lambda c: len(c.get("channel_ids") or []))      # max() keeps the first of equals
        drop.extend(c["id"] for c in dups if c is not keep and not (c.get("channel_ids") or []))
    return drop


def fullest_by_name(categories):
    by_name = {}
    for c in categories:
        cur = by_name.get(c.get("display_name"))
        if cur is None or len(c.get("channel_ids") or []) > len(cur.get("channel_ids") or []):
            by_name[c.get("display_name")] = c
    return by_name


def plan_filing(categories, want, last, reset=False):
    """The filing rule (#2163). categories: the user's categories; want: {channel id: declared category name}; last: {channel id:
    the category the provisioner last put it in}. Returns (moves, new_last): moves {channel id: (from name or None, to name)}.
      1. a declared channel that is unfiled (in no category, the default Channels or Direct Messages) is filed;
      2. a channel still where the provisioner last put it, whose declared category changed, follows the declaration;
      3. everything else stays: a channel the owner moved (a custom category, Favorites), custom categories, their order, collapse
         and mute state are never touched. `reset` (explicit, previewed first) moves every declared channel to its category. Pure."""
    where = {}
    for c in categories:
        for cid in c.get("channel_ids") or []:
            where.setdefault(cid, c)
    moves, new_last = {}, dict(last)
    for cid, target in want.items():
        cur = where.get(cid)
        if cur is None or cur.get("type") in ("channels", "direct_messages"):
            moves[cid] = (cur.get("display_name") if cur else None, target)
        elif cur.get("display_name") == target:
            new_last[cid] = target
        elif reset:
            moves[cid] = (cur.get("display_name"), target)
        elif last.get(cid) == cur.get("display_name") and cur.get("type") == "custom":
            moves[cid] = (cur.get("display_name"), target)
    for cid, (_, to) in moves.items():
        new_last[cid] = to
    return moves, new_last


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
        self.gone_ids = set()           # archived hidden channels (ids), taken out of the owner's sidebar
        self.channels_by_name = {}      # name -> channel dict (active)
        self.topic_to_channel = {}      # ntfy topic -> channel name (the mirror this process owns)
        self.topic_version = 0
        self.lock = threading.Lock()
        self.state = {}                 # last-applied filing + reset ledger (volume-backed, see main)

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

    def sync_categories(self, user_id, want, anchor, state, reset=None):
        """File the declared channels `want` {channel id: category name} for one user under the filing rule (plan_filing). The target
        categories are created when missing; empty duplicates and empty legacy categories are removed. reset: None | "preview"
        (log the moves, write nothing) | "apply". Returns the number of write calls."""
        base = f"/users/{user_id}/teams/{self.team_id}/channels/categories"
        r = self.mm.api("GET", base)
        if not r.ok:
            log.warning("categories of %s: %s", user_id, r.status_code)
            return 0
        cats = [dict(c) for c in r.json().get("categories", [])]
        names = list(OrderedDict.fromkeys(want.values()))
        legacy = self.cfg.get("alert_groups", {}).get("legacy_categories") or []
        if not getattr(self, "_cats_logged", None) == user_id:        # the sidebar of the owner, once per start: name (channels), so a stale category is visible in the log
            self._cats_logged = user_id
            log.info("Sidebar categories of %s: %s", user_id, ", ".join(f"{c.get('display_name')}({len(c.get('channel_ids') or [])})" for c in cats if c.get("type") == "custom"))
        writes = 0
        live = None                                                    # the channels this user can still see (never the archived ones)
        lr = self.mm.api("GET", f"/users/{user_id}/teams/{self.team_id}/channels")
        if lr.ok and isinstance(lr.json(), list):
            live = {c.get("id") for c in lr.json()}
        gone = redundant_categories(cats, set(names), legacy, live)
        for cid in gone:
            self.mm.api("DELETE", f"{base}/{cid}")
            writes += 1
            log.info("Removed the empty redundant category %s for %s", cid, user_id)
        if gone:
            cats = [c for c in cats if c["id"] not in set(gone)]
        by_name = fullest_by_name(cats)
        for name in names:
            if name not in by_name:
                rr = self.mm.api("POST", base, json={"user_id": user_id, "team_id": self.team_id, "display_name": name, "type": "custom",
                                                     "sorting": "alpha", "channel_ids": []})
                writes += 1
                if rr.ok:
                    cats.append(rr.json())
                    by_name[name] = rr.json()
                else:
                    log.warning("category create %s failed: %s", name, rr.text[:100])
        last = state.setdefault("last", {}).setdefault(user_id, {})
        moves, new_last = plan_filing(cats, want, last, reset=reset in ("preview", "apply"))
        if reset == "preview":
            log.info("RESET PREVIEW for %s: %d moves", user_id, len(moves))
            for cid, (frm, to) in sorted(moves.items(), key=lambda kv: kv[1][1]):
                log.info("RESET PREVIEW move %s: %s -> %s", cid, frm or "(unfiled)", to)
            state.setdefault("preview", {})[user_id] = {cid: [frm, to] for cid, (frm, to) in moves.items()}
            return writes
        if moves:
            touched = {}
            for cid, (frm, to) in moves.items():
                dst = by_name.get(to)
                if dst is None:
                    continue
                for c in cats:
                    if cid in (c.get("channel_ids") or []) and c["id"] != dst["id"]:
                        touched.setdefault(c["id"], {**c, "channel_ids": list(c.get("channel_ids") or [])})
                        touched[c["id"]]["channel_ids"].remove(cid)
                d = touched.setdefault(dst["id"], {**dst, "channel_ids": list(dst.get("channel_ids") or [])})
                if cid not in d["channel_ids"]:
                    d["channel_ids"].append(cid)
            if touched:
                rr = self.mm.api("PUT", base, json=list(touched.values()))
                writes += 1
                if not rr.ok:
                    log.warning("category update failed: %s %s", rr.status_code, rr.text[:100])
                    new_last = dict(last)
                else:
                    log.info("Filed %d channels for %s", len(moves), user_id)
        state["last"][user_id] = new_last
        return writes

    def purge_stale_categories(self, skip):
        """#2211 P3: sidebar categories are per user, so the stale legacy ones (Hosts, Alerts, Infra, NTFY) are removed for EVERY active human
        user, not only the accounts this process files channels for: only a category none of whose ids is a live channel of that user is
        deleted (never one that holds a channel). Returns the number of write calls."""
        legacy = self.cfg.get("alert_groups", {}).get("legacy_categories") or []
        writes = 0
        for u in self.mm.pages("/users?active=true"):
            uid = u.get("id")
            if not uid or uid in skip or u.get("is_bot"):
                continue
            base = f"/users/{uid}/teams/{self.team_id}/channels/categories"
            r = self.mm.api("GET", base)
            lr = self.mm.api("GET", f"/users/{uid}/teams/{self.team_id}/channels")
            if not r.ok or not lr.ok or not isinstance(lr.json(), list):
                continue
            live = {c.get("id") for c in lr.json()}
            for cid in redundant_categories(r.json().get("categories", []), set(), legacy, live):
                self.mm.api("DELETE", f"{base}/{cid}")
                writes += 1
                log.info("Removed the stale legacy category %s for user %s", cid, uid)
        return writes

    # -- 2. hidden channels -------------------------------------------------------------------------------------------
    def apply_hidden(self):
        declared = {g["slug"] for g in (self.cfg.get("chat_groups") or {}).get("groups", [])}
        writes = 0
        for h in self.cfg.get("hidden_channels") or []:
            r = self.mm.api("GET", f"/teams/{self.team_id}/channels/name/{h['name']}?include_deleted=true")
            if not r.ok:
                continue                                    # not there: nothing to hide
            ch = r.json()
            if ch.get("delete_at"):
                if h.get("how") == "archive":               # already archived: the owner still leaves it (declarative, idempotent)
                    self.gone_ids.add(ch["id"])
                    writes += self.leave_channel(ch)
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
                if rr.ok:
                    self.gone_ids.add(ch["id"])
                    writes += self.leave_channel(ch)
        return writes

    def leave_channel(self, ch):
        """Remove the owner's membership of an archived channel (the channel stays archived, its history is kept). Idempotent: a write
        only while the owner is still a member. Returns the number of write calls."""
        cur = self.mm.api("GET", f"/channels/{ch['id']}/members/{self.owner_id}")
        if not cur.ok:
            return 0
        rr = self.mm.api("DELETE", f"/channels/{ch['id']}/members/{self.owner_id}")
        log.info("Owner left archived channel %s (history kept): %s", ch.get("name"), "ok" if rr.ok else rr.text[:80])
        return 1

    def drop_from_categories(self, user_id, channel_ids):
        """Take channel ids (the archived hidden channels) out of the user's sidebar categories so the list is right in any
        client. Only those ids move; categories, their order, collapse and mute state stay. Idempotent: a write only while one is listed."""
        ids = set(channel_ids)
        if not ids:
            return 0
        base = f"/users/{user_id}/teams/{self.team_id}/channels/categories"
        r = self.mm.api("GET", base)
        if not r.ok:
            return 0
        touched = [{**c, "channel_ids": [i for i in c.get("channel_ids") or [] if i not in ids]}
                   for c in r.json().get("categories", []) if ids & set(c.get("channel_ids") or [])]
        if not touched:
            return 0
        rr = self.mm.api("PUT", base, json=touched)
        log.info("Took %d retired/archived channel(s) out of the sidebar of %s: %s", len(ids), user_id, "ok" if rr.ok else rr.text[:80])
        return 1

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


# ── alert routing: host channels, errors only, resolve in place, the declared layout (#2184, #2201) ─────────────────────────
# Declared in build.json#alert_routing (data, never code): which topics are split per host, which messages are errors, which are
# recoveries (they resolve the original error post in place) and which channels the layout renames / merges / archives.

def host_channel(peer_id, routing):
    return sanitize_channel(f"{(routing.get('hosts') or {}).get('prefix', 'host-')}{peer_id}")


def plan_hosts(peers, routing, groups_cfg):
    """One catalogue-style row per declared mesh peer (VMs, phones, desktops, gadgets: all of mesh.json, retired ones excluded by the
    caller). Names follow app-<name> / web-<name>: host-<peer id>. Pure."""
    rows = []
    for pr in peers or []:
        pid = str(pr.get("id") or "")
        if pid:
            rows.append({"id": f"host:{pid}", "section": "hosts", "kind": "host", "name": pid, "label": pid, "peer": pid,
                         "class": pr.get("class") or "", "status": pr.get("status") or ""})
    return rows


def host_tokens(msg, routing, peers):
    """Peer ids a message is about: the '[host]' of the title, its tags, and the '- name (ip)' lines of a body; OS hostnames
    (web-server...) resolve through the declared host_aliases. Pure."""
    alias = {k.lower(): v for k, v in ((routing.get("hosts") or {}).get("aliases") or {}).items()}
    cands = []
    m = re.match(r"\s*(?:\*\*)?\[([^\]]+)\]", msg.get("title") or "")
    if m:
        cands.append(m.group(1))
    cands += [str(t) for t in (msg.get("tags") or [])]
    cands += re.findall(r"^\s*[-*]\s*([A-Za-z0-9._-]+)\s*\(", msg.get("message") or "", re.M)
    found = []
    for c in cands:
        c = c.strip().lower()
        pid = alias.get(c, c)
        if pid in peers and pid not in found:
            found.append(pid)
    if found:
        return found
    # an untitled host error: the producer's own host field, then a declared peer name (or alias) written in the body
    for fld in ("host", "hostname", "source_host"):
        c = str(msg.get(fld) or "").strip().lower()
        pid = alias.get(c, c)
        if pid in peers and pid not in found:
            found.append(pid)
    if found:
        return found
    text = ((msg.get("title") or "") + "\n" + (msg.get("message") or "")).lower()
    names = {str(p).lower(): str(p).lower() for p in peers}
    names.update({k: v for k, v in alias.items() if v in peers})
    for nm in sorted(names, key=len, reverse=True):
        if re.search(r"(?<![a-z0-9_.-])" + re.escape(nm) + r"(?![a-z0-9_.-])", text) and names[nm] not in found:
            found.append(names[nm])
    return found


def host_display(peer, routing):
    """The sidebar name of a host channel: the declared hosts.display ('C3 Infra: {peer}'), like 'C3 Infra: backups'. Pure."""
    pat = ((routing or {}).get("hosts") or {}).get("display") or "{peer}"
    return pat.replace("{peer}", str(peer))[:64]


def _rx(p):
    return re.compile(p[4:], re.I) if p.startswith("(?i)") else re.compile(p)


def is_host_level(topic, msg, routing):
    """#2211 P4b: is this message a HOST-level issue (OS: systemd, journal, disk, memory, kernel; home-manager / nix switch; container
    deployment errors; outdated or missing container drift; tier1; peer reachability)? A service or application error is not: it never
    lands in a host channel. The declaration is hosts.host_level (always_topics, match). Pure."""
    hl = ((routing or {}).get("hosts") or {}).get("host_level")
    if not hl:
        return True                                    # no declaration: the older behaviour, every message about a host
    if topic in (hl.get("always_topics") or []):
        return True
    text = (msg.get("title") or "") + "\n" + (msg.get("message") or "")
    return any(_rx(p).search(text) for p in hl.get("match") or [])


def classify(msg, routing, topic=None):
    """'post' (an error), 'resolve' (a recovery: closes the original error post, never a new post) or 'drop' (all good, an
    informational report with nothing open, an activity feed, known journal noise). Errors only: an all-green run posts nothing. Pure."""
    eo = routing.get("errors_only") or {}
    title, body = msg.get("title") or "", msg.get("message") or ""
    hit = lambda pats, text: any(re.search(p, text) for p in pats or [])
    # #2201 alert audit: an activity feed (a push, a PR, a release) is not an error, and a journal line that is only connection noise is not either
    if topic in (eo.get("info_topics") or []) and int(msg.get("priority") or 3) < int(eo.get("info_topics_page_priority", 4)):
        return "drop"
    if not hit(eo.get("resolve_title"), title) and hit(eo.get("noise_body"), body):
        return "drop"
    if hit(eo.get("resolve_title"), title):
        return "resolve"
    tags = set(str(t) for t in (msg.get("tags") or []))
    if tags & set(eo.get("ok_tags") or []):
        return "resolve"
    if hit(eo.get("informational_title"), title):
        return "post" if hit(eo.get("open_body"), body) else "drop"
    if int(msg.get("priority") or 3) <= int(eo.get("drop_priority_max", 2)):
        return "drop"
    return "post"


def route_channels(topic, msg, routing, peers):
    """Target channel names of one message: the host channels of the peers it is about (split topics), else the topic's layout
    channel (renamed / merged), else the topic's own channel. A page-level message also reaches the page channel. Pure."""
    base = (routing.get("topic_channels") or {}).get(topic) or sanitize_channel(topic)
    out = []
    hosts = routing.get("hosts") or {}
    if topic in (hosts.get("split_topics") or []):
        out = [host_channel(h, routing) for h in host_tokens(msg, routing, peers)] if is_host_level(topic, msg, routing) else []
        if out and topic in (hosts.get("also_base_topics") or []):
            out.append(base)
    if not out:
        out = [base]
    page = routing.get("page_channel")
    if page and classify(msg, routing, topic) == "post" and any(re.search(x, msg.get("title") or "") for x in routing.get("page_title") or []):
        out.append(page)
    return list(OrderedDict.fromkeys(out))


def resolve_subject(title, routing):
    """The words that identify what recovered: the title without its [host], resolve words, brackets and status words. Pure."""
    t = re.sub(r"^\s*(\*\*)?\[[^\]]+\]\s*", "", title or "")
    for w in (routing.get("errors_only") or {}).get("subject_strip") or []:
        t = re.sub(w, " ", t)
    return [x for x in re.findall(r"[a-z0-9_.-]{3,}", t.lower())]


def find_open_post(posts, msg, routing):
    """The newest unresolved error post of the same thing, from a channel's recent posts (newest first). Pure."""
    subject = resolve_subject(msg.get("title"), routing)
    if not subject:
        return None
    for p in posts:
        text = (p.get("message") or "").lower()
        if p.get("root_id") or "[resolved]" in text[:40]:
            continue
        if all(w in text for w in subject):
            return p
    return None


def declared_fetcher(url, ttl=300, get=None, clock=time.time):
    """() -> the declared containers per host ({"hosts": {peer: [..]}, "all": [..]}) read from the c3 API, cached `ttl` s; None when
    the API does not answer (the router then fails open: a tier1 event pages as before). #2201"""
    box = {"at": 0.0, "v": None}

    def fetch():
        if not url:
            return None
        if box["v"] is not None and clock() - box["at"] < ttl:
            return box["v"]
        try:
            r = (get or requests.get)(url, timeout=15)
            r.raise_for_status()
            j = r.json()
            if isinstance(j.get("hosts"), dict) and j["hosts"]:
                box["v"], box["at"] = j, clock()
        except Exception as e:
            log.warning("declared containers read failed: %s", e)
            box["at"] = clock() - ttl + 60          # retry in a minute, keep the last good map meanwhile
        return box["v"]
    return fetch


class Router:
    """Posts what routing says, nothing else. `webhook(channel, text)` posts a top-level message; `api` is the Mattermost REST call
    (method, path, **kw) used to resolve an error post in place (thread reply + patch of the original)."""
    def __init__(self, routing, api, webhook, team_id_fn, peers_fn, declared_fn=None):
        self.routing, self.api, self.webhook, self.team_id_fn, self.peers_fn = routing, api, webhook, team_id_fn, peers_fn
        self.declared_fn = declared_fn          # () -> {"hosts": {peer: [container]}, "all": [container]} or None (unread: fail open)
        self._chan, self._warned = {}, set()

    def channel_id(self, name):
        if name not in self._chan:
            r = self.api("GET", f"/teams/{self.team_id_fn()}/channels/name/{name}")
            self._chan[name] = r.json().get("id") if r.ok else ""
        return self._chan[name]

    def exists(self, name):
        return bool(self.channel_id(name))

    def config_warning(self, host, services, declared):
        """ONE config warning in the host's channel for tier1 services that host does not declare (never a page, never repeated: an
        in-memory key, and a look at the channel's recent posts so a restart does not repeat it). Returns the channel or None."""
        key = (host, tuple(sorted(services)))
        name = host_channel(host, self.routing)
        if key in self._warned or not self.exists(name):
            return None
        self._warned.add(key)
        where = {s: sorted(h for h, cs in (declared.get("hosts") or {}).items() if s in cs) for s in services}
        title = f"[{host}] Tier-1 config: {', '.join(sorted(services))} watched on {host} but not declared there"
        body = "The tier-1 watchdog list names containers this host does not run per their build.json deploy.host" + \
               "".join(f"\n- {s}: declared on {', '.join(where[s]) or 'no host'}" for s in sorted(services)) + \
               "\nFix the watchdog list (cloudy-t-infra tier1 lists); no page was sent."
        r = self.api("GET", f"/channels/{self.channel_id(name)}/posts?per_page=60")
        body_js = r.json() if r.ok else {}
        if any(title in (p.get("message") or "") for p in (body_js.get("posts") or {}).values()):
            return None
        self.webhook(name, format_message({"title": title, "message": body, "priority": 3}), None)
        return name

    def is_duplicate(self, name, msg):
        """#2201 alert audit: the same error title already open (not resolved) in this channel within errors_only.dedup_s is not posted
        again (44 identical '[Dagu FAIL] dev_gha-status' posts in a day). After the window it reposts once as a reminder. The recovery
        still resolves the one open post in place."""
        win = int((self.routing.get("errors_only") or {}).get("dedup_s", 0) or 0)
        title = (msg.get("title") or "").strip()
        if win <= 0 or not title:
            return False
        r = self.api("GET", f"/channels/{self.channel_id(name)}/posts?per_page=60")
        body = r.json() if r.ok else {}
        now_ms = time.time() * 1000
        needle = f"**{title}**"
        for i in body.get("order", []):
            p = (body.get("posts") or {}).get(i) or {}
            if p.get("root_id") or "[resolved]" in (p.get("message") or "").lower()[:40]:
                continue
            if needle in (p.get("message") or "") and now_ms - float(p.get("create_at") or now_ms) < win * 1000:
                return True
        return False

    def tier1_split(self, topic, msg):
        """#2201 defense in depth: a tier1 event whose service is not a container DECLARED on its host (deploy.host of the container's
        build.json, host aliases through the declared peers) is a config warning, not a page. Returns (declared_msg or None, host, undeclared,
        declared_map) or None when the rule does not apply (not tier1, host unknown, declarations unread: fail open, the page stays)."""
        t1 = self.routing.get("tier1_declared") or {}
        if not t1 or not self.declared_fn:
            return None
        m = re.search(t1.get("title") or r"(?i)tier-?1\s+(?!config)[a-z ]+:\s*(.+)$", msg.get("title") or "")
        if not m:
            return None
        hosts = host_tokens(msg, self.routing, self.peers_fn())
        decl = self.declared_fn()
        if not hosts or not decl or hosts[0] not in (decl.get("hosts") or {}):
            return None
        mine = set((decl["hosts"].get(hosts[0]) or [])) | set(decl.get("all") or [])
        segs = [x for x in re.split(r"\s+/\s+|\s*,\s*", m.group(1).strip()) if x]
        svc = [(re.match(r"[A-Za-z0-9_.-]+", x) or [None])[0] for x in segs]
        svc = [x for x in svc if x]
        if not svc:
            return None
        bad = [x for x in svc if x not in mine]
        if not bad:
            return None
        good = [x for x in svc if x in mine]
        out = None
        if good:
            out = dict(msg, title=re.sub(re.escape(m.group(1)), " / ".join(good), msg.get("title") or "", count=1))
        return out, hosts[0], bad, decl

    def handle(self, topic, msg, channel=None, hook=None):
        """Returns the list of (action, channel) it did: [] when the message is dropped."""
        sp = self.tier1_split(topic, msg)
        if sp:
            keep, host, bad, decl = sp
            did = []
            if classify(msg, self.routing, topic) == "post":
                ch = self.config_warning(host, bad, decl)
                if ch:
                    did.append(("config-warning", ch))
            return did + (self.handle(topic, keep, channel, hook) if keep else [])
        action = classify(msg, self.routing, topic)
        if action == "drop":
            return []
        did = []
        names = [channel] if channel else route_channels(topic, msg, self.routing, self.peers_fn())
        for name in names:
            if not self.exists(name):
                legacy = sanitize_channel(topic)
                if name == legacy or not self.exists(legacy):
                    continue
                name = legacy
            if action == "post":
                if self.is_duplicate(name, msg):
                    continue
                self.webhook(name, format_message(msg), hook)
                did.append(("post", name))
            else:
                r = self.api("GET", f"/channels/{self.channel_id(name)}/posts?per_page=60")
                body = r.json() if r.ok else {}
                posts = [body["posts"][i] for i in body.get("order", []) if i in body.get("posts", {})]
                hit = find_open_post(posts, msg, self.routing)
                if hit:
                    self.api("POST", "/posts", json={"channel_id": self.channel_id(name), "root_id": hit["id"],
                                                     "message": "Resolved: " + (msg.get("title") or "recovered")})
                    self.api("PUT", f"/posts/{hit['id']}/patch", json={"message": "[RESOLVED] " + hit["message"]})
                    did.append(("resolve", name))
        return did


def layout_moves(layout, peers):
    """The declared moves plus one move per declared peer from its legacy host channel names (host-<peer>). Pure."""
    hosts = layout.get("hosts") or {}
    mv = list(layout.get("moves") or [])
    # the channels the layout itself creates (extra_channels) carry a declared display name too: an existing one is patched, never recreated
    mv += [{"to": ex["name"], "display": ex.get("display") or ex["name"], "purpose": ex.get("purpose", ""), "from": []} for ex in layout.get("extra_channels") or []]
    for pr in peers or []:
        pid = str(pr.get("id") or "")
        if pid:
            mv.append({"to": host_channel(pid, layout), "display": host_display(pid, layout),
                       "from": [sanitize_channel(f"{pre}{pid}") for pre in hosts.get("legacy_prefixes") or []]})
    return mv


def apply_layout(prov, layout, peers=None):
    """The declared merges and archives, history kept: a legacy channel is renamed into its target (when the target does not exist),
    or archived with a header that points to the target (when it does). Idempotent. Returns the number of writes."""
    writes = 0
    prov.refresh_channels()
    for mv in layout_moves(layout, peers):
        to, display = mv["to"], mv.get("display") or mv["to"]
        for old in mv.get("from") or []:
            src = prov.channels_by_name.get(old)
            if src is None or old == to:
                continue
            tgt = prov.channels_by_name.get(to)
            if tgt is None:
                r = prov.mm.api("PUT", f"/channels/{src['id']}/patch", json={"name": to, "display_name": display[:64],
                                                                           "purpose": mv.get("purpose", "")[:PURPOSE_MAX_RUNES]})
                if r.ok:
                    writes += 1
                    prov.channels_by_name[to] = r.json()
                    prov.channels_by_name.pop(old, None)
                    log.info("Layout: renamed %s -> %s (history kept)", old, to)
                else:
                    log.warning("Layout: rename %s -> %s failed: %s", old, to, r.text[:100])
            else:
                prov.mm.api("PUT", f"/channels/{src['id']}/patch", json={"header": pointer_header(to)})
                r = prov.mm.api("DELETE", f"/channels/{src['id']}")
                if r.ok:
                    writes += 1
                    prov.channels_by_name.pop(old, None)
                    log.info("Layout: archived %s (merged into %s, history kept)", old, to)
    writes += enforce_display(prov, layout, peers)
    if not getattr(apply_layout, "audited", False):          # the proof is logged once per process start, not on every pass
        apply_layout.audited = True
        audit_layout(prov, layout, peers)
    return writes


def enforce_display(prov, layout, peers=None):
    """A renamed channel keeps its old display name unless it is patched: set the declared display name on every existing target."""
    n = 0
    for mv in layout_moves(layout, peers):
        ch = prov.channels_by_name.get(mv["to"])
        want = (mv.get("display") or mv["to"])[:64]
        wp = (mv.get("purpose") or "")[:PURPOSE_MAX_RUNES]
        patch = {}
        if ch and ch.get("display_name") != want:
            patch["display_name"] = want
        if ch and wp and "purpose" in ch and ch.get("purpose") != wp:      # the explanation lives in the purpose, never in the title
            patch["purpose"] = wp
        if patch:
            r = prov.mm.api("PUT", f"/channels/{ch['id']}/patch", json=patch)
            if r.ok:
                n += 1
                ch.update(patch)
    return n


def pointer_header(to):
    return f"Moved to ~{to}: this channel is archived, its history is kept."


def audit_layout(prov, layout, peers=None):
    """Log, per declared legacy channel, what became of it (history proof): active, archived (kept, with its message count) or gone."""
    try:
        for mv in layout_moves(layout, peers):
            tgt = prov.channels_by_name.get(mv["to"]) or {}
            for old in mv.get("from") or []:
                r = prov.mm.api("GET", f"/teams/{prov.team_id}/channels/name/{old}?include_deleted=true")
                if not r.ok:
                    log.info("Layout audit: %s -> %s: legacy name not present (renamed into the target, history moves with the channel; target msgs=%s)",
                             old, mv["to"], tgt.get("total_msg_count"))
                    continue
                c = r.json()
                want = pointer_header(mv["to"])
                if c.get("delete_at") and c.get("header") != want:      # an archived channel points to its FINAL channel: restore, patch, archive again
                    rr = prov.mm.api("POST", f"/channels/{c['id']}/restore")
                    pr = prov.mm.api("PUT", f"/channels/{c['id']}/patch", json={"header": want}) if rr.ok else rr
                    dr = prov.mm.api("DELETE", f"/channels/{c['id']}") if rr.ok else rr
                    log.info("Layout audit: %s header -> %s: %s", old, mv["to"], "ok" if rr.ok and pr.ok and dr.ok else f"FAILED {rr.text[:60]}")
                    c["header"] = want if rr.ok and pr.ok and dr.ok else c.get("header")
                state = "ARCHIVED, history kept" if c.get("delete_at") else "ACTIVE"
                log.info("Layout audit: %s -> %s: %s, msgs=%s, header=%r", old, mv["to"], state, c.get("total_msg_count"), (c.get("header") or "")[:60])
    except Exception as e:                                   # an audit never breaks provisioning
        log.warning("Layout audit failed: %s", e)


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


def chunk_topics(topics, max_len=3800):
    """Topic groups whose joined name list stays under max_len characters: one ntfy stream URL carries one group (the server refuses a
    request line of a few KB, and the catalogue holds ~160 keyed topics). Pure."""
    groups, cur, n = [], [], 0
    for t in topics:
        if cur and n + len(t) + 1 > max_len:
            groups.append(cur)
            cur, n = [], 0
        cur.append(t)
        n += len(t) + 1
    if cur:
        groups.append(cur)
    return groups


def backoff_secs(wait, err):
    """Next reconnect wait: doubles up to 5 minutes; a 429 (rate limit) waits at least a minute. Pure."""
    nxt = min(300, max(3, wait) * 2)
    return max(nxt, 60) if "429" in err else nxt


def mirror_loop(prov, ntfy_url, webhook_url_fn, router=None):
    """Follow every topic in prov.topic_to_channel (several streams, each under the URL length the server accepts); restart the
    streams when the set changes; replay from the last message time on a reconnect (ids already posted are skipped), so a
    topic-set change loses nothing."""
    seen, state = OrderedDict(), {"last": 0}
    lock = threading.Lock()

    def follow(group, topics, version, stop):
        wait = 3                                     # reconnect back-off: a refused or rate-limited stream never hammers the server
        while not stop.is_set():
            hook = webhook_url_fn()
            if not hook:
                time.sleep(15)
                continue
            url = f"{ntfy_url}/{','.join(group)}/json" + (f"?since={state['last']}" if state["last"] else "")
            try:
                with requests.get(url, stream=True, timeout=(10, 90)) as resp:
                    resp.raise_for_status()
                    wait = 3
                    log.info("ntfy mirror connected: %d topics", len(group))
                    for line in resp.iter_lines(decode_unicode=True):
                        if stop.is_set():
                            return
                        if not line:
                            continue
                        try:
                            msg = json.loads(line)
                        except ValueError:
                            continue
                        with lock:
                            if msg.get("event") != "message" or msg.get("id") in seen:
                                continue
                            seen[msg["id"]] = 1
                            while len(seen) > 2000:
                                seen.popitem(last=False)
                            state["last"] = max(state["last"], int(msg.get("time") or 0))
                        name = topics.get(msg.get("topic"))
                        if not name:
                            continue
                        try:
                            if router is not None:
                                router.handle(msg.get("topic"), msg, channel=name, hook=hook)      # errors only, a recovery resolves in place
                            else:
                                requests.post(hook, json={"channel": name, "text": format_message(msg), "username": "ntfy"}, timeout=10)
                        except Exception as e:
                            log.error("post to %s failed: %s", name, e)
            except requests.exceptions.RequestException as e:
                if "Read timed out" not in str(e):
                    log.warning("ntfy mirror: %s", e)
                    wait = backoff_secs(wait, str(e))
                time.sleep(wait)

    stop, workers, running = threading.Event(), [], -1
    while True:
        with prov.lock:
            version, topics = prov.topic_version, dict(prov.topic_to_channel)
        if version != running:
            stop.set()
            stop = threading.Event()
            workers = []
            running = version
            for group in chunk_topics(sorted(topics)):
                th = threading.Thread(target=follow, args=(group, topics, version, stop), daemon=True)
                th.start()
                workers.append(th)
        time.sleep(15)


# ── main ───────────────────────────────────────────────────────────────────────────────────────────────────────────────────

def load_cfg(env=os.environ):
    j = lambda k: json.loads(env.get(k) or "{}")
    return {"alert_groups": j("MM_ALERT_GROUPS"), "hidden_channels": json.loads(env.get("MM_HIDDEN_CHANNELS") or "[]"),
            "agent_bots": j("MM_AGENT_BOTS"), "chat_groups": j("MM_CHAT_GROUPS"), "sidebar": j("MM_SIDEBAR_CATEGORIES"),
            "sidebar_reset": j("MM_SIDEBAR_RESET"), "alert_url": env.get("MM_ALERT_CHANNELS_URL", ""), "bridge_topics": [t for t in (env.get("TOPICS") or "").split(",") if t],
            "routing": j("MM_ALERT_ROUTING"), "peers": json.loads(env.get("MM_MESH_PEERS") or "[]"),
            "declared_url": env.get("MM_DECLARED_CONTAINERS_URL", "")}


def load_state(path):
    """The last-applied map ({user: {channel id: category name}}) and the reset ledger, from the provisioner's volume."""
    try:
        with open(path) as f:
            st = json.load(f)
        return st if isinstance(st, dict) else {}
    except (OSError, ValueError):
        return {}


def save_state(path, state):
    try:
        os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
        tmp = path + ".tmp"
        with open(tmp, "w") as f:
            json.dump(state, f, sort_keys=True, indent=1)
        os.replace(tmp, path)
    except OSError as e:
        log.warning("state not saved (%s): the filing rule falls back to 'unfiled only' until the volume is writable", e)


def reset_mode(cfg_reset, state):
    """None | "preview" | "apply" from build.json#sidebar_reset {mode, id}. A full reset applies only after the same id was previewed
    (an apply asked without a preview of its id previews first), and once per id. Pure."""
    mode, rid = (cfg_reset or {}).get("mode"), (cfg_reset or {}).get("id")
    ledger = state.get("reset") or {}
    if mode not in ("preview", "apply") or not rid or ledger.get("applied") == rid:
        return None
    if mode == "apply" and ledger.get("previewed") == rid:
        return "apply"
    return None if ledger.get("previewed") == rid else "preview"


def run_once(prov, cfg, rows, agents=None, state=None, state_path=""):
    """One reconciliation pass. Returns the number of write calls (0 on a settled system) for the idempotence test."""
    writes = 0
    groups_cfg = cfg["alert_groups"]
    state = state if state is not None else prov.state
    prov.refresh_channels()
    writes += prov.apply_hidden()
    anchor = cfg["sidebar"].get("agents", "AGENTS")
    want = OrderedDict()                       # channel id -> declared category name
    routing = cfg.get("routing") or {}
    if routing.get("apply_layout"):
        writes += apply_layout(prov, routing, cfg.get("peers"))
        prov.refresh_channels()
    rows = list(rows or [])
    if rows and routing.get("name_family"):
        writes += rename_families(prov, rows, routing)
        prov.refresh_channels()
    if rows:
        rows += plan_hosts(cfg.get("peers"), routing, groups_cfg)
    if rows:
        plan = disambiguate_display(plan_channels(rows, groups_cfg, routing))
        ids, touched = prov.reconcile_channels(plan)
        writes += len(touched)
        if touched:
            prov.add_members([ids[n] for n in touched], prov.accounts()[1:])
        for p in plan:
            if p["name"] in ids:
                want[ids[p["name"]]] = p["category"]
        bridge = set(cfg["bridge_topics"])
        with prov.lock:
            mine = {t: p["name"] for p in plan for t in p["topics"] if t and t not in bridge and p["name"] in ids}
            if mine != prov.topic_to_channel:
                prov.topic_to_channel = mine
                prov.topic_version += 1
    prov.retire_bots(None)       # a retired bot's DM is hidden by the direct_channel_show preference: the server always lists a DM in the DM category
    writes += prov.drop_from_categories(prov.owner_id, prov.gone_ids)
    agent_ids = agents.setup() if agents else []
    mode = reset_mode(cfg.get("sidebar_reset"), state)
    for uid in prov.accounts():
        mine = OrderedDict(want)
        if uid == prov.owner_id:
            for i in agent_ids:
                mine[i] = anchor
        if not mine:
            continue
        writes += prov.sync_categories(uid, mine, anchor, state, reset=mode if uid == prov.owner_id else None)
    writes += prov.purge_stale_categories(set(prov.accounts()))
    if mode:
        led = state.setdefault("reset", {})
        led["previewed" if mode == "preview" else "applied"] = cfg["sidebar_reset"]["id"]
        log.info("Sidebar reset %s done for id %s", mode, cfg["sidebar_reset"]["id"])
    if state_path:
        save_state(state_path, state)
    return writes


def main():
    cfg = load_cfg()
    time.sleep(int(os.environ.get("MM_PROVISION_DELAY", "60")))         # let ntfy-bridge.py finish its own bootstrap first
    mm = MM(os.environ["MM_URL"], os.environ["MM_ADMIN_USERNAME"], os.environ["MM_ADMIN_PASSWORD"])
    prov = Provisioner(mm, cfg)
    state_path = os.path.join(os.environ.get("MM_STATE_DIR", "/state"), "sidebar.json")
    prov.state = load_state(state_path)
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

    def post_hook(channel, text, hook=None):
        requests.post(hook or webhook_url(), json={"channel": channel, "text": text, "username": "ntfy"}, timeout=10)

    router = Router(cfg["routing"], lambda m, path, **kw: mm.api(m, path, **kw), post_hook, lambda: prov.team_id,
                    lambda: {p["id"] for p in cfg["peers"]}, declared_fetcher(cfg.get("declared_url"))) if cfg.get("routing") else None
    threading.Thread(target=mirror_loop, args=(prov, os.environ["NTFY_URL"], webhook_url, router), daemon=True).start()
    started = set()
    interval = int(os.environ.get("MM_PROVISION_INTERVAL", "600"))
    while True:
        try:
            rows = fetch_catalogue(cfg["alert_url"]) if cfg["alert_url"] else None
            run_once(prov, cfg, rows, agents, state_path=state_path)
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
