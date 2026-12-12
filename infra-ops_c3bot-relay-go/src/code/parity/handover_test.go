//go:build parity

// Handover parity (#1873 cutover). The switch from the Node relay to the Go port, and the rollback the other way, reuse
// ONE state file (event ring, cursor, dedupe keys; #1795): the Go container mounts the Node relay's state volume. So a
// takeover must look exactly like a restart of the old implementation: the same replayed events, the same cursor, the
// same dedupe of an update that was already ingested before the switch, and the next event numbered after the old
// cursor. Each test writes a state file with one implementation, then reads a copy of it with the reference and the
// candidate and requires identical transcripts. TestHandoverMutations proves the comparison catches a lost state file, a
// dropped dedupe set, a truncated ring, a wrong allow-list, a lost feed (#2092) and a lost feed attachment (each must
// produce a mismatch). The feed has its own state file (feed.json beside the state file) and attachment directory
// (feed-files/), written by both implementations in the same shape, so the takeover carries the C3 Bot feed too.
package parity

import (
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

	"c3bot-relay/relay"
	"c3bot-relay/server"
)

type proc struct {
	im   *impl
	stop func()
}

func nodeProc(t *testing.T, state string) proc {
	t.Helper()
	node, err := exec.LookPath("node")
	if err != nil {
		if os.Getenv("PARITY_REQUIRE") == "1" {
			t.Fatal("node not on PATH")
		}
		t.Skip("node not on PATH; the parity harness runs in CI")
	}
	dir, _ := filepath.Abs("../../../../infra-ops_c3bot-relay/src/code")
	tg, port := newFakeTG(), freePort(t)
	cmd := exec.Command(node, "server.js")
	env := envFor(port, tg)
	for i, kv := range env {
		if strings.HasPrefix(kv, "RELAY_STATE_FILE=") {
			env[i] = "RELAY_STATE_FILE=" + state
		}
	}
	cmd.Dir, cmd.Env = dir, env
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	done := false
	stop := func() {
		if done {
			return
		}
		done = true
		_ = cmd.Process.Signal(syscall.SIGTERM) // server.js flushes the ring on SIGTERM
		ch := make(chan struct{})
		go func() { _, _ = cmd.Process.Wait(); close(ch) }()
		select {
		case <-ch:
		case <-time.After(10 * time.Second):
			_ = cmd.Process.Kill()
			<-ch
		}
		tg.srv.Close()
	}
	t.Cleanup(stop)
	im := &impl{name: "node", base: fmt.Sprintf("127.0.0.1:%d", port), tg: tg}
	waitUp(t, im.base)
	return proc{im, stop}
}

func goProc(t *testing.T, state string, allowed []string) proc {
	t.Helper()
	tg, port := newFakeTG(), freePort(t)
	bot := relay.NewTelegram(botTok, tg.srv.URL)
	rl := relay.New(relay.Options{BufferSize: 500, AllowedFrom: allowed, StatePath: state})
	fo := relay.NewFailover(600*time.Second, true, nil)
	srv := server.New(server.Config{Base: prefix, Token: token, MaxClients: 32, PollMaxWaitS: 50, DefaultChat: "42", WebhookSecret: secret,
		WebhookURL: fmt.Sprintf("http://127.0.0.1:%d%s/telegram/webhook", port, prefix), ReadToken: readTk, FeedToken: feedTk, StateFile: state,
		FCM: server.NewFCM(func(string) string { return "" })}, rl, bot, fo, relay.NewLease(900))
	hs := &http.Server{Addr: fmt.Sprintf("127.0.0.1:%d", port), Handler: srv.Handler()}
	go func() { _ = hs.ListenAndServe() }()
	done := false
	stop := func() {
		if done {
			return
		}
		done = true
		rl.Flush() // what main.go does on SIGTERM
		srv.Feed.Flush()
		_ = hs.Close()
		tg.srv.Close()
	}
	t.Cleanup(stop)
	im := &impl{name: "go", base: fmt.Sprintf("127.0.0.1:%d", port), tg: tg}
	waitUp(t, im.base)
	return proc{im, stop}
}

// seed is the traffic before the switch: allowed text, caption, a foreign sender (announced once), a duplicate.
func seed(im *impl) {
	im.fire(upd(1, 1, 42, 100, map[string]any{"text": "hello"}))
	im.fire(upd(2, 2, 42, 100, map[string]any{"caption": "pic"}))
	im.fire(upd(4, 4, 99, 100, map[string]any{"text": "stranger"}))
	im.fire(upd(900, 1, 42, 100, map[string]any{"text": "hello"}))
	im.fire(upd(5, 5, 42, 101, map[string]any{"text": "last before switch"}))
	// the C3 Bot feed before the switch: a group item, a poll with a vote and a reaction, the publisher's file, the owner's text and file
	pub := prefix + "/feed/publish"
	im.http("seed-feed-n1", "POST", pub, bearer, `{"id":"n1","kind":"text","chat_id":"-100777","thread_id":7,"text":"[c3:abc123] shipped"}`)
	im.http("seed-feed-poll", "POST", pub, bearer, `{"id":"poll1","kind":"poll","chat_id":"-100777","thread_id":27,"question":"Deploy?","options":["Approve","Deny"],"telegram_poll_id":"TG1"}`)
	im.http("seed-feed-answer", "POST", prefix+"/feed/answer", feedBearer, `{"poll_id":"poll1","option_ids":[1]}`)
	im.http("seed-feed-react", "POST", prefix+"/feed/react", feedBearer, `{"id":"n1","emoji":"thumbsup"}`)
	im.http("seed-feed-file", "POST", prefix+"/feed/publish/file?id=file1&chat_id=-100777&thread_id=5&filename=details.md&mime=text%2Fmarkdown", bearer, "# plan")
	im.http("seed-feed-owner", "POST", prefix+"/feed/send", feedBearer, `{"id":"own1","text":"owner says","topic":"running"}`)
	im.http("seed-feed-owner-file", "POST", prefix+"/feed/send/file?id=of1&topic=questions&filename=a.txt&mime=text%2Fplain", feedBearer, "owner bytes")
}

// persistOf logs only the persist block of /health (enabled, loaded, error; lastSaveAt is volatile).
func (im *impl) persistOf(label string) {
	r, err := http.Get("http://" + im.base + prefix + "/health")
	if err != nil {
		im.logf("%s: ERR %v", label, err)
		return
	}
	defer r.Body.Close()
	var h map[string]any
	_ = json.NewDecoder(r.Body).Decode(&h)
	im.logf("%s: %s", label, canon(norm(h["persist"])))
}

// after is what a client sees right after the takeover: replay, cursor, dedupe across the switch, the next sequence number.
func after(im *impl) {
	im.persistOf("persist")
	im.http("poll-replay", "GET", prefix+"/poll?after=0&wait=0", bearer, "")
	im.http("poll-cursor", "GET", prefix+"/poll?after=2&wait=0", bearer, "")
	im.http("wh-dup-across-switch", "POST", prefix+"/webhook", whHdr, upd(1, 1, 42, 100, map[string]any{"text": "hello"}))
	im.http("wh-foreign-again", "POST", prefix+"/webhook", whHdr, upd(6, 6, 99, 102, map[string]any{"text": "stranger again"}))
	im.http("wh-new", "POST", prefix+"/webhook", whHdr, upd(50, 50, 42, 300, map[string]any{"text": "after the switch"}))
	im.http("poll-new", "GET", prefix+"/poll?after=3&wait=0", bearer, "")
	// the feed across the switch: items, cursor, poll choice, reaction, both attachments, dedupe by id, the next sequence number
	im.http("feed-replay", "GET", prefix+"/feed?after=0&limit=500", feedBearer, "")
	im.http("feed-file", "GET", prefix+"/feed/file/file1", feedBearer, "", "Content-Type", "Content-Disposition")
	im.http("feed-owner-file", "GET", prefix+"/feed/file/of1", feedBearer, "", "Content-Type")
	im.http("feed-dup-across-switch", "POST", prefix+"/feed/publish", bearer, `{"id":"n1","kind":"text","text":"again"}`)
	im.http("feed-new", "POST", prefix+"/feed/publish", bearer, `{"id":"after1","kind":"text","chat_id":"-100777","text":"after the switch"}`)
	im.http("feed-topic-after", "POST", prefix+"/feed/send", feedBearer, `{"id":"own2","text":"group still known","topic":"done"}`)
	im.http("feed-vote-after", "POST", prefix+"/feed/answer", feedBearer, `{"poll_id":"poll1","option_ids":[0]}`)
	im.http("feed-next", "GET", prefix+"/feed?after=5&limit=500", feedBearer, "")
	im.feedPersist("feed-persist") // the feed's own state-file status, without the volatile save time
}

// feedPersist logs enabled/loaded/error of the feed state file (lastSaveAt is timing).
func (im *impl) feedPersist(label string) {
	rq, _ := http.NewRequest("GET", "http://"+im.base+prefix+"/feed/status", nil)
	rq.Header.Set("Authorization", "Bearer "+token)
	r, err := http.DefaultClient.Do(rq)
	if err != nil {
		im.logf("%s: ERR %v", label, err)
		return
	}
	defer r.Body.Close()
	var j map[string]any
	_ = json.NewDecoder(r.Body).Decode(&j)
	f, _ := j["feed"].(map[string]any)
	p, _ := f["persist"].(map[string]any)
	im.logf("%s: enabled=%v loaded=%v error=%v", label, p["enabled"], p["loaded"], p["error"])
}

func copyFile(t *testing.T, src, dst string) {
	t.Helper()
	b, err := os.ReadFile(src)
	if err != nil {
		t.Fatalf("state file not written: %v", err)
	}
	if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(dst, b, 0o600); err != nil {
		t.Fatal(err)
	}
}

// copyState copies the state file and the feed beside it (feed.json, feed-files/<id>) from one state directory to another.
func copyState(t *testing.T, src, dst string) {
	t.Helper()
	copyFile(t, src, dst)
	sd, dd := filepath.Dir(src), filepath.Dir(dst)
	if b, err := os.ReadFile(filepath.Join(sd, "feed.json")); err == nil {
		if err := os.WriteFile(filepath.Join(dd, "feed.json"), b, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	ents, _ := os.ReadDir(filepath.Join(sd, "feed-files"))
	for _, e := range ents {
		b, err := os.ReadFile(filepath.Join(sd, "feed-files", e.Name()))
		if err != nil {
			continue
		}
		if err := os.MkdirAll(filepath.Join(dd, "feed-files"), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dd, "feed-files", e.Name()), b, 0o600); err != nil {
			t.Fatal(err)
		}
	}
}

func diff(a, b []string) []string {
	var bad []string
	for i := 0; i < len(a) || i < len(b); i++ {
		var x, y string
		if i < len(a) {
			x = a[i]
		}
		if i < len(b) {
			y = b[i]
		}
		if x != y {
			bad = append(bad, fmt.Sprintf("line %d\n  ref:  %s\n  cand: %s", i, x, y))
		}
	}
	return bad
}

// written returns a state file produced by `writer` from the seed traffic.
func written(t *testing.T, writer string) string {
	t.Helper()
	f := filepath.Join(t.TempDir(), "c3bot-relay", "state.json")
	var p proc
	if writer == "node" {
		p = nodeProc(t, f)
	} else {
		p = goProc(t, f, []string{"42"})
	}
	seed(p.im)
	p.stop()
	return f
}

// reader starts `who` on a copy of f (optionally rewritten by mut) and returns its post-switch transcript.
func reader(t *testing.T, who, f string, allowed []string, mut func(map[string]any)) []string {
	return readerWith(t, who, f, allowed, mut, nil)
}

// readerWith is reader plus post, which may damage the copied state directory (the feed) before the process starts.
func readerWith(t *testing.T, who, f string, allowed []string, mut func(map[string]any), post func(dir string)) []string {
	t.Helper()
	g := filepath.Join(t.TempDir(), "c3bot-relay", "state.json")
	if f != "" {
		copyState(t, f, g)
	}
	if post != nil {
		post(filepath.Dir(g))
	}
	if mut != nil {
		var st map[string]any
		b, _ := os.ReadFile(g)
		d := json.NewDecoder(strings.NewReader(string(b)))
		d.UseNumber()
		if err := d.Decode(&st); err != nil {
			t.Fatal(err)
		}
		mut(st)
		nb, _ := json.Marshal(st)
		_ = os.WriteFile(g, nb, 0o600)
	}
	var p proc
	if who == "node" {
		p = nodeProc(t, g)
	} else {
		p = goProc(t, g, allowed)
	}
	after(p.im)
	p.stop()
	return p.im.out
}

func TestHandoverNodeToGo(t *testing.T) {
	f := written(t, "node")
	ref := reader(t, "node", f, nil, nil) // a plain restart of the Node relay
	got := reader(t, "go", f, []string{"42"}, nil)
	if bad := diff(ref, got); len(bad) > 0 {
		t.Fatalf("handover Node->Go FAIL: %d lines, %d mismatches\n%s", len(ref), len(bad), strings.Join(bad, "\n"))
	}
	t.Logf("handover Node->Go PASS: %d lines identical (Go on the Node state file == Node restart)", len(ref))
}

func TestHandoverGoToNodeRollback(t *testing.T) {
	f := written(t, "go")
	ref := reader(t, "go", f, []string{"42"}, nil) // a plain restart of the Go relay
	got := reader(t, "node", f, nil, nil)
	if bad := diff(ref, got); len(bad) > 0 {
		t.Fatalf("rollback Go->Node FAIL: %d lines, %d mismatches\n%s", len(ref), len(bad), strings.Join(bad, "\n"))
	}
	t.Logf("rollback Go->Node PASS: %d lines identical (Node on the Go state file == Go restart)", len(ref))
}

func TestHandoverMutations(t *testing.T) {
	f := written(t, "node")
	ref := reader(t, "node", f, nil, nil)
	muts := []struct {
		name    string
		file    string
		allowed []string
		mut     func(map[string]any)
		post    func(dir string)
	}{
		{"lost state file", "", []string{"42"}, nil, nil},
		{"dedupe set dropped", f, []string{"42"}, func(s map[string]any) { s["seen"] = []any{} }, nil},
		{"ring truncated", f, []string{"42"}, func(s map[string]any) {
			ev := s["events"].([]any)
			s["events"] = ev[len(ev)-1:]
		}, nil},
		{"wrong allow-list", f, []string{"43"}, nil, nil},
		{"feed lost", f, []string{"42"}, nil, func(dir string) { _ = os.Remove(filepath.Join(dir, "feed.json")) }},
		{"feed attachment lost", f, []string{"42"}, nil, func(dir string) { _ = os.RemoveAll(filepath.Join(dir, "feed-files")) }},
	}
	for _, m := range muts {
		got := readerWith(t, "go", m.file, m.allowed, m.mut, m.post)
		if len(diff(ref, got)) == 0 {
			t.Errorf("mutation %q was NOT detected: the handover comparison is blind to it", m.name)
		} else {
			t.Logf("mutation %q detected", m.name)
		}
	}
}
