#!/usr/bin/env python3
"""#2243 #2478 the dev_commits channel is fed from the authenticated commits API: every commit that reaches a public repo
is posted exactly once, oldest first, whatever its committer date; an idle repo costs no call, a private repo is never
posted, a failed post is retried, a force push posts nothing twice, a failed API call fails the run."""
import json, os, re, subprocess, tempfile

here = os.path.dirname(os.path.abspath(__file__))
raw = open(os.path.join(here, "dev_commits-feed.yaml")).read()
cmd = "\n".join(l[6:] for l in raw[raw.index("    command: |\n") + len("    command: |\n"):].splitlines())

# a fake GitHub over a commit graph <repo>.json = {"head": sha, "commits": {sha: [date, [parents]]}}
CURL = r'''#!/usr/bin/env python3
import os, sys, json
from urllib.parse import urlsplit, parse_qs
a = sys.argv[1:]; d = os.environ["FAKE"]
url = next(x for x in a if x.startswith("http"))
open(d + "/calls", "a").write(url + "\n")
if "-X" in a:
    if os.path.exists(d + "/ntfy-down"): sys.exit(22)
    if os.path.exists(d + "/ntfy-once") and url.endswith("/dev_commits"):
        if os.path.exists(d + "/ntfy-used"): sys.exit(22)
        open(d + "/ntfy-used", "w").close()
    title = next(x for x in a if x.startswith("Title: "))
    open(d + "/posts", "a").write(url.rsplit("/", 1)[1] + " " + title + " | " + a[a.index("-d") + 1].replace("\n", " / ") + "\n")
    sys.exit(0)
out = a[a.index("-o") + 1]
def reply(code, body):
    json.dump(body, open(out, "w")); print(code, end=""); sys.exit(0)
u = urlsplit(url); q = {k: v[0] for k, v in parse_qs(u.query).items()}
name = "repos" if "/users/" in url else u.path.split("/")[3]
if not os.path.exists(d + "/" + name + ".json"): reply(500, {})
data = json.load(open(d + "/" + name + ".json"))
if name == "repos": reply(200, data)
g = data["commits"]
def reach(s):
    seen, todo = set(), [s]
    while todo:
        x = todo.pop()
        if x not in seen: seen.add(x); todo += g[x][1]
    return seen
def obj(s):
    return {"sha": s, "html_url": "https://x/" + s, "commit": {"message": "msg " + s + "\nbody", "committer": {"date": g[s][0]}}}
size = int(q.get("per_page", 30)); at = (int(q.get("page", 1)) - 1) * size
if "/compare/" in u.path:
    base, head = u.path.split("/compare/")[1].split("...")
    if base not in g or base in data.get("gone", []): reply(404, {})
    new = sorted(reach(head) - reach(base), key=lambda s: (g[s][0], s))
    back = reach(base) - reach(head)
    status = "diverged" if new and back else "behind" if back else "ahead" if new else "identical"
    reply(200, {"status": status, "commits": [obj(s) for s in new[at:at + size]]})
ref = q.get("sha", data["head"])
if ref not in g: reply(404, {})
log = [ref] + sorted(reach(ref) - {ref}, key=lambda s: (g[s][0], s), reverse=True)
reply(200, [obj(s) for s in log if g[s][0] >= q.get("since", "")][at:at + size])
'''

NOW = "2999-01-01T00:00:%02dZ"


def day(n):
    return "2998-%02d-%02dT00:00:00Z" % (1 + n // 28, 1 + n % 28)


class Fake:
    def __init__(self, t, script, **env):
        self.t, self.script, self.n, self.env = t, script, 0, env
        open(t + "/curl", "w").write(CURL)
        os.chmod(t + "/curl", 0o755)
        self.graph = {"head": "o1", "commits": {"o1": ["2000-01-01T00:00:00Z", []], "o2": ["2000-01-02T00:00:00Z", ["o1"]]}}
        self.graph["head"] = "o2"

    def put(self, name, v):
        json.dump(v, open(self.t + "/" + name + ".json", "w"))

    def push(self, *shas, date=None, parent=None):
        """a push: the commits chain on the head (or on `parent`) and the last becomes the head"""
        prev = parent or self.graph["head"]
        for s in shas:
            self.n += 1
            self.graph["commits"][s] = [date or day(self.n), [prev]]
            prev = s
        self.graph["head"] = prev
        self.publish()

    def publish(self):
        self.n += 1
        self.put("pub", self.graph)
        self.put("repos", [{"name": "pub", "private": False, "pushed_at": NOW % (self.n % 60)},
                           {"name": "idle", "private": False, "pushed_at": "2000-01-01T00:00:00Z"},
                           {"name": "secret", "private": True, "pushed_at": NOW % 1}])

    def read(self, f):
        return open(self.t + "/" + f).read() if os.path.exists(self.t + "/" + f) else ""

    def flag(self, name, on=True):
        if on:
            open(self.t + "/" + name, "w").close()
        else:
            os.remove(self.t + "/" + name)

    def run(self):
        env = dict(os.environ, PATH=self.t + ":" + os.environ["PATH"], FAKE=self.t, COMMITS_STATE_DIR=self.t + "/state",
                   GITHUB_TOKEN="x", NTFY_URL="http://ntfy", GH_OWNER="diegonmarcos", GH_API="http://api", **self.env)
        return subprocess.run(["sh", "-ec", self.script], env=env, capture_output=True, text=True, timeout=120)

    def posted(self):
        """every SHA listed on the dev_commits channel, in posting order"""
        return [s for l in self.read("posts").splitlines() if l.startswith("dev_commits ")
                for s in re.findall(r"/ (\S+) msg ", l)]


def idle_repo(f):
    f.put("idle", {"head": "i1", "commits": {"i1": ["2000-01-01T00:00:00Z", []]}})


def scenario_basic(f):
    idle_repo(f)
    f.push("aaa", "bbb")
    f.flag("ntfy-down")
    r = f.run()
    if r.returncode == 0 or f.posted():
        return "ntfy down: rc=%d" % r.returncode
    f.flag("ntfy-down", False)
    r = f.run()
    if r.returncode or f.posted() != ["aaa", "bbb"] or "(2 commits)" not in f.read("posts"):
        return "new commits: rc=%d %r %s" % (r.returncode, f.posted(), r.stderr[-300:])
    if "secret" in f.read("posts") or "/secret/" in f.read("calls"):
        return "private repo was read"
    seen = f.read("calls").count("/idle/")
    f.run()
    if f.posted() != ["aaa", "bbb"] or f.read("calls").count("/idle/") != seen:
        return "idle repo read again or posted twice: %r" % f.posted()
    # pushed later, dated earlier than everything posted
    f.push("old1", "old2", date="2001-01-01T00:00:00Z")
    r = f.run()
    if f.posted() != ["aaa", "bbb", "old1", "old2"]:
        return "older-dated commits: %r %s" % (f.posted(), r.stderr[-300:])
    # a merge of a side branch with old dates
    f.graph["commits"]["side"] = ["2002-01-01T00:00:00Z", ["aaa"]]
    f.graph["commits"]["merge"] = [day(90), [f.graph["head"], "side"]]
    f.graph["head"] = "merge"
    f.publish()
    f.run()
    if f.posted() != ["aaa", "bbb", "old1", "old2", "side", "merge"]:
        return "merge of older-dated commits: %r" % f.posted()
    os.remove(f.t + "/pub.json")
    f.put("repos", [{"name": "pub", "private": False, "pushed_at": NOW % 59}])
    if f.run().returncode == 0:
        return "a failed API call passed"


def scenario_paged(f):
    idle_repo(f)
    f.push("aaa")
    f.run()
    many = ["m%03d" % i for i in range(230)]
    f.push(*many)
    f.flag("ntfy-once")
    r = f.run()
    if r.returncode == 0 or len(f.posted()) != 11:
        return "partial post: rc=%d n=%d" % (r.returncode, len(f.posted()))
    f.flag("ntfy-once", False)
    f.push("tail")
    f.run()
    if f.posted() != ["aaa"] + many + ["tail"]:
        return "paged push: %d posted, %d distinct" % (len(f.posted()), len(set(f.posted())))


def scenario_force(f):
    idle_repo(f)
    f.push("aaa", "bbb", "ccc")
    f.run()
    # rewritten on top of aaa: the old base is still known (diverged)
    f.push("ddd", parent="aaa")
    f.run()
    if f.posted() != ["aaa", "bbb", "ccc", "ddd"]:
        return "diverged: %r" % f.posted()
    # reset to an older commit, then on again: nothing comes back
    f.graph["head"] = "aaa"
    f.publish()
    f.run()
    f.graph["head"] = "ddd"
    f.publish()
    f.run()
    if f.posted() != ["aaa", "bbb", "ccc", "ddd"]:
        return "reset and back: %r" % f.posted()
    # the old base is gone (compare 404): bounded window, seen commits and history stay quiet
    f.graph["gone"] = ["ddd"]
    f.push("eee", parent="aaa")
    r = f.run()
    if f.posted() != ["aaa", "bbb", "ccc", "ddd", "eee"]:
        return "missing base: %r %s" % (f.posted(), r.stderr[-300:])


def scenario_migration(f):
    # the #2243 state file: newest committer date and the last posted SHA
    idle_repo(f)
    f.push("aaa", "bbb")
    f.push("old1", date="2001-01-01T00:00:00Z")
    os.mkdir(f.t + "/state")
    open(f.t + "/state/pub", "w").write(day(10) + "\nbbb\n")
    r = f.run()
    if r.returncode or f.posted() != ["old1"]:
        return "migration: rc=%d %r %s" % (r.returncode, f.posted(), r.stderr[-300:])


def scenario_bound(f):
    idle_repo(f)
    f.push(*["b%02d" % i for i in range(30)])
    f.run()
    n = len(f.read("state/pub.seen").splitlines())
    if n != 20:
        return "seen list not bounded: %d" % n


def verdict(script):
    for s in (scenario_basic, scenario_paged, scenario_force, scenario_migration, scenario_bound):
        with tempfile.TemporaryDirectory() as t:
            v = s(Fake(t, script, **({"COMMITS_SEEN_MAX": "20"} if s is scenario_bound else {})))
            if v:
                return "%s: %s" % (s.__name__, v)


assert not (v := verdict(cmd)), v
mutants = {
    "date watermark back": cmd.replace('".commits[] | $SLIM"', '".commits[] | select(.commit.committer.date > \\"2998\\") | $SLIM"'),
    "one compare page": cmd.replace('-eq 100 ] || break', '-eq 0 ] || break'),
    "no seen filter": cmd.replace("select($h[.sha] | not)", "."),
    "queue dropped on a failed post": cmd.replace('BAD=1; break; }', 'BAD=1; : > "$Q"; break; }'),
    "no window on a missing base": cmd.replace('if [ "$HTTP" = 404 ]; then', 'if false; then'),
    "legacy state ignored": cmd.replace('base=$(sed -n 2p "$OLD")', 'base=""'),
    "unbounded seen list": cmd.replace('tail -n "$SEEN_MAX" "$S"', 'cat "$S"'),
    "private repos posted": cmd.replace("select(.private != true)", "select(true)"),
}
for name, m in mutants.items():
    assert m != cmd and verdict(m), "mutant survived: " + name
print("ok   commits feed: every commit once, older dates, paged, force push, idle and private repos untouched, mutants red")
