#!/usr/bin/env python3
# #2214 the declared mailbox tree exists BEFORE the Sieve script that files into it.
#
# Data: configs/mailbox-tree.json, compiled by _shared/lib/derive-mail-rules.ts (toMailboxTree)
# from the same rules jmap-sorter reads: every declared mailbox in the sorter's planning order
# (parents before children) with its parent, sortOrder and subscription, the declared renames
# (folder_renames.map) and the Sieve fileinto target paths.
#
# Why (proved on Stalwart v0.16.5 source, email/src/sieve/ingest.rs and mailbox/manage.rs):
# `fileinto :create` calls mailbox_create_path, which walks the path case-insensitively and
# creates every component from the first missing one on; without `:create` a missing target
# falls back to INBOX. On the M1b deploy the new script went live before the sorter's first
# pass had renamed the old folders, so a CI mail created a fresh 2A3F-2 Build chain beside the
# renamed GH Workflows and the sorter saw two mailboxes of one declared name. The Sieve now
# carries no `:create`, and activate.sh runs this helper per account BEFORE it uploads it.
#
# Per account, in this order (the sorter's own semantics, so it finds nothing left to do):
#   1. renames: a declared old name present (once) whose new name is absent is renamed IN
#      PLACE (same mailbox id, keeps its mail and children). Several olds onto one new: the
#      first in byte order is renamed, the rest are left for the sorter's MERGE. Old and new
#      both present: left for the sorter's MERGE (it moves the mail, then reaps the old one).
#   2. tree, shallowest first, parent ids taken from this run (refreshed after every create):
#      a mailbox already at its declared parent is kept; one of that name elsewhere is
#      REPARENTED, never duplicated (the sorter's pick_or_create); a missing one is created
#      with the sorter's sortOrder and isSubscribed.
# Scope: the sorter's account (mailbox-tree.json "account") gets the whole tree; every other
# account that receives the script gets the chains of the Sieve target paths only (no sorter
# runs there, so an old folder whose new name exists is left exactly as it is).
# Nothing is ever destroyed and no mail is moved here.
#
# argv: <mailbox-tree.json> <base-url>; credentials from env MB_USER/MB_PW (never argv,
# never printed). Prints one "[tree] RESULT ..." line; exit 0 only if nothing failed.
import sys, os, json, ssl, base64
from urllib import request as ur, error as ue

if len(sys.argv) < 3:
    print("usage: apply-mailbox-tree.py <mailbox-tree.json> <base-url>", file=sys.stderr)
    sys.exit(2)
data_path, base = sys.argv[1:3]
user = os.environ.get("MB_USER", "")
pw = os.environ.get("MB_PW", "")
if not user or not pw:
    print("  [tree] FAIL MB_USER/MB_PW not set")
    sys.exit(1)
with open(data_path) as f:
    data = json.load(f)
tree = data.get("tree") or []
if not tree:
    print("  [tree] FAIL mailbox-tree.json declares no mailbox (refusing an empty tree)")
    sys.exit(1)

AUTH = "Basic " + base64.b64encode(f"{user}:{pw}".encode()).decode()
CTX = ssl._create_unverified_context()
USING = ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"]


def call(method, args):
    body = json.dumps({"using": USING, "methodCalls": [[method, args, "0"]]}).encode()
    req = ur.Request(base + "/jmap/", data=body, method="POST",
                     headers={"Content-Type": "application/json", "Authorization": AUTH})
    try:
        r = json.loads(ur.urlopen(req, context=CTX, timeout=30).read())
    except ue.HTTPError as e:
        raise RuntimeError(f"{method}: HTTP {e.code}")
    name, res, _ = r["methodResponses"][0]
    if name == "error":
        raise RuntimeError(f"{method}: {res.get('type')}")
    return res


try:
    req = ur.Request(base + "/jmap/session", headers={"Authorization": AUTH})
    session = json.loads(ur.urlopen(req, context=CTX, timeout=10).read())
    acct = session["primaryAccounts"]["urn:ietf:params:jmap:mail"]
except Exception as e:
    print(f"  [tree] FAIL session: {type(e).__name__}")
    sys.exit(1)


def mailboxes():
    return call("Mailbox/get", {"accountId": acct, "ids": None,
                                "properties": ["id", "name", "parentId"]})["list"]


full = user.lower() == str(data.get("account", "")).lower()
if full:
    scope = {e["name"] for e in tree}
else:
    scope = {part for t in (data.get("sieve_targets") or []) for part in t.split("/")}
entries = [e for e in tree if e["name"] in scope]
unknown = sorted(scope - {e["name"] for e in tree})
failed, renamed, merge_left, reparented, created, kept = [], [], [], [], [], 0
for n in unknown:
    failed.append(f"{n}: a Sieve target component that is not a declared mailbox")

try:
    existing = mailboxes()
except Exception as e:
    print(f"  [tree] FAIL Mailbox/get: {e}")
    sys.exit(1)

# ── 1. renames in place ─────────────────────────────────────────────
by_name = {}
for m in existing:
    by_name.setdefault(m["name"], []).append(m)
updates, pending = {}, {}
for old, new in (data.get("renames") or {}).items():
    if new not in scope or not by_name.get(old):
        continue
    if len(by_name[old]) > 1:
        merge_left.append(f"{old} -> {new} (old name held by {len(by_name[old])} mailboxes)")
        continue
    if by_name.get(new) or new in pending:
        merge_left.append(f"{old} -> {new}")
        continue
    oid = by_name[old][0]["id"]
    updates[oid] = {"name": new}
    pending[new] = oid
    renamed.append(f"{old} -> {new}")
if updates:
    try:
        res = call("Mailbox/set", {"accountId": acct, "update": updates})
        for mid, err in (res.get("notUpdated") or {}).items():
            failed.append(f"rename {mid}: {err.get('type')}")
    except Exception as e:
        failed.append(f"renames: {e}")
    existing = mailboxes()

# ── 2. the tree, parents first, ids refreshed as it goes ────────────
resolved = {}
for e in entries:
    name, parent = e["name"], e.get("parent")
    pid = None
    if parent:
        pid = resolved.get(parent)
        if pid is None:
            failed.append(f"{name}: parent {parent} not resolved")
            continue
    cands = [m for m in existing if m["name"] == name]
    exact = [m for m in cands if m.get("parentId") == pid]
    if exact:
        resolved[name] = exact[0]["id"]
        kept += 1
        continue
    if cands:
        stray = cands[0]
        try:
            res = call("Mailbox/set", {"accountId": acct, "update": {stray["id"]: {"parentId": pid}}})
        except Exception as ex:
            failed.append(f"reparent {name}: {ex}")
            continue
        if stray["id"] in (res.get("notUpdated") or {}):
            failed.append(f"reparent {name}: {res['notUpdated'][stray['id']].get('type')}")
            continue
        stray["parentId"] = pid
        resolved[name] = stray["id"]
        reparented.append(name)
        continue
    obj = {"name": name, "parentId": pid, "sortOrder": e.get("sortOrder", 0),
           "isSubscribed": bool(e.get("subscribed", True))}
    try:
        res = call("Mailbox/set", {"accountId": acct, "create": {"c": obj}})
    except Exception as ex:
        failed.append(f"create {name}: {ex}")
        continue
    mid = ((res.get("created") or {}).get("c") or {}).get("id")
    if not mid:
        failed.append(f"create {name}: {((res.get('notCreated') or {}).get('c') or {}).get('type')}")
        continue
    existing.append({"id": mid, "name": name, "parentId": pid})
    resolved[name] = mid
    created.append(name)

for r in renamed:
    print(f"  [tree] renamed in place: {r}")
for r in merge_left:
    if full:
        print(f"  [tree] left for the sorter's merge: {r}")
    else:
        print(f"  [tree] left as it is (no sorter on this account, nothing is merged or removed): {r}")
for n in reparented:
    print(f"  [tree] reparented: {n}")
for n in created:
    print(f"  [tree] created: {n}")
for f_ in failed:
    print(f"  [tree] FAIL {f_}")
print(f"  [tree] RESULT scope={'full' if full else 'sieve-targets'} declared={len(entries)} kept={kept} "
      f"renamed={len(renamed)} reparented={len(reparented)} created={len(created)} "
      f"merge_left={len(merge_left)} failed={len(failed)}")
sys.exit(1 if failed else 0)
