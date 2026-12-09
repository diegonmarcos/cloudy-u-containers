//go:build parity

// Handover parity (#1873 cutover). The switch from the Node relay to the Go port, and the rollback the other way, reuse
// ONE state file (event ring, cursor, dedupe keys; #1795): the Go container mounts the Node relay's state volume. So a
// takeover must look exactly like a restart of the old implementation: the same replayed events, the same cursor, the
// same dedupe of an update that was already ingested before the switch, and the next event numbered after the old
// cursor. Each test writes a state file with one implementation, then reads a copy of it with the reference and the
// candidate and requires identical transcripts. TestHandoverMutations proves the comparison catches a lost state file, a
// dropped dedupe set, a truncated ring and a wrong allow-list (each must produce a mismatch).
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
		WebhookURL: fmt.Sprintf("http://127.0.0.1:%d%s/telegram/webhook", port, prefix)}, rl, bot, fo, relay.NewLease(900))
	hs := &http.Server{Addr: fmt.Sprintf("127.0.0.1:%d", port), Handler: srv.Handler()}
	go func() { _ = hs.ListenAndServe() }()
	done := false
	stop := func() {
		if done {
			return
		}
		done = true
		rl.Flush() // what main.go does on SIGTERM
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
	t.Helper()
	g := filepath.Join(t.TempDir(), "c3bot-relay", "state.json")
	if f != "" {
		copyFile(t, f, g)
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
	}{
		{"lost state file", "", []string{"42"}, nil},
		{"dedupe set dropped", f, []string{"42"}, func(s map[string]any) { s["seen"] = []any{} }},
		{"ring truncated", f, []string{"42"}, func(s map[string]any) {
			ev := s["events"].([]any)
			s["events"] = ev[len(ev)-1:]
		}},
		{"wrong allow-list", f, []string{"43"}, nil},
	}
	for _, m := range muts {
		got := reader(t, "go", m.file, m.allowed, m.mut)
		if len(diff(ref, got)) == 0 {
			t.Errorf("mutation %q was NOT detected: the handover comparison is blind to it", m.name)
		} else {
			t.Logf("mutation %q detected", m.name)
		}
	}
}
