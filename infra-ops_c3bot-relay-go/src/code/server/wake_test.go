package server

// Port of test/wake.test.js (#2092 / #2103): the push wake over the fleet's own ntfy. PLANTED DEFECTS: a wake that carries the
// item text or id, a topic in the status or a log line, a burst producing one request per item instead of coalescing.

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"
)

var t1 = strings.Repeat("a", 64)

func envOf(kv ...string) func() []string { return func() []string { return kv } }

func TestWakeConfigNeedsAURLAndAnUnguessableTopic(t *testing.T) {
	c := wakeConfig(envOf("C3BOT_NTFY_URL=https://ntfy.mesh.example/", "C3BOT_WAKE_TOPIC_S21PLUS="+t1, "C3BOT_WAKE_TOPIC_X=short"))
	eqs(t, c.Configured, true, "configured")
	eqs(t, c.URL, "https://ntfy.mesh.example", "url")
	eqs(t, len(c.Topics), 1, "the short topic is dropped")
	eqs(t, c.Topics[0].Device, "s21plus", "device")
	eqs(t, wakeConfig(envOf("C3BOT_WAKE_TOPIC_S21PLUS="+t1)).Configured, false, "no url")
	eqs(t, wakeConfig(envOf("C3BOT_NTFY_URL=https://h/p", "C3BOT_WAKE_TOPIC_S21PLUS="+t1)).Configured, false, "url with a path")
	w := NewWake(envOf())
	st, _ := w.Fire(Item{Seq: 1})
	eqs(t, st, "skipped", "unconfigured")
}

func TestWakeIsContentFreeAndNeverShowsTheTopic(t *testing.T) {
	var mu sync.Mutex
	var seen []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		mu.Lock()
		seen = append(seen, r.URL.Path+" "+string(b)+" "+r.Header.Get("Firebase"))
		mu.Unlock()
	}))
	defer srv.Close()
	var logs []string
	w := NewWake(envOf("C3BOT_NTFY_URL="+srv.URL, "C3BOT_WAKE_TOPIC_S21PLUS="+t1))
	w.Log = func(o map[string]any) { b, _ := json.Marshal(o); logs = append(logs, string(b)) }
	st, _ := w.Fire(Item{Seq: 9, ID: "secret-id", Text: "SECRET TEXT"})
	eqs(t, st, "ok", "sent")
	eqs(t, seen, []string{"/" + t1 + " 9 no"}, "one content-free wake")
	b, _ := json.Marshal(w.Status())
	if strings.Contains(string(b), t1) {
		t.Fatal("the topic is in the status")
	}
	down := NewWake(envOf("C3BOT_NTFY_URL=http://127.0.0.1:1", "C3BOT_WAKE_TOPIC_S21PLUS="+t1))
	down.Log = func(o map[string]any) { b, _ := json.Marshal(o); logs = append(logs, string(b)) }
	st, reason := down.Fire(Item{Seq: 1})
	eqs(t, st+" "+reason, "failed unreachable", "down")
	eqs(t, down.Status()["state"], "error", "state")
	for _, l := range logs {
		if strings.Contains(l, t1) || strings.Contains(l, "127.0.0.1") {
			t.Fatalf("log names the topic or URL: %s", l)
		}
	}
}

func TestWakeBurstCoalesces(t *testing.T) {
	gate := make(chan struct{})
	var mu sync.Mutex
	var bodies []string
	first := true
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		mu.Lock()
		bodies = append(bodies, string(b))
		wait := first
		first = false
		mu.Unlock()
		if wait {
			<-gate
		}
	}))
	defer srv.Close()
	w := NewWake(envOf("C3BOT_NTFY_URL="+srv.URL, "C3BOT_WAKE_TOPIC_S21PLUS="+t1))
	done := make(chan struct{})
	go func() { w.Fire(Item{Seq: 1}); close(done) }()
	for {
		mu.Lock()
		n := len(bodies)
		mu.Unlock()
		if n == 1 {
			break
		}
		time.Sleep(time.Millisecond)
	}
	for s := int64(2); s <= 20; s++ {
		w.Fire(Item{Seq: s})
	}
	close(gate)
	<-done
	eqs(t, bodies, []string{"1", "20"}, "one more wake with the newest head")
	_, _, co := w.Stats()
	eqs(t, co, 19, "coalesced")
}
