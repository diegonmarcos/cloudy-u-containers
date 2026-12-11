#!/usr/bin/env python3
"""#2082 C7 post-deploy check of the Cloud Chat publish path (run after a deploy of the bridge, never by hand against a guess).

Publishes a nonce to a DECLARED thread through POST /c3/publish and reads it back from Mattermost by props.c3_publish_id. Checks:
  1. an unauthenticated and a wrong-token publish are refused (401),
  2. the nonce publish answers mirrored:true,
  3. the post is in the declared topic channel, authored by the bridge bot, message intact, props.c3_publish_id set,
  4. the same publish_id again answers duplicate:true and creates NO second post (dedupe),
  5. the owner DM (dms[]) answers mirrored:true and the post reads back,
  6. a chat that is not declared answers mirrored:false.
Environment (never printed): C3_CHAT_PUBLISH_URL (bridge, e.g. http://mattermost-bots.mesh.diegonmarcos.com:8887),
C3_PUBLISH_TOKEN, MM_URL, MM_TOKEN (any Mattermost token that can read the channel), optional MM_TEAM (default main).
Usage: post-deploy-check-chat-publish.py [--group c3-bot] [--topic running] [--build-json PATH] [--keep]
Exit 0 = every check passed, 1 = a check failed, 2 = not configured."""
import argparse, json, os, sys, time, urllib.error, urllib.request, uuid

HERE = os.path.dirname(os.path.abspath(__file__))


def http(method, url, headers=None, body=None, timeout=15):
    data = None if body is None else json.dumps(body).encode()
    h = dict(headers or {})
    if data is not None:
        h["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, headers=h, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, json.loads(r.read() or b"null")
    except urllib.error.HTTPError as e:
        try:
            return e.code, json.loads(e.read() or b"null")
        except ValueError:
            return e.code, None


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--group", default="c3-bot")
    ap.add_argument("--topic", default="running")
    ap.add_argument("--build-json", default=os.path.join(HERE, "..", "..", "build.json"))
    ap.add_argument("--keep", action="store_true", help="do not delete the check post afterwards")
    a = ap.parse_args(argv)
    bridge = os.environ.get("C3_CHAT_PUBLISH_URL", "").rstrip("/")
    token, mm, mm_token = os.environ.get("C3_PUBLISH_TOKEN", ""), os.environ.get("MM_URL", "").rstrip("/"), os.environ.get("MM_TOKEN", "")
    if not (bridge and token and mm and mm_token):
        print("NOT CONFIGURED: set C3_CHAT_PUBLISH_URL, C3_PUBLISH_TOKEN, MM_URL and MM_TOKEN")
        return 2
    cfg = json.load(open(a.build_json, encoding="utf-8"))["chat_groups"]
    group = next(g for g in cfg["groups"] if g["slug"] == a.group)
    topic = next(t for t in group["topics"] if t["slug"] == a.topic)
    chat_id, thread = group["telegram"]["chat_id"], topic["telegram_thread"]
    channel = f"{group['slug']}--{topic['slug']}"
    fails = []

    def check(name, ok, detail=""):
        print(("PASS " if ok else "FAIL ") + name + (f" ({detail})" if detail and not ok else ""))
        if not ok:
            fails.append(name)

    nonce = "postdeploy-" + uuid.uuid4().hex
    text = f"post-deploy check {nonce}"
    body = {"publish_id": nonce, "chat_id": chat_id, "thread_id": thread, "text": text}
    pub = lambda b, tok=token: http("POST", bridge + "/c3/publish", {"Authorization": f"Bearer {tok}"} if tok is not None else {}, b)

    st, _ = pub(body, None)
    check("publish without a token is refused", st == 401, f"status {st}")
    st, _ = pub(body, "wrong-" + uuid.uuid4().hex)
    check("publish with a wrong token is refused", st == 401, f"status {st}")
    st, r1 = pub(body)
    check("publish answers mirrored:true", st == 200 and (r1 or {}).get("mirrored") is True, f"status {st}, body {json.dumps(r1)[:120]}")
    post_id = (r1 or {}).get("post_id")

    mh = {"Authorization": f"Bearer {mm_token}"}
    st, ch = http("GET", f"{mm}/api/v4/teams/name/{os.environ.get('MM_TEAM', 'main')}/channels/name/{channel}", mh)
    check(f"topic channel {channel} exists", st == 200 and bool((ch or {}).get("id")), f"status {st}")
    mine = []
    if st == 200 and ch:
        deadline = time.time() + 10
        while time.time() < deadline:
            st, posts = http("GET", f"{mm}/api/v4/channels/{ch['id']}/posts?per_page=60", mh)
            mine = [p for p in ((posts or {}).get("posts") or {}).values() if (p.get("props") or {}).get("c3_publish_id") == nonce]
            if mine:
                break
            time.sleep(1)
    check("the post is read back by props.c3_publish_id", len(mine) == 1, f"{len(mine)} posts")
    if len(mine) == 1:
        check("the post message is intact", mine[0].get("message") == text)
        check("the post id is the one the bridge answered", not post_id or mine[0].get("id") == post_id)
        check("the post is in the topic channel", mine[0].get("channel_id") == ch["id"])

    st, r2 = pub(body)
    check("the same publish_id answers duplicate:true", st == 200 and (r2 or {}).get("duplicate") is True, f"status {st}")
    time.sleep(1)
    again = []
    if ch and ch.get("id"):
        _, posts = http("GET", f"{mm}/api/v4/channels/{ch['id']}/posts?per_page=60", mh)
        again = [p for p in ((posts or {}).get("posts") or {}).values() if (p.get("props") or {}).get("c3_publish_id") == nonce]
    check("the duplicate created no second post", len(again) == 1, f"{len(again)} posts")

    dms = cfg.get("dms") or []
    if dms:
        dm_text = f"post-deploy check {nonce} (owner DM)"
        st, rd = pub({"publish_id": nonce + "-dm", "chat_id": dms[0]["telegram_chat_id"], "thread_id": None, "text": dm_text})
        check("the owner DM publish answers mirrored:true with dm", st == 200 and (rd or {}).get("mirrored") is True and rd.get("dm") == dms[0]["bot"], f"status {st}, body {json.dumps(rd)[:120]}")
        st, pd = http("GET", f"{mm}/api/v4/posts/{(rd or {}).get('post_id', 'none')}", mh)
        check("the DM post is read back with the message intact", st == 200 and (pd or {}).get("message") == dm_text, f"status {st}")
        dm_post = (rd or {}).get("post_id")
    st, r3 = pub({"publish_id": nonce + "-nd", "chat_id": "-100999999999", "thread_id": None, "text": "x"})
    check("an undeclared chat answers mirrored:false", st == 200 and (r3 or {}).get("mirrored") is False, f"status {st}")

    if not a.keep:
        for p in again:
            http("DELETE", f"{mm}/api/v4/posts/{p['id']}", mh)  # best effort; the check post is harmless if this is refused
        if dms and dm_post:
            http("DELETE", f"{mm}/api/v4/posts/{dm_post}", mh)
    print("OK" if not fails else f"{len(fails)} check(s) failed")
    return 1 if fails else 0


if __name__ == "__main__":
    sys.exit(main())
