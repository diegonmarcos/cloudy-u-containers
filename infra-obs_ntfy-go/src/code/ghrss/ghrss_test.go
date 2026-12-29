package ghrss

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"ntfy-sidecars/ntfyc"
)

const sample = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <entry><id>1</id><title type="html">diegonmarcos pushed to main in diegonmarcos/cloudy-u-containers</title>
    <link type="text/html" rel="alternate" href="https://github.com/diegonmarcos/cloudy-u-containers/compare/a...b"/>
    <updated>2026-11-24T10:00:00Z</updated>
    <content type="html">&lt;div class="x"&gt;&lt;a href="u"&gt;fix &amp;amp; ship&lt;/a&gt;   it&lt;/div&gt;</content></entry>
  <entry><title>diegonmarcos opened a pull request</title><link href="https://github.com/o/r/pull/1"/></entry>
  <entry><link href="https://github.com/o/r"/></entry>
</feed>`

func TestParseAtom(t *testing.T) {
	es := ParseAtom(sample)
	if len(es) != 3 {
		t.Fatalf("%d entries", len(es))
	}
	if es[0].Title != "diegonmarcos pushed to main in diegonmarcos/cloudy-u-containers" || es[0].Content != "fix & ship it" {
		t.Fatalf("%+v", es[0])
	}
	if es[2].Title != "No title" || es[2].ID != md5hex12("") {
		t.Fatalf("missing title: %+v", es[2])
	}
	if ParseAtom("<feed") != nil {
		t.Fatal("malformed XML yields nothing")
	}
}

// #2243 two pushes to one repo have one title and two atom ids: both are events (a title hash posted only the first of the week).
func TestParseAtomKeysAnEventByItsOwnID(t *testing.T) {
	push := func(id string) string {
		return `<entry><id>` + id + `</id><title>u pushed r</title><link href="https://github.com/u/r"/></entry>`
	}
	es := ParseAtom(`<feed xmlns="http://www.w3.org/2005/Atom">` + push("tag:github.com,2008:PushEvent/1") + push("tag:github.com,2008:PushEvent/2") + `</feed>`)
	if len(es) != 2 || es[0].ID == es[1].ID {
		t.Fatalf("%+v", es)
	}
}

func TestClassify(t *testing.T) {
	for title, want := range map[string][2]string{
		"x Pushed to main": {TopicCommits, "push"}, "created branch b": {TopicCommits, "branch"},
		"opened a pull request": {TopicPRs, "pr"}, "merged it": {TopicPRs, "pr"}, "released v1": {TopicOther, "release"},
		"opened an issue": {TopicOther, "issue"}, "starred r": {TopicOther, "social"}, "whatever": {TopicOther, "other"},
	} {
		if tp, ev := Classify(title); tp != want[0] || ev != want[1] {
			t.Errorf("%q -> %s %s", title, tp, ev)
		}
	}
}

func TestBuildNotification(t *testing.T) {
	n := BuildNotification(Entry{Title: "diegonmarcos pushed to main", Link: "https://github.com/o/r/compare/a...b", Content: "msg"}, "octocat")
	if n.Topic != TopicCommits || n.Title != "[PUSH] diegonmarcos pushed to main" || n.Body != "Repo: o/r\nmsg\nLink: https://github.com/o/r/compare/a...b" || strings.Join(n.Tags, ",") != "arrow_up,octocat" {
		t.Fatalf("%+v", n)
	}
}

func TestCyclePublishesOnceAndMirrorsToAll(t *testing.T) {
	dir := t.TempDir()
	pub := &ntfyc.DryRun{}
	b := &Bridge{Feeds: []Feed{{Name: "f", URL: "http://example.invalid/f.atom", Icon: "octocat"}}, StateFile: filepath.Join(dir, "seen.json"), Pub: pub,
		Now: func() time.Time { return time.Unix(1_800_000_000, 0) }, Seen: map[string]float64{}}
	n := BuildNotification(ParseAtom(sample)[0], "octocat")
	if !b.send(n) {
		t.Fatal("send")
	}
	msgs := pub.Messages()
	if len(msgs) != 1 || msgs[0].Topic != TopicCommits {
		t.Fatalf("a dry-run records exactly one publish per event: %+v", msgs)
	}
	mirrors := pub.Mirrors()
	if len(mirrors) != 1 || mirrors[0].Topic != "all" || strings.Join(mirrors[0].Tags, ",") != "arrow_up,octocat,dev_commits" {
		t.Fatalf("the universal-inbox copy is kept as a mirror: %+v", mirrors)
	}
	b.Seen["old:x"] = 1
	b.Seen["new:y"] = 1_800_000_000
	b.Feeds = nil
	b.Cycle()
	if _, ok := b.Seen["old:x"]; ok {
		t.Fatal("entries older than 7 days are pruned")
	}
	if _, ok := b.Seen["new:y"]; !ok {
		t.Fatal("recent entries stay")
	}
	raw, _ := os.ReadFile(b.StateFile)
	if !strings.Contains(string(raw), "new:y") {
		t.Fatal("state saved")
	}
}

// TestCycleLogLineMatchesPython drives a whole cycle: the Python bridge prints "Sent [other] -> alert_resolve: <title[:50]>..."
// (event type lowercase) and the dry-run shows ONE publish line per event and, for activity that is not a commit, no topic=all copy (#2398).
func TestCycleLogLineMatchesPython(t *testing.T) {
	feed := `<feed xmlns="http://www.w3.org/2005/Atom"><entry><title>diegonmarcos did something unclassified</title><link href="https://github.com/o/r"/></entry></feed>`
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { fmt.Fprint(w, feed) }))
	defer srv.Close()
	var lines []string
	logf := func(f string, a ...any) { lines = append(lines, fmt.Sprintf(f, a...)) }
	b := &Bridge{Feeds: []Feed{{Name: "f", URL: srv.URL, Icon: "octocat"}}, Pub: &ntfyc.DryRun{Logf: logf}, Logf: logf, Seen: map[string]float64{}}
	b.Cycle()
	joined := strings.Join(lines, "\n")
	if !strings.Contains(joined, "Sent [other] -> alert_resolve: diegonmarcos did something unclassified...") || strings.Contains(joined, "[OTHER]") && strings.Contains(joined, "Sent [[OTHER]") {
		t.Fatalf("log line differs from Python:\n%s", joined)
	}
	if strings.Count(joined, "dry-run publish topic=") != 1 || strings.Contains(joined, "dry-run publish topic=all") || strings.Contains(joined, "dry-run mirror topic=all") {
		t.Fatalf("one publish line expected and no inbox copy of activity that is not a commit:\n%s", joined)
	}
}

// #2117 P4: a feed push title has no "to"; it must reach dev_commits, and a new repository carries its own tag.
func TestBuildNotificationRoutesFeedTitles(t *testing.T) {
	for title, from := range map[string]string{"u opened a pull request": "from-dev_pull-requests", "u released v1": "from-dev_releases", "u starred r": "from-ci_repos-commits"} {
		if n := BuildNotification(Entry{Title: title}, ""); n.Topic != "alert_resolve" || n.Tags[len(n.Tags)-1] != from {
			t.Fatalf("the control topic takes only from- tagged posts: %+v", n)
		}
	}
	if n := BuildNotification(Entry{Title: "u pushed r"}, ""); n.Topic != TopicCommits || n.Type != "push" || n.Tags[0] != "arrow_up" {
		t.Fatalf("push: %+v", n)
	}
	if n := BuildNotification(Entry{Title: "u created a repository r"}, ""); n.Type != "repo" || n.Tags[0] != "new" {
		t.Fatalf("repo: %+v", n)
	}
}

// #2243 the dev_commits-feed DAG is the one sender of commits: a whole cycle posts no push or branch event (and no inbox
// copy of one), marks it seen, and still posts the other activity.
func TestCycleLeavesCommitsToTheCommitsFeed(t *testing.T) {
	entry := func(id, title string) string {
		return `<entry><id>` + id + `</id><title>` + title + `</title><link href="https://github.com/o/r"/></entry>`
	}
	feed := `<feed xmlns="http://www.w3.org/2005/Atom">` + entry("1", "u pushed r") + entry("2", "u created a branch b") + entry("3", "u released v1") + `</feed>`
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { fmt.Fprint(w, feed) }))
	defer srv.Close()
	pub := &ntfyc.DryRun{}
	b := &Bridge{Feeds: []Feed{{Name: "f", URL: srv.URL, Icon: "octocat"}}, Pub: pub, Seen: map[string]float64{}}
	b.Cycle()
	if m := pub.Messages(); len(m) != 1 || m[0].Topic != TopicPRs || len(pub.Mirrors()) != 0 {
		t.Fatalf("only the release is posted: %+v mirrors %+v", m, pub.Mirrors())
	}
	if len(b.Seen) != 3 {
		t.Fatalf("every event is marked seen: %v", b.Seen)
	}
}
