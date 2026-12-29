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
  5. DARK THEME (build.json#theme_migration, #2457): once per id, every account whose saved theme is the stock light preset gets the
     fleet dark theme. A custom or any other saved theme is left alone.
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


# ── #2215 the channel tree (cloudy-t-infra notify-policy.json#chat_tree, container.chat_tree -> MM_CHAT_TREE) ─────────────────────────
# Mattermost categories are flat (11.7 has no nesting), so the tree is a declaration: membership by slug (the longest matching prefix,
# plus suffix, wins), nesting by the tree. Mattermost holds a flat projection (one category per node with members, named by its label
# path below the top-level folder, in tree order); Cloud Chat renders the real tree from the cloud_chat/channel_tree preference.
PREF_CATEGORY = "cloud_chat"
PREF_TREE = "channel_tree"
PREF_FEEDS = "channel_feeds"       # #2243 {"v":1,"feeds":{channel name: [RSS URL 1, RSS URL 2]}} for Channel Info and the channel long-press
PREF_VALUE_MAX_RUNES = 2000            # Mattermost model.PreferenceValueMaxRunes: a longer value is split over channel_tree.1..n


def tree_paths(nodes, path=()):
    """Every node of the tree as its path of nodes (depth first, declared order). Pure."""
    for n in nodes or []:
        p = path + (n,)
        yield p
        yield from tree_paths(n.get("children"), p)


def tree_place(slug, tree):
    """(node path, member rule) of a channel slug: the rule with the longest matching prefix (+ suffix) wins; None when no rule matches or
    two rules tie (the channel is UNFILED, both clients show it there and the coverage test fails). Pure."""
    best, key, tie = None, -1, False
    for p in tree_paths((tree or {}).get("nodes")):
        for r in p[-1].get("members") or []:
            pre, suf = r.get("prefix"), r.get("suffix") or ""
            if pre is None or not slug.startswith(pre) or not slug.endswith(suf) or len(slug) <= len(pre) + len(suf):
                continue
            k = len(pre) + len(suf)
            if k > key:
                best, key, tie = (p, r), k, False
            elif k == key:
                tie = True
    return None if tie else best


def tree_assignment(slug, tree):
    """#2243 the default rule (chat_tree.assignment): (project, group) of a channel slug: the top-level node's project and the label of the
    node that files it; an outside channel takes the declared outside pair; None when the tree files it nowhere. Pure."""
    a = (tree or {}).get("assignment") or {}
    if slug in ((tree or {}).get("outside") or []):
        return (a["outside_project"], a["outside_group"]) if a.get("outside_project") and a.get("outside_group") else None
    hit = tree_place(slug, tree)
    if not hit or not hit[0][0].get("project"):
        return None
    return (hit[0][0]["project"], hit[0][-1]["label"])


def guard_assignment(channels, tree):
    """#2243 the live guard: every open or private team channel must belong to a group and a project. Returns the sorted names that do not
    (a channel still under a former name is reported until its in-place rename ran). Direct and group messages are placed by user. Pure."""
    if not (tree or {}).get("nodes"):
        return []
    bad = [n for n, c in (channels or {}).items() if (c or {}).get("type", "O") in ("O", "P") and not (c or {}).get("delete_at") and tree_assignment(n, tree) is None]
    return sorted(bad)


def tree_categories(tree):
    """{node id: Mattermost category name} for every node with members, in tree order (depth first): the label path without the top-level
    folder (the folder itself when it is top-level), joined by the separator. A name over the declared length drops leading segments;
    a clash gets a numeric suffix (the clients never read the tree from category names). Pure."""
    tree = tree or {}
    sep = tree.get("separator") or " / "
    mx = int((tree.get("projection") or {}).get("category_max_len") or 64)
    out, used = OrderedDict(), set()
    for p in tree_paths(tree.get("nodes")):
        if not p[-1].get("members"):
            continue
        labels = [n["label"] for n in p]
        labels = labels[1:] if len(labels) > 1 else labels
        while len(sep.join(labels)) > mx and len(labels) > 1:
            labels = labels[1:]
        name, n = sep.join(labels)[:mx], 2
        while name.lower() in used:
            name = f"{sep.join(labels)[:mx - 4]} ~{n}"
            n += 1
        used.add(name.lower())
        out[p[-1]["id"]] = name
    return out


def tree_category(slug, tree):
    """The projection category of a channel slug, or the UNFILED label when no rule places it. Pure."""
    hit = tree_place(slug, tree)
    if hit is None:
        return ((tree or {}).get("unfiled") or {}).get("label") or "UNFILED"
    return tree_categories(tree)[hit[0][-1]["id"]]


def _first_word_capital(rest, upper=()):
    parts = rest.split("-")
    for i, w in enumerate(parts):
        if w.isdigit():
            continue
        parts[i] = w.upper() if w in (upper or ()) else w[:1].upper() + w[1:]
        break
    return "-".join(parts)


def tree_display(slug, tree, label=None):
    """The declared display name of a channel slug ({rest} after the prefix, {Rest} with its first word capitalised, {label} the catalogue
    label; words in `upper` in capitals), or None when the tree does not place it. Pure."""
    hit = tree_place(slug, tree)
    if hit is None:
        return None
    r = hit[1]
    rest = slug[len(r["prefix"]):len(slug) - len(r.get("suffix") or "")]
    tpl = r.get("display") or "{rest}"
    return tpl.replace("{Rest}", _first_word_capital(rest, r.get("upper"))).replace("{rest}", rest).replace("{label}", label or rest)[:64]


def plan_category_order(order, categories, tree_names):
    """The user's category order with the tree categories (tree_names, in tree order) together, in tree order, where the first of them
    stands; every other category keeps its relative place. None when nothing changes. Pure."""
    name_of = {c["id"]: c.get("display_name") for c in categories}
    rank = {n: i for i, n in enumerate(tree_names)}
    mine = [cid for cid in order if name_of.get(cid) in rank]
    if not mine:
        return None
    first = order.index(mine[0])
    others = [cid for cid in order if cid not in set(mine)]
    at = sum(1 for cid in order[:first] if cid not in set(mine))
    new = others[:at] + sorted(mine, key=lambda cid: rank[name_of[cid]]) + others[at:]
    return None if new == list(order) else new


def channel_feeds(rows, plan, sources=None):
    """{channel name: [RSS URL 1, RSS URL 2, ...]}: the declared original source of the channel first (sources), then the feeds of the
    notify topics that post into it (a catalogue row's rss). A channel with no feed has no key. Pure."""
    by_topic = {r["topic"]: r["rss"] for r in rows or [] if r.get("topic") and r.get("rss")}
    by_id = {str(r.get("id")): r["rss"] for r in rows or [] if r.get("rss")}
    out = {}
    for p in plan or []:
        urls = [(sources or {}).get(p["name"])] + [by_topic.get(t) for t in p.get("topics") or []] + [by_id.get(p.get("id"))]
        urls = list(OrderedDict.fromkeys(u for u in urls if u))
        if urls:
            out[p["name"]] = urls
    for name, url in (sources or {}).items():
        out.setdefault(name, [url])
    return out


def channel_topics(plan):
    """{channel name: [notify topic, ...]} the channel mirrors, for Channel Info. A channel with none has no key. Pure."""
    return {p["name"]: list(p["topics"]) for p in plan or [] if p.get("topics")}


def tree_preference_values(tree, limit=PREF_VALUE_MAX_RUNES, name=PREF_TREE):
    """{preference name: value} of cloud_chat/channel_tree: the compact tree when it fits one value, else a head {"v":1,"parts":n,"sha256":h}
    and the parts channel_tree.1..n (each at most `limit` runes; joined in order they are the compact tree). Pure."""
    text = json.dumps(tree, ensure_ascii=False, separators=(",", ":"))
    if len(text) <= limit:
        return {name: text}
    parts = [text[i:i + limit] for i in range(0, len(text), limit)]
    out = {name: json.dumps({"v": 1, "parts": len(parts), "sha256": hashlib.sha256(text.encode()).hexdigest()}, separators=(",", ":"))}
    for i, p in enumerate(parts, 1):
        out[f"{name}.{i}"] = p
    return out


def legacy_names(name, routing):
    """#2215 the former names of a channel (moves[].renamed_from, moves[].from, and the host channel's legacy prefixes): where a message
    still goes while the in-place rename has not run yet. Pure."""
    out = []
    for mv in (routing or {}).get("moves") or []:
        if mv.get("to") == name:
            out += list(mv.get("renamed_from") or []) + list(mv.get("from") or [])
    hosts = (routing or {}).get("hosts") or {}
    pre = hosts.get("prefix")
    if pre and name.startswith(pre):
        out += [sanitize_channel(f"{lp}{name[len(pre):]}") for lp in hosts.get("legacy_prefixes") or []]
    return [o for o in OrderedDict.fromkeys(out) if o != name]


def category_of(section, groups_cfg):
    """The sidebar category of a catalogue section. A section the declaration does not name is never dropped: it gets its own
    category named after the section (the guard test fails the build instead)."""
    return (groups_cfg.get("sections") or {}).get(section) or str(section).capitalize()


def layout_category(name, routing):
    """The sidebar category of a layout channel: its chat_tree folder (#2215, the flat projection) when a tree is declared, else from its
    name prefix (category_by_prefix, c3_infra_ -> C3 Infra ...); the layout default otherwise. Pure."""
    if ((routing or {}).get("chat_tree") or {}).get("nodes"):
        return tree_category(name, routing["chat_tree"])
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
        return re.sub(r"-+", "-", sanitize_channel(f"{fam[kind]}-{rest}").replace("_", "-")).strip("-")     # #2215 slugs have no underscore
    return sanitize_channel(str(rid).replace(":", "-"))


def row_legacy_names(rid, routing):
    """#2215 the former channel names of a catalogue row, newest family first: legacy_families (web-<name>), then the raw row name
    (site-/svc-/pages-/app-<name>). Pure."""
    kind, _, rest = str(rid).partition(":")
    out = [sanitize_channel(f"{f}-{rest}") for f in ((routing or {}).get("legacy_families") or {}).get(kind) or []]
    out.append(row_channel_name(rid, routing, legacy=True))
    return [o for o in OrderedDict.fromkeys(out) if o != row_channel_name(rid, routing)]


def rename_families(prov, rows, routing):
    """Existing channels still under a former family name (web-x, site-x, svc-x, pages-x, app-x; newest family first) are renamed in place to
    their family (c3-svc-web-x, c3-svc-app-x, #2215): history, members and sidebar filing kept (a rename keeps the channel id). A target that
    already exists is never overwritten: the old one stays for the operator and is logged. Returns the number of write calls."""
    fam = (routing or {}).get("name_family") or {}
    if not fam:
        return 0
    writes = 0
    for r in rows or []:
        rid = str(r.get("id") or "")
        if rid.partition(":")[0] not in fam or r.get("kind") == "c3-channel":
            continue
        new = r.get("channel") or row_channel_name(rid, routing)          # #2243 the catalogue's channel (a website by its address)
        # #2243 the family name (c3-svc-web-<name>) is a former name too once the catalogue names a website by its address
        olds = ([row_channel_name(rid, routing)] if r.get("channel") else []) + row_legacy_names(rid, routing)
        old = next((o for o in olds if o in prov.channels_by_name and o != new), None)
        src = prov.channels_by_name.get(old) if old else None
        if old is None or src is None:
            continue
        if new in prov.channels_by_name:
            log.warning("Family rename: %s -> %s skipped, the target exists", old, new)
            continue
        rr = prov.mm.api("PUT", f"/channels/{src['id']}/patch", json={"name": new})
        if rr.ok:
            writes += 1
            prov.channels_by_name[new] = rr.json() if hasattr(rr, "json") else src
            prov.channels_by_name.pop(old, None)
            getattr(prov, "state", {}).setdefault("renames", {})[new] = {"from": old, "id": src["id"], "msgs_before": src.get("total_msg_count")}
            log.info("Family rename: %s -> %s (channel id %s, history kept, msgs=%s)", old, new, src["id"], src.get("total_msg_count"))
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
            name = r.get("channel") or row_channel_name(rid, routing)      # #2243 the catalogue's channel (a website by its address) is the one name
            display = (r.get("address") or r.get("label") or r.get("name") or rid)[:64]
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
    tree = (routing or {}).get("chat_tree") or {}
    if tree.get("nodes"):                             # #2215 the folder and the display name of every channel come from the tree
        for e in out:
            e["category"] = tree_category(e["name"], tree)
            d = tree_display(e["name"], tree, e["display"] if e["section"] == "websites" else None)
            if d:
                e["display"] = d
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


def stock_light(value, stock):
    """True when a saved `theme` preference is an unedited stock light preset: it matches every declared key of one of `stock`.
    Mattermost's theme editor turns an edited theme into type "custom", which matches none. Pure."""
    try:
        theme = json.loads(value)
    except (TypeError, ValueError):
        return False
    return isinstance(theme, dict) and any(all(str(theme.get(k, "")).lower() == v.lower() for k, v in s.items()) for s in stock or [])


def migrate_theme(prov, decl, state, state_path=""):
    """#2457 one-time: every account whose saved theme (any team) is stock light gets the declared dark theme. The id is recorded in the
    state only after a pass with no failed call, so a partial one is retried. Returns the number of write calls."""
    rid = (decl or {}).get("id")
    if not rid or state.get("theme_migration") == rid:
        return 0
    users, page = [], 0
    while True:
        r = prov.mm.api("GET", f"/users?page={page}&per_page=200")
        if not r.ok:
            log.warning("Theme migration %s: users not listed (%s), retried next pass", rid, r.status_code)
            return 0
        users += r.json()
        if len(r.json()) < 200:
            break
        page += 1
    writes, moved, failed, dark = 0, 0, 0, json.dumps((decl or {})["to"])
    for u in users:
        r = prov.mm.api("GET", f"/users/{u['id']}/preferences")
        if not r.ok:
            failed += 1
            continue
        put = [{"user_id": u["id"], "category": "theme", "name": p.get("name", ""), "value": dark}
               for p in r.json() or [] if p.get("category") == "theme" and stock_light(p.get("value"), decl.get("from"))]
        if put:
            writes += 1
            if prov.mm.api("PUT", f"/users/{u['id']}/preferences", json=put).ok:
                moved += 1
            else:
                failed += 1
    log.info("Theme migration %s: %d of %d account(s) moved to dark, %d failed", rid, moved, len(users), failed)
    if not failed:
        state["theme_migration"] = rid
        if state_path:
            save_state(state_path, state)
    return writes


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

    def sync_categories(self, user_id, want, anchor, state, reset=None, tree_order=None):
        """File the declared channels `want` {channel id: category name} for one user under the filing rule (plan_filing). The target
        categories are created when missing; empty duplicates and empty legacy categories are removed. reset: None | "preview"
        (log the moves, write nothing) | "apply". tree_order (#2215): the tree's category names in tree order; the user's tree categories
        are then kept together in that order (plan_category_order) and only the channels the user is a member of are filed.
        Returns the number of write calls."""
        base = f"/users/{user_id}/teams/{self.team_id}/channels/categories"
        r = self.mm.api("GET", base)
        if not r.ok:
            log.warning("categories of %s: %s", user_id, r.status_code)
            return 0
        cats = [dict(c) for c in r.json().get("categories", [])]
        order = list(r.json().get("order") or [c["id"] for c in cats])
        if tree_order is not None:
            lr0 = self.mm.api("GET", f"/users/{user_id}/teams/{self.team_id}/channels")
            if lr0.ok and isinstance(lr0.json(), list):
                mine = {c.get("id") for c in lr0.json()}
                want = OrderedDict((cid, cat) for cid, cat in want.items() if cid in mine)
        names = list(OrderedDict.fromkeys(want.values()))
        legacy = self.legacy_categories(tree_order is not None)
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
        if tree_order:
            cur = self.mm.api("GET", base)
            if cur.ok:
                body = cur.json()
                new_order = plan_category_order(list(body.get("order") or []), body.get("categories") or [], tree_order)
                if new_order is not None:
                    rr = self.mm.api("PUT", f"{base}/order", json=new_order)
                    writes += 1
                    log.info("Tree category order for %s: %s", user_id, "ok" if rr.ok else rr.text[:100])
        return writes

    def humans(self, skip=()):
        """The ids of every active human user (no bot) not in skip: the tree projection is per user, so it is applied to each (#2215)."""
        return [u["id"] for u in self.mm.pages("/users?active=true") if u.get("id") and not u.get("is_bot") and u["id"] not in set(skip)]

    def sync_tree_preference(self, user_id, tree):
        """#2215 the live tree for Cloud Chat: the cloud_chat/channel_tree preference of the user (split over channel_tree.1..n when it
        exceeds the value limit, stale parts deleted). Preferences reach the app at login and over the websocket, so a tree change needs no
        release. Idempotent: a write only for a value that differs. Returns the number of write calls."""
        return self.sync_preference(user_id, PREF_TREE, tree_preference_values(tree))

    def sync_preference(self, user_id, pref, want):
        """One cloud_chat preference (and its parts) of one user; the other names of the category are left alone."""
        r = self.mm.api("GET", f"/users/{user_id}/preferences/{PREF_CATEGORY}")
        have = {p.get("name"): p.get("value") for p in (r.json() if r.ok and isinstance(r.json(), list) else [])}
        put = [{"user_id": user_id, "category": PREF_CATEGORY, "name": n, "value": v} for n, v in want.items() if have.get(n) != v]
        stale = [{"user_id": user_id, "category": PREF_CATEGORY, "name": n, "value": v} for n, v in have.items()
                 if n not in want and (n == pref or str(n).startswith(pref + "."))]
        writes = 0
        if put:
            rr = self.mm.api("PUT", f"/users/{user_id}/preferences", json=put)
            writes += 1
            log.info("Preference %s for %s: %d value(s) %s", pref, user_id, len(put), "written" if rr.ok else "NOT written: " + rr.text[:80])
        if stale:
            self.mm.api("POST", f"/users/{user_id}/preferences/delete", json=stale)
            writes += 1
        return writes

    def legacy_categories(self, tree=False):
        """The declared legacy categories; with the tree projection active also the flat ones it replaces (tree_legacy_categories)."""
        ag = self.cfg.get("alert_groups", {})
        return list(ag.get("legacy_categories") or []) + (list(ag.get("tree_legacy_categories") or []) if tree else [])

    def purge_stale_categories(self, skip, tree=False):
        """#2211 P3: sidebar categories are per user, so the stale legacy ones (Hosts, Alerts, Infra, NTFY) are removed for EVERY active human
        user, not only the accounts this process files channels for: only a category none of whose ids is a live channel of that user is
        deleted (never one that holds a channel). Returns the number of write calls."""
        legacy = self.legacy_categories(tree)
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
        self.history = {}         # session (channel id, or channel id/thread root id) -> deque of messages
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

    def recall(self, b, channel_id, root_id, before_id):
        """#2163 a session not in memory (a restart) is rebuilt from the posts Mattermost keeps: the topic's (thread's), or the
        channel's top-level ones, back to the last /new. None when they cannot be read, so the next message tries again."""
        path = f"/posts/{root_id}/thread" if root_id else f"/channels/{channel_id}/posts?per_page=100"
        r = self.p.mm._call("GET", path, {"Authorization": f"Bearer {b['token']}"})
        if not r.ok:
            return None
        turns, asked = [], []
        for p in sorted((r.json().get("posts") or {}).values(), key=lambda p: p.get("create_at") or 0):
            text = (p.get("message") or "").strip()
            if p.get("id") == before_id:
                break
            if not text or p.get("type") or p.get("delete_at") or (not root_id and p.get("root_id")):
                continue
            if p.get("user_id") == self.p.owner_id:
                if text.lower() in ("/new", "/clear"):
                    turns, asked = [], []
                else:
                    asked.append({"role": "user", "content": text})
            elif p.get("user_id") == b["user_id"]:
                if text.startswith("[agent "):
                    asked = []                       # a failed turn is not part of the conversation
                elif text.startswith(("Still working on", "Started a new conversation.", "Hi, I am ")):
                    continue
                elif turns and not asked and turns[-1]["role"] == "assistant":
                    turns[-1] = {"role": "assistant", "content": turns[-1]["content"] + "\n" + text}     # a chunked reply
                else:
                    turns += asked + [{"role": "assistant", "content": text}]
                    asked = []
        return deque(turns, maxlen=20)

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
        root = post.get("root_id") or ""
        session = f"{cid}/{root}" if root else cid        # #2163 each thread is a topic with a session of its own
        if text.lower() in ("/new", "/clear"):
            self.history.pop(session, None)
            return "Started a new conversation."
        if session not in self.history:
            past = self.recall(b, cid, root, post.get("id"))
            if past is not None:
                self.history[session] = past
        return self.ask(b["spec"], session, text)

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
                root = post.get("root_id") or ""
                key = (slug, post["channel_id"], root)
                with self.lock:
                    if key in self.busy:
                        self.post(b["token"], post["channel_id"], "Still working on the previous message.", root)
                        return
                    self.busy.add(key)
                try:
                    self.p.mm._call("POST", f"/users/{b['user_id']}/typing", {"Authorization": f"Bearer {b['token']}"}, json={"channel_id": post["channel_id"], "parent_id": root})
                    reply = self.handle_post(slug, post, data["data"].get("channel_type", ""))
                    if reply:
                        self.post(b["token"], post["channel_id"], reply, root)
                except Exception as e:
                    log.warning("agent %s turn failed: %s", slug, e)
                    self.post(b["token"], post["channel_id"], f"[agent error] {e}", root)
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
    # #2243 an exempt topic (the commits feed) is wanted as it is: every message posts, whatever its title or priority
    if topic in (eo.get("exempt_topics") or []):
        return "post"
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


def info_origin(topic, msg, routing):
    """(topic, is_report). A message of the control topic (errors_only.info_topic), or a from-<topic> message of a legacy info
    topic, is the named topic's report: it may only close an open error. Anything else is itself. Pure."""
    eo = routing.get("errors_only") or {}
    src = next((str(t)[5:] for t in (msg.get("tags") or []) if str(t).startswith("from-")), None)
    if topic == eo.get("info_topic") or (topic in (eo.get("legacy_info_topics") or []) and src):
        return src or topic, True
    return topic, False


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
        self._chan, self._warned, self._miss = {}, set(), {}

    def channel_id(self, name):
        """The id of a channel name. A miss is re-read after 60 s (#2215: a channel renamed in place appears under its new name while the
        router runs; a cached miss would keep the new name dead and the old one, which no longer exists, in use)."""
        if name in self._chan and (self._chan[name] or time.time() - self._miss.get(name, 0) < 60):
            return self._chan[name]
        r = self.api("GET", f"/teams/{self.team_id_fn()}/channels/name/{name}")
        self._chan[name] = (r.json() or {}).get("id", "") if r.ok else ""
        if not self._chan[name]:
            self._miss[name] = time.time()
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
        # A success or recovery is published to the info topic tagged from-<topic> (the alert topics carry errors only); here it is
        # handled as that topic's message, so it still resolves the original error post in place.
        # #2398 such a message only ever closes: it is never a post anywhere
        topic, report = info_origin(topic, msg, self.routing)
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
        if action == "drop" or (report and action != "resolve"):
            return []
        did = []
        names = [channel] if channel else route_channels(topic, msg, self.routing, self.peers_fn())
        eo = self.routing.get("errors_only") or {}
        every = topic in (eo.get("dedup_exempt_topics") or [])    # #2323 each message is its own event (one ci_gha post per failed run)
        for name in names:
            if not self.exists(name):
                # #2215 not renamed yet: the channel's former name (renamed_from / from / host legacy prefix), then the topic's own channel
                legacy = next((o for o in legacy_names(name, self.routing) + [sanitize_channel(topic)] if o != name and self.exists(o)), None)
                if legacy is None:
                    continue
                name = legacy
            if action == "post":
                # #2243 two pushes to one repo share a title: an exempt feed is never de-duplicated by title
                if not every and topic not in (eo.get("exempt_topics") or []) and self.is_duplicate(name, msg):
                    continue
                self.webhook(name, format_message(msg), hook)
                did.append(("post", name))
            else:
                r = self.api("GET", f"/channels/{self.channel_id(name)}/posts?per_page=60")
                body = r.json() if r.ok else {}
                posts = [body["posts"][i] for i in body.get("order", []) if i in body.get("posts", {})]
                hit = find_open_post(posts, msg, self.routing)
                while hit:
                    self.api("POST", "/posts", json={"channel_id": self.channel_id(name), "root_id": hit["id"],
                                                     "message": "Resolved: " + (msg.get("title") or "recovered")})
                    self.api("PUT", f"/posts/{hit['id']}/patch", json={"message": "[RESOLVED] " + hit["message"]})
                    did.append(("resolve", name))
                    posts = [p for p in posts if p is not hit]
                    hit = find_open_post(posts, msg, self.routing) if every else None
        return did


def layout_moves(layout, peers):
    """The declared moves plus one move per declared peer from its legacy host channel names (host-<peer> merged, c3_infra_<peer> renamed
    in place: hosts.rename_only_prefixes, #2215). Pure."""
    hosts = layout.get("hosts") or {}
    only = set(hosts.get("rename_only_prefixes") or [])
    mv = list(layout.get("moves") or [])
    # the channels the layout itself creates (extra_channels) carry a declared display name too: an existing one is patched, never recreated
    mv += [{"to": ex["name"], "display": ex.get("display") or ex["name"], "purpose": ex.get("purpose", ""), "from": []} for ex in layout.get("extra_channels") or []]
    for pr in peers or []:
        pid = str(pr.get("id") or "")
        if pid:
            mv.append({"to": host_channel(pid, layout), "display": host_display(pid, layout),
                       "renamed_from": [sanitize_channel(f"{pre}{pid}") for pre in hosts.get("legacy_prefixes") or [] if pre in only],
                       "from": [sanitize_channel(f"{pre}{pid}") for pre in hosts.get("legacy_prefixes") or [] if pre not in only]})
    return mv


def apply_renames(prov, mv):
    """#2215 the in-place renames of one move (renamed_from): the first former channel that still exists is renamed to the target (PUT
    /channels/{id}/patch name + display_name, the purpose only when declared): same id, posts, members, pins, filing and unread state.
    When the target exists the former channel is left alone and reported, never archived or overwritten. Returns the writes."""
    to, display = mv["to"], (mv.get("display") or mv["to"])[:64]
    for old in mv.get("renamed_from") or []:
        src = prov.channels_by_name.get(old)
        if src is None or old == to:
            continue
        if to in prov.channels_by_name:
            log.warning("Layout: %s -> %s NOT renamed: the target exists; the former channel is left alone (id %s)", old, to, src["id"])
            continue
        body = {"name": to, "display_name": display}
        if mv.get("purpose"):
            body["purpose"] = mv["purpose"][:PURPOSE_MAX_RUNES]
        r = prov.mm.api("PUT", f"/channels/{src['id']}/patch", json=body)
        if r.ok:
            prov.channels_by_name[to] = r.json() if isinstance(r.json(), dict) and r.json().get("id") else dict(src, name=to, display_name=display)
            prov.channels_by_name.pop(old, None)
            # the live proof (#2215): the id and the post count before the rename, re-checked by verify_renames on every start
            getattr(prov, "state", {}).setdefault("renames", {})[to] = {"from": old, "id": src["id"], "msgs_before": src.get("total_msg_count")}
            log.info("Layout: renamed %s -> %s in place (channel id %s, history kept, msgs=%s)", old, to, src["id"], src.get("total_msg_count"))
            return 1
        log.warning("Layout: rename %s -> %s failed: %s", old, to, r.text[:100])
    return 0


def apply_layout(prov, layout, peers=None):
    """The declared merges and archives, history kept: a legacy channel is renamed into its target (when the target does not exist),
    or archived with a header that points to the target (when it does). Idempotent. Returns the number of writes."""
    writes = 0
    prov.refresh_channels()
    for mv in layout_moves(layout, peers):
        to, display = mv["to"], mv.get("display") or mv["to"]
        writes += apply_renames(prov, mv)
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
        verify_renames(prov)
    return writes


def verify_renames(prov):
    """#2215 the post-deploy proof of the in-place renames, read only: for every rename in the ledger the channel under its new name has the
    SAME id and at least as many posts as before the rename (nothing lost). Logged once per process start; returns (ok, failed) names."""
    ok, bad = [], []
    for new, rec in sorted(((getattr(prov, "state", {}) or {}).get("renames") or {}).items()):
        r = prov.mm.api("GET", f"/teams/{prov.team_id}/channels/name/{new}")
        ch = r.json() if r.ok else {}
        same = ch.get("id") == rec.get("id")
        kept = rec.get("msgs_before") is None or int(ch.get("total_msg_count") or 0) >= int(rec.get("msgs_before") or 0)
        (ok if same and kept else bad).append(new)
        log.info("Rename check %s -> %s: id %s (%s), msgs %s -> %s (%s)", rec.get("from"), new, ch.get("id"), "kept" if same else "CHANGED",
                 rec.get("msgs_before"), ch.get("total_msg_count"), "none lost" if kept else "LOWER")
    log.info("Rename check: %d renamed channels, %d with the same id and no post lost, %d FAILED%s", len(ok) + len(bad), len(ok), len(bad),
             (": " + ", ".join(bad)) if bad else "")
    return ok, bad


def enforce_plan_display(prov, plan):
    """#2215 every planned channel that exists carries its tree display name (Svc-App: x, Svc-Web: <domain>, C3-Infra: Host-x ...): an
    existing channel created under its old title is patched once. Returns the number of writes."""
    n = 0
    for p in plan:
        ch = prov.channels_by_name.get(p["name"])
        if ch and ch.get("id") and ch.get("display_name") != p["display"]:
            r = prov.mm.api("PUT", f"/channels/{ch['id']}/patch", json={"display_name": p["display"]})
            if r.ok:
                n += 1
                ch["display_name"] = p["display"]
    return n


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
            for old in mv.get("renamed_from") or []:
                state = "ACTIVE, left alone (the target exists)" if old in prov.channels_by_name else "renamed in place into the target"
                log.info("Layout audit (#2215 rename): %s -> %s: %s; target id=%s msgs=%s", old, mv["to"], state, tgt.get("id"), tgt.get("total_msg_count"))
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
            "sidebar_reset": j("MM_SIDEBAR_RESET"), "theme_migration": j("MM_THEME_MIGRATION"), "alert_url": env.get("MM_ALERT_CHANNELS_URL", ""), "bridge_topics": [t for t in (env.get("TOPICS") or "").split(",") if t],
            "routing": j("MM_ALERT_ROUTING"), "peers": json.loads(env.get("MM_MESH_PEERS") or "[]"),
            "declared_url": env.get("MM_DECLARED_CONTAINERS_URL", ""), "chat_tree": j("MM_CHAT_TREE"), "channel_sources": j("MM_CHANNEL_SOURCES")}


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
    writes += migrate_theme(prov, cfg.get("theme_migration"), state, state_path)
    anchor = cfg["sidebar"].get("agents", "AGENTS")
    want = OrderedDict()                       # channel id -> declared category name
    routing = cfg.get("routing") or {}
    tree = cfg.get("chat_tree") or {}
    if tree.get("nodes"):                      # #2215 every planner reads the tree through the routing (folder, display name)
        routing = dict(routing, chat_tree=tree)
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
        if tree.get("nodes"):
            writes += enforce_plan_display(prov, plan)
        bridge = set(cfg["bridge_topics"])
        with prov.lock:
            mine = {t: p["name"] for p in plan for t in p["topics"] if t and t not in bridge and p["name"] in ids}
            if mine != prov.topic_to_channel:
                prov.topic_to_channel = mine
                prov.topic_version += 1
    if tree.get("nodes"):                      # #2243 the guard: a live channel without a group and a project is reported FAILED on every pass
        unassigned = guard_assignment(prov.channels_by_name, tree)
        state["assignment_guard"] = {"failed": unassigned}
        if unassigned:
            log.error("Assignment guard FAILED: %d channel(s) without a group and a project: %s", len(unassigned), ", ".join(unassigned[:40]))
        else:
            log.info("Assignment guard: every channel has a group and a project")
    prov.retire_bots(None)       # a retired bot's DM is hidden by the direct_channel_show preference: the server always lists a DM in the DM category
    writes += prov.drop_from_categories(prov.owner_id, prov.gone_ids)
    agent_ids = agents.setup() if agents else []
    mode = reset_mode(cfg.get("sidebar_reset"), state)
    accounts = prov.accounts()
    tree_order = None
    if tree.get("nodes"):
        # #2215 every channel the tree places (C3-BOT topics, agent groups, any later folder) is filed in its folder too, not only the catalogue's
        prov.refresh_channels()
        for name, ch in prov.channels_by_name.items():
            if ch.get("id") and ch["id"] not in want and name not in (tree.get("outside") or []) and tree_place(name, tree) is not None:
                want[ch["id"]] = tree_category(name, tree)
        tree_order = list(tree_categories(tree).values())
        if anchor not in tree_order:
            tree_order.insert(0, anchor)
    users = list(accounts) + (prov.humans(accounts) if tree_order else [])
    feeds = tree_preference_values({"v": 1, "feeds": channel_feeds(rows, plan, cfg.get("channel_sources")), "topics": channel_topics(plan)}, name=PREF_FEEDS) if rows else {}
    for uid in users:
        mine = OrderedDict(want)
        if uid == prov.owner_id:
            for i in agent_ids:
                mine[i] = anchor
        if not mine:
            continue
        writes += prov.sync_categories(uid, mine, anchor, state, reset=mode if (uid == prov.owner_id or tree_order) else None, tree_order=tree_order)
        if tree_order:
            writes += prov.sync_tree_preference(uid, tree)
        if rows:                                  # an unreadable catalogue keeps the feeds already written
            writes += prov.sync_preference(uid, PREF_FEEDS, feeds)
    writes += prov.purge_stale_categories(set(users), tree=bool(tree_order))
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
