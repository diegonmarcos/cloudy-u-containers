package server

// Port of test/feed.test.js (#2092 P2): the C3 Bot feed store. Pure store tests: ids, topics, idempotence, polls and votes,
// cursor and long wait, files, restart.

import (
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"
)

const groupChat, dmChat = "-100777", "4242" // any ids: the feed spells none (guard chat-id-literal)

func mkFeed(o FeedOptions) *Feed {
	o.DMChat = dmChat
	return NewFeed(o)
}

func must(t *testing.T) func(Item, bool, error) Item {
	return func(it Item, dup bool, err error) Item {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
		return it
	}
}

func ids(items []Item) []string {
	out := []string{}
	for _, i := range items {
		out = append(out, i.ID)
	}
	return out
}

func str(p *string) string {
	if p == nil {
		return "<nil>"
	}
	return *p
}

func TestSixTopicsAreDeclaredInTheOwnerOrderWithTheirThreadIDs(t *testing.T) {
	var got []string
	for _, tp := range Topics {
		th := "null"
		if tp.Thread != nil {
			th = fmtNum(*tp.Thread)
		}
		got = append(got, tp.Key+":"+th)
	}
	eqs(t, got, []string{"summary:null", "questions:5", "approvals:27", "running:6", "waiting:2", "done:7"}, "topics")
	eqs(t, topicOf(nil).Key, "summary", "nil")
	one := 1.0
	eqs(t, topicOf(&one).Key, "summary", "1")
	n27, n99 := 27.0, 99.0
	eqs(t, topicOf(&n27).Key, "approvals", "27")
	eqs(t, topicOf(&n99).Key, "topic-99", "99")
}

func TestAGroupMessageCarriesChatThreadAndTopicADMHasNoTopic(t *testing.T) {
	f := mkFeed(FeedOptions{})
	m := must(t)
	g := m(f.Add(map[string]any{"id": "a1", "kind": "text", "chat_id": groupChat, "thread_id": 6.0, "text": "[c3:abc123] building"}))
	eqs(t, []any{g.Surface, g.ChatID, g.ThreadID, str(g.Topic), str(g.TopicLabel), g.From}, []any{"group", groupChat, 6.0, "running", "Running", "c3-bot"}, "group item")
	d := m(f.Add(map[string]any{"id": "a2", "kind": "text", "chat_id": dmChat, "thread_id": 6.0, "text": "hi"}))
	eqs(t, []any{d.Surface, d.ThreadID, str(d.Topic)}, []any{"dm", nil, "<nil>"}, "dm item")
	eqs(t, m(f.Add(map[string]any{"id": "a3", "kind": "text", "text": "default chat is the DM"})).Surface, "dm", "default is the DM")
	eqs(t, str(m(f.Add(map[string]any{"id": "a4", "kind": "text", "chat_id": groupChat, "text": "general"})).Topic), "summary", "general")
}

func TestTheGroupChatIsLearnedFromTheFirstGroupItemNeverSpelledAGivenOneIsKept(t *testing.T) {
	f := mkFeed(FeedOptions{})
	eqs(t, f.GroupChat(), "", "unknown")
	_, _, _ = f.Add(map[string]any{"id": "g", "kind": "text", "chat_id": "-100999", "text": "x"})
	eqs(t, f.GroupChat(), "-100999", "learned")
	_, _, _ = f.Add(map[string]any{"id": "h", "kind": "text", "chat_id": "-100111", "text": "y"})
	eqs(t, f.GroupChat(), "-100999", "first wins")
	eqs(t, mkFeed(FeedOptions{GroupChat: "-1005"}).GroupChat(), "-1005", "given")
	eqs(t, mkFeed(FeedOptions{}).SurfaceOf(dmChat), "dm", "surface of the DM chat")
}

func TestTheSamePublishIDIsADuplicateAndChangesNothingABadIDIsRefused(t *testing.T) {
	f := mkFeed(FeedOptions{})
	a, _, _ := f.Add(map[string]any{"id": "x", "kind": "text", "text": "one"})
	b, dup, _ := f.Add(map[string]any{"id": "x", "kind": "text", "text": "two"})
	eqs(t, dup, true, "duplicate")
	eqs(t, b.Text, "one", "stored text kept")
	eqs(t, f.Len(), 1, "one item")
	for _, bad := range []any{"", "a b", nil, strings.Repeat("a", 81)} {
		_, _, err := f.Add(map[string]any{"id": bad, "kind": "text"})
		if err == nil || !strings.Contains(err.Error(), "id") {
			t.Fatalf("bad id %v accepted: %v", bad, err)
		}
		eqs(t, status(err), 400, "bad id status")
	}
	eqs(t, a.Seq, 1, "first seq")
}

func TestAPollItemKeepsQuestionOptionsAndTheTelegramPollLinkAVoteMovesItToTheHead(t *testing.T) {
	f := mkFeed(FeedOptions{})
	_, _, _ = f.Add(map[string]any{"id": "p1", "kind": "poll", "chat_id": groupChat, "thread_id": 27.0, "question": "[c3:abc123] Deploy?",
		"options": []any{"Approve", "Deny", "Later"}, "multiple": false, "telegram_poll_id": "TG9"})
	_, _, _ = f.Add(map[string]any{"id": "t1", "kind": "text", "text": "after"})
	it, err := f.ApplyAnswer("TG9", nil, []any{1.0})
	if err != nil || it == nil {
		t.Fatalf("answer: %v %v", it, err)
	}
	eqs(t, it.Poll.Chosen, []int{1}, "chosen")
	eqs(t, it.Rev, 2, "rev")
	eqs(t, ids(f.Since(0, 100)), []string{"t1", "p1"}, "the changed poll is the newest item")
	it, _ = f.ApplyAnswer("p1", nil, []any{0.0, 0.0, 7.0, -1.0, "x"})
	eqs(t, len(it.Poll.Chosen), 1, "out of range and repeated ids are dropped")
	it, _ = f.ApplyAnswer("p1", nil, []any{})
	eqs(t, it.Poll.Chosen, []int{}, "a retraction")
	if x, _ := f.ApplyAnswer("nope", nil, []any{0.0}); x != nil {
		t.Fatal("unknown poll answered")
	}
}

func TestSinceReturnsItemsAfterACursorAndWaitForWakesOnANewItem(t *testing.T) {
	f := mkFeed(FeedOptions{})
	_, _, _ = f.Add(map[string]any{"id": "a", "kind": "text", "text": "1"})
	eqs(t, len(f.Since(1, 100)), 0, "nothing after 1")
	t0 := time.Now()
	go func() {
		time.Sleep(30 * time.Millisecond)
		_, _, _ = f.Add(map[string]any{"id": "b", "kind": "text", "text": "2"})
	}()
	got, _ := f.WaitFor(1, 3*time.Second, 100, nil)
	eqs(t, ids(got), []string{"b"}, "woken by b")
	if time.Since(t0) > 1500*time.Millisecond {
		t.Fatal("wait did not wake promptly")
	}
	got, _ = f.WaitFor(2, 20*time.Millisecond, 100, nil)
	eqs(t, len(got), 0, "timeout is empty")
}

func TestTheRingIsBoundedAndOldItemsGo(t *testing.T) {
	f := mkFeed(FeedOptions{Max: 3})
	for i := 0; i < 5; i++ {
		_, _, _ = f.Add(map[string]any{"id": "m" + string(rune('0'+i)), "kind": "text", "text": "x"})
	}
	eqs(t, ids(f.Since(0, 100)), []string{"m2", "m3", "m4"}, "ring")
	if _, ok := f.Get("m0"); ok {
		t.Fatal("m0 still indexed")
	}
}

func TestASubscriberThatPanicsNeverBlocksTheFeedOrTheNextSubscriber(t *testing.T) {
	f := mkFeed(FeedOptions{})
	var seen []string
	f.Subscribe(func(Item) { panic("boom") })
	f.Subscribe(func(i Item) { seen = append(seen, i.ID) })
	_, _, _ = f.Add(map[string]any{"id": "z", "kind": "text", "text": "x"})
	eqs(t, seen, []string{"z"}, "second subscriber")
}

func TestFilesBytesAreStoredApartServedBackBoundedAndOversizeIsRefused(t *testing.T) {
	dir := t.TempDir()
	f := mkFeed(FeedOptions{StatePath: filepath.Join(dir, "feed.json"), MaxFiles: 2})
	r, _, err := f.AddFile(FileParams{ID: "f1", Bytes: []byte("hello"), Name: "../evil name.txt", Mime: "text/plain", Caption: "details", Chat: groupChat, Thread: 5.0})
	if err != nil {
		t.Fatal(err)
	}
	fm := r.FileMap()
	eqs(t, []any{r.Kind, fm["name"], fm["size"], str(r.Topic)}, []any{"file", ".._evil name.txt", 5, "questions"}, "file item")
	eqs(t, string(f.ReadFile("f1")), "hello", "bytes")
	if f.ReadFile("../feed.json") != nil {
		t.Fatal("a path is an id")
	}
	_, _, _ = f.AddFile(FileParams{ID: "f2", Bytes: []byte("2")})
	_, _, _ = f.AddFile(FileParams{ID: "f3", Bytes: []byte("3")})
	old, _ := f.Get("f1")
	eqs(t, old.FileMap()["expired"], true, "f1 expired")
	if _, err := os.Stat(filepath.Join(dir, "feed-files", "f1")); err == nil {
		t.Fatal("f1 bytes still on disk")
	}
	_, _, err = f.AddFile(FileParams{ID: "big", Bytes: make([]byte, MaxFile+1)})
	if err == nil || status(err) != 413 || !strings.Contains(err.Error(), "over") {
		t.Fatalf("oversize: %v", err)
	}
}

func TestTheFeedSurvivesARestartItemsCursorPollChoice(t *testing.T) {
	p := filepath.Join(t.TempDir(), "feed.json")
	a := mkFeed(FeedOptions{StatePath: p})
	_, _, _ = a.Add(map[string]any{"id": "p1", "kind": "poll", "question": "q", "options": []any{"a", "b"}})
	_, _ = a.ApplyAnswer("p1", nil, []any{1.0})
	a.Flush()
	b := mkFeed(FeedOptions{StatePath: p})
	eqs(t, b.Persist().Loaded, true, "loaded")
	eqs(t, b.Cursor(), a.Cursor(), "cursor")
	it, _ := b.Get("p1")
	if !reflect.DeepEqual(it.Poll.Chosen, []int{1}) {
		t.Fatalf("choice lost: %v", it.Poll.Chosen)
	}
	n, _, _ := b.Add(map[string]any{"id": "n", "kind": "text", "text": "x"})
	eqs(t, n.Seq, a.Cursor()+1, "next seq continues")
}

// react is the owner's reaction (reactor "me"); a refusal is nil.
func react(f *Feed, id string, emoji any, on bool) *Item {
	it, err := f.React(id, emoji, on, "me")
	if err != nil {
		return nil
	}
	return it
}

// #2103 P6: the emoji must be a name string. A body without one (undefined), a number or null is refused, as in the Node
// relay; the string "undefined" is an ordinary valid name.
func TestAReactionWithoutAnEmojiNameStringIsRefused(t *testing.T) {
	f := mkFeed(FeedOptions{})
	_, _, _ = f.Add(map[string]any{"id": "u1", "kind": "text", "text": "react"})
	for _, e := range []any{jsUndef{}, nil, json.Number("7"), true} {
		if react(f, "u1", e, true) != nil {
			t.Fatalf("emoji %#v accepted", e)
		}
	}
	a := react(f, "u1", "undefined", true)
	b, _ := json.Marshal(*a.Reactions)
	eqs(t, string(b), `["undefined"]`, "the string undefined is a name")
}

func TestAReactionIsASetOfNamesTakenBackAndMovesTheItemToTheHead(t *testing.T) {
	f := mkFeed(FeedOptions{})
	_, _, _ = f.Add(map[string]any{"id": "r1", "kind": "text", "text": "react"})
	_, _, _ = f.Add(map[string]any{"id": "r2", "kind": "text", "text": "later"})
	a := react(f, "r1", "thumbsup", true)
	eqs(t, *a.Reactions, []string{"thumbsup"}, "added")
	eqs(t, ids(f.Since(0, 100)), []string{"r2", "r1"}, "moved to the head")
	eqs(t, *react(f, "r1", "tada", true).Reactions, []string{"thumbsup", "tada"}, "two")
	eqs(t, *react(f, "r1", "thumbsup", false).Reactions, []string{"tada"}, "taken back")
	eqs(t, *react(f, "r1", "tada", false).Reactions, []string{}, "empty set stays an array")
	if react(f, "r1", "No Way!", true) != nil || react(f, "nope", "tada", true) != nil {
		t.Fatal("bad emoji or unknown id accepted")
	}
}

// The state file has the shape the Node relay writes ({v, seq, items}), so one implementation can load the other's feed.
func TestTheStateFileLoadsWhatTheNodeRelayWrote(t *testing.T) {
	p := filepath.Join(t.TempDir(), "feed.json")
	node := `{"v":1,"seq":9,"items":[{"seq":4,"id":"n1","ts":1700000000000,"rev":1,"kind":"text","surface":"group","chat_id":"-100777","thread_id":6,"topic":"running","topic_label":"Running","from":"c3-bot","text":"hi"},` +
		`{"seq":9,"id":"n2","ts":1700000000001,"rev":2,"kind":"poll","surface":"dm","chat_id":"4242","thread_id":null,"topic":null,"topic_label":null,"from":"c3-bot","text":"q","poll":{"poll_id":"n2","telegram_poll_id":null,"question":"q","options":["a","b"],"multiple":false,"chosen":[1]},"reactions":["tada"]}]}`
	if err := os.WriteFile(p, []byte(node), 0o644); err != nil {
		t.Fatal(err)
	}
	f := mkFeed(FeedOptions{StatePath: p})
	eqs(t, f.Persist().Loaded, true, "loaded")
	eqs(t, f.Cursor(), 9, "cursor")
	eqs(t, f.GroupChat(), "-100777", "group chat learned from the loaded items")
	it, _ := f.Get("n2")
	eqs(t, it.Poll.Chosen, []int{1}, "choice")
	eqs(t, *it.Reactions, []string{"tada"}, "reactions")
	f.Flush()
	b, _ := os.ReadFile(p)
	if !strings.Contains(string(b), `"seq":9`) || !strings.Contains(string(b), `"thread_id":null`) {
		t.Fatalf("rewritten state lost fields: %s", b)
	}
}
