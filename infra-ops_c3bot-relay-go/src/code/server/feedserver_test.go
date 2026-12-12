package server

// Port of test/feedserver.test.js (#2092 P2/P3/P6): the feed over HTTP on a real server (loopback). Roles: the relay token
// publishes and reads, the feed token reads, votes and writes as the owner and nothing else, the read token has no feed.
// /send fans out to Telegram, the Cloud Chat mirror AND the feed; PLANTED DEFECT: Cloud Chat down (hang, 503) must not stop
// Telegram or the feed. Also covers the owner attachment route (POST /feed/send/file).

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/url"
	"strings"
	"testing"
	"time"
)

const (
	feedTok = "feed-reader-token"
	pubTok  = "publish-token-not-secret"
	grp     = "-100777"
)

var feedH = map[string]string{"Authorization": "Bearer " + feedTok}
var feedPublicH = map[string]string{"Authorization": "Bearer fleet-edge-bearer", "X-Relay-Authorization": "Bearer " + feedTok}

func feedFixture(t *testing.T, bridgeMode *string) *fixture {
	b, _ := fakeBridge(t, bridgeMode)
	return newFixtureWith(t, botTok, func(c *Config) {
		c.ReadToken, c.FeedToken = readTok, feedTok
		c.ChatPublishURL, c.ChatPublishToken = b.URL+"/", pubTok
	})
}

func okMode() *string { m := "ok"; return &m }

func asMap(v any) map[string]any { m, _ := v.(map[string]any); return m }

func eventsSince(f *fixture, head int64, typ string) []map[string]any {
	var out []map[string]any
	for _, e := range f.rl.Since(float64(head), 500) {
		if e["type"] == typ {
			out = append(out, e)
		}
	}
	return out
}

func TestFeedPublishNeedsTheRelayTokenTheFeedTokenAndTheReadTokenAreRefused(t *testing.T) {
	f := feedFixture(t, okMode())
	body := map[string]any{"id": "n1", "kind": "text", "text": "x"}
	c, _ := f.req("POST", baseRoute+"/feed/publish", nil, body)
	eqs(t, c, 401, "no token")
	c, _ = f.req("POST", baseRoute+"/feed/publish", feedH, body)
	eqs(t, c, 403, "feed token")
	c, _ = f.req("POST", baseRoute+"/feed/publish", readH, body)
	eqs(t, c, 403, "read token")
	c, _ = f.req("GET", baseRoute+"/feed", readH, nil)
	eqs(t, c, 403, "the session read token has no feed")
	c, j := f.req("POST", baseRoute+"/feed/publish", auth, map[string]any{"id": "n1", "kind": "text", "chat_id": grp, "thread_id": 7, "text": "[c3:abc123] shipped"})
	eqs(t, c, 200, "publish")
	eqs(t, []any{j["duplicate"], j["topic"], j["surface"]}, []any{false, "done", "group"}, "item")
	_, j = f.req("POST", baseRoute+"/feed/publish", auth, map[string]any{"id": "n1", "kind": "text", "text": "again"})
	eqs(t, j["duplicate"], true, "the same id again")
	_, j = f.req("POST", baseRoute+"/feed/publish", auth, map[string]any{"publish_id": "n3", "kind": "text", "text": "by publish_id"})
	eqs(t, j["id"], "n3", "publish_id is the id")
}

func TestTheFeedTokenReadsTheFeedWithTopicsOnTheMeshHeaderAndThePublicHeaderOtherRoutesStayShut(t *testing.T) {
	f := feedFixture(t, okMode())
	f.req("POST", baseRoute+"/feed/publish", auth, map[string]any{"id": "n1", "kind": "text", "chat_id": grp, "thread_id": 7, "text": "x"})
	for _, h := range []map[string]string{feedH, feedPublicH} {
		_, j := f.req("GET", baseRoute+"/feed?after=0", h, nil)
		eqs(t, j["ok"], true, "ok")
		found := false
		for _, i := range j["items"].([]any) {
			if m := asMap(i); m["id"] == "n1" && m["topic"] == "done" {
				found = true
			}
		}
		if !found {
			t.Fatal("n1 not in the feed")
		}
		var keys []string
		for _, tp := range j["topics"].([]any) {
			keys = append(keys, asMap(tp)["key"].(string))
		}
		eqs(t, keys, []string{"summary", "questions", "approvals", "running", "waiting", "done"}, "topics")
	}
	for _, r := range []struct {
		p string
		b any
	}{{"/send", map[string]any{"text": "x"}}, {"/publish", map[string]any{"nonce": "n"}}, {"/polls/register", map[string]any{"poll_id": "p"}}, {"/claim", map[string]any{}}} {
		c, _ := f.req("POST", baseRoute+r.p, feedH, r.b)
		eqs(t, c, 403, r.p)
	}
	c, _ := f.req("GET", baseRoute+"/poll?wait=0", feedH, nil)
	eqs(t, c, 403, "/poll")
	c, _ = f.req("GET", baseRoute+"/feed?token="+feedTok, nil, nil)
	eqs(t, c, 401, "never accepted in a URL")
}

func TestPollItemCloudSIAnswersItTheItemShowsTheChoiceAndSessionsGetACloudchatPollAnswerFromCloudSI(t *testing.T) {
	f := feedFixture(t, okMode())
	f.req("POST", baseRoute+"/feed/publish", auth, map[string]any{"id": "poll1", "kind": "poll", "chat_id": grp, "thread_id": 27, "question": "[c3:abc123] Deploy api?",
		"options": []string{"Approve", "Deny", "Later"}, "telegram_poll_id": "TG1"})
	head := f.rl.Cursor()
	_, r := f.req("POST", baseRoute+"/feed/answer", feedH, map[string]any{"poll_id": "poll1", "option_ids": []int{0}})
	eqs(t, r["chosen"], []any{float64(0)}, "chosen")
	evs := eventsSince(f, head, "cloudchat.poll_answer")
	if len(evs) != 1 {
		t.Fatalf("events: %v", evs)
	}
	ev := evs[0]
	eqs(t, []any{ev["source"], ev["options"], ev["question"], ev["thread_id"]}, []any{"cloud-si", []any{"Approve"}, "[c3:abc123] Deploy api?", "27"}, "event")
	it, _ := f.srv.Feed.Get("poll1")
	eqs(t, it.Poll.Chosen, []int{0}, "feed choice")
	c, _ := f.req("POST", baseRoute+"/feed/answer", feedH, map[string]any{"poll_id": "nope", "option_ids": []int{0}})
	eqs(t, c, 404, "unknown poll")
	// a Telegram vote on the linked poll updates the feed item too
	f.rl.RegisterPoll(jsonObj(map[string]any{"poll_id": "TG1", "chat_id": grp, "thread_id": 27, "message_id": 70, "question": "q", "options": []string{"Approve", "Deny", "Later"}}))
	f.rl.IngestUpdate(jsonObj(map[string]any{"update_id": 5, "poll_answer": map[string]any{"poll_id": "TG1", "option_ids": []int{1}, "user": map[string]any{"id": 42}}}), "A")
	it, _ = f.srv.Feed.Get("poll1")
	eqs(t, it.Poll.Chosen, []int{1}, "choice after the Telegram vote")
}

func TestTheOwnerWritesInCloudSIAFeedItemAndAnOwnerMessageForTheSessionsAReplyRoutesByTheTag(t *testing.T) {
	f := feedFixture(t, okMode())
	head := f.rl.Cursor()
	f.req("POST", baseRoute+"/feed/publish", auth, map[string]any{"id": "q1", "kind": "text", "chat_id": grp, "thread_id": 5, "text": "[c3:abc123] which stack?"})
	_, r := f.req("POST", baseRoute+"/feed/send", feedH, map[string]any{"text": "the new one", "reply_to": "q1"})
	evs := eventsSince(f, head, "telegram.message")
	if len(evs) != 1 {
		t.Fatalf("events: %v", evs)
	}
	ev := evs[0]
	eqs(t, []any{ev["source"], ev["text"], ev["thread_id"], asMap(ev["from"])["id"]}, []any{"cloud-si", "the new one", "5", "42"}, "owner event")
	rt := asMap(asMap(asMap(ev["update"])["message"])["reply_to_message"])["text"]
	if !strings.Contains(fmt.Sprint(rt), "[c3:abc123]") {
		t.Fatalf("reply_to_message text: %v", rt)
	}
	it, _ := f.srv.Feed.Get(r["id"].(string))
	eqs(t, []any{it.Kind, it.From, it.ReplyTo}, []any{"owner", "me", "q1"}, "owner item")
	c, _ := f.req("POST", baseRoute+"/feed/send", feedH, map[string]any{"text": "  "})
	eqs(t, c, 400, "blank text")
}

func TestTheOwnerWritesToAGroupTopicByItsKeyNoChatIDNeededTheGroupIsLearnedFromTheFeed(t *testing.T) {
	f := feedFixture(t, okMode())
	c, _ := f.req("POST", baseRoute+"/feed/send", feedH, map[string]any{"text": "status?", "topic": "running"})
	eqs(t, c, 409, "the group is not known yet")
	f.req("POST", baseRoute+"/feed/publish", auth, map[string]any{"id": "learn1", "kind": "text", "chat_id": grp, "thread_id": 6, "text": "x"})
	head := f.rl.Cursor()
	_, r := f.req("POST", baseRoute+"/feed/send", feedH, map[string]any{"text": "status?", "topic": "running"})
	it, _ := f.srv.Feed.Get(r["id"].(string))
	eqs(t, []any{it.Surface, it.ChatID, it.ThreadID, str(it.Topic)}, []any{"group", grp, 6, "running"}, "topic by key")
	eqs(t, eventsSince(f, head, "telegram.message")[0]["thread_id"], "6", "thread on the event")
	_, r = f.req("POST", baseRoute+"/feed/send", feedH, map[string]any{"text": "x", "topic": "topic-99"})
	it, _ = f.srv.Feed.Get(r["id"].(string))
	eqs(t, it.ThreadID, 99, "topic-99")
	_, r = f.req("POST", baseRoute+"/feed/send", feedH, map[string]any{"text": "dm"})
	it, _ = f.srv.Feed.Get(r["id"].(string))
	eqs(t, it.Surface, "dm", "no topic is the DM")
}

func TestTheOwnerReactsToAnItemAndTakesItBackTheItemMovesToTheHead(t *testing.T) {
	f := feedFixture(t, okMode())
	f.req("POST", baseRoute+"/feed/publish", auth, map[string]any{"id": "r1", "kind": "text", "text": "react to me"})
	f.req("POST", baseRoute+"/feed/publish", auth, map[string]any{"id": "r2", "kind": "text", "text": "later"})
	_, a := f.req("POST", baseRoute+"/feed/react", feedH, map[string]any{"id": "r1", "emoji": "thumbsup"})
	eqs(t, a["reactions"], []any{"thumbsup"}, "added")
	all := f.srv.Feed.Since(0, 100)
	eqs(t, all[len(all)-1].ID, "r1", "moved to the head")
	_, a = f.req("POST", baseRoute+"/feed/react", feedH, map[string]any{"id": "r1", "emoji": "tada"})
	eqs(t, a["reactions"], []any{"thumbsup", "tada"}, "two")
	_, a = f.req("POST", baseRoute+"/feed/react", feedH, map[string]any{"id": "r1", "emoji": "thumbsup", "on": false})
	eqs(t, a["reactions"], []any{"tada"}, "taken back")
	c, _ := f.req("POST", baseRoute+"/feed/react", feedH, map[string]any{"id": "r1", "emoji": "No Way!"})
	eqs(t, c, 404, "bad emoji")
	c, _ = f.req("POST", baseRoute+"/feed/react", feedH, map[string]any{"id": "nope", "emoji": "tada"})
	eqs(t, c, 404, "unknown item")
}

func TestFilesPublishRawBytesTheFeedTokenDownloadsThemAsAnAttachment(t *testing.T) {
	f := feedFixture(t, okMode())
	q := url.Values{"id": {"file1"}, "chat_id": {grp}, "thread_id": {"5"}, "filename": {"details.md"}, "mime": {"text/markdown"}, "caption": {base64.StdEncoding.EncodeToString([]byte("details"))}}
	c, _, _ := f.reqRaw("POST", baseRoute+"/feed/publish/file?"+q.Encode(), auth, []byte("# plan"))
	eqs(t, c, 200, "publish file")
	it, _ := f.srv.Feed.Get("file1")
	fm := it.FileMap()
	eqs(t, []any{fm["name"], fm["size"], it.Text, str(it.Topic)}, []any{"details.md", 6, "details", "questions"}, "file item")
	c, h, body := f.reqRaw("GET", baseRoute+"/feed/file/file1", feedH, nil)
	eqs(t, c, 200, "download")
	eqs(t, string(body), "# plan", "bytes")
	if !strings.Contains(h.Get("Content-Disposition"), "attachment") || h.Get("X-Content-Type-Options") != "nosniff" || h.Get("Content-Type") != "text/markdown" {
		t.Fatalf("headers: %v", h)
	}
	c, _, _ = f.reqRaw("GET", baseRoute+"/feed/file/nope", feedH, nil)
	eqs(t, c, 404, "unknown file")
	c, _, _ = f.reqRaw("GET", baseRoute+"/feed/file/file1", nil, nil)
	eqs(t, c, 401, "no token")
	c, _, _ = f.reqRaw("GET", baseRoute+"/feed/file/file1", readH, nil)
	eqs(t, c, 403, "the read token has no files")
}

func TestTheOwnerSendsAnAttachmentFromCloudSIOwnerFileItemDownloadableOneOwnerMessageForTheSessions(t *testing.T) {
	f := feedFixture(t, okMode())
	f.req("POST", baseRoute+"/feed/publish", auth, map[string]any{"id": "learn", "kind": "text", "chat_id": grp, "thread_id": 5, "text": "x"})
	head := f.rl.Cursor()
	q := url.Values{"id": {"of1"}, "topic": {"questions"}, "filename": {"../plan.txt"}, "mime": {"text/plain"}, "caption": {base64.StdEncoding.EncodeToString([]byte("see this"))}}
	post := func(qq url.Values, h map[string]string, b []byte) (int, map[string]any) {
		c, _, raw := f.reqRaw("POST", baseRoute+"/feed/send/file?"+qq.Encode(), h, b)
		var j map[string]any
		_ = json.Unmarshal(raw, &j)
		return c, j
	}
	c, _ := post(q, feedH, []byte("owner bytes"))
	eqs(t, c, 200, "upload")
	it, _ := f.srv.Feed.Get("of1")
	fm := it.FileMap()
	eqs(t, []any{it.Kind, it.From, it.Surface, str(it.Topic), fm["size"], fm["name"], it.Text}, []any{"owner", "me", "group", "questions", 11, ".._plan.txt", "see this"}, "owner file item")
	_, _, body := f.reqRaw("GET", baseRoute+"/feed/file/of1", feedH, nil)
	eqs(t, string(body), "owner bytes", "download")
	evs := eventsSince(f, head, "telegram.message")
	var mine []map[string]any
	for _, e := range evs {
		if e["source"] == "cloud-si" {
			mine = append(mine, e)
		}
	}
	eqs(t, len(mine), 1, "one owner message")
	eqs(t, mine[0]["text"], "[attachment .._plan.txt, text/plain, 11 bytes, feed file of1] see this", "text names the file")
	eqs(t, mine[0]["thread_id"], "5", "thread")
	// the same id again is a no-op; an empty body, no token and the read token are refused
	_, d := post(q, feedH, []byte("owner bytes"))
	eqs(t, d["duplicate"], true, "duplicate")
	n := 0
	for _, e := range eventsSince(f, head, "telegram.message") {
		if e["source"] == "cloud-si" {
			n++
		}
	}
	eqs(t, n, 1, "no second event")
	c, _ = post(url.Values{"id": {"of2"}}, feedH, nil)
	eqs(t, c, 400, "empty")
	c, _ = post(q, nil, []byte("x"))
	eqs(t, c, 401, "no token")
	c, _ = post(q, readH, []byte("x"))
	eqs(t, c, 403, "read token")
	c, _ = post(url.Values{"id": {"of3"}}, feedH, bytes.Repeat([]byte{'a'}, MaxFile+1))
	eqs(t, c, 413, "over the cap")
	if _, ok := f.srv.Feed.Get("of3"); ok {
		t.Fatal("an oversize upload was stored")
	}
	// a DM upload (no topic) and a reply target
	c, j := post(url.Values{"id": {"of4"}, "filename": {"a.bin"}, "reply_to": {"learn"}}, feedH, []byte{1, 2, 3})
	eqs(t, c, 200, "dm upload with reply_to")
	it, _ = f.srv.Feed.Get("of4")
	eqs(t, []any{it.ReplyTo, it.Surface}, []any{"learn", "group"}, "reply target decides the chat")
	_ = j
}

func TestLongPollFeedWaitsAndWakesOnANewItem(t *testing.T) {
	f := feedFixture(t, okMode())
	head := f.srv.Feed.Cursor()
	t0 := time.Now()
	ch := make(chan map[string]any)
	go func() {
		_, j := f.req("GET", fmt.Sprintf("%s/feed?after=%d&wait=20", baseRoute, head), feedH, nil)
		ch <- j
	}()
	time.Sleep(40 * time.Millisecond)
	f.req("POST", baseRoute+"/feed/publish", auth, map[string]any{"id": fmt.Sprintf("lp-%d", head), "kind": "text", "text": "wake"})
	j := <-ch
	eqs(t, asMap(j["items"].([]any)[0])["id"], fmt.Sprintf("lp-%d", head), "woken item")
	if time.Since(t0) > 2*time.Second {
		t.Fatal("slow wake")
	}
}

func TestPlantedDefectCloudChatDown503HangMustNotStopTelegramOrTheFeedOnSend(t *testing.T) {
	mode := "ok"
	f := feedFixture(t, &mode)
	for _, m := range []string{"503", "hang"} {
		mode = m
		before := f.srv.Feed.Len()
		callsBefore := len(f.calls())
		t0 := time.Now()
		c, _ := f.req("POST", baseRoute+"/send", auth, map[string]any{"chat_id": grp, "thread_id": 6, "text": "[c3:abc123] running " + m})
		eqs(t, c, 200, "telegram still sent with cloud chat "+m)
		if time.Since(t0) > 2500*time.Millisecond {
			t.Fatal("held by the mirror")
		}
		eqs(t, len(f.calls())-callsBefore, 1, "one sendMessage")
		added := f.srv.Feed.Since(0, 5000)[before:]
		eqs(t, len(added), 1, "the feed took it")
		eqs(t, []any{str(added[0].Topic), added[0].Text}, []any{"running", "[c3:abc123] running " + m}, "feed item")
	}
}

func TestTelegramDownMustNotStopTheFeedSend502AndTheFeedStillHasTheMessage(t *testing.T) {
	f := feedFixture(t, okMode())
	f.set(func() { f.tgDown = true })
	before := f.srv.Feed.Len()
	c, _ := f.req("POST", baseRoute+"/send", auth, map[string]any{"chat_id": grp, "thread_id": 7, "text": "done while telegram is down"})
	eqs(t, c, 502, "send status")
	eqs(t, f.srv.Feed.Len(), before+1, "feed item added")
}

func TestFeedStatusRelayTokenOnlyReportsFeedAndFCMStateWithoutAnySecretHealthKeepsItsShape(t *testing.T) {
	f := feedFixture(t, okMode())
	c, _ := f.req("GET", baseRoute+"/feed/status", feedH, nil)
	eqs(t, c, 403, "feed token")
	_, h := f.req("GET", baseRoute+"/health", nil, nil)
	if _, has := h["feed"]; has {
		t.Fatal("feed in /health")
	}
	if _, has := h["fcm"]; has {
		t.Fatal("fcm in /health")
	}
	f.req("POST", baseRoute+"/feed/publish", auth, map[string]any{"id": "s1", "kind": "text", "text": "x"})
	_, j := f.req("GET", baseRoute+"/feed/status", auth, nil)
	eqs(t, j["feedTokenConfigured"], true, "feed token configured")
	eqs(t, asMap(j["fcm"])["state"], "unconfigured", "fcm state")
	if asMap(j["feed"])["items"].(float64) < 1 {
		t.Fatal("no items")
	}
	b, _ := json.Marshal(j)
	if strings.Contains(string(b), feedTok) {
		t.Fatal("the feed token is in /feed/status")
	}
}

func TestTheCloudChatBridgeBearerIsGoodForThePollAnswerRouteOnly(t *testing.T) {
	f := feedFixture(t, okMode())
	pub := map[string]string{"Authorization": "Bearer " + pubTok}
	c, _ := f.req("POST", baseRoute+"/cloudchat/poll_answer", pub, map[string]any{"poll_id": "H1", "option_ids": []int{0}})
	eqs(t, c, 200, "answer route")
	c, _ = f.req("POST", baseRoute+"/polls/register", pub, map[string]any{"poll_id": "H9"})
	eqs(t, c, 401, "register")
	c, _ = f.req("POST", baseRoute+"/send", pub, map[string]any{"text": "x"})
	eqs(t, c, 401, "send")
	c, _ = f.req("POST", baseRoute+"/cloudchat/poll_answer", map[string]string{"Authorization": "Bearer wrong"}, map[string]any{"poll_id": "H1", "option_ids": []int{0}})
	eqs(t, c, 401, "wrong bearer")
}
