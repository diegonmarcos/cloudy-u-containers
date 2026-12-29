#!/usr/bin/env python3
"""#2243 the dev_commits channel is fed from the authenticated commits API: a new commit is posted once, an idle repo
costs no call, a private repo is never posted, a failed post is retried, a failed API call fails the run."""
import json, os, subprocess, tempfile

here = os.path.dirname(os.path.abspath(__file__))
raw = open(os.path.join(here, "dev_commits-feed.yaml")).read()
cmd = "\n".join(l[6:] for l in raw[raw.index("    command: |\n") + len("    command: |\n"):].splitlines())


def commit(sha, at):
    return {"sha": sha, "html_url": "https://x/" + sha, "commit": {"message": "msg " + sha + "\nbody", "committer": {"date": at}}}


CURL = r'''#!/usr/bin/env python3
import os, sys, json, shutil
a = sys.argv[1:]; d = os.environ["FAKE"]
url = next(x for x in a if x.startswith("http"))
open(d + "/calls", "a").write(url + "\n")
if "-X" in a:
    if os.path.exists(d + "/ntfy-down"): sys.exit(22)
    title = next(x for x in a if x.startswith("Title: "))
    open(d + "/posts", "a").write(url.rsplit("/", 1)[1] + " " + title + " | " + a[a.index("-d") + 1].replace("\n", " / ") + "\n")
    sys.exit(0)
out = a[a.index("-o") + 1]
name = "repos" if "/users/" in url else url.split("/repos/diegonmarcos/")[1].split("/")[0]
if os.path.exists(d + "/" + name + ".json"):
    shutil.copy(d + "/" + name + ".json", out); print("200", end="")
else:
    open(out, "w").write("{}"); print("500", end="")
'''


def run(script, t):
    env = dict(os.environ, PATH=t + ":" + os.environ["PATH"], FAKE=t, COMMITS_STATE_DIR=t + "/state", GITHUB_TOKEN="x",
               NTFY_URL="http://ntfy", GH_OWNER="diegonmarcos", GH_API="http://api")
    r = subprocess.run(["sh", "-ec", script], env=env, capture_output=True, text=True, timeout=60)
    read = lambda f: open(t + "/" + f).read() if os.path.exists(t + "/" + f) else ""
    return r, read("posts"), read("calls")


def verdict(script):
    with tempfile.TemporaryDirectory() as t:
        p = t + "/curl"; open(p, "w").write(CURL); os.chmod(p, 0o755)
        put = lambda n, v: json.dump(v, open(t + "/" + n + ".json", "w"))
        put("repos", [{"name": "pub", "private": False, "pushed_at": "2999-01-01T00:00:00Z"},
                      {"name": "idle", "private": False, "pushed_at": "2000-01-01T00:00:00Z"},
                      {"name": "secret", "private": True, "pushed_at": "2999-01-01T00:00:00Z"}])
        put("pub", [commit("bbb", "2998-01-02T00:00:00Z"), commit("aaa", "2998-01-01T00:00:00Z")])
        open(t + "/ntfy-down", "w").close()
        r, posts, _ = run(script, t)
        if r.returncode == 0 or posts:
            return "ntfy down: rc=%d" % r.returncode
        os.remove(t + "/ntfy-down")
        r, posts, calls = run(script, t)
        if r.returncode or posts.count("dev_commits Title: [PUSH]") != 1 or "(2 commits)" not in posts or "msg bbb" not in posts:
            return "new commits: rc=%d posts=%r %s" % (r.returncode, posts, r.stderr[-300:])
        if "/idle/" in calls or "secret" in posts or "/secret/" in calls:
            return "idle or private repo was read"
        r, again, _ = run(script, t)
        if r.returncode or again != posts:
            return "posted twice: %r" % again
        put("pub", [commit("ccc", "2998-01-03T00:00:00Z"), commit("bbb", "2998-01-02T00:00:00Z")])
        r, more, _ = run(script, t)
        if "(1 commits)" not in more:
            return "one new commit: %r" % more
        os.remove(t + "/pub.json")
        r, _, _ = run(script, t)
        if r.returncode == 0:
            return "a failed API call passed"
    return None


assert not (v := verdict(cmd)), v
mutants = {
    "watermark moves before the post": cmd.replace('|| { echo "ERROR: $repo: ntfy refused the post" >&2; BAD=1; continue; }', '|| true'),
    "private repos posted": cmd.replace("select(.private != true)", "select(true)"),
    "seen commits posted again": cmd.replace("($s | index($l)) as $i", "null as $i"),
}
for name, m in mutants.items():
    assert m != cmd and verdict(m), "mutant survived: " + name
print("ok   commits feed: posted once, idle and private repos untouched, failures red")
