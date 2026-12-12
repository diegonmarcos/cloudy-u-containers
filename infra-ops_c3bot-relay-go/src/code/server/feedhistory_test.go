package server

// Port of test/feedhistory.test.js (#2103 server halves): P3 the `before` cursor (older history), P4 one read mark per
// chat (monotonic, persisted), P8 feed search. Unit (Feed) and HTTP (the fixture's real server). The feed token may call
// them, the read token may not.

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func fillFeed(t *testing.T, f *Feed, n int) {
	for i := 1; i <= n; i++ {
		if _, _, err := f.Add(map[string]any{"id": fmt.Sprintf("m%d", i), "kind": "text", "text": fmt.Sprintf("message %d", i)}); err != nil {
			t.Fatal(err)
		}
	}
}

func seqs(items []Item) []int64 {
	out := []int64{}
	for _, it := range items {
		out = append(out, it.Seq)
	}
	return out
}

func itemIDs(items []Item) []string {
	out := []string{}
	for _, it := range items {
		out = append(out, it.ID)
	}
	return out
}

func TestFeedBeforeIsThePageJustOlderThanTheCursorOldestFirstWithMore(t *testing.T) {
	f := NewFeed(FeedOptions{DMChat: "4242"})
	fillFeed(t, f, 10)
	p1, more := f.Before(11, 4)
	eqs(t, seqs(p1), []int64{7, 8, 9, 10}, "page 1")
	eqs(t, more, true, "more 1")
	p2, more := f.Before(float64(p1[0].Seq), 4)
	eqs(t, seqs(p2), []int64{3, 4, 5, 6}, "page 2")
	eqs(t, more, true, "more 2")
	p3, more := f.Before(3, 4)
	eqs(t, seqs(p3), []int64{1, 2}, "page 3")
	eqs(t, more, false, "more 3")
	p4, _ := f.Before(1, 4)
	eqs(t, len(p4), 0, "nothing before 1")
}

func TestFeedSearchIsCaseInsensitiveOverTextPollAndFileNameNewestFirst(t *testing.T) {
	f := NewFeed(FeedOptions{DMChat: "4242"})
	_, _, _ = f.Add(map[string]any{"id": "a", "kind": "text", "text": "Deploy GREEN on oci-apps"})
	_, _, _ = f.Add(map[string]any{"id": "b", "kind": "poll", "question": "Ship it?", "options": []any{"deploy now", "later"}})
	_, _, _ = f.Add(map[string]any{"id": "c", "kind": "file", "text": "", "file": map[string]any{"name": "deploy-report.pdf", "mime": "application/pdf", "size": 3.0}})
	_, _, _ = f.Add(map[string]any{"id": "d", "kind": "text", "text": "unrelated"})
	eqs(t, itemIDs(f.Search("deploy", 50)), []string{"c", "b", "a"}, "all")
	eqs(t, itemIDs(f.Search("DEPLOY", 2)), []string{"c", "b"}, "limited")
	eqs(t, len(f.Search("   ", 50)), 0, "blank")
	eqs(t, len(f.Search("nothing-matches", 50)), 0, "none")
}

func TestFeedReadMarkIsOnePerChatMonotonicAndPersisted(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "feed.json")
	f := NewFeed(FeedOptions{DMChat: "4242", StatePath: path, SaveDelay: time.Millisecond})
	fillFeed(t, f, 5)
	k, s, ch, err := f.MarkRead("", nil, 3.0)
	eqs(t, []any{k, s, ch, err == nil}, []any{"4242:", int64(3), true, true}, "dm")
	k, s, ch, _ = f.MarkRead("4242", jsUndef{}, 2.0)
	eqs(t, []any{k, s, ch}, []any{"4242:", int64(3), false}, "never moves back")
	k, _, _, _ = f.MarkRead(grp, 1.0, 4.0)
	eqs(t, k, grp+":", "General is no thread")
	k, _, _, _ = f.MarkRead(grp, 5.0, 5.0)
	eqs(t, k, grp+":5", "topic thread")
	if _, _, _, err := f.MarkRead("", nil, 99.0); err == nil {
		t.Fatal("seq past head accepted")
	}
	if _, _, _, err := f.MarkRead("", nil, jsUndef{}); err == nil {
		t.Fatal("missing seq accepted")
	}
	f.Flush()
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var j struct {
		Reads map[string]int64 `json:"reads"`
	}
	_ = json.Unmarshal(b, &j)
	want := map[string]int64{"4242:": 3, grp + ":": 4, grp + ":5": 5}
	eqs(t, j.Reads, want, "persisted")
	eqs(t, NewFeed(FeedOptions{DMChat: "4242", StatePath: path}).Reads(), want, "reloaded after a restart")
}

func TestFeedHistorySearchAndReadOverHTTPWithTheFeedTokenReadTokenRefused(t *testing.T) {
	f := feedFixture(t, okMode())
	for i := 1; i <= 6; i++ {
		f.req("POST", baseRoute+"/feed/publish", auth, map[string]any{"id": fmt.Sprintf("h%d", i), "kind": "text", "text": fmt.Sprintf("history %d", i)})
	}
	head := f.srv.Feed.Cursor()
	_, j := f.req("GET", fmt.Sprintf("%s/feed?before=%d&limit=4", baseRoute, head+1), feedH, nil)
	eqs(t, j["ok"], true, "ok")
	eqs(t, j["more"], true, "more")
	items := j["items"].([]any)
	eqs(t, len(items), 4, "page size")
	eqs(t, asMap(items[0])["seq"], float64(head-3), "oldest first")
	eqs(t, j["cursor"], float64(head-3), "cursor is the oldest seq")

	f.req("POST", baseRoute+"/feed/publish", auth, map[string]any{"id": "s1", "kind": "text", "text": "the Quarterly report is ready"})
	_, j = f.req("GET", baseRoute+"/feed/search?q=quarterly", feedH, nil)
	eqs(t, len(j["items"].([]any)), 1, "search hit")
	c, _ := f.req("GET", baseRoute+"/feed/search?q=", feedH, nil)
	eqs(t, c, 400, "q required")

	head = f.srv.Feed.Cursor()
	_, j = f.req("POST", baseRoute+"/feed/read", feedH, map[string]any{"chat_id": grp, "thread_id": 3, "seq": head})
	eqs(t, []any{j["ok"], j["key"], j["seq"], j["changed"]}, []any{true, grp + ":3", float64(head), true}, "mark")
	_, j = f.req("POST", baseRoute+"/feed/read", feedH, map[string]any{"chat_id": grp, "thread_id": 3, "seq": 1})
	eqs(t, j["seq"], float64(head), "monotonic")
	_, j = f.req("GET", baseRoute+"/feed/read", feedH, nil)
	eqs(t, asMap(j["marks"])[grp+":3"], float64(head), "listed")
	c, _ = f.req("POST", baseRoute+"/feed/read", feedH, map[string]any{"chat_id": grp, "seq": head + 100})
	eqs(t, c, 400, "seq past head")

	for _, r := range []struct {
		m, p string
		b    any
	}{{"GET", "/feed?before=5", nil}, {"GET", "/feed/search?q=x", nil}, {"GET", "/feed/read", nil}, {"POST", "/feed/read", map[string]any{"seq": 0}}} {
		c, _ := f.req(r.m, baseRoute+r.p, readH, r.b)
		eqs(t, c, 403, "read token "+r.p)
		c, _ = f.req(r.m, baseRoute+r.p, auth, r.b)
		eqs(t, c, 200, "relay token "+r.p)
	}
}
