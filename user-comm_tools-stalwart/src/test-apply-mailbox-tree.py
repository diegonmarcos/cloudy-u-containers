#!/usr/bin/env python3
# #2214 the declared mailbox tree exists before the Sieve that files into it.
# apply-mailbox-tree.py runs against a fake Stalwart JMAP server (loopback only) that keeps
# mailboxes (id, name, parentId) and the mail in each, refuses a second mailbox of one name
# under one parent, and delivers like Stalwart v0.16.5 (email/src/sieve/ingest.rs,
# mailbox/manage.rs): a target path is resolved case-insensitively from the root; with
# `:create` every component from the first missing one is created anew; without it a missing
# target falls back to INBOX.
# Pins: the full declared tree is created for the sorter's account, parents first, each child
# under its declared parent, with the sorter's sortOrder and isSubscribed; a second run is a
# no-op; a pending rename is done IN PLACE (same id, mail and children kept), never created
# beside the old folder; old and new both present are left for the sorter's merge; a
# straggler is reparented, never duplicated (the legacy step put five names at ROOT); other
# accounts get the Sieve target chains only; nothing is destroyed and no mail moves;
# credentials never in argv or output; the M1b race (new script live before the sorter's
# rename) is reproduced with the old flow and is gone with the new one; the committed sieve
# has no :create; activate.sh runs the helper before it uploads the sieve; the flake emits
# data + helper. Mutants of the helper must be caught.
import json, os, re, subprocess, sys, tempfile, threading, base64
from http.server import BaseHTTPRequestHandler, HTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
HELPER = os.path.join(HERE, "templates", "apply-mailbox-tree.py.tpl")
TREE = os.path.join(HERE, "templates", "mailbox-tree.json.tpl")
SIEVE = os.path.join(HERE, "templates", "default.sieve.tpl")
ACTIVATE = os.path.join(HERE, "templates", "activate.sh.tpl")
FLAKE = os.path.join(HERE, "flake.nix")
DATA = json.load(open(TREE))
SORTER = DATA["account"]
PW = "s3cret-tree-pw-never-printed"
FAILS = []


def check(ok, msg):
    print(("ok: " if ok else "FAIL: ") + msg)
    if not ok:
        FAILS.append(msg)


class Fake:
    """One Stalwart account: mailboxes and the mail in each."""

    def __init__(self, user, boxes=()):
        self.user = user
        self.n = 100
        self.boxes = {}          # id -> {id, name, parentId, sortOrder, isSubscribed}
        self.mail = {}           # id -> set of message ids
        self.calls = []
        self.auth = []
        self.add("INBOX", None, mid="inbox")
        for name, parent in boxes:
            self.add(name, parent)

    def add(self, name, parent_id, mid=None, sort_order=0, subscribed=True):
        if mid is None:
            self.n += 1
            mid = f"m{self.n}"
        self.boxes[mid] = {"id": mid, "name": name, "parentId": parent_id,
                           "sortOrder": sort_order, "isSubscribed": subscribed}
        self.mail.setdefault(mid, set())
        return mid

    def by_name(self, name):
        return [b for b in self.boxes.values() if b["name"] == name]

    def path(self, mid):
        parts = []
        cur = self.boxes.get(mid)
        while cur:
            parts.append(cur["name"])
            cur = self.boxes.get(cur["parentId"]) if cur["parentId"] else None
        return "/".join(reversed(parts))

    def by_path(self, path):
        want = path.lower()
        for b in self.boxes.values():
            if self.path(b["id"]).lower() == want:
                return b["id"]
        return None

    def deliver(self, target, msg, create):
        """Stalwart v0.16.5 fileinto: by path; :create builds the missing tail; else INBOX."""
        tid = self.by_path(target)
        if tid is None and create:
            parts = [p.strip() for p in target.split("/")]
            parent = None
            for i, p in enumerate(parts):
                found = self.by_path("/".join(parts[: i + 1]))
                if found is None:
                    found = self.add(p, parent)
                parent = found
            tid = parent
        self.mail[tid or "inbox"].add(msg)
        self.mail["inbox"].add(msg)  # :copy + implicit keep
        return tid

    def sibling_clash(self, name, parent_id, skip=None):
        return any(b["name"] == name and b["parentId"] == parent_id and b["id"] != skip
                   for b in self.boxes.values())


def serve(fake):
    class H(BaseHTTPRequestHandler):
        def log_message(self, *a):
            pass

        def _send(self, obj, code=200):
            b = json.dumps(obj).encode()
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(b)))
            self.end_headers()
            self.wfile.write(b)

        def _authed(self):
            a = self.headers.get("Authorization", "")
            fake.auth.append(a)
            return a == "Basic " + base64.b64encode(f"{fake.user}:{PW}".encode()).decode()

        def do_GET(self):
            if not self._authed():
                return self._send({"error": "unauthorized"}, 401)
            self._send({"primaryAccounts": {"urn:ietf:params:jmap:mail": "acc1"}, "accounts": {"acc1": {}}})

        def do_POST(self):
            if not self._authed():
                return self._send({"error": "unauthorized"}, 401)
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            name, args, cid = body["methodCalls"][0]
            fake.calls.append((name, json.loads(json.dumps(args))))
            assert args.get("accountId") == "acc1", args
            if name == "Mailbox/get":
                return self._send({"methodResponses": [[name, {"list": [
                    {k: b[k] for k in ("id", "name", "parentId")} for b in fake.boxes.values()],
                    "notFound": []}, cid]]})
            assert name == "Mailbox/set", name
            assert not args.get("destroy"), "the helper must never destroy a mailbox"
            res = {}
            for k, v in (args.get("create") or {}).items():
                pid = v.get("parentId")
                if pid is not None and pid not in fake.boxes:
                    res.setdefault("notCreated", {})[k] = {"type": "invalidProperties"}
                elif fake.sibling_clash(v["name"], pid):
                    res.setdefault("notCreated", {})[k] = {"type": "alreadyExists"}
                else:
                    i = fake.add(v["name"], pid, sort_order=v.get("sortOrder", 0),
                                 subscribed=v.get("isSubscribed", False))
                    res.setdefault("created", {})[k] = {"id": i}
            for k, v in (args.get("update") or {}).items():
                box = fake.boxes.get(k)
                newname = v.get("name", box["name"] if box else None)
                newpid = v.get("parentId", box["parentId"] if box else None)
                if box is None or (newpid is not None and newpid not in fake.boxes):
                    res.setdefault("notUpdated", {})[k] = {"type": "notFound"}
                elif fake.sibling_clash(newname, newpid, skip=k):
                    res.setdefault("notUpdated", {})[k] = {"type": "alreadyExists"}
                else:
                    box["name"], box["parentId"] = newname, newpid
                    res.setdefault("updated", {})[k] = None
            self._send({"methodResponses": [[name, res, cid]]})

    srv = HTTPServer(("127.0.0.1", 0), H)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv


def run(fake, helper=HELPER, data=TREE):
    srv = serve(fake)
    try:
        env = dict(os.environ, MB_USER=fake.user, MB_PW=PW)
        argv = [sys.executable, helper, data, f"http://127.0.0.1:{srv.server_port}"]
        p = subprocess.run(argv, env=env, capture_output=True, text=True, timeout=120)
        return p, argv
    finally:
        srv.shutdown()


def tree_ok(fake, entries):
    """Every entry exists exactly once, under its declared parent, in declared order of creation."""
    errs = []
    for e in entries:
        hits = fake.by_name(e["name"])
        if len(hits) != 1:
            errs.append(f"{e['name']}: {len(hits)} mailboxes")
            continue
        want = None
        if e["parent"]:
            ph = fake.by_name(e["parent"])
            want = ph[0]["id"] if len(ph) == 1 else "?"
        if hits[0]["parentId"] != want:
            errs.append(f"{e['name']}: wrong parent")
    return errs


def sets(fake):
    return [c for c in fake.calls if c[0] == "Mailbox/set"]


def suite(helper=HELPER):
    """Runs every pin against `helper`; returns the list of failed pins (for the mutants)."""
    local = []

    def pin(ok, msg):
        if not ok:
            local.append(msg)
        return ok

    tree = DATA["tree"]
    targets = DATA["sieve_targets"]

    # 1. empty sorter account: the whole tree, parents first, declared sortOrder/subscription
    f = Fake(SORTER)
    p, argv = run(f, helper)
    pin(p.returncode == 0, f"empty account: rc 0 ({p.returncode}: {p.stdout[-300:]})")
    pin(not tree_ok(f, tree), f"empty account: every declared mailbox once under its parent ({tree_ok(f, tree)[:3]})")
    created = [c[1]["create"]["c"] for c in sets(f) if c[1].get("create")]
    pin(len(created) == len(tree), f"empty account: {len(created)} creates for {len(tree)} declared")
    pin([c["name"] for c in created] == [e["name"] for e in tree], "empty account: created in the declared order (parents first)")
    by = {e["name"]: e for e in tree}
    pin(all(c["sortOrder"] == by[c["name"]]["sortOrder"] and c["isSubscribed"] == by[c["name"]]["subscribed"] for c in created),
        "empty account: the sorter's sortOrder and isSubscribed on every create")
    pin(f"RESULT scope=full declared={len(tree)} kept=0 renamed=0 reparented=0 created={len(tree)} merge_left=0 failed=0" in p.stdout,
        "empty account: RESULT line counts")
    pin(PW not in p.stdout + p.stderr and PW not in " ".join(argv), "credentials never in argv or output")
    pin(all(a == "Basic " + base64.b64encode(f"{SORTER}:{PW}".encode()).decode() for a in f.auth), "every request carries the account's own Basic auth")

    # 2. second run: a no-op
    before = json.dumps(f.boxes, sort_keys=True)
    f.calls.clear()
    p2, _ = run(f, helper)
    pin(p2.returncode == 0 and not sets(f) and json.dumps(f.boxes, sort_keys=True) == before,
        f"second run: no Mailbox/set, nothing changed ({len(sets(f))} sets)")

    # 3. the M1b shape: the previous names hold mail, the renamed ones do not exist yet
    renames = DATA["renames"]
    olds = {}
    f = Fake(SORTER)
    seen_new = set()
    for old, new in renames.items():
        if new in by and new not in seen_new and not f.by_name(old):
            seen_new.add(new)
            olds[old] = f.add(old, None)
            f.mail[olds[old]] = {f"{old}-mail-{i}" for i in range(3)}
    child = f.add("child-of-renamed", olds[next(iter(olds))])
    mail_before = {k: set(v) for k, v in f.mail.items()}
    p, _ = run(f, helper)
    pin(p.returncode == 0, f"rename shape: rc 0 ({p.stdout[-300:]})")
    pin(all(f.boxes[i]["name"] == renames[o] for o, i in olds.items()),
        f"rename shape: all {len(olds)} pending renames done IN PLACE (same mailbox id)")
    pin(f.mail == mail_before or all(f.mail[k] == v for k, v in mail_before.items()),
        "rename shape: no mail moved (every mailbox keeps its own mail)")
    pin(f.boxes[child]["parentId"] == olds[next(iter(olds))], "rename shape: the renamed folder keeps its children")
    pin(not tree_ok(f, tree), f"rename shape: the declared tree is complete, no duplicate ({tree_ok(f, tree)[:3]})")
    # Stalwart delivery of every target, WITH :create: nothing is created any more
    n0 = len(f.boxes)
    for t in targets:
        f.deliver(t, "new-" + t, create=True)
    pin(len(f.boxes) == n0, f"rename shape: delivery to the {len(targets)} targets creates nothing even with :create ({len(f.boxes) - n0} created)")

    # 4. several olds onto one new: the first in byte order renamed, the rest left for the sorter's merge
    multi = {}
    for o, n in renames.items():
        multi.setdefault(n, []).append(o)
    multi = {n: os_ for n, os_ in multi.items() if len(os_) > 1 and n in by}
    if multi:
        n, os_ = next(iter(multi.items()))
        f = Fake(SORTER)
        ids = {o: f.add(o, None) for o in os_}
        p, _ = run(f, helper)
        first = sorted(os_, key=lambda s: s.encode())[0]
        pin(f.boxes[ids[first]]["name"] == n and all(f.boxes[ids[o]]["name"] == o for o in os_ if o != first),
            f"several olds onto {n!r}: {first!r} renamed, {len(os_) - 1} left for the merge")
        pin(f"left for the sorter's merge: " in p.stdout and p.returncode == 0, "several olds: the leftovers are reported, not failed")

    # 5. old and new both present: neither touched by name, left for the sorter's merge
    o, n = next((o, n) for o, n in renames.items() if n in by)
    f = Fake(SORTER)
    run(f, helper)                     # the declared tree, n included
    nid = [b["id"] for b in f.by_name(n)][0]
    oid = f.add(o, None)               # then the old name reappears beside it
    f.calls.clear()
    p, _ = run(f, helper)
    pin(f.boxes[oid]["name"] == o and len(f.by_name(n)) == 1 and f.boxes[nid]["name"] == n,
        "old and new both present: no rename onto a taken name, no second copy")
    pin(f"left for the sorter's merge: {o} -> {n}" in p.stdout, "old and new both present: reported for the sorter's merge")

    # 6. stragglers at ROOT (what the legacy Step B did): reparented, never duplicated
    f = Fake(SORTER)
    legacy = [e for e in tree if e["parent"]][:5]
    ids = {e["name"]: f.add(e["name"], None) for e in legacy}
    p, _ = run(f, helper)
    pin(all(len(f.by_name(nm)) == 1 and f.by_name(nm)[0]["id"] == i for nm, i in ids.items()),
        "stragglers at ROOT keep their id, no duplicate")
    pin(not tree_ok(f, tree), f"stragglers at ROOT end under their declared parents ({tree_ok(f, tree)[:3]})")
    pin(f"reparented={len(legacy)}" in p.stdout, "stragglers: counted as reparented")

    # 7. a duplicate name: the one at the expected parent wins, the other is left alone
    f = Fake(SORTER)
    run(f, helper)
    e = next(x for x in tree if x["parent"])
    stray = f.add(e["name"], None)
    good = [b["id"] for b in f.by_name(e["name"]) if b["id"] != stray][0]
    f.calls.clear()
    run(f, helper)
    pin(f.boxes[stray]["parentId"] is None and not sets(f),
        "a duplicate elsewhere is left alone when the declared one sits at its parent (cleanup is the sorter's)")

    # 8. another account: the Sieve target chains only
    f = Fake("yo@diegonmarcos.com")
    p, _ = run(f, helper)
    chain = {c for t in targets for c in t.split("/")}
    names = {b["name"] for b in f.boxes.values()} - {"INBOX"}
    pin(p.returncode == 0 and names == chain, f"other account: exactly the {len(chain)} target-chain mailboxes ({len(names)})")
    pin(all(f.by_path(t) for t in targets), "other account: every Sieve target path resolves")
    pin("scope=sieve-targets" in p.stdout, "other account: RESULT says sieve-targets")
    # the legacy shape of the other accounts on 2026-12-22: an old name beside its new one stays as it is
    f = Fake("yo@diegonmarcos.com")
    o, n = next((o, n) for o, n in renames.items() if n in chain)
    run(f, helper)
    oid = f.add(o, None)
    f.mail[oid] = {"legacy-1"}
    p, _ = run(f, helper)
    pin(p.returncode == 0 and f.boxes[oid]["name"] == o and f.mail[oid] == {"legacy-1"}
        and f"left as it is (no sorter on this account, nothing is merged or removed): {o} -> {n}" in p.stdout
        and "left for the sorter's merge" not in p.stdout,
        "other account: an old folder beside its new name is left as it is, and not promised to a sorter")

    # 9. a failed create fails the run (activate.sh tallies it)
    f = Fake(SORTER)
    bad = os.path.join(tempfile.mkdtemp(), "tree.json")
    d = json.loads(json.dumps(DATA))
    d["tree"].insert(1, {"name": "orphan", "parent": "not-declared", "sortOrder": 0, "subscribed": True})
    json.dump(d, open(bad, "w"))
    p, _ = run(f, helper, bad)
    pin(p.returncode == 1 and "FAIL orphan: parent not-declared not resolved" in p.stdout, "an unresolvable parent fails the run")
    json.dump(dict(DATA, tree=[]), open(bad, "w"))
    p, _ = run(Fake(SORTER), helper, bad)
    pin(p.returncode == 1, "an empty tree is refused")
    return local


# ── the helper itself ───────────────────────────────────────────────
failed = suite()
for m in failed:
    check(False, m)
check(not failed, "apply-mailbox-tree.py passes every pin")

# ── the M1b race, replayed: old flow duplicates, new flow does not ──
renames = DATA["renames"]
by = {e["name"]: e for e in DATA["tree"]}
build = next((t for t in DATA["sieve_targets"] if "2A3F-2" in t), DATA["sieve_targets"][0])
leaf = build.split("/")[-1]
olds = [o for o, n in renames.items() if n == leaf]
f = Fake(SORTER)
oid = f.add(olds[0] if olds else "GH Workflows", None)
f.mail[oid] = {f"ci-{i}" for i in range(5)}
f.deliver(build, "ci-new", create=True)           # old flow: script live, nothing renamed yet
check(len([b for b in f.boxes.values() if b["name"] == leaf]) == 1 and oid in f.boxes and f.boxes[oid]["name"] != leaf,
      f"race replay, old flow: :create built a fresh {leaf!r} beside the not-yet-renamed folder (the M1b duplicate)")
f = Fake(SORTER)
oid = f.add(olds[0] if olds else "GH Workflows", None)
f.mail[oid] = {f"ci-{i}" for i in range(5)}
p, _ = run(f)                                      # new flow: activate Step B first
f.deliver(build, "ci-new", create=False)          # then the script (no :create)
check(len(f.by_name(leaf)) == 1 and f.by_name(leaf)[0]["id"] == oid and "ci-new" in f.mail[oid] and len(f.mail[oid]) == 6,
      f"race replay, new flow: one {leaf!r}, the renamed one, holding its 5 old mails and the new one")
f = Fake(SORTER)
f.deliver(build, "lost?", create=False)
check("lost?" in f.mail["inbox"] and len(f.boxes) == 1, "a target still missing without :create falls back to INBOX (no mailbox made, no mail lost)")

# ── mutants: each must be caught by the pins ────────────────────────
src = open(HELPER).read()
MUTANTS = {
    "a straggler is created anew instead of reparented": ("    if cands:\n        stray = cands[0]", "    if False:\n        stray = cands[0]"),
    "renames are skipped (create beside the old folder)": ("    if new not in scope or not by_name.get(old):", "    if True:"),
    "children created at ROOT": ('obj = {"name": name, "parentId": pid,', 'obj = {"name": name, "parentId": None,'),
    "rename onto a taken name": ("    if by_name.get(new) or new in pending:", "    if False:"),
    "other accounts get the full tree": ("full = user.lower() == str(data.get(\"account\", \"\")).lower()", "full = True"),
    "sortOrder dropped": ('"sortOrder": e.get("sortOrder", 0)', '"sortOrder": 0'),
}
for label, (a, b) in MUTANTS.items():
    assert src.count(a) == 1, f"mutant anchor not unique: {label}"
    mpath = os.path.join(tempfile.mkdtemp(), "apply-mailbox-tree.py")
    open(mpath, "w").write(src.replace(a, b))
    check(bool(suite(mpath)), f"mutant caught: {label}")

# ── the wiring ──────────────────────────────────────────────────────
sieve = open(SIEVE).read()
check(":create" not in sieve, "the committed sieve has no :create")
act = open(ACTIVATE).read()
b_at = act.find('python3 "$APPLY_TREE_PY" "$TREE_FILE" "$BASE"')
c_at = act.find('SieveScript/set')
check(0 < b_at < c_at, "activate.sh runs apply-mailbox-tree.py (Step B) before it uploads the sieve (Step C)")
check('MB_USER="$USER" MB_PW="$USER_PW" python3 "$APPLY_TREE_PY"' in act, "activate.sh passes the credentials by env, never argv")
check("@FOLDERS_LINES@" not in act and "mailbox_id_for" not in act, "the name-only shell table is gone")
check('TREE_FILE="$CONFIGS_DIR/mailbox-tree.json"' in act and 'APPLY_TREE_PY="$CONFIGS_DIR/apply-mailbox-tree.py"' in act, "activate.sh names the data and the helper")
fl = open(FLAKE).read()
check('{ name = "mailbox-tree.json"; vars = {}; }' in fl and '{ name = "apply-mailbox-tree.py"; vars = {}; }' in fl,
      "the flake emits mailbox-tree.json and apply-mailbox-tree.py")
check("foldersLines" not in fl and "FOLDERS_LINES" not in fl, "the flake no longer builds the folders_ui prefix table")

if FAILS:
    print(f"\n{len(FAILS)} FAILED")
    sys.exit(1)
print("\nall apply-mailbox-tree tests passed")
