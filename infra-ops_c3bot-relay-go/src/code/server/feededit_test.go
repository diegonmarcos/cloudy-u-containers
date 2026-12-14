package server

// Port of test/feededit.test.js (#2103 P6 server half): edit (versions kept), delete (tombstone) and multi-reactor reactions,
// on the store and over HTTP. PLANTED DEFECTS: the owner editing a c3-bot message, the relay editing an owner message, an edit
// that loses the earlier text, a delete that removes the item or its file, a tombstone in search, a second reactor replacing
// the first, the feed token reacting as someone else.

import (
	"encoding/json"
	"net/url"
	"testing"
)

func TestEditKeepsEveryEarlierTextAndOnlyTheAuthorMayChange(t *testing.T) {
	f := mkFeed(FeedOptions{})
	_, _, _ = f.Add(map[string]any{"id": "own", "kind": "owner", "from": "me", "text": "first"})
	_, _, _ = f.Add(map[string]any{"id": "bot", "kind": "text", "text": "from the bot"})
	_, _, _ = f.Add(map[string]any{"id": "poll", "kind": "poll", "question": "q", "options": []any{"a"}})
	it, changed, err := f.Edit("own", "second", "owner")
	if err != nil || !changed || it.Text != "second" || it.Rev != 2 || it.EditedAt == nil {
		t.Fatalf("edit: %+v %v %v", it, changed, err)
	}
	it, _, _ = f.Edit("own", "third", "owner")
	var texts []string
	for _, v := range *it.Versions {
		texts = append(texts, v.Text)
	}
	eqs(t, texts, []string{"first", "second"}, "every earlier text kept")
	_, changed, _ = f.Edit("own", " third ", "owner")
	eqs(t, changed, false, "same text is no change")
	for _, c := range []struct {
		id, actor, text string
		code            int
	}{{"bot", "owner", "x", 403}, {"own", "relay", "x", 403}, {"poll", "relay", "x", 409}, {"nope", "owner", "x", 404}, {"own", "owner", "  ", 400}} {
		_, _, err := f.Edit(c.id, c.text, c.actor)
		if he, ok := err.(*httpErr); !ok || he.status != c.code {
			t.Fatalf("%s by %s: got %v want %d", c.id, c.actor, err, c.code)
		}
	}
	if _, ch, err := f.Edit("bot", "bot fixed", "relay"); err != nil || !ch {
		t.Fatalf("the relay edits the bot's item: %v", err)
	}
}

func TestDeleteIsATombstoneThatKeepsHistoryAndBytes(t *testing.T) {
	f := mkFeed(FeedOptions{})
	_, _, _ = f.Add(map[string]any{"id": "own", "kind": "owner", "from": "me", "text": "findme"})
	_, _, _ = f.AddFile(FileParams{ID: "file", Bytes: []byte("kept"), Name: "a.txt", Caption: "cap", Kind: "owner", From: "me"})
	it, changed, err := f.Remove("own", "owner")
	if err != nil || !changed || !it.Deleted || it.DeletedBy != "me" || it.Text != "" || (*it.Versions)[0].Text != "findme" {
		t.Fatalf("tombstone: %+v %v", it, err)
	}
	if _, ok := f.Get("own"); !ok {
		t.Fatal("hard-deleted")
	}
	eqs(t, len(f.Search("findme", 10)), 0, "a tombstone is never a search hit")
	_, changed, _ = f.Remove("own", "owner")
	eqs(t, changed, false, "twice is no change")
	if _, _, err := f.Edit("own", "back", "owner"); err == nil {
		t.Fatal("a tombstone was edited")
	}
	if _, err := f.React("own", "tada", true, "me"); err == nil {
		t.Fatal("a tombstone took a reaction")
	}
	fi, _, _ := f.Remove("file", "owner")
	eqs(t, fi.FileMap()["name"], "a.txt", "file metadata kept")
	eqs(t, fi.FileMap()["caption"], "", "caption moved into versions")
	eqs(t, string(f.ReadFile("file")), "kept", "bytes kept")
}

func TestReactionsAreMultiReactorAndAnOldNamesOnlyItemReadsAsTheOwners(t *testing.T) {
	f := mkFeed(FeedOptions{})
	_, _, _ = f.Add(map[string]any{"id": "r", "kind": "text", "text": "react"})
	_, _ = f.React("r", "thumbsup", true, "me")
	it, _ := f.React("r", "thumbsup", true, "c3:abc123")
	b, _ := json.Marshal(*it.Reactors)
	eqs(t, string(b), `[{"emoji":"thumbsup","by":["me","c3:abc123"]}]`, "two reactors on one emoji")
	it, _ = f.React("r", "thumbsup", false, "me")
	b, _ = json.Marshal(*it.Reactors)
	eqs(t, string(b), `[{"emoji":"thumbsup","by":["c3:abc123"]}]`, "each takes back only its own")
	if it, _ := f.React("r", "tada", true, "bad reactor!"); it != nil {
		t.Fatal("bad reactor accepted")
	}
	_, _, _ = f.Add(map[string]any{"id": "old", "kind": "text", "text": "old"})
	f.mu.Lock()
	names := []any{"heart", nil, "Bad"}
	f.byID["old"].Reactions = &names
	f.mu.Unlock()
	it, _ = f.React("old", "heart", true, "c3-bot")
	b, _ = json.Marshal(*it.Reactors)
	eqs(t, string(b), `[{"emoji":"heart","by":["me","c3-bot"]}]`, "names-only item = reacted by the owner")
}

func TestEditDeleteAndReactorsOverHTTP(t *testing.T) {
	f := feedFixture(t, okMode())
	full := map[string]string{"Authorization": "Bearer " + tok}
	c, _ := f.req("POST", baseRoute+"/feed/send", feedH, map[string]any{"text": "draft", "id": "own1"})
	eqs(t, c, 200, "send")
	head := f.rl.Cursor()
	c, j := f.req("POST", baseRoute+"/feed/edit", feedH, map[string]any{"id": "own1", "text": "final"})
	eqs(t, c, 200, "edit")
	eqs(t, j["changed"], true, "changed")
	ev := eventsSince(f, head, "feed.edit")
	if len(ev) != 1 || ev[0]["previous"] != "draft" || ev[0]["text"] != "final" || ev[0]["source"] != "cloud-si" {
		t.Fatalf("feed.edit event: %v", ev)
	}
	_, _ = f.req("POST", baseRoute+"/feed/publish", full, map[string]any{"id": "b1", "kind": "text", "text": "bot"})
	c, _ = f.req("POST", baseRoute+"/feed/edit", feedH, map[string]any{"id": "b1", "text": "hijack"})
	eqs(t, c, 403, "owner on a bot item")
	c, _ = f.req("POST", baseRoute+"/feed/delete", full, map[string]any{"id": "own1"})
	eqs(t, c, 403, "relay on an owner item")
	c, j = f.req("POST", baseRoute+"/feed/react", full, map[string]any{"id": "b1", "emoji": "eyes", "by": "c3:abc123"})
	eqs(t, c, 200, "session reacts")
	c, j = f.req("POST", baseRoute+"/feed/react", feedH, map[string]any{"id": "b1", "emoji": "eyes", "by": "c3:abc123"})
	b, _ := json.Marshal(j["reactors"])
	eqs(t, string(b), `[{"by":["c3:abc123","me"],"emoji":"eyes"}]`, "the feed token reacts as me whatever by says")
	q := url.Values{"id": {"of1"}, "filename": {"a.txt"}}
	c, _, _ = f.reqRaw("POST", baseRoute+"/feed/send/file?"+q.Encode(), feedH, []byte("bytes kept"))
	eqs(t, c, 200, "owner file")
	c, _ = f.req("POST", baseRoute+"/feed/delete", feedH, map[string]any{"id": "of1"})
	eqs(t, c, 200, "delete")
	c, _, _ = f.reqRaw("GET", baseRoute+"/feed/file/of1", feedH, nil)
	eqs(t, c, 410, "the feed token gets gone")
	c, _, body := f.reqRaw("GET", baseRoute+"/feed/file/of1", full, nil)
	eqs(t, c, 200, "the relay token still reads it")
	eqs(t, string(body), "bytes kept", "bytes")
	c, _ = f.req("POST", baseRoute+"/feed/edit", readH, map[string]any{"id": "own1", "text": "x"})
	eqs(t, c, 403, "read token")
}
